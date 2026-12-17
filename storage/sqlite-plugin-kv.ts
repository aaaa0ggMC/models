/**
 * storage/sqlite-plugin-kv.ts —— 基于 node:sqlite 的插件持久化 KV（支持命名空间隔离与 TTL）。
 *
 * 对应 docs/design/30-plugin-api.md §2 的 `GatewayServices.kv: KVNamespace`。
 * 与 `gateway.db` 共享同一个 SQLite 实例（或独立路径），不引入额外依赖。
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { KVNamespace } from '../ir/index.js';

interface KvRow {
  value_json: string;
  expires_at: number | null;
}

export class SqlitePluginKV implements KVNamespace {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly namespace: string;

  constructor(dbOrPath: string | DatabaseSync, namespace = 'default') {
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
    this.namespace = namespace;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_kv (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, key)
      );
      CREATE INDEX IF NOT EXISTS idx_plugin_kv_expires ON plugin_kv(expires_at)
        WHERE expires_at IS NOT NULL;
    `);
  }

  /** 返回按插件名隔离的视图，共享同一底层表。 */
  scoped(namespace: string): KVNamespace {
    return new SqlitePluginKV(this.db, namespace);
  }

  async get(key: string): Promise<unknown> {
    const row = this.db
      .prepare('SELECT value_json, expires_at FROM plugin_kv WHERE namespace = ? AND key = ?')
      .get(this.namespace, key) as KvRow | undefined;
    if (row === undefined) return undefined;
    if (row.expires_at !== null && row.expires_at <= Date.now()) {
      this.db
        .prepare('DELETE FROM plugin_kv WHERE namespace = ? AND key = ?')
        .run(this.namespace, key);
      return undefined;
    }
    try {
      return JSON.parse(row.value_json) as unknown;
    } catch {
      return undefined;
    }
  }

  async set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    const now = Date.now();
    const expiresAt =
      ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0 ? now + Math.floor(ttlMs) : null;
    const json = JSON.stringify(value);
    this.db
      .prepare(
        `INSERT INTO plugin_kv (namespace, key, value_json, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value_json = excluded.value_json,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(this.namespace, key, json, expiresAt, now);
  }

  async delete(key: string): Promise<void> {
    this.db
      .prepare('DELETE FROM plugin_kv WHERE namespace = ? AND key = ?')
      .run(this.namespace, key);
  }

  /** 清理已过期键。 */
  pruneExpired(now = Date.now()): number {
    const res = this.db
      .prepare('DELETE FROM plugin_kv WHERE expires_at IS NOT NULL AND expires_at <= ?')
      .run(now);
    return Number(res.changes ?? 0);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

/** 将任意 KVNamespace 包装为按前缀隔离的视图（用于内存 KV 与通用场景）。 */
export function scopeKVNamespace(base: KVNamespace, prefix: string): KVNamespace {
  if (base instanceof SqlitePluginKV) {
    return base.scoped(prefix);
  }
  const p = `${prefix}::`;
  return {
    get: (key) => base.get(`${p}${key}`),
    set: (key, value, ttlMs) => base.set(`${p}${key}`, value, ttlMs),
    delete: (key) => base.delete(`${p}${key}`),
  };
}
