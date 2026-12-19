import { describe, expect, it, vi } from 'vitest';
import { createGateway } from '../composition-root.js';
import { EnvCredentialResolver } from '../credentials/resolver.js';
import { MemoryClientSink } from '../gateway-core/pipeline/sink.js';
import { ScriptedTransport, type Transport } from '../gateway-core/transport.js';
import { DefaultRoutingTelemetryHub } from '../gateway-core/routing-telemetry.js';
import { createSubscriptionQuotaEndpoint } from '../http/subscription-quota-endpoint.js';

const provider = 'openai-codex';
const access_path = 'openai-codex.openai-responses';
const model = 'test-model';
const start = { type: 'response.created', response: { id: 'resp_1', model, output: [] } };
const text = { type: 'response.output_text.delta', output_index: 0, delta: '正文' };
const end = { type: 'response.completed', response: {
  status: 'completed', output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
} };
function wire(...events: { type: string; [k: string]: unknown }[]) {
  return events.map(e => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join('');
}

async function run(transport: Transport, stream: boolean, globalTimeoutMs = 1000,
  limits: { ttfbTimeoutMs?: number; streamIdleTimeoutMs?: number } = {}) {
  const resolver = new EnvCredentialResolver([], undefined, {}, {}, { autoRegisterEnv: false });
  resolver.registerAccessPath({
    id: access_path, label: 'test', format: 'openai.responses', base_url: 'https://example.invalid',
    model_namespaces: [provider], requires_credential: false, usage_source: 'provider',
  });
  const gateway = createGateway({
    mode: 'test', transport, credentialResolver: resolver,
    config: { globalTimeoutMs, ...limits, retryBaseDelayMs: 1, maxRetries: 1, saveFullMessages: true },
    routeTable: { aliases: { test: { targets: [{ provider, access_path, model }] } } },
  });
  const auth = gateway.dataPlaneAuth.authenticate.bind(gateway.dataPlaneAuth);
  gateway.dataPlaneAuth.authenticate = async req => ({ ...await auth(req), allow_message_persistence: false });
  const sink = new MemoryClientSink();
  try {
    const outcome = await gateway.runner.run({
      client_format: 'openai.chat', path: '/v1/chat/completions', query: {},
      headers: { 'content-type': 'application/json' },
      raw_body: Buffer.from(JSON.stringify({ model: 'test', stream, messages: [{ role: 'user', content: 'ping' }] })),
    }, sink);
    await gateway.usageEmitter.flush();
    const record = gateway.usageSink!.records[0]!;
    expect(record).not.toHaveProperty('full_message');
    return { outcome, record, body: sink.text(), status: sink.startStatus };
  } finally {
    await gateway.shutdown();
  }
}

describe('Codex 强制 SSE → Chat', () => {
  it.each([false, true])('跨协议工具回填：每轮从主路开始，备用保留工具结果（第二轮也回退=%s）', async again => {
    const resolver = new EnvCredentialResolver([], undefined, {}, {}, { autoRegisterEnv: false });
    for (const [id, format] of [['primary.openai-chat', 'openai.chat'], [access_path, 'openai.responses']] as const) {
      resolver.registerAccessPath({ id, label: id, format, base_url: 'https://example.invalid',
        model_namespaces: [id.split('.')[0]!], requires_credential: false, usage_source: 'provider' });
    }
    const item = { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'fn', arguments: '{}' };
    const transport = new ScriptedTransport([
      { status: 503 },
      { chunks: [wire(start, { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_item.done', output_index: 0, item }, end)] },
      again ? { status: 503 } : { body: JSON.stringify({ id: 'chat-1', model: 'primary-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 6, completion_tokens: 1, total_tokens: 7 } }) },
      { chunks: [wire(start, text, end)] },
    ]);
    const gw = createGateway({ mode: 'test', transport, credentialResolver: resolver,
      staticProviders: ['primary', provider], config: { maxRetries: 0 }, plugins: [{ plugin: {
        manifest: { name: 'exec-test', version: '1.0.0', hooks: ['onToolCall'], order: 10 },
        onToolCall: call => ({ type: 'tool_result', tool_use_id: call.id, content: 'RESULT57' }),
      } }] });
    try {
      gw.routeGraphs.upsert({ id: 'loop-test', label: '工具', enabled: true, entry_node_id: 'entry',
        nodes: [
          { id: 'entry', kind: 'entry', label: '入口', position: { x: 0, y: 0 } },
          { id: 'a', kind: 'provider_target', label: '主路', position: { x: 1, y: 0 },
            target: { provider: 'primary', access_path: 'primary.openai-chat', model: 'primary-model' } },
          { id: 'b', kind: 'provider_target', label: '备用', position: { x: 2, y: 0 },
            target: { provider, access_path, model } },
        ], edges: [
          { id: 'e1', from: 'entry', from_port: 'next', to: 'a', priority: 0 },
          { id: 'e2', from: 'a', from_port: 'fallback', to: 'b', priority: 0 },
        ] });
      const out = await gw.runner.run({ client_format: 'openai.chat', path: '/v1/chat/completions',
        query: {}, headers: { 'content-type': 'application/json' },
        raw_body: Buffer.from(JSON.stringify({ model: 'loop-test', ag_agentic_loop: true,
          messages: [{ role: 'user', content: 'ping' }],
          tools: [{ type: 'function', function: { name: 'fn', parameters: { type: 'object' } } }] })),
      }, new MemoryClientSink());
      expect(out.error).toBeUndefined();
      expect(out.turns).toBe(2);
      const bodies = transport.requests.map(r => JSON.parse(r.body!.toString()));
      expect(bodies[2]).toMatchObject({ model: 'primary-model', messages: expect.arrayContaining([
        expect.objectContaining({ role: 'tool', tool_call_id: 'call_a', content: 'RESULT57' }),
      ]) });
      if (again) expect(bodies[3].input).toContainEqual(expect.objectContaining({
        type: 'function_call_output', call_id: 'call_a', output: 'RESULT57',
      }));
      const check = () => {
        expect(gw.routingTelemetry.snapshotFor(provider).window_5h).toMatchObject({ tokens: again ? 10 : 5, requests: 1 });
        expect(gw.routingTelemetry.snapshotFor('primary').window_5h.tokens).toBe(again ? 0 : 7);
      };
      check();
      await gw.usageEmitter.flush();
      check();
    } finally {
      await gw.shutdown();
    }
  });

  it('incomplete 不把截断的参数组装成可执行工具', async () => {
    const chunks = [wire(start,
      { type: 'response.output_item.added', output_index: 0,
        item: { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'fn' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_a', delta: '{"n":' },
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } })];
    const { status, body } = await run(new ScriptedTransport([{ chunks }]), false);
    expect(status).toBe(502);
    expect(body).not.toContain('tool_calls');
  });

  it('首字节和流空闲时限分别生效', async () => {
    const first = await run({ send: () => new Promise(() => {}) }, false, 1000, { ttfbTimeoutMs: 40 });
    expect(first.outcome.error).toMatchObject({ code: 'upstream_timeout', message: '上游首字节超时' });
    const idle = await run({ async send() {
      return { status: 200, headers: {}, chunks: (async function* () {
        yield Buffer.from(wire(start));
        await new Promise<void>(() => {});
      })() };
    } }, true, 1000, { streamIdleTimeoutMs: 40 });
    expect(idle.outcome.error).toMatchObject({ code: 'upstream_timeout', message: '上游流空闲超时' });
  });

  it('并行工具按 item_id 归位；索引 0 不被元信息覆盖', async () => {
    const calls = [0, 1].map(n => ({ type: 'function_call', id: `fc_${n}`, name: `fn${n}`,
      call_id: `call_${n}`, arguments: n ? '{"n":7}' : '{}' }));
    const chunks = [wire(start,
      ...calls.map((item, output_index) => ({ type: 'response.output_item.added', output_index,
        item: { ...item, arguments: '' } })),
      ...calls.slice().reverse().flatMap(item => [
        { type: 'response.function_call_arguments.delta', item_id: item.id, delta: item.arguments },
        { type: 'response.function_call_arguments.done', item_id: item.id, arguments: item.arguments },
        { type: 'response.output_item.done', item },
      ]), end)];
    const result = await run(new ScriptedTransport([{ chunks }]), false);
    expect(JSON.parse(result.body).choices[0]).toMatchObject({
      finish_reason: 'tool_calls', message: { tool_calls: calls.map(c => ({
        id: c.call_id, function: { name: c.name, arguments: c.arguments },
      })) },
    });
  });

  for (const stream of [false, true]) {
    it(`逐字节切分 CRLF 和 UTF-8（stream=${stream}）`, async () => {
      const bytes = Buffer.from(wire(start, text, end));
      const { body, record } = await run({ async send() {
        return { status: 200, headers: {}, chunks: (async function* () {
          for (const byte of bytes) yield Buffer.from([byte]);
        })() };
      } }, stream);
      expect(body).toContain('正文');
      expect(record.usage.units.tokens?.total_tokens).toBe(5);
    });

    it.each(['eof', 'response.failed', 'error'])(`%s 不伪造成功（stream=${stream}）`, async type => {
      const chunks = [wire(start, text)];
      if (type !== 'eof') chunks.push(wire({ type, response: { error: { message: 'test failure' } } }));
      const { status, body, outcome, record } = await run(new ScriptedTransport([{ chunks }]), stream);
      expect(outcome.error?.code).toBe('upstream_error');
      expect(status).toBe(stream ? 200 : 502);
      expect(outcome.status).toBe(status);
      expect(record).toMatchObject({ status: 'error', finish_reason: 'error', attempts: 1 });
      expect(body).toContain('"error"');
      expect(body).not.toContain('"finish_reason":"stop"');
    });

    it(`响应头后永久阻塞也能超时（stream=${stream}）`, async () => {
      const { outcome, record } = await run({ async send() {
        return { status: 200, headers: {}, chunks: (async function* () {
          yield Buffer.from(wire(start, text));
          await new Promise<void>(() => {});
        })() };
      } }, stream, 100);
      expect(outcome.error?.code).toBe('upstream_timeout');
      expect(record.status).toBe('error');
    }, 3000);
  }

  it.each([true, false])('尊重 Retry-After 并记录实际发送（有等待头=%s）', async withHeader => {
    const transport = new ScriptedTransport([
      { status: 429, headers: withHeader ? { 'retry-after': '30' } : {} },
      { chunks: [wire(start, text, end)] },
    ]);
    const { record, outcome, status } = await run(transport, false);
    expect(status).toBe(withHeader ? 429 : 200);
    expect(transport.requests).toHaveLength(withHeader ? 1 : 2);
    expect(record.attempts).toBe(transport.requests.length);
    expect(outcome.trace.attempts.map(a => a.status)).toEqual(withHeader ? [429] : [429, 200]);
  });
});

it('订阅窗口过期、替换、查询与刷新范围；本地短路不占渠道请求数', async () => {
  let now = 100_000;
  const clock = { now: () => now };
  const telemetry = new DefaultRoutingTelemetryHub({ clock, usageReader: { list: () => [{
    ts: now, provider, attempts: 0, usage: { units: {} }, cost: { cash: { total: 0 } },
  }] } });
  const refreshTelemetry = vi.fn(async () => {});
  const ep = createSubscriptionQuotaEndpoint({ clock, telemetry, refreshTelemetry,
    knownProviders: () => [provider, 'deepseek'] });
  const query = { allowedProviders: [provider], refresh: true };
  expect((await ep.getQuota({ ...query, provider: 'deepseek' })).status).toBe(403);
  expect(refreshTelemetry).not.toHaveBeenCalled();
  expect(JSON.parse((await ep.getQuota(query)).body).providers).toEqual({
    [provider]: expect.objectContaining({ supported: false, quota_status: 'unsupported' }),
  });
  expect(refreshTelemetry).toHaveBeenCalledExactlyOnceWith(provider);
  telemetry.updateSubscriptionQuota(provider, { quota_status: 'ok', h5: { used_percent: 100 } });
  telemetry.updateSubscriptionQuota(provider, { quota_status: 'ok', weekly: { used_percent: 8, reset_at: 101 } });
  const snapshot = telemetry.snapshotFor(provider);
  expect(snapshot.window_5h.requests).toBe(0);
  expect(snapshot.windows?.h5?.used_percent).toBeUndefined();
  expect(snapshot.windows?.weekly?.used_percent).toBe(8);
  now += 500;
  telemetry.updateSubscriptionQuota(provider, { balance_supported: true });
  now += 501;
  expect(telemetry.snapshotFor(provider).windows?.weekly?.used_percent).toBeUndefined();
});
