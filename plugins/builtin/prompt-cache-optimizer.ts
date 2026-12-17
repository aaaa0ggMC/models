/**
 * plugins/builtin/prompt-cache-optimizer.ts —— Prompt Cache 自动断点注入与无缝合并。
 *
 * 职责：
 *   1. 在 canonical 层自动为长 system、tools 定义、历史对话前缀打上 `cache_control` 断点，
 *      由下游各 provider adaptor 翻成对应厂商方言（Anthropic ephemeral / Gemini / OpenAI）。
 *   2. **无缝合并下游已有断点**：先统计客户端已自带的 `cache_control` 数量与位置，
 *      绝不覆盖或破坏下游自带的 ttl / cache_name；仅在未超过 `max_breakpoints`（默认 4，
 *      对齐 Anthropic 硬上限）且目标槽位尚未标记时补充注入。
 *   3. 可选为 OpenAI 系上游自动填充 `params.native.openai.prompt_cache_key`（利用 session_key）。
 */

import type {
  CacheControl,
  CanonicalMessage,
  CanonicalRequestEnvelope,
  CanonicalTool,
  FunctionTool,
  Part,
  Plugin,
  RequestContext,
  SystemBlock,
} from '../../ir/index.js';
import { asChatPayload } from '../../ir/index.js';
import { COMMON_SCOPE_SCHEMA_PROPERTIES, readBool, readNum, readStr } from './shared.js';

export interface PromptCacheOptimizerConfig {
  ttl: '5m' | '1h';
  max_breakpoints: number;
  cache_system: boolean;
  min_system_chars: number;
  cache_tools: boolean;
  min_tools: number;
  cache_history: boolean;
  min_messages: number;
  history_offset: number;
  set_openai_cache_key: boolean;
}

const DEFAULT_CONFIG: PromptCacheOptimizerConfig = {
  ttl: '5m',
  max_breakpoints: 4,
  cache_system: true,
  min_system_chars: 1024,
  cache_tools: true,
  min_tools: 1,
  cache_history: true,
  min_messages: 4,
  history_offset: 2,
  set_openai_cache_key: true,
};

function parseConfig(raw: Record<string, unknown>): PromptCacheOptimizerConfig {
  const ttlRaw = readStr(raw, 'ttl', DEFAULT_CONFIG.ttl);
  return {
    ttl: ttlRaw === '1h' ? '1h' : '5m',
    max_breakpoints: Math.floor(readNum(raw, 'max_breakpoints', DEFAULT_CONFIG.max_breakpoints, 1, 8)),
    cache_system: readBool(raw, 'cache_system', DEFAULT_CONFIG.cache_system),
    min_system_chars: Math.floor(
      readNum(raw, 'min_system_chars', DEFAULT_CONFIG.min_system_chars, 0, 1_000_000),
    ),
    cache_tools: readBool(raw, 'cache_tools', DEFAULT_CONFIG.cache_tools),
    min_tools: Math.floor(readNum(raw, 'min_tools', DEFAULT_CONFIG.min_tools, 1, 200)),
    cache_history: readBool(raw, 'cache_history', DEFAULT_CONFIG.cache_history),
    min_messages: Math.floor(readNum(raw, 'min_messages', DEFAULT_CONFIG.min_messages, 2, 1000)),
    history_offset: Math.floor(readNum(raw, 'history_offset', DEFAULT_CONFIG.history_offset, 1, 20)),
    set_openai_cache_key: readBool(raw, 'set_openai_cache_key', DEFAULT_CONFIG.set_openai_cache_key),
  };
}

function countExistingBreakpoints(
  system: SystemBlock[] | undefined,
  tools: CanonicalTool[] | undefined,
  messages: CanonicalMessage[],
): { total: number; hasSystem: boolean; hasTools: boolean; messageIndices: Set<number> } {
  let total = 0;
  let hasSystem = false;
  let hasTools = false;
  const messageIndices = new Set<number>();

  if (system !== undefined) {
    for (const blk of system) {
      if (blk.cache_control !== undefined) {
        total += 1;
        hasSystem = true;
      }
    }
  }
  if (tools !== undefined) {
    for (const t of tools) {
      if (t.type === 'function' && t.cache_control !== undefined) {
        total += 1;
        hasTools = true;
      }
    }
  }
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    for (const p of msg.parts) {
      if (p.type === 'text' && p.cache_control !== undefined) {
        total += 1;
        messageIndices.add(i);
      }
    }
  }
  return { total, hasSystem, hasTools, messageIndices };
}

function lastTextPartIndex(parts: Part[]): number {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i];
    if (p?.type === 'text' && p.text.length > 0) return i;
  }
  return -1;
}

export function createPromptCacheOptimizerPlugin(): Plugin {
  let cfg: PromptCacheOptimizerConfig = { ...DEFAULT_CONFIG };
  let injectedCount = 0;
  let mergedWithClientCount = 0;

  return {
    manifest: {
      name: 'prompt-cache-optimizer',
      title: 'Prompt Cache 自动断点',
      description: '自动为长 system / tools / 对话前缀注入 cache_control，并与下游已有断点无缝合并。',
      version: '1.0.0',
      hooks: ['onRequest'],
      mount_targets: ['data_plane'],
      order: 20,
      config_schema: {
        type: 'object',
        properties: {
          ttl: {
            type: 'string',
            enum: ['5m', '1h'],
            title: '缓存 TTL',
            default: '5m',
          },
          max_breakpoints: {
            type: 'integer',
            minimum: 1,
            maximum: 8,
            title: '最大断点数',
            default: 4,
          },
          cache_system: { type: 'boolean', title: '缓存 system 块', default: true },
          min_system_chars: { type: 'integer', minimum: 0, title: 'system 最小字符数', default: 1024 },
          cache_tools: { type: 'boolean', title: '缓存 tools 定义', default: true },
          min_tools: { type: 'integer', minimum: 1, title: 'tools 最小数量', default: 1 },
          cache_history: { type: 'boolean', title: '缓存历史前缀', default: true },
          min_messages: { type: 'integer', minimum: 2, title: '触发历史缓存的最小消息数', default: 4 },
          history_offset: { type: 'integer', minimum: 1, title: '历史断点距末尾偏移', default: 2 },
          set_openai_cache_key: { type: 'boolean', title: '自动写入 OpenAI prompt_cache_key', default: true },
          ...COMMON_SCOPE_SCHEMA_PROPERTIES,
        },
      },
    },

    init(initialCfg) {
      if (initialCfg !== null && typeof initialCfg === 'object') {
        cfg = parseConfig(initialCfg as Record<string, unknown>);
      }
    },

    onConfigChange(next) {
      cfg = parseConfig(next);
    },

    status() {
      return {
        injected_breakpoints: injectedCount,
        merged_with_client: mergedWithClientCount,
        ttl: cfg.ttl,
        max_breakpoints: cfg.max_breakpoints,
      };
    },

    onRequest(req: CanonicalRequestEnvelope, ctx: RequestContext) {
      const payload = asChatPayload(req);
      if (payload === undefined) return undefined;

      const cc: CacheControl = { type: 'ephemeral', ttl: cfg.ttl };
      const existing = countExistingBreakpoints(payload.system, payload.tools, payload.messages);
      let remaining = Math.max(0, cfg.max_breakpoints - existing.total);

      let nextSystem = payload.system;
      let nextTools = payload.tools;
      let nextMessages = payload.messages;
      let nextParams = payload.params;
      let addedHere = 0;

      // 1. system 块断点（下游尚未标记且总长度达标）
      if (
        remaining > 0 &&
        cfg.cache_system &&
        !existing.hasSystem &&
        payload.system !== undefined &&
        payload.system.length > 0
      ) {
        const totalChars = payload.system.reduce((acc, b) => acc + b.text.length, 0);
        if (totalChars >= cfg.min_system_chars) {
          nextSystem = payload.system.map((b, idx) =>
            idx === payload.system!.length - 1 ? { ...b, cache_control: cc } : b,
          );
          remaining -= 1;
          addedHere += 1;
        }
      }

      // 2. tools 列表最后一个 function tool 断点（下游尚未标记）
      if (
        remaining > 0 &&
        cfg.cache_tools &&
        !existing.hasTools &&
        payload.tools !== undefined &&
        payload.tools.length >= cfg.min_tools
      ) {
        let lastFnIdx = -1;
        for (let i = payload.tools.length - 1; i >= 0; i -= 1) {
          if (payload.tools[i]?.type === 'function') {
            lastFnIdx = i;
            break;
          }
        }
        if (lastFnIdx >= 0) {
          nextTools = payload.tools.map((t, idx) =>
            idx === lastFnIdx ? ({ ...(t as FunctionTool), cache_control: cc } as FunctionTool) : t,
          );
          remaining -= 1;
          addedHere += 1;
        }
      }

      // 3. 历史前缀断点（避开最后 history_offset 条，且不与下游已有断点重复）
      if (
        remaining > 0 &&
        cfg.cache_history &&
        payload.messages.length >= cfg.min_messages
      ) {
        const targetIdx = payload.messages.length - cfg.history_offset;
        // 向前找最近一条有非空 text part 且尚未带 cache_control 的消息
        let chosenIdx = -1;
        let chosenPartIdx = -1;
        for (let i = Math.min(targetIdx, payload.messages.length - 1); i >= 0; i -= 1) {
          if (existing.messageIndices.has(i)) {
            // 下游已经在更近的位置打过历史断点，直接尊重下游位置
            break;
          }
          const msg = payload.messages[i]!;
          const pIdx = lastTextPartIndex(msg.parts);
          if (pIdx >= 0) {
            chosenIdx = i;
            chosenPartIdx = pIdx;
            break;
          }
        }
        if (chosenIdx >= 0 && chosenPartIdx >= 0) {
          nextMessages = payload.messages.map((m, idx) => {
            if (idx !== chosenIdx) return m;
            return {
              ...m,
              parts: m.parts.map((p, pi) =>
                pi === chosenPartIdx && p.type === 'text' ? { ...p, cache_control: cc } : p,
              ),
            };
          });
          remaining -= 1;
          addedHere += 1;
        }
      }

      // 4. OpenAI prompt_cache_key（仅当未由下游显式传入时补充）
      let setCacheKey = false;
      if (
        cfg.set_openai_cache_key &&
        (ctx.provider_format === 'openai.chat' || ctx.provider_format === 'openai.responses') &&
        ctx.route?.session_key !== undefined &&
        ctx.route.session_key !== ''
      ) {
        const existingOai = payload.params?.native?.['openai'];
        if (existingOai?.['prompt_cache_key'] === undefined) {
          nextParams = {
            ...(payload.params ?? {}),
            native: {
              ...(payload.params?.native ?? {}),
              openai: {
                ...(existingOai ?? {}),
                prompt_cache_key: ctx.route.session_key.slice(0, 64),
              },
            },
          };
          setCacheKey = true;
        }
      }

      if (addedHere === 0 && !setCacheKey) {
        return undefined;
      }

      injectedCount += addedHere;
      if (existing.total > 0 && addedHere > 0) {
        mergedWithClientCount += 1;
      }

      return {
        ...req,
        payload: {
          ...payload,
          ...(nextSystem === undefined ? {} : { system: nextSystem }),
          ...(nextTools === undefined ? {} : { tools: nextTools }),
          messages: nextMessages,
          ...(nextParams === undefined ? {} : { params: nextParams }),
        },
      };
    },
  };
}
