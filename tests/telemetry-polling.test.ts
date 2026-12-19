import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUsageRecord } from '../metering/usage-record.js';
import { createKeyUsageAggregator } from '../http/credit-endpoint.js';
import { createGateway, createTelemetryPolling } from '../composition-root.js';
import { SqliteUsageStore } from '../metering/sqlite-sink.js';
import { Keystore, PassphraseKekSource } from '../storage/keystore.js';
import { DefaultEncryptedRecordStore, InMemoryRawRecordStore } from '../storage/record-store.js';

it('warms up once, skips busy ticks and cancels both timers', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const refresh = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  const poll = createTelemetryPolling(refresh);
  try {
    poll.start(0);
    expect(vi.getTimerCount()).toBe(0);
    poll.start();
    poll.stop();
    expect(vi.getTimerCount()).toBe(0);
    poll.start();
    await vi.advanceTimersByTimeAsync(2999);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300001);
    expect(refresh).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(300000);
    expect(refresh).toHaveBeenCalledTimes(2);
    poll.stop();
    release();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    poll.stop();
    vi.useRealTimers();
  }
});

it('evicts deleted provider data even when routing presets still exist', async () => {
  const clock = { now: () => 1800000000000 };
  const ks = new Keystore(new PassphraseKekSource(), undefined, clock.now());
  await ks.unlock('offline-test-only');
  const recordStore = new DefaultEncryptedRecordStore(ks.unlocked(), new InMemoryRawRecordStore(), clock);
  const gw = createGateway({ mode: 'test', recordStore, clock });
  try {
    const service = gw.admin!.adminService;
    const id = 'xai';
    const result = await service.upsertProvider('test', {
      id, label: id, dialect: 'openai.responses', base_url: 'https://example.invalid',
      model_source: { kind: 'static', models: ['offline'] },
    });
    expect(result.ok).toBe(true);
    gw.routingTelemetry.updateBalance(id, { balance: 42 });
    gw.routingTelemetry.updateSubscriptionQuota(id, { balance_supported: true });
    expect((await service.getRoutingTelemetry()).snapshots[id]?.balance).toBe(42);
    await service.deleteProviderWithCascade('test', id, { cascadeCredentials: false });
    expect((await service.getRoutingTelemetry()).snapshots).toEqual({});
    expect(gw.routingTelemetry.snapshotFor(id).balance).toBeUndefined();
    expect(gw.routingTelemetry.snapshotFor(id).balance_supported).toBeUndefined();
  } finally {
    await gw.shutdown();
  }
});

it('旧槽排水提交后，新槽预算与 SQLite 明细保持一致', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-drain-'));
  const file = join(dir, 'usage.db');
  const old = new SqliteUsageStore(file);
  const next = new SqliteUsageStore(file);
  try {
    const agg = createKeyUsageAggregator({ usageReader: {
      list: (from, to) => next.listSummary(from, to), getRevision: () => next.getRevision(),
    } });
    const record = createUsageRecord({
      request_id: 'old', ts: 1000, auth: { key_id: 'test' }, provider: 'mock', model: 'test',
      client_format: 'openai.chat', provider_format: 'openai.chat', fast_path: false,
      attempts: 1, stream: false, ttfb_ms: 1, total_ms: 2, status: 'success',
    });
    record.cost.cash.total = 1;
    expect(agg.getTotals('test').total_requests).toBe(0);
    await old.write([record]);
    expect(agg.getTotals('test').used_micros).toBe(1_000_000);
    await next.write([{ ...record, request_id: 'new' }]);
    expect(agg.getTotals('test')).toMatchObject({ total_requests: next.count(), used_micros: 2_000_000 });
  } finally {
    old.close();
    next.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('SqliteUsageStore.listSummary strips full_message and stays in sync on write', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    const base = {
      schema_version: '1' as const,
      provider: 'deepseek',
      model: 'deepseek-chat',
      status: 'ok' as const,
      usage: { source: 'provider' as const, units: { tokens: { input_tokens: 10, output_tokens: 5, total_tokens: 15, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 } } },
      cost: { status: 'priced' as const, cash: { total: 0.01 }, as_api: { total: 0.01 }, currency: 'USD' },
      finish_reason: 'stop' as const,
      fast_path: false,
    };
    await store.write([
      { ...base, request_id: 'r1', ts: 1000, full_message: { request: [{ role: 'user', text: 'huge payload' }] } } as never,
      { ...base, request_id: 'r2', ts: 2000 } as never,
    ]);
    const first = store.listSummary(500, 1500);
    expect(first.map((r) => r.request_id)).toEqual(['r1']);
    expect(first[0]?.full_message).toBeUndefined();
    await store.write([{ ...base, request_id: 'r3', ts: 1200, full_message: { request: [{ role: 'user', text: 'big' }] } } as never]);
    const second = store.listSummary(500, 1500);
    expect(second.map((r) => r.request_id)).toEqual(['r1', 'r3']);
    expect(second[1]?.full_message).toBeUndefined();
    expect(store.getRevision()).toBe(2);
  } finally {
    store.close();
  }
});
