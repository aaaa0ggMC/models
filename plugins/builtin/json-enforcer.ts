/**
 * plugins/builtin/json-enforcer.ts —— 结构化 JSON 输出强校验与自动清理插件。
 *
 * 职责：
 *   1. 当请求声明了 `response_format: { type: 'json_object' | 'json_schema' }`
 *      （或配置 `always_enforce: true`）时激活；
 *   2. 请求侧 `onRequest`：可选往 `system` 追加简洁的纯 JSON 格式约束提示，提高不支持原生
 *      `json_schema` 的上游遵循度；
 *   3. 响应侧 `onResponse`：
 *      - 自动剥离 markdown ```json ... ``` 围栏与前后闲聊文本；
 *      - 提取首个合法 JSON 对象/数组，兼容尾逗号清理；
 *      - 若请求携带 `json_schema`，使用 `ajv` 进行真实 JSON Schema 校验；
 *      - 校验通过则将规范化后的纯 JSON 写回响应正文；不通过则记 warning（`strict_fail: true`
 *        时可返回错误）。
 */

import { Ajv } from 'ajv';
import type {
  CanonicalRequestEnvelope,
  CanonicalResponseEnvelope,
  JSONSchema,
  Part,
  Plugin,
  RequestContext,
  ResponseFormat,
  SystemBlock,
} from '../../ir/index.js';
import { asChatPayload, asChatResponsePayload, messageText } from '../../ir/index.js';
import { COMMON_SCOPE_SCHEMA_PROPERTIES, readBool } from './shared.js';

export interface JsonEnforcerConfig {
  always_enforce: boolean;
  inject_prompt_hint: boolean;
  validate_schema: boolean;
  pretty_print: boolean;
  strict_fail: boolean;
}

const DEFAULT_CONFIG: JsonEnforcerConfig = {
  always_enforce: false,
  inject_prompt_hint: true,
  validate_schema: true,
  pretty_print: false,
  strict_fail: false,
};

const STATE_EXPECTED_FORMAT = 'json_enforcer_format';

function parseConfig(raw: Record<string, unknown>): JsonEnforcerConfig {
  return {
    always_enforce: readBool(raw, 'always_enforce', DEFAULT_CONFIG.always_enforce),
    inject_prompt_hint: readBool(raw, 'inject_prompt_hint', DEFAULT_CONFIG.inject_prompt_hint),
    validate_schema: readBool(raw, 'validate_schema', DEFAULT_CONFIG.validate_schema),
    pretty_print: readBool(raw, 'pretty_print', DEFAULT_CONFIG.pretty_print),
    strict_fail: readBool(raw, 'strict_fail', DEFAULT_CONFIG.strict_fail),
  };
}

/** 从可能包含围栏/解释文本的模型回复中提取合法 JSON。 */
export function extractJsonValue(raw: string): { ok: true; value: unknown; cleaned: boolean } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false };

  // 1. 直接解析
  try {
    return { ok: true, value: JSON.parse(trimmed), cleaned: false };
  } catch {
    // continue
  }

  // 2. 匹配 markdown 代码块
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(trimmed)) !== null) {
    const candidate = m[1]!.trim();
    const parsed = tryParseWithTrailingCommaFix(candidate);
    if (parsed.ok) return { ok: true, value: parsed.value, cleaned: true };
  }

  // 3. 扫描首个平衡的 { ... } 或 [ ... ]
  const firstObj = trimmed.indexOf('{');
  const firstArr = trimmed.indexOf('[');
  const startCandidates = [firstObj, firstArr].filter((i) => i >= 0).sort((a, b) => a - b);
  for (const start of startCandidates) {
    const openChar = trimmed[start]!;
    const closeChar = openChar === '{' ? '}' : ']';
    const slice = findBalancedBlock(trimmed, start, openChar, closeChar);
    if (slice !== undefined) {
      const parsed = tryParseWithTrailingCommaFix(slice);
      if (parsed.ok) return { ok: true, value: parsed.value, cleaned: true };
    }
  }

  return { ok: false };
}

function tryParseWithTrailingCommaFix(s: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch {
    const fixed = s.replace(/,\s*([}\]])/g, '$1');
    try {
      return { ok: true, value: JSON.parse(fixed) };
    } catch {
      return { ok: false };
    }
  }
}

function findBalancedBlock(
  text: string,
  start: number,
  openChar: string,
  closeChar: string,
): string | undefined {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

export function createJsonEnforcerPlugin(): Plugin {
  let cfg: JsonEnforcerConfig = { ...DEFAULT_CONFIG };
  const ajv = new Ajv({ allErrors: true, strict: false });
  let cleanedCount = 0;
  let schemaValidCount = 0;
  let invalidCount = 0;

  return {
    manifest: {
      name: 'json-enforcer',
      title: '结构化 JSON 强校验与清洗',
      description: '在请求要求 JSON 输出时自动剥离围栏/多余文本，并用 JSON Schema 校验输出合法性。',
      version: '1.0.0',
      hooks: ['onRequest', 'onResponse'],
      capabilities: ['guard'],
      mount_targets: ['data_plane'],
      order: 35,
      config_schema: {
        type: 'object',
        properties: {
          always_enforce: {
            type: 'boolean',
            title: '对所有请求强制 JSON 校验',
            default: false,
          },
          inject_prompt_hint: {
            type: 'boolean',
            title: '在 system 中追加纯 JSON 输出提示',
            default: true,
          },
          validate_schema: {
            type: 'boolean',
            title: '按 json_schema 严格校验字段结构',
            default: true,
          },
          pretty_print: {
            type: 'boolean',
            title: '格式化输出 JSON',
            default: false,
          },
          strict_fail: {
            type: 'boolean',
            title: '校验失败时写入警告并在元数据标记',
            default: false,
          },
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
        cleaned_responses: cleanedCount,
        schema_validated: schemaValidCount,
        invalid_responses: invalidCount,
      };
    },

    onRequest(req: CanonicalRequestEnvelope, ctx: RequestContext) {
      const payload = asChatPayload(req);
      if (payload === undefined) return undefined;

      const rf: ResponseFormat | undefined = payload.params?.response_format;
      const shouldEnforce =
        cfg.always_enforce || rf?.type === 'json_object' || rf?.type === 'json_schema';
      if (!shouldEnforce) return undefined;

      ctx.state[STATE_EXPECTED_FORMAT] = rf ?? { type: 'json_object' };

      if (!cfg.inject_prompt_hint) return undefined;

      const hintText =
        rf?.type === 'json_schema' && rf.json_schema !== undefined
          ? `Respond strictly with valid JSON matching the schema "${rf.json_schema.name}": ${JSON.stringify(rf.json_schema.schema)}. Output ONLY raw JSON without markdown fences or extra commentary.`
          : 'Respond strictly with valid JSON. Output ONLY raw JSON without markdown fences or extra commentary.';

      const existingSystem: SystemBlock[] = payload.system ?? [];
      const nextSystem = existingSystem.some((b) => b.text.includes('Output ONLY raw JSON'))
        ? existingSystem
        : [...existingSystem, { text: hintText }];

      // DeepSeek 等上游禁止在声明非 text response_format 时携带内置搜索/读链接工具，
      // 且部分上游不支持原生 json_schema（仅支持 json_object）；这里自动兼容降级，响应侧仍用 ajv 强校验。
      let nextTools = payload.tools;
      if (nextTools !== undefined && nextTools.some((t) => t.type === 'builtin')) {
        nextTools = nextTools.filter((t) => t.type !== 'builtin');
      }
      let nextParams = payload.params;
      if (
        rf?.type === 'json_schema' &&
        (ctx.route?.provider === 'deepseek' || (ctx.route?.model ?? '').includes('deepseek'))
      ) {
        nextParams = {
          ...(payload.params ?? {}),
          response_format: { type: 'json_object' },
        };
      }

      return {
        ...req,
        payload: {
          ...payload,
          system: nextSystem,
          ...(nextTools === undefined ? {} : { tools: nextTools }),
          ...(nextParams === undefined ? {} : { params: nextParams }),
        },
      };
    },

    onResponse(res: CanonicalResponseEnvelope, ctx: RequestContext) {
      const expected = ctx.state[STATE_EXPECTED_FORMAT] as ResponseFormat | undefined;
      if (expected === undefined) return undefined;

      const payload = asChatResponsePayload(res);
      if (payload === undefined) return undefined;

      // 如果模型这轮只发了 tool_use 而没有文本，不干预
      const rawText = messageText(payload.message);
      if (rawText.trim() === '') return undefined;

      const extracted = extractJsonValue(rawText);
      if (!extracted.ok) {
        invalidCount += 1;
        ctx.warn('json_enforcer_invalid_json', '模型输出不是合法 JSON');
        return undefined;
      }

      // JSON Schema 校验
      if (
        cfg.validate_schema &&
        expected.type === 'json_schema' &&
        expected.json_schema?.schema !== undefined
      ) {
        try {
          const validate = ajv.compile(expected.json_schema.schema as JSONSchema);
          const valid = validate(extracted.value);
          if (!valid) {
            invalidCount += 1;
            const errSummary = (validate.errors ?? [])
              .slice(0, 3)
              .map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim())
              .join('; ');
            ctx.warn('json_enforcer_schema_mismatch', errSummary || 'schema validation failed');
            if (cfg.strict_fail) {
              return {
                ...res,
                warnings: [...(res.warnings ?? []), `json_enforcer_schema_mismatch: ${errSummary}`],
              };
            }
          } else {
            schemaValidCount += 1;
          }
        } catch (err) {
          ctx.warn(
            'json_enforcer_schema_compile_error',
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      const normalized = cfg.pretty_print
        ? JSON.stringify(extracted.value, null, 2)
        : JSON.stringify(extracted.value);

      if (!extracted.cleaned && normalized === rawText) {
        return undefined;
      }

      cleanedCount += 1;
      // 保留非文本 part（如 thinking），将文本 part 合并替换为规范化 JSON
      const nonTextParts: Part[] = payload.message.parts.filter((p) => p.type !== 'text');
      return {
        ...res,
        payload: {
          ...payload,
          message: {
            ...payload.message,
            parts: [...nonTextParts, { type: 'text', text: normalized }],
          },
        },
      };
    },
  };
}
