import { expect, it } from 'vitest';
import { deriveStableConversationUuid as derive, sessionKeyFromHeaders } from '../providers/cache-key.js';
import { createXaiProfile } from '../providers/xai/profile.js';
import { createOpenAICodexProfile } from '../providers/openai-codex/profile.js';
import { createOpenRouterProfile } from '../providers/openrouter/profile.js';
import { InMemoryProviderProfileRegistry } from '../di/ports.js';
import { hasRequestMutationFor, mutateEncodedBodyFor } from '../gateway-core/pipeline/provider-profile.js';

const profiles = new InMemoryProviderProfileRegistry();
profiles.register(createOpenRouterProfile());
profiles.register(createXaiProfile());
profiles.register(createOpenAICodexProfile());
const user = { role: 'user', content: 'first' };
const next = { role: 'assistant', content: 'second' };
const system = { role: 'system', content: 'rules' };

it('normalizes Responses text and keeps the first turn across later messages', () => {
  const base = { model: 'm', instructions: 'rules' };
  const id = derive({ ...base, input: 'first' });
  expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  expect(derive({ ...base, input: [{ role: 'user', content: [{ type: 'input_text', text: 'first' }] }, next] })).toBe(id);
  expect(derive({ ...base, input: 'other' })).not.toBe(id);
  expect(derive({ input: 'first' })).toBeTruthy();
  expect(derive({ input: [system, user] })).not.toBe(derive({ input: [system, next] }));
  for (const empty of [{}, { input: '' }, { input: [] }, { messages: [] }]) expect(derive(empty)).toBeUndefined();
});

it('keeps the complete Chat prefix, ignoring messages after first turn', () => {
  const prefix = [system, { role: 'developer', content: 'more rules' }];
  const id = derive({ messages: [...prefix, user] });
  expect(derive({ messages: [...prefix, { role: 'user', content: [{ type: 'text', text: 'first' }] }, next, system] })).toBe(id);
  expect(derive({ messages: [system, user] })).not.toBe(id);
  expect(derive({ messages: [...prefix, next] })).not.toBe(id);
  expect(derive({ model: 'other', messages: [...prefix, user] })).not.toBe(id);
});

it.each(['xai', 'xai.openai-chat', 'xai-2.openai-chat'])('sets both affinity fields for %s', path => {
  const body = { messages: [user] };
  const headers = {};
  mutateEncodedBodyFor(profiles, path, body, headers);
  expect(body).toHaveProperty('prompt_cache_key', derive(body));
  expect(headers).toEqual({ 'x-grok-conv-id': derive(body) });
  expect(hasRequestMutationFor(profiles, path)).toBe(true);
});

it('honors mixed case explicit headers, body precedence and route affinity', () => {
  const headers = { 'X-GROK-Conv-ID': 'client' };
  const body = { input: 'hello' };
  mutateEncodedBodyFor(profiles, 'xai.openai-responses', body, headers);
  expect(body).toHaveProperty('prompt_cache_key', 'client');
  const explicit = { input: 'hello', prompt_cache_key: 'own' };
  mutateEncodedBodyFor(profiles, 'xai', explicit, headers);
  expect(explicit.prompt_cache_key).toBe('own');
  expect(headers).toEqual({ 'X-GROK-Conv-ID': 'client' });
  const session = { 'Session-Id': 'client' };
  mutateEncodedBodyFor(profiles, 'openai-codex.openai-responses', { input: 'hello' }, session);
  expect(session).toEqual({ 'Session-Id': 'client', conversation_id: 'client' });
  const outbound = {};
  mutateEncodedBodyFor(profiles, 'xai', { input: 'hello' }, outbound, sessionKeyFromHeaders({ 'X-OpenCode-Session': 'sticky' }));
  expect(outbound).toEqual({ 'x-grok-conv-id': 'sticky' });
  const other = { messages: [user] };
  createXaiProfile().mutateEncodedBody?.(other, 'other', {});
  expect(other).not.toHaveProperty('prompt_cache_key');
  const unsafe = {};
  mutateEncodedBodyFor(profiles, 'xai', { input: 'hello', prompt_cache_key: 'a\r\nb' }, unsafe);
  expect(unsafe).toEqual({});
});

it('limits OpenRouter mutation and slow path to Anthropic Chat', () => {
  const chat = 'openrouter-2.openai-chat';
  const responses = 'openrouter.openai-responses';
  const model = 'anthropic/claude';
  const body = { model, messages: [user] };
  mutateEncodedBodyFor(profiles, chat, body);
  expect(body).toHaveProperty('cache_control', { type: 'ephemeral' });
  expect(hasRequestMutationFor(profiles, chat, model, 'openai.chat')).toBe(true);
  expect(hasRequestMutationFor(profiles, chat, 'other', 'openai.chat')).toBe(false);
  expect(hasRequestMutationFor(profiles, responses, model, 'openai.responses')).toBe(false);
  const marker = { cache_control: { type: 'ephemeral', ttl: '1h' } };
  for (const item of [
    { model: 'other', messages: [user] }, { model, input: 'text' },
    { model, messages: [user], ...marker }, { model, messages: [{ ...user, ...marker }] },
    { model, messages: [{ content: [marker] }] }, { model, messages: [user], tools: [marker] },
  ]) {
    const before = structuredClone(item);
    mutateEncodedBodyFor(profiles, chat, item);
    expect(item).toEqual(before);
  }
  const resp = { model, messages: [user] };
  mutateEncodedBodyFor(profiles, responses, resp);
  expect(resp).not.toHaveProperty('cache_control');
});

it('skips unrelated xAI formats and honors a resolved Responses format on custom routes', () => {
  expect(hasRequestMutationFor(profiles, 'xai.custom', 'm', 'openai.embeddings')).toBe(false);
  const input = { input: 'text' };
  mutateEncodedBodyFor(profiles, 'xai.custom', input, {}, 'sticky', 'openai.embeddings');
  expect(input).toEqual({ input: 'text' });
  const body = { model: 'anthropic/claude', messages: [user] };
  mutateEncodedBodyFor(profiles, 'openrouter.custom', body, {}, undefined, 'openai.responses');
  expect(body).not.toHaveProperty('cache_control');
});
