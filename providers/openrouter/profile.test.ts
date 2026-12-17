import { describe, expect, it } from 'vitest';
import { createOpenRouterProfile } from './profile.js';
import { InMemoryProviderProfileRegistry } from '../../di/ports.js';
import { OpenAIChatCodec } from '../../adaptors/openai-chat/codec.js';
import { GeminiGenerateContentCodec } from '../../adaptors/gemini-generate-content/codec.js';
import { createContext } from '../../gateway-core/pipeline/stages/s0-ingress.js';

function makeCtx(clientFormat: 'openai.chat' | 'gemini.generateContent', accessPath: string) {
  const ctx = createContext(
    {
      client_format: clientFormat,
      raw_headers: {},
      raw_body: Buffer.from('{}'),
      path: clientFormat === 'gemini.generateContent' ? '/v1beta/models/google/gemini-4-hydrogen:generateContent' : '/v1/chat/completions',
      method: 'POST',
    },
    {
      clock: { now: () => 1_763_000_000_000 },
      idGen: { requestId: () => 'req_or_search_test', traceId: () => 'trace_or_search_test' },
    },
    { auth: { key_id: 'vk_test' } },
  );
  ctx.route = {
    access_path: accessPath,
    provider: accessPath.split('.')[0]!,
    provider_format: 'openai.chat',
    model: 'google/gemini-4-hydrogen',
    fast_path_eligible: false,
    attempt_plan: [],
  };
  ctx.provider_format = 'openai.chat';
  return ctx;
}

describe('OpenRouter ProviderProfile — builtin web_search 映射', () => {
  it('按前缀匹配 openrouter-3.openai-chat 并映射 web_search ↔ openrouter:web_search', () => {
    const registry = new InMemoryProviderProfileRegistry();
    registry.register(createOpenRouterProfile());

    const profile = registry.forAccessPath('openrouter-3.openai-chat');
    expect(profile?.id).toBe('openrouter');
    expect(profile?.builtinToolWire?.('web_search', 'openai.chat')).toEqual({
      type: 'openrouter:web_search',
    });
    expect(profile?.builtinToolCanonicalName?.('openrouter:web_search')).toBe('web_search');
    expect(profile?.builtinToolWire?.('code_interpreter', 'openai.chat')).toBeUndefined();
  });

  it('Gemini googleSearch → canonical web_search → OpenRouter openrouter:web_search', () => {
    const clock = { now: () => 1_763_000_000_000 };
    const registry = new InMemoryProviderProfileRegistry();
    registry.register(createOpenRouterProfile());
    const geminiCodec = new GeminiGenerateContentCodec({ clock, providerProfiles: registry });
    const openaiCodec = new OpenAIChatCodec({ clock, providerProfiles: registry });

    const ctx = makeCtx('gemini.generateContent', 'openrouter-3.openai-chat');
    const canonical = geminiCodec.decode(
      {
        contents: [{ role: 'user', parts: [{ text: 'latest nodejs version' }] }],
        tools: [{ googleSearch: {} }],
      },
      ctx,
    );
    const encoded = openaiCodec.encode(canonical, ctx);
    const body = encoded.body as { tools?: unknown[] };
    expect(body.tools).toEqual([{ type: 'openrouter:web_search' }]);
    expect(encoded.warnings).not.toContain('builtin_tool_unsupported');
  });

  it('OpenAI Chat web_search_options → canonical web_search → OpenRouter openrouter:web_search', () => {
    const clock = { now: () => 1_763_000_000_000 };
    const registry = new InMemoryProviderProfileRegistry();
    registry.register(createOpenRouterProfile());
    const openaiCodec = new OpenAIChatCodec({ clock, providerProfiles: registry });

    const ctx = makeCtx('openai.chat', 'openrouter-3.openai-chat');
    const canonical = openaiCodec.decode(
      {
        model: 'google/gemini-4-hydrogen',
        messages: [{ role: 'user', content: 'latest nodejs version' }],
        web_search_options: { search_context_size: 'medium' },
      },
      ctx,
    );
    const encoded = openaiCodec.encode(canonical, ctx);
    const body = encoded.body as { tools?: unknown[]; web_search_options?: unknown };
    expect(body.tools).toEqual([{ type: 'openrouter:web_search' }]);
    expect(body.web_search_options).toBeUndefined();
    expect(encoded.warnings).not.toContain('builtin_tool_unsupported');
  });

  it('OpenAI Chat web_search_options 在无 profile 的标准 OpenAI 目标上原样回写', () => {
    const clock = { now: () => 1_763_000_000_000 };
    const openaiCodec = new OpenAIChatCodec({ clock });
    const ctx = makeCtx('openai.chat', 'openai.openai-chat');
    const canonical = openaiCodec.decode(
      {
        model: 'gpt-4o-search-preview',
        messages: [{ role: 'user', content: 'latest nodejs version' }],
        web_search_options: { search_context_size: 'low' },
      },
      ctx,
    );
    const encoded = openaiCodec.encode(canonical, ctx);
    const body = encoded.body as { tools?: unknown[]; web_search_options?: unknown };
    expect(body.web_search_options).toEqual({ search_context_size: 'low' });
    expect(body.tools).toBeUndefined();
  });
});
