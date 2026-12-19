/**
 * metering/sqlite-sink.ts —— 基于 Node 内置 `node:sqlite` 的用量与完整对话消息存储。
 *
 * 按 `(ts)` 与 `(provider, ts)` 建索引，支持百万级记录下的 O(log N + K) 时间范围检索，
 * 启动零全量装载内存，适配 `save_full_messages` 开关与高并发生产部署。
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { UsageSink } from './emitter.js';
import type { UsageRecord } from './usage-record.js';
import { querySortedSummaries, type UsageSummaryQuery } from './summary-query.js';

export class SqliteUsageStore implements UsageSink {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private summaryCache: UsageRecord[] | null = null;
  private revision = 0;
  private dataVersion: number | undefined;

  constructor(dbOrPath: string | DatabaseSync) {
    if (typeof dbOrPath === 'string') {
      if (dbOrPath !== ':memory:') {
        mkdirSync(dirname(dbOrPath), { recursive: true });
      }
      this.db = new DatabaseSync(dbOrPath);
      this.ownsDb = true;
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS usage_records (
        request_id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_records(ts);
      CREATE INDEX IF NOT EXISTS idx_usage_provider_ts ON usage_records(provider, ts);
    `);
  }

  async write(records: UsageRecord[]): Promise<void> {
    if (records.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO usage_records (request_id, ts, provider, model, status, record_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of records) {
        stmt.run(
          r.request_id,
          r.ts,
          r.provider,
          r.model,
          r.status,
          JSON.stringify(r),
        );
      }
      this.db.exec('COMMIT');
      this.revision += 1;
      if (this.summaryCache !== null) {
        for (const r of records) {
          this.upsertSummary(stripFullMessages(r));
        }
      }
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getRevision(): number {
    this.invalidateExternalWrites();
    return this.revision;
  }

  /** 蓝绿切换排水期间另一连接仍会提交。data_version 不随本连接写入变化。 */
  private invalidateExternalWrites(): void {
    const version = Number(this.db.prepare('PRAGMA data_version').get()?.['data_version']);
    if (this.dataVersion !== undefined && version !== this.dataVersion) {
      this.summaryCache = null;
      this.revision++;
    }
    this.dataVersion = version;
  }

  private ensureSummaryCache(): UsageRecord[] {
    this.invalidateExternalWrites();
    if (this.summaryCache !== null) return this.summaryCache;
    // 用 SQLite 内置 json_remove 在 C 层剥离大体积 full_message，避免把数百 MB 对话正文拖进 V8
    const rows = this.db
      .prepare(
        "SELECT json_remove(record_json, '$.full_message', '$.full_messages') AS summary_json FROM usage_records ORDER BY ts ASC",
      )
      .all() as unknown as Array<{ summary_json: string }>;
    const out: UsageRecord[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.summary_json) as UsageRecord);
      } catch {
        // 忽略损坏行
      }
    }
    this.summaryCache = out;
    return out;
  }

  private upsertSummary(record: UsageRecord): void {
    const cache = this.summaryCache;
    if (cache === null) return;
    const existingIdx = cache.findIndex((r) => r.request_id === record.request_id);
    if (existingIdx !== -1) {
      cache.splice(existingIdx, 1);
    }
    if (cache.length === 0 || cache[cache.length - 1]!.ts <= record.ts) {
      cache.push(record);
      return;
    }
    let lo = 0;
    let hi = cache.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cache[mid]!.ts <= record.ts) lo = mid + 1;
      else hi = mid;
    }
    cache.splice(lo, 0, record);
  }

  /**
   * 轻量级时间区间查询（不含 `full_messages`），供管理面看板/热力图/路由遥测高频调用。
   * 首次调用懒加载并缓存剥离正文的轻量索引，后续写穿更新 + 二分检索，避免重复扫库与大 JSON 反序列化。
   */
  listSummary(fromTs: number, toTs: number): UsageRecord[] {
    const cache = this.ensureSummaryCache();
    if (cache.length === 0 || toTs < fromTs) return [];
    let lo = 0;
    let hi = cache.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cache[mid]!.ts < fromTs) lo = mid + 1;
      else hi = mid;
    }
    const out: UsageRecord[] = [];
    for (let i = lo; i < cache.length; i += 1) {
      const r = cache[i]!;
      if (r.ts > toTs) break;
      out.push(r);
    }
    return out;
  }

  querySummary(query: UsageSummaryQuery) {
    return querySortedSummaries(this.ensureSummaryCache(), query);
  }

  list(fromTs: number, toTs: number): UsageRecord[] {
    const rows = this.db
      .prepare('SELECT record_json FROM usage_records WHERE ts >= ? AND ts <= ? ORDER BY ts ASC')
      .all(fromTs, toTs) as unknown as Array<{ record_json: string }>;
    const out: UsageRecord[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.record_json) as UsageRecord);
      } catch {
        // 忽略损坏行
      }
    }
    return out;
  }

  getByRequestId(requestId: string): UsageRecord | undefined {
    const row = this.db.prepare('SELECT record_json FROM usage_records WHERE request_id = ?').get(requestId);
    if (typeof row?.['record_json'] !== 'string') return undefined;
    try {
      const record = JSON.parse(row['record_json']) as UsageRecord;
      return record?.request_id === requestId ? record : undefined;
    } catch {
      return undefined; // 与 list 一致，忽略损坏行
    }
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM usage_records').get() as {
      cnt: number;
    };
    return Number(row.cnt ?? 0);
  }

  close(): void {
    this.summaryCache = null;
    if (this.ownsDb) {
      this.db.close();
    }
  }
}

function stripFullMessages(record: UsageRecord): UsageRecord {
  if (record.full_message === undefined) return record;
  const copy = { ...record };
  delete copy.full_message;
  return copy;
}
