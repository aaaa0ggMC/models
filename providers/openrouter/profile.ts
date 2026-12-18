/**
 * providers/openrouter/profile.ts —— OpenRouter ProviderProfile。
 *
 * 将 canonical `web_search` 内置工具映射到 OpenRouter 的 server tool 形态
 * `{ type: 'openrouter:web_search' }`（支持 Gemini / OpenAI / Anthropic 等所有
 * OpenRouter 上游模型，无需 `:online` 后缀或已弃用的 `plugins` 字段）。
 *
 * `InMemoryProviderProfileRegistry` 已按前缀匹配 `openrouter-*`（如
 * `openrouter-3.openai-chat`），多渠道实例自动复用本 profile。
 */

import type { BuiltinTool } from '../../ir/index.js';
import type { ProviderProfile } from '../../di/ports.js';

export const OPENROUTER_ACCESS_PATHS: readonly string[] = [
  'openrouter',
  'openrouter.openai-chat',
  'openrouter.openai-responses',
];

const VENDOR_TOOL_TYPE_BY_CANONICAL_NAME: Partial<Record<BuiltinTool['name'], string>> = {
  web_search: 'openrouter:web_search',
};

const CANONICAL_NAME_BY_VENDOR_TOOL_TYPE: Record<string, BuiltinTool['name']> = {
  'openrouter:web_search': 'web_search',
};

export function createOpenRouterProfile(): ProviderProfile {
  return {
    id: 'openrouter',
    accessPaths: OPENROUTER_ACCESS_PATHS,
    builtinToolWire(canonicalName: BuiltinTool['name'], format: string) {
      const vendorType = VENDOR_TOOL_TYPE_BY_CANONICAL_NAME[canonicalName];
      if (vendorType === undefined) return undefined;
      if (format === 'openai.chat' || format === 'openai.responses') {
        return { type: vendorType };
      }
      return undefined;
    },
    builtinToolCanonicalName(vendorType: string): BuiltinTool['name'] | undefined {
      return CANONICAL_NAME_BY_VENDOR_TOOL_TYPE[vendorType];
    },
    // 跨格式（Gemini googleSearch / OpenAI web_search_options / Anthropic web_search_20250305）
    // 携带的配置字段与 openrouter:web_search 顶层 schema 不兼容，避免透传引发 400。
    builtinToolAcceptsConfig(): boolean {
      return false;
    },
    needsRequestMutation(_path, model, format) {
      return (format === undefined || format === 'openai.chat') &&
        (model === undefined || model.toLowerCase().startsWith('anthropic/'));
    },
    mutateEncodedBody(body: Record<string, unknown>, accessPath: string): void {
      if (
        accessPath !== 'openrouter' &&
        !accessPath.startsWith('openrouter.') &&
        !accessPath.startsWith('openrouter-')
      ) {
        return;
      }
      // OpenRouter 官方支持顶层 cache_control: { type: 'ephemeral' }，自动为 Anthropic 模型
      // 在最后一个可缓存块注入断点（尤其解决 openai.responses -> openai.chat 跨格式丢失断点的问题）。
      const model = typeof body['model'] === 'string' ? body['model'].toLowerCase() : '';
      if (!model.startsWith('anthropic/')) return;
      if (!Array.isArray(body['messages']) || body['input'] !== undefined || /responses$/i.test(accessPath)) return;
      if (hasInlineCacheControl(body['tools'])) return;
      if (body['cache_control'] !== undefined) return;
      if (hasInlineCacheControl(body['messages'])) return;
      body['cache_control'] = { type: 'ephemeral' };
    },
  };
}

function hasInlineCacheControl(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) continue;
    const rec = msg as Record<string, unknown>;
    if (rec['cache_control'] !== undefined) return true;
    if (Array.isArray(rec['content'])) {
      for (const part of rec['content']) {
        if (
          typeof part === 'object' &&
          part !== null &&
          !Array.isArray(part) &&
          (part as Record<string, unknown>)['cache_control'] !== undefined
        ) {
          return true;
        }
      }
    }
  }
  return false;
}
