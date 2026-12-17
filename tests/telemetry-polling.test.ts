import { expect, it, vi } from 'vitest';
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
