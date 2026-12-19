import { describe, expect, it } from 'vitest';
import type {
  CanonicalRequestEnvelope,
  CanonicalResponseEnvelope,
  CanonicalStreamEvent,
  GatewayServices,
  RequestContext,
  ToolUsePart,
} from '../ir/index.js';
import { asChatPayload, asChatResponsePayload, emptyUsage, textMessage } from '../ir/index.js';
import { DefaultPluginHost } from '../plugins/host.js';
import {
  createBuiltinWebToolsPlugin,
  createCompatFixerPlugin,
  createJsonEnforcerPlugin,
  createLoopBudgetGuardPlugin,
  createPiiSecretGuardPlugin,
  createPromptCacheOptimizerPlugin,
  createToolCallingFixPlugin,
  sanitizeJsonSchema,
  validatePublicHttpUrl,
} from '../plugins/builtin/index.js';
import { SqlitePluginKV } from '../storage/sqlite-plugin-kv.js';

function makeServices(kv?: SqlitePluginKV): GatewayServices {
  const mem = new Map<string, unknown>();
  return {
    log: { debug() {}, info() {}, warn() {}, error() {} },
    metrics: { increment() {}, timing() {}, gauge() {} },
    currentUsage: () => emptyUsage('provider'),
    kv: kv ?? {
      async get(k) {
        return mem.get(k);
      },
      async set(k, v) {
        mem.set(k, v);
      },
      async delete(k) {
        mem.delete(k);
      },
    },
  };
}

function makeCtx(overrides: Partial<RequestContext> = {}): RequestContext {
  const warnings: string[] = [];
  return {
    request_id: 'req_test_001',
    started_at: Date.now(),
    deadline: Date.now() + 30_000,
    client_format: 'openai.chat',
    client_raw_headers: {},
    auth: { key_id: 'vk_test' },
    route: {
      access_path: 'deepseek.openai-chat',
      provider: 'deepseek',
      provider_format: 'openai.chat',
      model: 'deepseek-flash',
      full_model_id: 'deepseek.openai-chat/deepseek-flash',
      attempt_plan: [],
      fast_path_eligible: false,
      session_key: 'sess_abc_123',
    },
    provider_format: 'openai.chat',
    fast_path: false,
    state: {},
    metrics: [],
    disableFastPath() {},
    warn(code, detail) {
      warnings.push(detail ? `${code}:${detail}` : code);
    },
    ...overrides,
  };
}

function makeChatReq(
  payloadOverrides: Partial<NonNullable<ReturnType<typeof asChatPayload>>> = {},
): CanonicalRequestEnvelope {
  return {
    ir_version: '1',
    request_id: 'req_test_001',
    client_format: 'openai.chat',
    kind: 'chat',
    model: 'deepseek-flash',
    resolved_model: 'deepseek-flash',
    payload: {
      messages: [textMessage('user', 'hello')],
      ...payloadOverrides,
    },
    raw: { format: 'openai.chat', body: {} },
  };
}

function makeChatRes(
  parts: NonNullable<ReturnType<typeof asChatResponsePayload>>['message']['parts'],
  usage = {
    units: {
      tokens: {
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
      },
    },
    source: 'provider' as const,
  },
): CanonicalResponseEnvelope {
  return {
    ir_version: '1',
    request_id: 'req_test_001',
    kind: 'chat',
    provider_format: 'openai.chat',
    finish_reason: 'stop',
    usage,
    payload: {
      message: { role: 'assistant', parts },
      model: 'deepseek-flash',
    },
    raw: { format: 'openai.chat', body: {} },
  };
}

describe('Plugin Framework Enhancements', () => {
  it('SqlitePluginKV isolates namespaces and expires TTL keys', async () => {
    const kv = new SqlitePluginKV(':memory:');
    const a = kv.scoped('plugin-a');
    const b = kv.scoped('plugin-b');

    await a.set('k1', { count: 1 });
    await b.set('k1', { count: 2 });
    expect(await a.get('k1')).toEqual({ count: 1 });
    expect(await b.get('k1')).toEqual({ count: 2 });

    await a.set('temp', 'gone', 1);
    await new Promise((r) => setTimeout(r, 15));
    expect(await a.get('temp')).toBeUndefined();
    kv.close();
  });

  it('supports X-AG-Plugins header override (+enable / -disable) and config scope filters', async () => {
    const host = new DefaultPluginHost(makeServices());
    const cachePlugin = createPromptCacheOptimizerPlugin();
    host.register(
      cachePlugin,
      { scope_providers: ['anthropic'], min_system_chars: 10 },
      { enabled: false },
    );

    // 默认禁用 → 不运行
    const ctxDefault = makeCtx();
    expect(host.requestSide(ctxDefault)).toHaveLength(0);

    // X-AG-Plugins: +prompt-cache-optimizer → 单请求强制开启（即使全局 disabled 且不在 scope_providers）
    const ctxEnable = makeCtx({ client_raw_headers: { 'X-AG-Plugins': '+prompt-cache-optimizer' } });
    expect(host.requestSide(ctxEnable).map((p) => p.manifest.name)).toEqual(['prompt-cache-optimizer']);

    // Virtual Key 黑名单优先级高于 header +name
    const ctxBlocked = makeCtx({
      auth: { key_id: 'vk_1', disabled_plugins: ['prompt-cache-optimizer'] },
      client_raw_headers: { 'x-ag-plugins': '+prompt-cache-optimizer' },
    });
    expect(host.requestSide(ctxBlocked)).toHaveLength(0);

    // 全局开启后，受 scope_providers 限制
    host.setEnabled('prompt-cache-optimizer', true);
    expect(host.requestSide(makeCtx())).toHaveLength(0); // provider = deepseek
    expect(
      host.requestSide(
        makeCtx({
          route: { ...makeCtx().route, provider: 'anthropic' },
        }),
      ),
    ).toHaveLength(1);

    // X-AG-Plugins: -prompt-cache-optimizer → 单请求禁用
    expect(
      host.requestSide(
        makeCtx({
          route: { ...makeCtx().route, provider: 'anthropic' },
          client_raw_headers: { 'X-AG-Plugins': '-prompt-cache-optimizer' },
        }),
      ),
    ).toHaveLength(0);
  });
});

describe('prompt-cache-optimizer', () => {
  it('injects breakpoints and seamlessly merges with downstream cache_control without exceeding max_breakpoints', async () => {
    const host = new DefaultPluginHost(makeServices());
    host.register(createPromptCacheOptimizerPlugin(), {
      ttl: '5m',
      max_breakpoints: 3,
      min_system_chars: 10,
      min_messages: 4,
      history_offset: 2,
    });

    // 下游已经在 system 写了 1h 的 cache_control（1 个断点）
    const req = makeChatReq({
      system: [{ text: 'You are a very helpful assistant.', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      tools: [
        {
          type: 'function',
          name: 'get_weather',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      ],
      messages: [
        textMessage('user', 'turn 1'),
        textMessage('assistant', 'reply 1'),
        textMessage('user', 'turn 2'),
        textMessage('assistant', 'reply 2'),
        textMessage('user', 'turn 3'),
      ],
    });

    const out = (await host.runOnRequest(req, makeCtx())) as CanonicalRequestEnvelope;
    const payload = asChatPayload(out)!;

    // 保留下游原来的 1h ttl，不覆盖
    expect(payload.system![0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    // 自动补上 tools 断点（第 2 个）
    expect((payload.tools![0] as { cache_control?: unknown }).cache_control).toEqual({
      type: 'ephemeral',
      ttl: '5m',
    });
    // 自动补上历史前缀断点（messages[3]，第 3 个，未超过 max_breakpoints=3）
    expect(payload.messages[3]!.parts[0]).toMatchObject({
      type: 'text',
      cache_control: { type: 'ephemeral', ttl: '5m' },
    });
    // OpenAI prompt_cache_key 自动填充
    expect(payload.params?.native?.['openai']?.['prompt_cache_key']).toBe('sess_abc_123');
  });
});

describe('compat-fixer', () => {
  it('repairs hoisted system, consecutive roles, empty content, and orphan tool calls', async () => {
    const host = new DefaultPluginHost(makeServices());
    host.register(createCompatFixerPlugin(), {});

    const req = makeChatReq({
      messages: [
        textMessage('system', 'sys instruction'),
        textMessage('user', 'part 1'),
        textMessage('user', 'part 2'),
        {
          role: 'assistant',
          parts: [{ type: 'tool_use', id: 'call_orphan', name: 'fn', input: {} }],
        },
        {
          role: 'tool',
          parts: [{ type: 'tool_result', tool_use_id: 'call_unknown', content: 'dangling' }],
        },
        { role: 'user', parts: [] },
      ],
    });

    const out = (await host.runOnRequest(req, makeCtx())) as CanonicalRequestEnvelope;
    const payload = asChatPayload(out)!;

    expect(payload.system).toEqual([{ text: 'sys instruction' }]);
    expect(payload.messages[0]!.role).toBe('user');
    expect(payload.messages[0]!.parts).toHaveLength(2);
    // 孤儿 tool_use 后面补了合成 tool_result，悬空 call_unknown 被清理
    const toolMsg = payload.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.parts).toEqual([
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'call_orphan', is_error: true }),
    ]);
    // 空 user 消息补了占位文本
    const lastUser = payload.messages[payload.messages.length - 1]!;
    expect(lastUser.parts).toEqual([{ type: 'text', text: ' ' }]);
  });

  it('folds streaming thinking deltas into <think>...</think> in tag mode', async () => {
    const host = new DefaultPluginHost(makeServices());
    host.register(createCompatFixerPlugin(), { thinking_mode: 'tag' });
    const ctx = makeCtx();

    const events: CanonicalStreamEvent[] = [
      { type: 'part.delta', index: 0, delta: { type: 'thinking', thinking: 'step 1' } },
      { type: 'part.delta', index: 0, delta: { type: 'thinking', thinking: ' step 2' } },
      { type: 'part.delta', index: 1, delta: { type: 'text', text: 'final answer' } },
    ];

    const emitted: string[] = [];
    for (const ev of events) {
      const res = await host.runOnStreamChunk(ev, ctx);
      const arr = res === null ? [] : Array.isArray(res) ? res : [res];
      for (const item of arr) {
        if (item.type === 'part.delta' && item.delta.type === 'text') {
          emitted.push(item.delta.text);
        }
      }
    }
    expect(emitted.join('')).toBe('<think>\nstep 1 step 2\n</think>\nfinal answer');
  });
});

describe('tool-calling-fix', () => {
  it('sanitizes complex JSON Schema for Gemini strict mode', () => {
    const dirty = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $defs: {
        Tag: { type: 'string', minLength: 1, pattern: '^[a-z]+$' },
      },
      type: 'object',
      additionalProperties: false,
      properties: {
        tag: { $ref: '#/$defs/Tag', description: 'Tag name' },
        nickname: { anyOf: [{ type: 'string', default: 'anon' }, { type: 'null' }] },
        mode: { const: 'fast' },
        items: { type: 'array' },
      },
      required: ['tag', 'non_existent_field'],
    };

    const clean = sanitizeJsonSchema(dirty, { geminiStrict: true, preserveHints: true }) as Record<
      string,
      unknown
    >;
    expect(clean['$schema']).toBeUndefined();
    expect(clean['$defs']).toBeUndefined();
    expect(clean['additionalProperties']).toBeUndefined();
    expect(clean['required']).toEqual(['tag']);

    const props = clean['properties'] as Record<string, Record<string, unknown>>;
    expect(props['tag']!['type']).toBe('string');
    expect(props['tag']!['pattern']).toBeUndefined();
    expect(String(props['tag']!['description'])).toContain('pattern=');
    expect(props['nickname']).toMatchObject({ type: 'string', nullable: true });
    expect(props['mode']).toMatchObject({ type: 'string', enum: ['fast'] });
    expect(props['items']).toMatchObject({ type: 'array', items: { type: 'string' } });
  });

  it('sanitizes tool names and restores original name + repairs malformed JSON args in onResponse', async () => {
    const host = new DefaultPluginHost(makeServices());
    host.register(createToolCallingFixPlugin(), { target_mode: 'gemini_strict' });
    const ctx = makeCtx();

    const req = makeChatReq({
      tools: [
        {
          type: 'function',
          name: 'mcp:my/tool@v1',
          parameters: { type: 'object', additionalProperties: false, properties: {} },
        },
      ],
    });
    const outReq = (await host.runOnRequest(req, ctx)) as CanonicalRequestEnvelope;
    const sanitizedName = (asChatPayload(outReq)!.tools![0] as { name: string }).name;
    expect(sanitizedName).toBe('mcp_my_tool_v1');

    const res = makeChatRes([
      {
        type: 'tool_use',
        id: 'call_1',
        name: sanitizedName,
        input: {},
        raw_arguments: '```json\n{"city": "Beijing",}\n```',
      },
    ]);
    const outRes = (await host.runOnResponse(res, ctx)) as CanonicalResponseEnvelope;
    const toolPart = asChatResponsePayload(outRes)!.message.parts[0] as ToolUsePart;
    expect(toolPart.name).toBe('mcp:my/tool@v1');
    expect(toolPart.input).toEqual({ city: 'Beijing' });
  });
});

describe('json-enforcer', () => {
  it('strips markdown fences and validates against JSON Schema using ajv', async () => {
    const host = new DefaultPluginHost(makeServices());
    host.register(createJsonEnforcerPlugin(), {});
    const ctx = makeCtx();

    const req = makeChatReq({
      params: {
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'person',
            schema: {
              type: 'object',
              properties: { name: { type: 'string' }, age: { type: 'integer' } },
              required: ['name', 'age'],
            },
          },
        },
      },
    });

    const outReq = (await host.runOnRequest(req, ctx)) as CanonicalRequestEnvelope;
    expect(asChatPayload(outReq)!.system?.some((b) => b.text.includes('Output ONLY raw JSON'))).toBe(
      true,
    );

    const dirtyRes = makeChatRes([
      { type: 'text', text: 'Here is the result:\n```json\n{"name": "Alice", "age": 30,}\n```' },
    ]);
    const outRes = (await host.runOnResponse(dirtyRes, ctx)) as CanonicalResponseEnvelope;
    expect(asChatResponsePayload(outRes)!.message.parts[0]).toEqual({
      type: 'text',
      text: '{"name":"Alice","age":30}',
    });
  });
});

describe('pii-secret-guard', () => {
  it('redacts secrets outbound and transparently restores them across split stream chunks', async () => {
    const host = new DefaultPluginHost(makeServices());
    host.register(createPiiSecretGuardPlugin(), { mode: 'redact_and_restore' });
    const ctx = makeCtx();

    const secretKey = 'sk-proj-TestSecretKey1234567890abcd';
    const email = 'alice@example.com';
    const req = makeChatReq({
      messages: [textMessage('user', `My key is ${secretKey} and email is ${email}`)],
    });

    const outReq = (await host.runOnRequest(req, ctx)) as CanonicalRequestEnvelope;
    const sentText = (asChatPayload(outReq)!.messages[0]!.parts[0] as { text: string }).text;
    expect(sentText).not.toContain(secretKey);
    expect(sentText).not.toContain(email);
    expect(sentText).toContain('<<AG_REDACTED_1>>');
    expect(sentText).toContain('<<AG_REDACTED_2>>');

    // 模拟 SSE 流式把占位符切碎在多个分片里
    const chunks: CanonicalStreamEvent[] = [
      { type: 'part.delta', index: 0, delta: { type: 'text', text: 'Key: <<AG_' } },
      { type: 'part.delta', index: 0, delta: { type: 'text', text: 'REDACTED_1>> & <<AG_REDA' } },
      { type: 'part.delta', index: 0, delta: { type: 'text', text: 'CTED_2>> done' } },
      { type: 'finish', finish_reason: 'stop', usage: emptyUsage('provider') },
    ];
    let reconstructed = '';
    for (const ev of chunks) {
      const out = await host.runOnStreamChunk(ev, ctx);
      const arr = out === null ? [] : Array.isArray(out) ? out : [out];
      for (const item of arr) {
        if (item.type === 'part.delta' && item.delta.type === 'text') {
          reconstructed += item.delta.text;
        }
      }
    }
    expect(reconstructed).toBe(`Key: ${secretKey} & ${email} done`);
  });

  it('blocks request in block mode', async () => {
    const host = new DefaultPluginHost(makeServices());
    host.register(createPiiSecretGuardPlugin(), { mode: 'block' });
    const req = makeChatReq({
      messages: [textMessage('user', 'Contact me at 13812345678')], // privacy-scan: ignore — PII 拦截测试用顺序数字样例
    });
    const out = await host.runOnRequest(req, makeCtx());
    expect(out).toMatchObject({ short_circuit: true, http_status: 400 });
  });
});

describe('loop-budget-guard', () => {
  it('区分不同上下文的 Continue，持续被拒不延长冷却', async () => {
    let now = 0;
    const host = new DefaultPluginHost({ ...makeServices(), clock: { now: () => now } });
    host.register(createLoopBudgetGuardPlugin(), { max_identical_requests: 1, loop_window_sec: 60 });
    const send = (task: string) => host.runOnRequest(makeChatReq({
      messages: [textMessage('user', task), textMessage('user', 'Continue')],
    }), makeCtx());
    expect(await send('one')).not.toHaveProperty('short_circuit');
    expect(await send('two')).not.toHaveProperty('short_circuit');
    now = 59_000;
    expect(await send('one')).toMatchObject({ http_status: 429 });
    now = 60_001;
    expect(await send('one')).not.toHaveProperty('short_circuit');
  });

  it('blocks runaway identical requests and enforces daily token budget via SqlitePluginKV', async () => {
    const kv = new SqlitePluginKV(':memory:');
    const host = new DefaultPluginHost(makeServices(kv));
    host.register(createLoopBudgetGuardPlugin(), {
      max_identical_requests: 2,
      loop_window_sec: 60,
      max_output_tokens_cap: 512,
      daily_token_limit: 200,
    });

    const req = makeChatReq({
      messages: [textMessage('user', 'stuck prompt')],
      params: { max_output_tokens: 4096 },
    });

    // 第 1 次：放行并把 max_output_tokens 封顶到 512
    const r1 = (await host.runOnRequest(req, makeCtx())) as CanonicalRequestEnvelope;
    expect(asChatPayload(r1)!.params?.max_output_tokens).toBe(512);

    // 第 2 次：放行
    const r2 = await host.runOnRequest(req, makeCtx());
    expect('short_circuit' in (r2 as object)).toBe(false);

    // 第 3 次：触发死循环熔断 429
    const r3 = await host.runOnRequest(req, makeCtx());
    expect(r3).toMatchObject({ short_circuit: true, http_status: 429 });

    // 记账 250 tokens → 超过日预算 200，换一条新消息也会被预算拦截
    await host.runOnResponse(
      makeChatRes([{ type: 'text', text: 'ok' }], {
        units: {
          tokens: {
            input_tokens: 150,
            output_tokens: 100,
            total_tokens: 250,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
          },
        },
        source: 'provider',
      }),
      makeCtx(),
    );
    const r4 = await host.runOnRequest(
      makeChatReq({ messages: [textMessage('user', 'brand new prompt')] }),
      makeCtx(),
    );
    expect(r4).toMatchObject({ short_circuit: true, http_status: 429 });
    kv.close();
  });
});

describe('builtin-web-tools', () => {
  it('blocks SSRF internal URLs', () => {
    expect(validatePublicHttpUrl('http://127.0.0.1:8790/admin').ok).toBe(false);
    expect(validatePublicHttpUrl('http://169.254.169.254/latest/meta-data').ok).toBe(false);
    expect(validatePublicHttpUrl('http://192.168.1.1/').ok).toBe(false);
    expect(validatePublicHttpUrl('file:///etc/passwd').ok).toBe(false);
    expect(validatePublicHttpUrl('https://example.com/docs').ok).toBe(true);
  });

  it('injects ag_web_search & ag_read_url and executes them via onToolCall', async () => {
    const plugin = createBuiltinWebToolsPlugin({
      deepseekSearch: async (q) => [
        {
          type: 'search_result',
          source: 'deepseek',
          title: `Result for ${q}`,
          url: 'https://example.com/a',
          snippet: 'Example snippet',
        },
      ],
      fetchImpl: (async () =>
        new Response('<html><head><title>Hi</title></head><body><p>Hello Web</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })) as typeof globalThis.fetch,
    });

    const host = new DefaultPluginHost(makeServices());
    host.register(plugin, { auto_inject: true, fetch_backend: 'direct' });
    const ctx = makeCtx();

    const outReq = (await host.runOnRequest(makeChatReq(), ctx)) as CanonicalRequestEnvelope;
    expect(outReq.gateway?.agentic_loop).toBe(true);
    const toolNames = (asChatPayload(outReq)!.tools ?? []).map((t) => t.name);
    expect(toolNames).toContain('ag_web_search');
    expect(toolNames).toContain('ag_read_url');

    const searchRes = await host.runOnToolCall(
      { type: 'tool_use', id: 'tc_1', name: 'ag_web_search', input: { query: 'AgentGateway' } },
      ctx,
    );
    expect(searchRes.is_error).not.toBe(true);
    expect(String(searchRes.content)).toContain('Result for AgentGateway');

    const urlRes = await host.runOnToolCall(
      { type: 'tool_use', id: 'tc_2', name: 'ag_read_url', input: { url: 'https://example.com' } },
      ctx,
    );
    expect(urlRes.is_error).not.toBe(true);
    expect(String(urlRes.content)).toContain('Hello Web');
  });
});
