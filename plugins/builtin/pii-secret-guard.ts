/**
 * plugins/builtin/pii-secret-guard.ts —— 出站密钥/PII 脱敏与透明回填插件。
 *
 * 职责：
 *   - `onRequest`：扫描 system、messages（文本与 tool_result），识别 API Key / 私钥 /
 *     JWT / 邮箱 / 手机号 / 内网 IP：
 *     - `redact_and_restore`：替换为可逆占位符 `<<AG_REDACTED_N>>`，把映射表存进单请求
 *       内存 `ctx.state`（绝不落盘、绝不打日志）；
 *     - `redact_only`：单向脱敏不回填；
 *     - `block`：直接 `ShortCircuit` 400 拦截，阻止敏感数据离开网关。
 *   - `onResponse` / `onStreamChunk`（`redact_and_restore` 模式）：
 *     - 把模型回复中的 `<<AG_REDACTED_N>>` 透明还原给客户端；
 *     - 流式路径内置跨 chunk 前缀暂留缓冲，即使占位符被切在两个 SSE 分片里也能无缝还原。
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
} from '../../ir/index.js';
import { asChatPayload, asChatResponsePayload } from '../../ir/index.js';
import { COMMON_SCOPE_SCHEMA_PROPERTIES, readBool, readStr } from './shared.js';

export type PiiGuardMode = 'redact_and_restore' | 'redact_only' | 'block';

export interface PiiSecretGuardConfig {
  mode: PiiGuardMode;
  detect_api_keys: boolean;
  detect_private_keys: boolean;
  detect_emails: boolean;
  detect_cn_phones: boolean;
  detect_private_ips: boolean;
}

const DEFAULT_CONFIG: PiiSecretGuardConfig = {
  mode: 'redact_and_restore',
  detect_api_keys: true,
  detect_private_keys: true,
  detect_emails: true,
  detect_cn_phones: true,
  detect_private_ips: false,
};

const STATE_RESTORE_MAP = 'pii_guard_restore_map';
const STATE_STREAM_BUF = 'pii_guard_stream_buf';

const PLACEHOLDER_PREFIX = '<<AG_REDACTED_';
const PLACEHOLDER_RE = /<<AG_REDACTED_(\d+)>>/g;

interface Detector {
  kind: string;
  re: RegExp;
}

function buildDetectors(cfg: PiiSecretGuardConfig): Detector[] {
  const list: Detector[] = [];
  if (cfg.detect_private_keys) {
    list.push({
      kind: 'private_key',
      re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    });
  }
  if (cfg.detect_api_keys) {
    list.push({
      kind: 'api_key',
      re: /\b(?:sk-ag-|sk-ant-|sk-proj-|sk-or-v1-|sk-|rk-|gh[pousr]_|github_pat_|glpat-|xox[bpsa]-|npm_|shpat_|hf_|AIza|AKIA|ASIA|sk_live_|pk_live_)[A-Za-z0-9][A-Za-z0-9._-]{11,}\b/g,
    });
    list.push({
      kind: 'jwt',
      re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    });
  }
  if (cfg.detect_emails) {
    list.push({
      kind: 'email',
      re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    });
  }
  if (cfg.detect_cn_phones) {
    list.push({
      kind: 'cn_phone',
      re: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    });
  }
  if (cfg.detect_private_ips) {
    list.push({
      kind: 'private_ip',
      re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
    });
  }
  return list;
}

function parseConfig(raw: Record<string, unknown>): PiiSecretGuardConfig {
  const modeRaw = readStr(raw, 'mode', DEFAULT_CONFIG.mode);
  const mode: PiiGuardMode =
    modeRaw === 'redact_only' || modeRaw === 'block' ? modeRaw : 'redact_and_restore';
  return {
    mode,
    detect_api_keys: readBool(raw, 'detect_api_keys', DEFAULT_CONFIG.detect_api_keys),
    detect_private_keys: readBool(raw, 'detect_private_keys', DEFAULT_CONFIG.detect_private_keys),
    detect_emails: readBool(raw, 'detect_emails', DEFAULT_CONFIG.detect_emails),
    detect_cn_phones: readBool(raw, 'detect_cn_phones', DEFAULT_CONFIG.detect_cn_phones),
    detect_private_ips: readBool(raw, 'detect_private_ips', DEFAULT_CONFIG.detect_private_ips),
  };
}

class RedactionSession {
  private readonly valueToToken = new Map<string, string>();
  readonly tokenToValue = new Map<string, string>();
  readonly kinds = new Set<string>();
  private seq = 0;

  constructor(private readonly detectors: Detector[]) {}

  redact(text: string): string {
    if (text === '' || this.detectors.length === 0) return text;
    let out = text;
    for (const det of this.detectors) {
      det.re.lastIndex = 0;
      out = out.replace(det.re, (match) => {
        // 避免重复替换已生成的占位符或已掩码串
        if (match.startsWith(PLACEHOLDER_PREFIX) || match.includes('****')) return match;
        this.kinds.add(det.kind);
        let token = this.valueToToken.get(match);
        if (token === undefined) {
          this.seq += 1;
          token = `${PLACEHOLDER_PREFIX}${this.seq}>>`;
          this.valueToToken.set(match, token);
          this.tokenToValue.set(token, match);
        }
        return token;
      });
    }
    return out;
  }

  get hitCount(): number {
    return this.tokenToValue.size;
  }
}

function restoreText(text: string, map: Map<string, string>): string {
  if (map.size === 0 || !text.includes(PLACEHOLDER_PREFIX)) return text;
  PLACEHOLDER_RE.lastIndex = 0;
  return text.replace(PLACEHOLDER_RE, (full) => map.get(full) ?? full);
}

/** 计算字符串尾部与 `<<AG_REDACTED_123>>` 潜在前缀的重叠长度，用于流式跨分片安全暂留。 */
function trailingPlaceholderPrefixLen(s: string): number {
  const maxCheck = Math.min(s.length, PLACEHOLDER_PREFIX.length + 10);
  const tail = s.slice(s.length - maxCheck);
  const idx = tail.lastIndexOf('<<');
  if (idx >= 0) {
    const candidate = tail.slice(idx);
    // 若已闭合则不需要暂留
    if (!candidate.includes('>>')) {
      if (candidate.length <= PLACEHOLDER_PREFIX.length) {
        if (PLACEHOLDER_PREFIX.startsWith(candidate)) return candidate.length;
      } else if (/^<<AG_REDACTED_\d*>?$/.test(candidate)) {
        return candidate.length;
      }
    }
  }
  return tail.endsWith('<') ? 1 : 0;
}

export function createPiiSecretGuardPlugin(): Plugin {
  let cfg: PiiSecretGuardConfig = { ...DEFAULT_CONFIG };
  let totalRedactedItems = 0;
  let totalBlockedRequests = 0;
  let totalRestoredResponses = 0;

  return {
    manifest: {
      name: 'pii-secret-guard',
      title: '出站密钥/PII 脱敏与回填',
      description: '自动识别出站请求中的 API Key、私钥、邮箱与手机号，支持可逆占位符脱敏回填或直接拦截。',
      version: '1.0.0',
      hooks: ['onRequest', 'onResponse', 'onStreamChunk'],
      capabilities: ['redaction', 'guard'],
      mount_targets: ['data_plane'],
      order: 10,
      config_schema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['redact_and_restore', 'redact_only', 'block'],
            title: '处理模式',
            default: 'redact_and_restore',
          },
          detect_api_keys: { type: 'boolean', title: '检测 API Key 与 JWT', default: true },
          detect_private_keys: { type: 'boolean', title: '检测 PEM 私钥块', default: true },
          detect_emails: { type: 'boolean', title: '检测邮箱地址', default: true },
          detect_cn_phones: { type: 'boolean', title: '检测中国大陆手机号', default: true },
          detect_private_ips: { type: 'boolean', title: '检测内网 IPv4', default: false },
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
        mode: cfg.mode,
        redacted_items: totalRedactedItems,
        blocked_requests: totalBlockedRequests,
        restored_responses: totalRestoredResponses,
      };
    },

    onRequest(req: CanonicalRequestEnvelope, ctx: RequestContext) {
      const payload = asChatPayload(req);
      if (payload === undefined) return undefined;

      const session = new RedactionSession(buildDetectors(cfg));

      const nextSystem: SystemBlock[] | undefined = payload.system?.map((b) => ({
        ...b,
        text: session.redact(b.text),
      }));

      const nextMessages: CanonicalMessage[] = payload.messages.map((m) => ({
        ...m,
        parts: m.parts.map((p): Part => {
          if (p.type === 'text') {
            return { ...p, text: session.redact(p.text) };
          }
          if (p.type === 'tool_result') {
            if (typeof p.content === 'string') {
              return { ...p, content: session.redact(p.content) };
            }
            return {
              ...p,
              content: p.content.map((sub) =>
                sub.type === 'text' ? { ...sub, text: session.redact(sub.text) } : sub,
              ),
            };
          }
          return p;
        }),
      }));

      if (session.hitCount === 0) return undefined;

      if (cfg.mode === 'block') {
        totalBlockedRequests += 1;
        return {
          short_circuit: true,
          reason: `pii-secret-guard blocked: ${[...session.kinds].join(',')}`,
          http_status: 400,
          error: {
            code: 'content_filtered',
            message: `请求包含敏感数据（${[...session.kinds].join(', ')}），已被网关出站脱敏策略拦截。`,
            http_status: 400,
            retryable: false,
            request_id: ctx.request_id,
          },
        };
      }

      totalRedactedItems += session.hitCount;
      ctx.warn('pii_secret_redacted', `${session.hitCount} item(s): ${[...session.kinds].join(',')}`);
      if (cfg.mode === 'redact_and_restore') {
        ctx.state[STATE_RESTORE_MAP] = session.tokenToValue;
      }

      return {
        ...req,
        payload: {
          ...payload,
          ...(nextSystem === undefined ? {} : { system: nextSystem }),
          messages: nextMessages,
        },
      };
    },

    onResponse(res: CanonicalResponseEnvelope, ctx: RequestContext) {
      if (cfg.mode !== 'redact_and_restore') return undefined;
      const map = ctx.state[STATE_RESTORE_MAP] as Map<string, string> | undefined;
      if (map === undefined || map.size === 0) return undefined;

      const payload = asChatResponsePayload(res);
      if (payload === undefined) return undefined;

      let changed = false;
      const nextParts: Part[] = payload.message.parts.map((p): Part => {
        if (p.type === 'text') {
          const restored = restoreText(p.text, map);
          if (restored !== p.text) {
            changed = true;
            return { ...p, text: restored };
          }
        }
        return p;
      });

      if (!changed) return undefined;
      totalRestoredResponses += 1;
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
      if (cfg.mode !== 'redact_and_restore') return undefined;
      const map = ctx.state[STATE_RESTORE_MAP] as Map<string, string> | undefined;
      if (map === undefined || map.size === 0) return undefined;

      const pending = (ctx.state[STATE_STREAM_BUF] as string | undefined) ?? '';

      if (ev.type === 'part.delta' && ev.delta.type === 'text') {
        const combined = restoreText(pending + ev.delta.text, map);
        const holdLen = trailingPlaceholderPrefixLen(combined);
        const emitText = combined.slice(0, combined.length - holdLen);
        ctx.state[STATE_STREAM_BUF] = combined.slice(combined.length - holdLen);

        if (emitText === '') return null;
        return {
          ...ev,
          delta: { type: 'text', text: emitText },
        };
      }

      // 在 part.end 或 finish 时冲刷暂留的尾部字符
      if ((ev.type === 'part.end' || ev.type === 'finish') && pending !== '') {
        ctx.state[STATE_STREAM_BUF] = '';
        const flushed = restoreText(pending, map);
        const flushEv: CanonicalStreamEvent = {
          type: 'part.delta',
          index: ev.type === 'part.end' ? ev.index : 0,
          delta: { type: 'text', text: flushed },
        };
        if (ev.type === 'part.end' && ev.part.type === 'text') {
          return [
            flushEv,
            { ...ev, part: { ...ev.part, text: restoreText(ev.part.text, map) } },
          ];
        }
        return [flushEv, ev];
      }

      if (ev.type === 'part.end' && ev.part.type === 'text') {
        const restored = restoreText(ev.part.text, map);
        if (restored !== ev.part.text) {
          return { ...ev, part: { ...ev.part, text: restored } };
        }
      }

      return undefined;
    },
  };
}
