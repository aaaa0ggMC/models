import { describe, expect, it, vi } from 'vitest';
import {
  exchangeOpenRouterPkce,
  parseOAuthSecret,
  pollDeviceCodeOAuth,
  serializeOAuthSecret,
  startDeviceCodeOAuth,
  startOpenRouterPkce,
} from '../credentials/oauth.js';
import { EnvCredentialResolver } from '../credentials/resolver.js';
import type { RequestContext } from '../ir/index.js';

function fakeCtx(): RequestContext {
  return {
    request_id: 'req-oauth-test',
    trace_id: 'trace-oauth-test',
    client_raw_headers: {},
  } as unknown as RequestContext;
}

describe('OAuth 凭据与解析器', () => {
  it.each(['env', 'vault'] as const)('OAuth %s 并发刷新一次，轮换后读取新值', async location => {
    const initial = serializeOAuthSecret({ kind: 'oauth', provider: 'openai-codex',
      access_token: 'fake-expired', refresh_token: 'fake-refresh', expires_at: 0 });
    const env = { TEST: initial };
    const resolver = new EnvCredentialResolver([], undefined, env, {}, { autoRegisterEnv: false });
    const path = 'openai-codex.openai-responses';
    resolver.registerCredential({ id: 'test', name: 'test', access_path: path, model_namespace: 'test',
      type: 'oauth_device_code', health: { status: 'unknown', last_checked: 0 }, enabled: true, priority: 1,
      storage: location === 'env' ? { location, ref: 'TEST', encrypted: false } : { location, ref: 'test', encrypted: true },
    }, location === 'vault' ? initial : undefined);
    const persist = vi.fn(async () => {}).mockRejectedValueOnce(new Error('transient'));
    resolver.setOnSecretRefreshed(persist);
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const refresh = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json({ access_token: 'fake-current', refresh_token: 'fake-next', expires_in: 3600 });
    });
    try {
      const read = async () => (await resolver.headersFor(path, fakeCtx())).headers['authorization'];
      expect(await Promise.all([read(), read()])).toEqual(['Bearer fake-current', 'Bearer fake-current']);
      expect(await read()).toBe('Bearer fake-current');
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledTimes(location === 'vault' ? 2 : 0);
      if (location === 'env') {
        env.TEST = 'fake-new-config';
        expect(await read()).toBe('Bearer fake-new-config');
      }
    } finally {
      warn.mockRestore();
      refresh.mockRestore();
    }
  });

  it('OpenAI Codex Device Code 流程：启动、轮询、换取 token 并解析 chatgpt_account_id', async () => {
    const fakeJwtPayload = Buffer.from(
      JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_test_123' } }),
    ).toString('base64url');
    const fakeAccessJwt = `hdr.${fakeJwtPayload}.sig`;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/accounts/deviceauth/usercode')) {
        return new Response(
          JSON.stringify({ device_auth_id: 'dev_1', user_code: 'ABCD-1234', interval: '5' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/accounts/deviceauth/token')) {
        return new Response(
          JSON.stringify({ authorization_code: 'auth_code_1', code_verifier: 'verifier_1' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/oauth/token')) {
        return new Response(
          JSON.stringify({
            access_token: fakeAccessJwt,
            refresh_token: 'rt_1',
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const started = await startDeviceCodeOAuth('openai-codex', mockFetch);
    expect(started.user_code).toBe('ABCD-1234');
    expect(started.verification_uri).toBe('https://auth.openai.com/codex/device');

    const polled = await pollDeviceCodeOAuth(started.session_id, mockFetch);
    expect(polled.status).toBe('complete');
    if (polled.status === 'complete') {
      expect(polled.credential.account_id).toBe('acct_test_123');
      expect(polled.credential.access_token).toBe(fakeAccessJwt);
      const serialized = serializeOAuthSecret(polled.credential);
      expect(parseOAuthSecret(serialized)?.provider).toBe('openai-codex');
    }
  });

  it('xAI SuperGrok Device Code 流程：pending -> complete', async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/oauth2/device/code')) {
        return new Response(
          JSON.stringify({
            device_code: 'xdev_1',
            user_code: 'XAI-9999',
            verification_uri: 'https://accounts.x.ai/device',
            verification_uri_complete: 'https://accounts.x.ai/device?user_code=XAI-9999',
            interval: 3,
            expires_in: 600,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/oauth2/token')) {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400 });
        }
        return new Response(
          JSON.stringify({ access_token: 'xai_at_1', refresh_token: 'xai_rt_1', expires_in: 3600 }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const started = await startDeviceCodeOAuth('xai', mockFetch);
    expect(started.verification_uri_complete).toBe(
      'https://accounts.x.ai/device?user_code=XAI-9999',
    );
    const first = await pollDeviceCodeOAuth(started.session_id, mockFetch);
    expect(first.status).toBe('pending');
    const second = await pollDeviceCodeOAuth(started.session_id, mockFetch);
    expect(second.status).toBe('complete');
  });

  it('OpenRouter PKCE：生成授权链接并换取永久 API Key', async () => {
    const started = startOpenRouterPkce('http://localhost:8790/admin/');
    expect(started.auth_url).toContain('https://openrouter.ai/auth');
    expect(started.auth_url).toContain('code_challenge_method=S256');

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ key: 'sk-or-v1-fake-test-key' }), { status: 200 });
    const apiKey = await exchangeOpenRouterPkce(
      started.session_id,
      'http://localhost:8790/admin/?code=or_code_123',
      mockFetch,
    );
    expect(apiKey).toBe('sk-or-v1-fake-test-key');
  });

  it('EnvCredentialResolver 对 Codex OAuth 注入 chatgpt-account-id 与 subscription 计费模式', async () => {
    const resolver = new EnvCredentialResolver([], undefined, {}, {}, { autoRegisterEnv: false });
    resolver.registerAccessPath({
      id: 'openai-codex.openai-responses',
      label: 'Codex',
      format: 'openai.responses',
      base_url: 'https://chatgpt.com/backend-api',
      usage_source: 'provider',
      model_namespaces: ['openai-codex'],
      requires_credential: true,
    });
    const secret = serializeOAuthSecret({
      kind: 'oauth',
      provider: 'openai-codex',
      access_token: 'tok_abc', // privacy-scan: ignore —— 测试占位 token
      refresh_token: 'rt_abc',
      expires_at: Date.now() + 3600_000,
      account_id: 'acct_xyz',
    });
    resolver.registerCredential(
      {
        id: 'cred-codex-1',
        name: 'codex-1',
        access_path: 'openai-codex.openai-responses',
        model_namespace: 'openai-codex',
        health: { status: 'ok', last_checked: 0 },
        type: 'oauth_device_code',
        storage: { location: 'vault', ref: 'cred:cred-codex-1', encrypted: true },
        enabled: true,
        priority: 0,
      },
      secret,
    );

    expect(resolver.billingModeFor('openai-codex.openai-responses')).toBe('subscription');
    const resolved = await resolver.headersFor('openai-codex.openai-responses', fakeCtx());
    expect(resolved.headers['authorization']).toBe('Bearer tok_abc');
    expect(resolved.headers['chatgpt-account-id']).toBe('acct_xyz');
    expect(resolved.headers['OpenAI-Beta']).toBe('responses=experimental');
  });

  it('Codex 模型清单解析支持 slug / display_name / context_window / supported_reasoning_levels', async () => {
    const { decodeUpstreamModelsResponse } = await import('../admin/provider-models.js');
    const decoded = decodeUpstreamModelsResponse({
      models: [
        {
          slug: 'gpt-6.3-astra',
          display_name: 'GPT-6.3-Astra',
          context_window: 272000,
          input_modalities: ['text', 'image'],
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [
            { effort: 'low', description: 'fast' },
            { effort: 'medium', description: 'balanced' },
            { effort: 'high', description: 'deep' },
          ],
          supported_in_api: true,
        },
        {
          slug: 'hidden-web-only',
          display_name: 'Web Only',
          supported_in_api: false,
        },
      ],
    });
    expect(decoded.looksLikeList).toBe(true);
    expect(decoded.data).toHaveLength(1);
    expect(decoded.data[0]).toMatchObject({
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3-Astra',
      context_window: 272000,
      input_modalities: ['text', 'image'],
      reasoning: true,
      effort: { levels: ['low', 'medium', 'high'], default: 'medium' },
    });
  });

  it('openai-codex profile 强制 store:false、stream:true 并移除不支持的采样参数', async () => {
    const { createOpenAICodexProfile } = await import('../providers/openai-codex/profile.js');
    const profile = createOpenAICodexProfile();
    expect(profile.requiresUpstreamStream?.('openai-codex.openai-responses')).toBe(true);
    expect(profile.requiresUpstreamStream?.('openai.openai-responses')).toBe(false);

    const body: Record<string, unknown> = {
      model: 'gpt-6-luna',
      input: 'hello',
      stream: false,
      temperature: 0.7,
      top_p: 0.9,
      stream_options: { include_usage: true },
    };
    profile.mutateEncodedBody?.(body, 'openai-codex.openai-responses');
    expect(body['store']).toBe(false);
    expect(body['stream']).toBe(true);
    expect(body['input']).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    ]);
    expect(body['temperature']).toBeUndefined();
    expect(body['top_p']).toBeUndefined();
    expect(body['stream_options']).toBeUndefined();
    expect(typeof body['prompt_cache_key']).toBe('string');

    // 同会话多轮（追加历史消息）应产生完全一致的 prompt_cache_key，不同会话不同，显式传入不覆盖
    const turn2: Record<string, unknown> = {
      model: 'gpt-6-luna',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'next turn' }] },
      ],
    };
    profile.mutateEncodedBody?.(turn2, 'openai-codex.openai-responses');
    expect(turn2['prompt_cache_key']).toBe(body['prompt_cache_key']);

    const otherSession: Record<string, unknown> = {
      model: 'gpt-6-luna',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'another session' }] }],
    };
    profile.mutateEncodedBody?.(otherSession, 'openai-codex.openai-responses');
    expect(otherSession['prompt_cache_key']).not.toBe(body['prompt_cache_key']);

    const explicit: Record<string, unknown> = {
      model: 'gpt-6-luna',
      input: 'hello',
      prompt_cache_key: 'client-session-123',
    };
    profile.mutateEncodedBody?.(explicit, 'openai-codex.openai-responses');
    expect(explicit['prompt_cache_key']).toBe('client-session-123');
  });

  it('aggregateStreamEventsToResponse 将上游流式事件聚合成非流式 CanonicalResponseEnvelope', async () => {
    const { aggregateStreamEventsToResponse } = await import(
      '../gateway-core/pipeline/stages/s6-provider-decode.js'
    );
    const { emptyUsage, zeroTokenUsage } = await import('../ir/index.js');
    const usage = { ...emptyUsage('provider'), units: { tokens: {
      ...zeroTokenUsage(), input_tokens: 10, output_tokens: 5, total_tokens: 15,
    } } };
    const env = aggregateStreamEventsToResponse(
      [
        { type: 'start', message: { model: 'gpt-6-luna', role: 'assistant' } },
        { type: 'part.delta', index: 0, delta: { type: 'text', text: 'CODEX' } },
        { type: 'part.delta', index: 0, delta: { type: 'text', text: '_OK' } },
        { type: 'usage', usage },
        { type: 'finish', finish_reason: 'stop', usage },
      ],
      'req_test_1',
      'openai.responses',
      'gpt-6-luna',
    );
    expect(env.kind).toBe('chat');
    expect(env.finish_reason).toBe('stop');
    expect(env.usage.units.tokens).toEqual(usage.units.tokens);
    const chatPayload = env.payload as { model?: string; message: { parts: unknown[] } };
    expect(chatPayload.model).toBe('gpt-6-luna');
    expect(chatPayload.message.parts).toEqual([{ type: 'text', text: 'CODEX_OK' }]);
  });

  it('GET /v1/subscription/quota 计算短期/周额度耗尽状态与冷却刷新', async () => {
    const { createSubscriptionQuotaEndpoint } = await import(
      '../http/subscription-quota-endpoint.js'
    );
    const { DefaultRoutingTelemetryHub } = await import('../gateway-core/routing-telemetry.js');
    let nowMs = 1_797_500_000_000;
    const clock = { now: () => nowMs };
    const telemetry = new DefaultRoutingTelemetryHub({ clock });
    let refreshCalls = 0;
    const ep = createSubscriptionQuotaEndpoint({
      telemetry,
      clock,
      refreshCooldownMs: 15_000,
      refreshTelemetry: async () => {
        refreshCalls += 1;
        telemetry.updateSubscriptionQuota('openai-codex', {
          balance_supported: true,
          quota_status: 'ok',
          plan_type: 'plus',
          h5: { used_percent: 100, reset_after_seconds: 600, reset_at: Math.floor(nowMs / 1000) + 600 },
          weekly: { used_percent: 20, reset_after_seconds: 86400, reset_at: Math.floor(nowMs / 1000) + 86400 },
          fetched_at: nowMs,
        });
      },
    });

    const r1 = await ep.getQuota({ model: 'models/openai-codex/gpt-6-luna', refresh: true });
    expect(r1.status).toBe(200);
    const b1 = JSON.parse(r1.body) as Record<string, unknown>;
    expect(b1['provider']).toBe('openai-codex');
    expect(b1['supported']).toBe(true);
    expect(b1['available']).toBe(false);
    expect(b1['short_window_exhausted']).toBe(true);
    expect(b1['weekly_exhausted']).toBe(false);
    expect(b1['limiting_window']).toBe('h5');
    expect(b1['reset_after_seconds']).toBe(600);
    expect(refreshCalls).toBe(1);

    // 冷却窗口内再次 refresh=true 不重复打上游
    nowMs += 5_000;
    await ep.getQuota({ model: 'openai-codex/gpt-6-luna', refresh: true });
    expect(refreshCalls).toBe(1);

    // 周额度耗尽时标记 weekly_exhausted = true
    telemetry.updateSubscriptionQuota('openai-codex', {
      balance_supported: true,
      quota_status: 'ok',
      plan_type: 'plus',
      h5: { used_percent: 100, reset_after_seconds: 600 },
      weekly: { used_percent: 100, reset_after_seconds: 259200 },
      fetched_at: nowMs,
    });
    const r2 = await ep.getQuota({ provider: 'openai-codex' });
    const b2 = JSON.parse(r2.body) as Record<string, unknown>;
    expect(b2['weekly_exhausted']).toBe(true);
    expect(b2['available']).toBe(false);
  });

  it('虚拟 key IP 白名单校验（精确 IP / IPv4-mapped IPv6 / CIDR）', async () => {
    const { isIpAllowed } = await import('../auth/data-plane.js');
    expect(isIpAllowed('127.0.0.1', ['127.0.0.1'])).toBe(true);
    expect(isIpAllowed('::ffff:127.0.0.1', ['127.0.0.1'])).toBe(true);
    expect(isIpAllowed('::1', ['127.0.0.1', '::1'])).toBe(true);
    // RFC 5737 TEST-NET addresses only.
    expect(isIpAllowed('192.0.2.68', ['192.0.2.0/24'])).toBe(true);
    expect(isIpAllowed('198.51.100.5', ['192.0.2.0/24', '127.0.0.1'])).toBe(false);
    expect(isIpAllowed(undefined, ['127.0.0.1'])).toBe(false);
  });
});
