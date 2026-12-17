import { expect, it, vi } from 'vitest';
import { createGateway, createTelemetryPolling } from '../composition-root.js';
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
