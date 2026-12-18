import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createAdminRouter, type AdminRouterDeps } from '../admin/routes.js';
import { AdminService, type AdminServiceDeps, type UsageRecordSource } from '../admin/service.js';
import { SqliteUsageStore } from '../metering/sqlite-sink.js';
import type { UsageRecord } from '../metering/usage-record.js';

const record = {
  request_id: 'req/test', ts: 100, model: 'example', provider: 'example', status: 'ok',
  auth: { key_id: 'k1', user_id: 'private-marker' }, credential_id: 'c1',
  client_format: 'openai.responses', provider_format: 'openai.chat', total_ms: 80, ttfb_ms: 12,
  finish_reason: 'stop', fast_path: false, trace_id: 'trace',
  usage: { units: { tokens: { input_tokens: 80, output_tokens: 10, total_tokens: 90,
    cache_read_tokens: 60, cache_write_tokens: 5, reasoning_tokens: 2 } } },
  usage_raw: { secret: 'private-marker' },
  cost: { status: 'priced', cash: { total: 0 }, as_api: { total: 2, input: 1, extra: 'private-marker' } },
  price_snapshot: { currency: 'CNY', rates: { input_cache_hit: 0.1, 'private-marker': 1 }, price_table_version: 'v1' },
  warnings: ['retry: Authorization: private-marker', 'x-api-key: private-marker'], error_code: 'upstream_timeout',
  full_message: { request: { headers: { authorization: 'private-marker' }, messages: [{ role: 'user', content: 'private-marker' }] },
    response: { content: 'private-marker' } },
} as unknown as UsageRecord;

function service(source: UsageRecordSource) {
  return new AdminService({ credentialResolver: {}, usageSource: source } as unknown as AdminServiceDeps);
}

it('queries persisted detail by primary key and enforces auth before lookup', async () => {
  const store = new SqliteUsageStore(':memory:');
  try {
    await store.write([record]);
    expect(store.getByRequestId(record.request_id)).toEqual(record);
    expect(store.getByRequestId('missing')).toBeUndefined();
    const list = vi.fn(() => []);
    const getById = vi.fn((id: string) => store.getByRequestId(id));
    const router = createAdminRouter({ service: service({ list, getById }),
      auth: { authenticate: async () => ({ id: 'fixture' }) },
    } as unknown as AdminRouterDeps);
    async function get(id: string, authenticated = true) {
      const writeHead = vi.fn();
      const end = vi.fn();
      await router({ method: 'GET', headers: authenticated ? { authorization: 'Bearer fixture' } : {} } as IncomingMessage,
        { writeHead, end } as unknown as ServerResponse,
        new URL(`/admin/api/usage/records/${encodeURIComponent(id)}`, 'http://fixture.invalid'));
      return { status: writeHead.mock.calls[0]?.[0], text: String(end.mock.calls[0]?.[0]) };
    }
    expect((await get(record.request_id, false)).status).toBe(401);
    expect(getById).not.toHaveBeenCalled();
    expect((await get('missing')).status).toBe(404);
    const result = await get(record.request_id);
    expect(result.status).toBe(200);
    expect(result.text).not.toMatch(/private-marker|authorization|headers|x-api-key|usage_raw/i);
    expect(JSON.parse(result.text)).toMatchObject({
      request_id: record.request_id, key_id: 'k1', credential_id: 'c1', latency_ms: 80, ttfb_ms: 12,
      cache_hit_rate: 0.75, total_tokens: 90, cache_write_tokens: 5, reasoning_tokens: 2,
      cash: { total: 0 }, as_api: { input: 1, total: 2 }, currency: 'CNY',
      price_snapshot: { source: 'v1', rates: { input_cache_hit: 0.1 } },
      error: 'upstream_timeout', has_full_message: true, message_preview: { request: '1 条：user' },
    });
    expect(list).not.toHaveBeenCalled();
  } finally {
    store.close();
  }
});

it('supports list-only sources without a message body', () => {
  const { full_message: _, ...summary } = record;
  const admin = service({ list: () => [summary] });
  expect(admin.usageRecordDetail('missing')).toBeUndefined();
  expect(admin.usageRecordDetail(record.request_id)).toMatchObject({ has_full_message: false, input_tokens: 80 });
});
