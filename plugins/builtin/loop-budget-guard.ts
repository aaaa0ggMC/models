/**
 * plugins/builtin/loop-budget-guard.ts —— Agent 死循环熔断与预算/速率护栏插件。
 *
 * 职责：
 *   1. 死循环检测：对 (key_id, model, 末条消息内容) 计算指纹，在滑动时间窗内连续重复
 *      达到阈值即 `ShortCircuit` 429 熔断，防止 Coding Agent 失控空转刷穿余额；
 *   2. 按 Virtual Key 滑动窗口 RPM 限流（`max_rpm`，0 表示不限）；
 *   3. 单次请求输入字符上限（`max_input_chars`）与输出 token 封顶（`max_output_tokens_cap`）；
 *   4. 按 Virtual Key 日 token 预算上限（`daily_token_limit`，0 表示不限），通过
 *      `GatewayServices.kv` 持久化累计，重启不丢计数。
 */

import { createHash } from 'node:crypto';
import type {
  CanonicalRequestEnvelope,
  CanonicalResponseEnvelope,
  GatewayServices,
  Plugin,
  RequestContext,
} from '../../ir/index.js';
import { asChatPayload, messageText } from '../../ir/index.js';
import { COMMON_SCOPE_SCHEMA_PROPERTIES, readNum } from './shared.js';

export interface LoopBudgetGuardConfig {
  loop_window_sec: number;
  max_identical_requests: number;
  max_rpm: number;
  max_input_chars: number;
  max_output_tokens_cap: number;
  daily_token_limit: number;
}

const DEFAULT_CONFIG: LoopBudgetGuardConfig = {
  loop_window_sec: 60,
  max_identical_requests: 6,
  max_rpm: 0,
  max_input_chars: 0,
  max_output_tokens_cap: 0,
  daily_token_limit: 0,
};

function parseConfig(raw: Record<string, unknown>): LoopBudgetGuardConfig {
  return {
    loop_window_sec: Math.floor(readNum(raw, 'loop_window_sec', DEFAULT_CONFIG.loop_window_sec, 5, 3600)),
    max_identical_requests: Math.floor(
      readNum(raw, 'max_identical_requests', DEFAULT_CONFIG.max_identical_requests, 0, 1000),
    ),
    max_rpm: Math.floor(readNum(raw, 'max_rpm', DEFAULT_CONFIG.max_rpm, 0, 100_000)),
    max_input_chars: Math.floor(
      readNum(raw, 'max_input_chars', DEFAULT_CONFIG.max_input_chars, 0, 50_000_000),
    ),
    max_output_tokens_cap: Math.floor(
      readNum(raw, 'max_output_tokens_cap', DEFAULT_CONFIG.max_output_tokens_cap, 0, 1_000_000),
    ),
    daily_token_limit: Math.floor(
      readNum(raw, 'daily_token_limit', DEFAULT_CONFIG.daily_token_limit, 0, 1_000_000_000),
    ),
  };
}

function utcDayKey(nowMs: number): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function createLoopBudgetGuardPlugin(): Plugin {
  let cfg: LoopBudgetGuardConfig = { ...DEFAULT_CONFIG };
  let services: GatewayServices | undefined;

  // 滑动窗口内存态（高频低延迟）
  const rpmWindows = new Map<string, number[]>();
  const loopWindows = new Map<string, number[]>();

  let loopBlocks = 0;
  let rpmBlocks = 0;
  let budgetBlocks = 0;
  let clampedOutputs = 0;

  const nowMs = (): number => services?.clock?.now?.() ?? Date.now();

  return {
    manifest: {
      name: 'loop-budget-guard',
      title: '死循环熔断与预算护栏',
      description: '检测 Agent 短时间重复请求死循环并熔断，同时提供按 Virtual Key 的 RPM、输入长度与日 Token 预算护栏。',
      version: '1.0.0',
      hooks: ['onRequest', 'onResponse'],
      capabilities: ['guard'],
      mount_targets: ['data_plane'],
      order: 5,
      config_schema: {
        type: 'object',
        properties: {
          loop_window_sec: {
            type: 'integer',
            minimum: 5,
            maximum: 3600,
            title: '死循环检测时间窗（秒）',
            default: 60,
          },
          max_identical_requests: {
            type: 'integer',
            minimum: 0,
            title: '时间窗内允许的最大重复请求数（0=不限）',
            default: 6,
          },
          max_rpm: {
            type: 'integer',
            minimum: 0,
            title: '单 Key 每分钟最大请求数（0=不限）',
            default: 0,
          },
          max_input_chars: {
            type: 'integer',
            minimum: 0,
            title: '单次最大输入字符数（0=不限）',
            default: 0,
          },
          max_output_tokens_cap: {
            type: 'integer',
            minimum: 0,
            title: '单次输出 Token 封顶（0=不限）',
            default: 0,
          },
          daily_token_limit: {
            type: 'integer',
            minimum: 0,
            title: '单 Key 每日 Token 预算上限（0=不限）',
            default: 0,
          },
          ...COMMON_SCOPE_SCHEMA_PROPERTIES,
        },
      },
    },

    init(initialCfg, gw) {
      services = gw;
      if (initialCfg !== null && typeof initialCfg === 'object') {
        cfg = parseConfig(initialCfg as Record<string, unknown>);
      }
    },

    onConfigChange(next) {
      cfg = parseConfig(next);
    },

    status() {
      return {
        loop_blocks: loopBlocks,
        rpm_blocks: rpmBlocks,
        budget_blocks: budgetBlocks,
        clamped_outputs: clampedOutputs,
      };
    },

    async onRequest(req: CanonicalRequestEnvelope, ctx: RequestContext) {
      const payload = asChatPayload(req);
      if (payload === undefined) return undefined;

      const now = nowMs();
      const keyId = ctx.auth?.key_id || 'anonymous';
      const model = ctx.route?.model ?? req.resolved_model ?? req.model;

      // 1. RPM 限流
      if (cfg.max_rpm > 0) {
        const cutoff = now - 60_000;
        const arr = (rpmWindows.get(keyId) ?? []).filter((ts) => ts > cutoff);
        if (arr.length >= cfg.max_rpm) {
          rpmBlocks += 1;
          rpmWindows.set(keyId, arr);
          return {
            short_circuit: true,
            reason: `rpm limit exceeded (${cfg.max_rpm}/min)`,
            http_status: 429,
            error: {
              code: 'rate_limited',
              message: `请求频率超出上限（${cfg.max_rpm} 次/分钟），请稍后重试。`,
              http_status: 429,
              retryable: true,
              request_id: ctx.request_id,
            },
          };
        }
        arr.push(now);
        rpmWindows.set(keyId, arr);
      }

      // 2. Agent 死循环重复请求检测
      if (cfg.max_identical_requests > 0 && payload.messages.length > 0) {
        const lastMsg = payload.messages[payload.messages.length - 1]!;
        const lastText = messageText(lastMsg) || JSON.stringify(lastMsg.parts).slice(0, 512);
        const fp = createHash('sha256')
          .update(`${keyId}|${model}|${payload.messages.length}|${lastMsg.role}|${lastText.slice(0, 1024)}`)
          .digest('hex')
          .slice(0, 20);
        const cutoff = now - cfg.loop_window_sec * 1000;
        const hits = (loopWindows.get(fp) ?? []).filter((ts) => ts > cutoff);
        hits.push(now);
        loopWindows.set(fp, hits);

        // 定期防泄漏：超过 2000 条指纹时清掉过期键
        if (loopWindows.size > 2000) {
          for (const [k, v] of loopWindows.entries()) {
            if (v.every((t) => t <= cutoff)) loopWindows.delete(k);
          }
        }

        if (hits.length > cfg.max_identical_requests) {
          loopBlocks += 1;
          return {
            short_circuit: true,
            reason: `agent loop detected (${hits.length} identical requests in ${cfg.loop_window_sec}s)`,
            http_status: 429,
            error: {
              code: 'rate_limited',
              message: `检测到疑似死循环：${cfg.loop_window_sec} 秒内重复发送相同请求超过 ${cfg.max_identical_requests} 次，已自动熔断。`,
              http_status: 429,
              retryable: false,
              request_id: ctx.request_id,
            },
          };
        }
      }

      // 3. 输入字符上限
      if (cfg.max_input_chars > 0) {
        let totalChars = 0;
        for (const b of payload.system ?? []) totalChars += b.text.length;
        for (const m of payload.messages) {
          for (const p of m.parts) {
            if (p.type === 'text') totalChars += p.text.length;
            else if (p.type === 'tool_result' && typeof p.content === 'string') {
              totalChars += p.content.length;
            }
          }
        }
        if (totalChars > cfg.max_input_chars) {
          return {
            short_circuit: true,
            reason: `input chars ${totalChars} > ${cfg.max_input_chars}`,
            http_status: 400,
            error: {
              code: 'context_length_exceeded',
              message: `输入字符数（${totalChars}）超过网关护栏上限（${cfg.max_input_chars}）。`,
              http_status: 400,
              retryable: false,
              request_id: ctx.request_id,
            },
          };
        }
      }

      // 4. 日 Token 预算校验（读持久化 KV）
      if (cfg.daily_token_limit > 0 && services?.kv !== undefined) {
        const kvKey = `daily_tokens:${keyId}:${utcDayKey(now)}`;
        const used = Number((await services.kv.get(kvKey)) ?? 0);
        if (Number.isFinite(used) && used >= cfg.daily_token_limit) {
          budgetBlocks += 1;
          return {
            short_circuit: true,
            reason: `daily token limit exceeded (${used}/${cfg.daily_token_limit})`,
            http_status: 429,
            error: {
              code: 'quota_exceeded',
              message: `当前 Key 今日 Token 用量（${used}）已达预算上限（${cfg.daily_token_limit}）。`,
              http_status: 429,
              retryable: false,
              request_id: ctx.request_id,
            },
          };
        }
      }

      // 5. 输出 Token 封顶
      if (
        cfg.max_output_tokens_cap > 0 &&
        (payload.params?.max_output_tokens === undefined ||
          payload.params.max_output_tokens > cfg.max_output_tokens_cap)
      ) {
        clampedOutputs += 1;
        return {
          ...req,
          payload: {
            ...payload,
            params: {
              ...(payload.params ?? {}),
              max_output_tokens: cfg.max_output_tokens_cap,
            },
          },
        };
      }

      return undefined;
    },

    async onResponse(res: CanonicalResponseEnvelope, ctx: RequestContext) {
      if (cfg.daily_token_limit <= 0 || services?.kv === undefined) return undefined;
      const tokens = res.usage?.units?.tokens;
      const delta =
        tokens === undefined
          ? 0
          : tokens.total_tokens > 0
            ? tokens.total_tokens
            : (tokens.input_tokens ?? 0) + (tokens.output_tokens ?? 0);
      if (delta <= 0) return undefined;

      const now = nowMs();
      const keyId = ctx.auth?.key_id || 'anonymous';
      const kvKey = `daily_tokens:${keyId}:${utcDayKey(now)}`;
      const prev = Number((await services.kv.get(kvKey)) ?? 0);
      const next = (Number.isFinite(prev) ? prev : 0) + delta;
      // 保留 48 小时，自动过期
      await services.kv.set(kvKey, next, 48 * 3600 * 1000);
      return undefined;
    },
  };
}
