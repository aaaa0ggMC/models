/**
 * plugins/builtin/compat-fixer.ts —— 思考块兼容与协议脏数据修补插件。
 *
 * 职责：
 *   1. 请求侧脏数据修补（均独立可开关）：
 *      - `hoist_system_messages`：将混在 `messages[]` 中的 `role: 'system'` 提升至 `payload.system[]`；
 *      - `merge_consecutive_roles`：合并相邻同角色消息（user+user / assistant+assistant）；
 *      - `fix_empty_content`：为无有效内容的空消息补齐占位文本，避免 Anthropic/Gemini 400；
 *      - `repair_orphan_tools`：清理悬空 `tool_result`，为缺少结果的 `tool_use` 补合成错误结果。
 *      硬约束：绝不触碰 `ThinkingPart.signature` 与 `RedactedThinkingPart`。
 *   2. 响应侧 & 流式思考块兼容（`thinking_mode`）：
 *      - `passthrough`：原样透传；
 *      - `tag`：把 `ThinkingPart` / `thinking` 流式增量折叠为 `<think>...</think>` 文本，适配老客户端；
 *      - `strip`：剥离思考块，只输出最终正文。
 */

import type {
  CanonicalMessage,
  CanonicalRequestEnvelope,
  CanonicalResponseEnvelope,
  CanonicalStreamEvent,
  Part,
  Plugin,
  RequestContext,
  SystemBlock,
  ToolResultPart,
  ToolUsePart,
} from '../../ir/index.js';
import { asChatPayload, asChatResponsePayload } from '../../ir/index.js';
import { COMMON_SCOPE_SCHEMA_PROPERTIES, readBool, readStr } from './shared.js';

export type ThinkingCompatMode = 'passthrough' | 'tag' | 'strip';

export interface CompatFixerConfig {
  hoist_system_messages: boolean;
  merge_consecutive_roles: boolean;
  fix_empty_content: boolean;
  empty_placeholder: string;
  repair_orphan_tools: boolean;
  thinking_mode: ThinkingCompatMode;
  think_open_tag: string;
  think_close_tag: string;
}

const DEFAULT_CONFIG: CompatFixerConfig = {
  hoist_system_messages: true,
  merge_consecutive_roles: true,
  fix_empty_content: true,
  empty_placeholder: ' ',
  repair_orphan_tools: true,
  thinking_mode: 'passthrough',
  think_open_tag: '<think>\n',
  think_close_tag: '\n</think>\n',
};

const STATE_THINK_OPEN = 'compat_fixer_think_open';

function parseConfig(raw: Record<string, unknown>): CompatFixerConfig {
  const modeRaw = readStr(raw, 'thinking_mode', DEFAULT_CONFIG.thinking_mode);
  const thinking_mode: ThinkingCompatMode =
    modeRaw === 'tag' || modeRaw === 'strip' ? modeRaw : 'passthrough';
  return {
    hoist_system_messages: readBool(raw, 'hoist_system_messages', DEFAULT_CONFIG.hoist_system_messages),
    merge_consecutive_roles: readBool(
      raw,
      'merge_consecutive_roles',
      DEFAULT_CONFIG.merge_consecutive_roles,
    ),
    fix_empty_content: readBool(raw, 'fix_empty_content', DEFAULT_CONFIG.fix_empty_content),
    empty_placeholder: readStr(raw, 'empty_placeholder', DEFAULT_CONFIG.empty_placeholder) || ' ',
    repair_orphan_tools: readBool(raw, 'repair_orphan_tools', DEFAULT_CONFIG.repair_orphan_tools),
    thinking_mode,
    think_open_tag: readStr(raw, 'think_open_tag', DEFAULT_CONFIG.think_open_tag),
    think_close_tag: readStr(raw, 'think_close_tag', DEFAULT_CONFIG.think_close_tag),
  };
}

function repairOrphanTools(messages: CanonicalMessage[]): { messages: CanonicalMessage[]; changed: boolean } {
  let changed = false;
  const knownUseIds = new Set<string>();
  const answeredUseIds = new Set<string>();

  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === 'tool_use') knownUseIds.add(p.id);
      else if (p.type === 'tool_result') answeredUseIds.add(p.tool_use_id);
    }
  }

  const out: CanonicalMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    // 1. 清理没有对应 tool_use 的孤儿 tool_result
    const filteredParts = m.parts.filter((p) => {
      if (p.type === 'tool_result' && !knownUseIds.has(p.tool_use_id)) {
        changed = true;
        return false;
      }
      return true;
    });
    if (filteredParts.length === 0 && m.role === 'tool') {
      changed = true;
      continue;
    }
    const curMsg = filteredParts.length === m.parts.length ? m : { ...m, parts: filteredParts };
    out.push(curMsg);

    // 2. 如果当前 assistant 消息包含未被回应的 tool_use（且不是最后一条消息），紧随其后补合成 tool_result
    if (curMsg.role === 'assistant' && i < messages.length - 1) {
      const missingUses = curMsg.parts.filter(
        (p): p is ToolUsePart => p.type === 'tool_use' && !answeredUseIds.has(p.id),
      );
      if (missingUses.length > 0) {
        changed = true;
        const syntheticResults: ToolResultPart[] = missingUses.map((u) => {
          answeredUseIds.add(u.id);
          return {
            type: 'tool_result',
            tool_use_id: u.id,
            content: '[tool result omitted by client]',
            is_error: true,
          };
        });
        out.push({ role: 'tool', parts: syntheticResults });
      }
    }
  }
  return { messages: out, changed };
}

export function createCompatFixerPlugin(): Plugin {
  let cfg: CompatFixerConfig = { ...DEFAULT_CONFIG };
  let requestsRepaired = 0;
  let thinkingTransformed = 0;

  return {
    manifest: {
      name: 'compat-fixer',
      title: '协议兼容与思考块修补',
      description: '自动修补脏请求（合并连续同角色、空消息、孤儿工具调用），并支持思考块折叠为 <think> 或剥离。',
      version: '1.0.0',
      hooks: ['onRequest', 'onResponse', 'onStreamChunk'],
      mount_targets: ['data_plane'],
      order: 15,
      config_schema: {
        type: 'object',
        properties: {
          hoist_system_messages: { type: 'boolean', title: '提升消息内 system 角色', default: true },
          merge_consecutive_roles: { type: 'boolean', title: '合并相邻同角色消息', default: true },
          fix_empty_content: { type: 'boolean', title: '修补空内容消息', default: true },
          empty_placeholder: { type: 'string', title: '空消息占位符', default: ' ' },
          repair_orphan_tools: { type: 'boolean', title: '修补孤儿工具调用配对', default: true },
          thinking_mode: {
            type: 'string',
            enum: ['passthrough', 'tag', 'strip'],
            title: '思考块兼容模式',
            default: 'passthrough',
          },
          think_open_tag: { type: 'string', title: '思考开始标签', default: '<think>\n' },
          think_close_tag: { type: 'string', title: '思考结束标签', default: '\n</think>\n' },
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
        requests_repaired: requestsRepaired,
        thinking_transformed: thinkingTransformed,
        thinking_mode: cfg.thinking_mode,
      };
    },

    onRequest(req: CanonicalRequestEnvelope) {
      const payload = asChatPayload(req);
      if (payload === undefined) return undefined;

      let changed = false;
      let system: SystemBlock[] | undefined = payload.system ? [...payload.system] : undefined;
      let messages: CanonicalMessage[] = payload.messages;

      // 1. 提升 messages 中的 system 角色
      if (cfg.hoist_system_messages && messages.some((m) => m.role === 'system')) {
        changed = true;
        const hoisted: SystemBlock[] = system ?? [];
        const kept: CanonicalMessage[] = [];
        for (const m of messages) {
          if (m.role === 'system') {
            for (const p of m.parts) {
              if (p.type === 'text' && p.text.length > 0) {
                hoisted.push({
                  text: p.text,
                  ...(p.cache_control === undefined ? {} : { cache_control: p.cache_control }),
                });
              }
            }
          } else {
            kept.push(m);
          }
        }
        system = hoisted.length > 0 ? hoisted : undefined;
        messages = kept;
      }

      // 2. 修补孤儿 tool_use / tool_result
      if (cfg.repair_orphan_tools) {
        const res = repairOrphanTools(messages);
        if (res.changed) {
          changed = true;
          messages = res.messages;
        }
      }

      // 3. 合并相邻同角色（仅 user+user / assistant+assistant，不碰 tool）
      if (cfg.merge_consecutive_roles && messages.length > 1) {
        const merged: CanonicalMessage[] = [];
        for (const m of messages) {
          const prev = merged[merged.length - 1];
          if (
            prev !== undefined &&
            prev.role === m.role &&
            (m.role === 'user' || m.role === 'assistant')
          ) {
            changed = true;
            merged[merged.length - 1] = {
              ...prev,
              parts: [...prev.parts, ...m.parts],
            };
          } else {
            merged.push(m);
          }
        }
        messages = merged;
      }

      // 4. 修补空 parts 消息
      if (cfg.fix_empty_content) {
        messages = messages.map((m) => {
          if (m.parts.length === 0) {
            changed = true;
            return { ...m, parts: [{ type: 'text', text: cfg.empty_placeholder }] };
          }
          const allEmptyText = m.parts.every((p) => p.type === 'text' && p.text.length === 0);
          if (allEmptyText) {
            changed = true;
            return { ...m, parts: [{ type: 'text', text: cfg.empty_placeholder }] };
          }
          return m;
        });
      }

      if (!changed) return undefined;
      requestsRepaired += 1;
      return {
        ...req,
        payload: {
          ...payload,
          ...(system === undefined ? {} : { system }),
          messages,
        },
      };
    },

    onResponse(res: CanonicalResponseEnvelope) {
      if (cfg.thinking_mode === 'passthrough') return undefined;
      const payload = asChatResponsePayload(res);
      if (payload === undefined) return undefined;

      const hasThinking = payload.message.parts.some(
        (p) => p.type === 'thinking' || p.type === 'redacted_thinking',
      );
      if (!hasThinking) return undefined;

      const nextParts: Part[] = [];
      for (const p of payload.message.parts) {
        if (p.type === 'thinking') {
          if (cfg.thinking_mode === 'tag' && p.thinking.length > 0) {
            nextParts.push({
              type: 'text',
              text: `${cfg.think_open_tag}${p.thinking}${cfg.think_close_tag}`,
            });
          }
          // strip 模式直接丢弃
        } else if (p.type === 'redacted_thinking') {
          // tag / strip 模式下跳过加密思考块
        } else {
          nextParts.push(p);
        }
      }

      thinkingTransformed += 1;
      return {
        ...res,
        payload: {
          ...payload,
          message: {
            ...payload.message,
            parts: nextParts,
          },
        },
      };
    },

    onStreamChunk(ev: CanonicalStreamEvent, ctx: RequestContext) {
      if (cfg.thinking_mode === 'passthrough') return undefined;

      if (cfg.thinking_mode === 'strip') {
        if (ev.type === 'part.delta' && ev.delta.type === 'thinking') {
          thinkingTransformed += 1;
          return null;
        }
        if ((ev.type === 'part.begin' || ev.type === 'part.end') && ev.part.type === 'thinking') {
          return null;
        }
        return undefined;
      }

      // tag 模式：将 thinking 增量改写为 <think>...</think> 包裹的 text 增量
      const isOpen = ctx.state[STATE_THINK_OPEN] === true;

      if (ev.type === 'part.begin' && ev.part.type === 'thinking') {
        return { ...ev, part: { type: 'text', text: '' } };
      }

      if (ev.type === 'part.delta' && ev.delta.type === 'thinking') {
        thinkingTransformed += 1;
        if (!isOpen) {
          ctx.state[STATE_THINK_OPEN] = true;
          return {
            type: 'part.delta',
            index: ev.index,
            delta: { type: 'text', text: `${cfg.think_open_tag}${ev.delta.thinking}` },
          };
        }
        return {
          type: 'part.delta',
          index: ev.index,
          delta: { type: 'text', text: ev.delta.thinking },
        };
      }

      if (ev.type === 'part.end' && ev.part.type === 'thinking') {
        if (isOpen) {
          ctx.state[STATE_THINK_OPEN] = false;
          return [
            {
              type: 'part.delta',
              index: ev.index,
              delta: { type: 'text', text: cfg.think_close_tag },
            },
            {
              type: 'part.end',
              index: ev.index,
              part: {
                type: 'text',
                text: `${cfg.think_open_tag}${ev.part.thinking}${cfg.think_close_tag}`,
              },
            },
          ];
        }
        return null;
      }

      // 兜底：若上游没发 thinking part.end 就直接开始发 text 或 finish，先闭合 </think>
      if (
        isOpen &&
        ((ev.type === 'part.delta' && ev.delta.type !== 'thinking') || ev.type === 'finish')
      ) {
        ctx.state[STATE_THINK_OPEN] = false;
        const closeEv: CanonicalStreamEvent = {
          type: 'part.delta',
          index: ev.type === 'part.delta' ? ev.index : 0,
          delta: { type: 'text', text: cfg.think_close_tag },
        };
        return [closeEv, ev];
      }

      return undefined;
    },
  };
}
