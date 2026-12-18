/**
 * providers/xai/profile.ts —— xAI Grok ProviderProfile。
 *
 * 官方 Prompt Caching 文档要求通过 `prompt_cache_key`（请求体）或 `x-grok-conv-id`（HTTP 头）
 * 将同一会话的连续多轮请求粘性路由到同一后端推理实例，避免跨实例随机分发导致缓存失效。
 *
 * `InMemoryProviderProfileRegistry` 已按前缀匹配 `xai-*` / `xai.*`，多实例渠道自动复用本 profile。
 */

import type { ProviderProfile } from '../../di/ports.js';
import { applyCacheAffinity } from '../cache-key.js';

export const XAI_ACCESS_PATHS: readonly string[] = [
  'xai',
  'xai.openai-chat',
  'xai.openai-responses',
];

function matchesXaiAccessPath(accessPath: string): boolean {
  return (
    accessPath === 'xai' ||
    accessPath.startsWith('xai.') ||
    accessPath.startsWith('xai-')
  );
}

export function createXaiProfile(): ProviderProfile {
  return {
    id: 'xai',
    accessPaths: XAI_ACCESS_PATHS,
    needsRequestMutation(_path, _model, format) {
      return format === undefined || format === 'openai.chat' || format === 'openai.responses';
    },
    mutateEncodedBody(
      body: Record<string, unknown>,
      accessPath: string,
      headers?: Record<string, string>,
      sessionKey?: string,
    ): void {
      if (!matchesXaiAccessPath(accessPath)) return;
      if (!Array.isArray(body['messages']) && body['input'] === undefined && body['instructions'] === undefined) return;
      applyCacheAffinity(body, headers, ['x-grok-conv-id'], sessionKey);
    },
  };
}
