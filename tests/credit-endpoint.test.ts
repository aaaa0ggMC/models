import { describe, expect, it, vi } from 'vitest';
import { DataPlaneAuthenticator, isBudgetExemptPath } from '../auth/data-plane.js';
import {
  createCreditEndpoint, createKeyUsageAggregator, type CreditUsageRecordLike,
} from '../http/credit-endpoint.js';
import { createHttpServer, type HttpServerOptions } from '../http/server.js';
import { Keystore, PassphraseKekSource } from '../storage/keystore.js';
import { DefaultEncryptedRecordStore, InMemoryRawRecordStore } from '../storage/record-store.js';
import { DefaultVirtualKeyStore } from '../storage/virtual-keys.js';

const clock = { now: () => 1_800_000_000_000 };
const rate = { rpm: 60, tpm: 100000 };
const usage = (key_id: string, cash: number, asApi: number): CreditUsageRecordLike => ({
  auth: { key_id }, cost: { cash: { total: cash }, as_api: { total: asApi } },
});

// 仅触发 Node 的 request 事件，不 listen，不建立网络连接。
function client(options: Pick<HttpServerOptions, 'authenticator' | 'credit'>, token?: string) {
  const server = createHttpServer({
    ...options, host: 'localhost', port: 0,
    runner: {} as HttpServerOptions['runner'],
    models: {
      listModels: async () => ({ status: 200, body: { data: [] } }),
      getModel: vi.fn(), adminModelsSync: vi.fn(), start: vi.fn(),
    },
  });
  return (url: string, method = 'GET') => new Promise<{
    status: number; headers: Record<string, string>; body: unknown;
  }>((resolve) => {
    let status = 0;
    let headers = {};
    server.emit('request', {
      url, method, headers: token ? { authorization: `Bearer ${token}` } : {},
    }, {
      writeHead(code: number, values: Record<string, string>) { status = code; headers = values; },
      end(body: string) { resolve({ status, headers, body: JSON.parse(body) }); },
    });
  });
}

async function virtualClient(budget?: number) {
  const keystore = new Keystore(new PassphraseKekSource(), undefined, clock.now());
  await keystore.unlock('credit-unit-test-only'); // privacy-scan: ignore
  const store = new DefaultVirtualKeyStore(new DefaultEncryptedRecordStore(
    keystore.unlocked(), new InMemoryRawRecordStore(), clock,
  ), clock);
  const key = await store.create({
    name: 'test', ...(budget === undefined ? {} : { budget_micros: budget, rate_limit: rate }),
  });
  const usageAggregator = createKeyUsageAggregator({ usageReader: {
    list: () => [usage(key.key_id, 1, 0.5), usage(key.key_id, 0, 0.25), usage('other', 10, 10)],
  } });
  const authenticator = new DataPlaneAuthenticator({
    store, clock, virtualKeys: true, getKeyUsedMicros: usageAggregator.getUsedMicros,
  });
  const credit = createCreditEndpoint({ clock, virtualKeys: store, usageAggregator });
  return { request: client({ authenticator, credit }, key.plaintext), id: key.key_id };
}

describe('GET /v1/credit', () => {
  it('计入已完成但未写入的请求，提交与队列重叠时也只扣一次', () => {
    const row = { ...usage('a', 0, 0.75), request_id: 'r1' };
    const rows: CreditUsageRecordLike[] = [];
    const pending = [row];
    const agg = createKeyUsageAggregator({
      usageReader: { list: () => rows, getRevision: () => rows.length }, pending: () => pending,
    });
    expect(agg.getUsedMicros('a')).toBe(750_000);
    rows.push(row);
    expect(agg.getUsedMicros('a')).toBe(750_000);
    pending.pop();
    expect(agg.getUsedMicros('a')).toBe(750_000);
  });

  it('reports only the authenticated key’s usage and public budget fields', async () => {
    const { request, id } = await virtualClient(10_000_000);
    const result = await request('/v1/credit?key_id=other');
    expect(result.status).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toEqual({
      object: 'credit', key_id: id, name: 'test', auth_mode: 'virtual_key', currency: 'USD',
      unlimited: false, exhausted: false, budget_usd: 10, budget_micros: 10_000_000,
      used_usd: 1.25, used_micros: 1_250_000, used_cash_usd: 1, used_as_api_usd: 0.75,
      remaining_usd: 8.75, remaining_micros: 8_750_000, total_requests: 2, rate_limit: rate,
      expires_at: null, fetched_at: clock.now(), data: { total_credits: 10, total_usage: 1.25 },
    });
  });

  it('returns null limits without a budget', async () => {
    const { request } = await virtualClient();
    expect(await request('/v1/credit')).toMatchObject({ status: 200, body: {
      unlimited: true, exhausted: false, budget_usd: null, remaining_usd: null,
      rate_limit: null, data: { total_credits: null },
    } });
  });

  it('converts currencies per request and invalidates all keys on revision change', () => {
    const cash = usage('a', 7.2, 3.6);
    cash.cost.currency = 'CNY';
    cash.price_snapshot = { currency: 'USD' };
    const rows = [cash, { ...usage('a', 0, 1.8), price_snapshot: { currency: 'CNY' } }];
    const list = vi.fn(() => rows);
    const agg = createKeyUsageAggregator({ usageReader: { list, getRevision: () => rows.length } });
    expect(agg.getTotals('a')).toEqual({
      used_micros: 1_250_000, used_cash_micros: 1_000_000, used_as_api_micros: 750_000,
      total_requests: 2,
    });
    expect(agg.getUsedMicros('b')).toBe(0);
    expect(list).toHaveBeenCalledTimes(1);
    rows.push(usage('b', 0.0000006, 0), usage('b', 0.0000006, 0));
    expect(agg.getUsedMicros('b')).toBe(2);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('blocks inference at the limit but keeps metadata and both credit routes readable', async () => {
    const { request } = await virtualClient(1_250_000);
    expect(await request('/v1/chat/completions', 'POST')).toMatchObject({
      status: 429, body: { error: { code: 'quota_exceeded', type: 'insufficient_quota' } },
    });
    const result = await request('/v1/credit');
    expect(result).toMatchObject({ status: 200, body: { exhausted: true, remaining_usd: 0 } });
    expect(await request('/v1/credits')).toEqual(result);
    expect((await request('/v1/models')).status).toBe(200);
    expect(await request('/v1/credit', 'POST')).toMatchObject({ status: 405, headers: { allow: 'GET' } });
    expect(isBudgetExemptPath('/v1/schema/foo?x=1')).toBe(true);
    expect(isBudgetExemptPath('/v1/models-extra')).toBe(false);
  });

  it.each(['access_token', 'permissive'])('reports unlimited for %s', async (mode) => {
    const token = mode === 'access_token' ? 'test-only' : undefined;
    const authenticator = new DataPlaneAuthenticator({
      clock, ...(token ? { accessToken: token } : { permissive: true }),
    });
    const usageAggregator = createKeyUsageAggregator({ usageReader: { list: () => [] } });
    const credit = createCreditEndpoint({ clock, usageAggregator });
    expect(await client({ authenticator, credit }, token)('/v1/credit')).toMatchObject({
      status: 200, body: { unlimited: true, auth_mode: mode, name: null },
    });
  });
});
