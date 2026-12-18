/**
 * providers/cache-key.ts —— 跨 provider 复用的确定性会话缓存键生成器。
 *
 * 为依赖 `prompt_cache_key` / `session_id` / `x-grok-conv-id` 做 KV-cache 副本亲和路由的上游
 * （ChatGPT Codex、xAI Grok 等）从请求体的稳定前缀（模型 + 系统指令 + 首条用户输入）派生
 * UUID v5 会话标识。相同前缀无法区分独立会话，优先采用客户端会话标识。
 */

import { createHash } from 'node:crypto';

/** Only a common, unchanged prefix can identify a conversation without a client ID. */
export function deriveStableConversationUuid(body: Record<string, unknown>): string | undefined {
  const model = typeof body['model'] === 'string' ? body['model'] : '';
  const input = body['input'];
  const items = typeof input === 'string' ? [input] : Array.isArray(input) ? input : body['messages'];
  const system: unknown[] = [];
  if (typeof body['instructions'] === 'string' && body['instructions']) system.push(body['instructions']);
  if (Array.isArray(items)) {
    for (const item of items) {
      if (typeof item === 'string') {
        if (item) return hashToUuid(model, system, ['user', item]);
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const role = item.role;
      const content = normalizeContent(item.content);
      if (role === 'system' || role === 'developer') {
        if (content) system.push([role, content]);
        continue;
      }
      return hashToUuid(model, system, role && content != null ? [role, content] : item);
    }
  }
  return system.length ? hashToUuid(model, system, undefined) : undefined;
}

function normalizeContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  if (!content.every(part => ['text', 'input_text'].includes(part?.type) && typeof part.text === 'string')) {
    return content;
  }
  return content.map(part => part.text).join('');
}

export function sessionKeyFromHeaders(headers: Record<string, string>): string | undefined {
  const keys = Object.keys(headers);
  for (const name of ['x-grok-conv-id', 'session_id', 'session-id', 'x-session-id', 'x-opencode-session', 'conversation_id']) {
    const key = keys.find(k => k.toLowerCase() === name);
    const value = key && headers[key]?.trim();
    if (value && /^[A-Za-z0-9_.:-]{1,64}$/.test(value)) return value;
  }
  return undefined;
}

/** Never copy arbitrary body text into an HTTP header. */
export function applyCacheAffinity(
  body: Record<string, unknown>, headers: Record<string, string> | undefined,
  names: string[], sessionKey?: string,
): void {
  const keys = Object.keys(headers ?? {});
  const existing = names.map(name => keys.find(k => k.toLowerCase().replaceAll('-', '_') === name.replaceAll('-', '_')));
  const explicit = body['prompt_cache_key'];
  const key = (typeof explicit === 'string' && explicit.trim()) ||
    existing.map(k => k && headers?.[k]?.trim()).find(Boolean) || sessionKey || deriveStableConversationUuid(body);
  if (!key) return;
  if (typeof explicit !== 'string' || !explicit.trim()) body['prompt_cache_key'] = key;
  if (!headers || !/^[\x20-\x7e]{1,256}$/.test(key)) return;
  names.forEach((name, i) => {
    const field = existing[i] ?? name;
    if (!headers[field]?.trim()) headers[field] = key;
  });
}

function hashToUuid(model: string, systemPart: unknown, firstTurn: unknown): string {
  // UUID v5 (URL namespace); JSON tuple preserves field boundaries.
  const namespace = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex');
  const bytes = createHash('sha1').update(namespace)
    .update(JSON.stringify(['agentgateway:prompt-cache', model, systemPart, firstTurn])).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
