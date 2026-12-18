/**
 * providers/openai-codex/profile.ts —— ChatGPT 订阅（Codex OAuth）ProviderProfile。
 *
 * `base_url` 为 `https://chatgpt.com/backend-api`，Responses 端点固定在 `/codex/responses`
 * （不同于标准 OpenAI 的 `/v1/responses`）。
 */

import type { ProviderProfile, ProviderRoutingOptionSpec } from '../../di/ports.js';
import { applyCacheAffinity } from '../cache-key.js';

export const OPENAI_CODEX_ACCESS_PATH = 'openai-codex.openai-responses';
export const OPENAI_CODEX_ENDPOINT_PATH = '/codex/responses';

export const OPENAI_CODEX_ROUTING_OPTIONS: readonly ProviderRoutingOptionSpec[] = [
  {
    key: 'max_5h_requests',
    label: '5小时请求上限',
    unit: '次/5h',
    type: 'number',
    default_value: 80,
    telemetry_field: 'window_5h_requests',
    operator: 'lte',
  },
  {
    key: 'max_5h_tokens',
    label: '5小时Token上限',
    unit: 'Tokens/5h',
    type: 'number',
    telemetry_field: 'window_5h_tokens',
    operator: 'lte',
  },
  {
    key: 'min_upstream_remaining_requests',
    label: '上游剩余请求下限',
    unit: '次',
    type: 'number',
    telemetry_field: 'upstream_remaining_requests',
    operator: 'gte',
  },
];

function matchesCodexAccessPath(accessPath: string): boolean {
  return (
    accessPath === OPENAI_CODEX_ACCESS_PATH ||
    accessPath.startsWith('openai-codex-') ||
    accessPath.startsWith('openai-codex.')
  );
}

export function createOpenAICodexProfile(): ProviderProfile {
  return {
    id: 'openai-codex',
    accessPaths: [OPENAI_CODEX_ACCESS_PATH],
    endpointPath(accessPath: string): string | undefined {
      if (matchesCodexAccessPath(accessPath)) {
        return OPENAI_CODEX_ENDPOINT_PATH;
      }
      return undefined;
    },
    requiresUpstreamStream(accessPath: string): boolean {
      return matchesCodexAccessPath(accessPath);
    },
    mutateEncodedBody(
      body: Record<string, unknown>,
      accessPath: string,
      headers?: Record<string, string>,
      sessionKey?: string,
    ): void {
      if (!matchesCodexAccessPath(accessPath)) return;
      // ChatGPT Codex /backend-api/codex/responses 强制要求 store: false、stream: true、
      // input 为数组且不允许 input[] 内出现 role: "system"（必须合并到顶层 instructions），
      // 且拒绝 temperature / top_p / stream_options（否则返回 400）。
      applyCacheAffinity(body, headers, ['session_id', 'conversation_id'], sessionKey);
      body['store'] = false;
      body['stream'] = true;
      if (typeof body['input'] === 'string') {
        body['input'] = [
          { role: 'user', content: [{ type: 'input_text', text: body['input'] }] },
        ];
      }
      if (Array.isArray(body['input'])) {
        const extractedSystem: string[] = [];
        const filtered: unknown[] = [];
        for (const entry of body['input']) {
          if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
            const rec = entry as Record<string, unknown>;
            if (rec['role'] === 'system') {
              const content = rec['content'];
              if (typeof content === 'string' && content !== '') {
                extractedSystem.push(content);
              } else if (Array.isArray(content)) {
                const text = content
                  .map((p) =>
                    typeof p === 'object' && p !== null && typeof (p as Record<string, unknown>)['text'] === 'string'
                      ? ((p as Record<string, unknown>)['text'] as string)
                      : '',
                  )
                  .join('');
                if (text !== '') extractedSystem.push(text);
              }
              continue;
            }
            if (rec['type'] === 'reasoning' && !Array.isArray(rec['summary'])) {
              rec['summary'] = [];
            }
          }
          filtered.push(entry);
        }
        body['input'] = filtered;
        if (extractedSystem.length > 0) {
          const existing =
            typeof body['instructions'] === 'string' && body['instructions'] !== ''
              ? [body['instructions']]
              : [];
          body['instructions'] = [...existing, ...extractedSystem].join('\n\n');
        }
      }
      delete body['temperature'];
      delete body['top_p'];
      delete body['stream_options'];
    },
    routingNodeOptions(): readonly ProviderRoutingOptionSpec[] {
      return OPENAI_CODEX_ROUTING_OPTIONS;
    },
  };
}
