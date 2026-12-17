/**
 * plugins/builtin/tool-calling-fix.ts —— Tool Calling Schema Sanitize 与参数修补插件。
 *
 * 痛点：Google Gemini 等上游对 FunctionDeclaration 的 JSON Schema 校验极其严格，
 * 下游客户端（OpenCode / MCP / Zod / Pydantic 生成的 schema）常携带 `$schema`、
 * `$defs/$ref`、`additionalProperties`、`anyOf[..., {type:'null'}]`、`const`、`default`、
 * 空 `required` 或无效 `required` 键，发给上游直接 400。
 *
 * 职责：
 *   1. 请求侧 `onRequest`：
 *      - 递归 sanitize 所有 `FunctionTool.parameters`（及可选 `response_format.json_schema.schema`）；
 *      - `target_mode: 'auto'` 时，Gemini 上游自动切 `gemini_strict`，其余上游走 `standard`；
 *      - 自动展开本地 `#/$defs/` 与 `#/definitions/` 的 `$ref`（带防环保护）；
 *      - 简化 nullable 联合类型、`const` → `enum`、清理非法 `required`、补齐 `array.items`；
 *      - 可选将剥离的约束（如 `pattern`/`default`/`minLength`）附加到 `description`，不丢语义；
 *      - 合法化工具名（`^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$`），并在响应侧透明映射回客户端原名。
 *   2. 响应侧 `onResponse`：
 *      - 还原被重命名的工具名；
 *      - 当上游返回的 `ToolUsePart` 参数 JSON 轻微损坏（尾逗号、围栏、缺闭合括号）时尝试修复。
 */

import type {
  CanonicalRequestEnvelope,
  CanonicalResponseEnvelope,
  CanonicalTool,
  FunctionTool,
  JSONSchema,
  Part,
  Plugin,
  RequestContext,
  ToolUsePart,
} from '../../ir/index.js';
import { asChatPayload, asChatResponsePayload } from '../../ir/index.js';
import { COMMON_SCOPE_SCHEMA_PROPERTIES, readBool, readStr } from './shared.js';

export type SchemaTargetMode = 'auto' | 'gemini_strict' | 'standard';

export interface ToolCallingFixConfig {
  target_mode: SchemaTargetMode;
  preserve_constraints_in_description: boolean;
  sanitize_response_schema: boolean;
  sanitize_tool_names: boolean;
  repair_tool_arguments: boolean;
}

const DEFAULT_CONFIG: ToolCallingFixConfig = {
  target_mode: 'auto',
  preserve_constraints_in_description: true,
  sanitize_response_schema: true,
  sanitize_tool_names: true,
  repair_tool_arguments: true,
};

const STATE_TOOL_NAME_MAP = 'tool_calling_fix_name_map';

const ALWAYS_STRIP_KEYS = new Set([
  '$schema',
  '$id',
  '$comment',
  '$defs',
  'definitions',
  '$vocabulary',
  '$dynamicRef',
  '$dynamicAnchor',
  'examples',
  'readOnly',
  'writeOnly',
  'deprecated',
  'contentEncoding',
  'contentMediaType',
]);

const GEMINI_STRIP_KEYS = new Set([
  'additionalProperties',
  'patternProperties',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
  'default',
  'minProperties',
  'maxProperties',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'uniqueItems',
  'minContains',
  'maxContains',
  'dependentRequired',
  'dependentSchemas',
  'if',
  'then',
  'else',
  'not',
  'title',
]);

const CONSTRAINT_HINT_KEYS = [
  'default',
  'pattern',
  'minLength',
  'maxLength',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
] as const;

function parseConfig(raw: Record<string, unknown>): ToolCallingFixConfig {
  const modeRaw = readStr(raw, 'target_mode', DEFAULT_CONFIG.target_mode);
  const target_mode: SchemaTargetMode =
    modeRaw === 'gemini_strict' || modeRaw === 'standard' ? modeRaw : 'auto';
  return {
    target_mode,
    preserve_constraints_in_description: readBool(
      raw,
      'preserve_constraints_in_description',
      DEFAULT_CONFIG.preserve_constraints_in_description,
    ),
    sanitize_response_schema: readBool(
      raw,
      'sanitize_response_schema',
      DEFAULT_CONFIG.sanitize_response_schema,
    ),
    sanitize_tool_names: readBool(raw, 'sanitize_tool_names', DEFAULT_CONFIG.sanitize_tool_names),
    repair_tool_arguments: readBool(
      raw,
      'repair_tool_arguments',
      DEFAULT_CONFIG.repair_tool_arguments,
    ),
  };
}

function resolveLocalRef(root: Record<string, unknown>, ref: string): Record<string, unknown> | undefined {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = root;
  for (const seg of parts) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur !== null && typeof cur === 'object' && !Array.isArray(cur)
    ? (cur as Record<string, unknown>)
    : undefined;
}

function isNullSchema(node: unknown): boolean {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
  const rec = node as Record<string, unknown>;
  return rec['type'] === 'null' || rec['const'] === null;
}

/** 递归清洗 JSON Schema，返回新对象（不原地修改）。 */
export function sanitizeJsonSchema(
  schema: JSONSchema,
  opts: { geminiStrict: boolean; preserveHints: boolean },
): JSONSchema {
  const root = schema as Record<string, unknown>;

  function walk(node: unknown, visitedRefs: Set<string>, depth: number): Record<string, unknown> {
    if (depth > 24 || node === null || typeof node !== 'object' || Array.isArray(node)) {
      return { type: 'object' };
    }
    let src = node as Record<string, unknown>;

    // 1. 展开本地 $ref（带环检测）
    if (typeof src['$ref'] === 'string') {
      const ref = src['$ref'];
      if (!visitedRefs.has(ref)) {
        const target = resolveLocalRef(root, ref);
        if (target !== undefined) {
          const nextVisited = new Set(visitedRefs);
          nextVisited.add(ref);
          const { $ref: _drop, ...siblings } = src;
          src = { ...target, ...siblings };
          return walk(src, nextVisited, depth + 1);
        }
      }
      // 无法解析或存在循环：降级为通用 object
      return {
        type: 'object',
        ...(typeof src['description'] === 'string' ? { description: src['description'] } : {}),
      };
    }

    // 2. 处理 anyOf / oneOf 中的 nullable 联合（如 [{ type: "string" }, { type: "null" }]）
    for (const unionKey of ['anyOf', 'oneOf'] as const) {
      const variants = src[unionKey];
      if (Array.isArray(variants) && variants.length > 0) {
        const nonNull = variants.filter((v) => !isNullSchema(v));
        const hadNull = nonNull.length < variants.length;
        if (nonNull.length === 1) {
          const base = walk(nonNull[0], visitedRefs, depth + 1);
          const merged: Record<string, unknown> = { ...base };
          if (typeof src['description'] === 'string' && merged['description'] === undefined) {
            merged['description'] = src['description'];
          }
          if (hadNull) merged['nullable'] = true;
          return merged;
        }
        if (opts.geminiStrict && nonNull.length > 1) {
          // Gemini 对复杂 anyOf 支持很差：如果是纯字面量 enum 合并，否则取第一个主分支
          const base = walk(nonNull[0], visitedRefs, depth + 1);
          if (hadNull) base['nullable'] = true;
          if (typeof src['description'] === 'string' && base['description'] === undefined) {
            base['description'] = src['description'];
          }
          return base;
        }
      }
    }

    // 3. 合并 allOf（扁平化 properties / required）
    if (Array.isArray(src['allOf']) && src['allOf'].length > 0) {
      const mergedProps: Record<string, unknown> = {};
      const mergedReq = new Set<string>();
      let mergedDesc = typeof src['description'] === 'string' ? src['description'] : undefined;
      for (const item of src['allOf']) {
        const resolved = walk(item, visitedRefs, depth + 1);
        if (
          resolved['properties'] !== null &&
          typeof resolved['properties'] === 'object' &&
          !Array.isArray(resolved['properties'])
        ) {
          Object.assign(mergedProps, resolved['properties']);
        }
        if (Array.isArray(resolved['required'])) {
          for (const r of resolved['required']) {
            if (typeof r === 'string') mergedReq.add(r);
          }
        }
        if (mergedDesc === undefined && typeof resolved['description'] === 'string') {
          mergedDesc = resolved['description'];
        }
      }
      const { allOf: _drop, ...rest } = src;
      src = {
        ...rest,
        type: rest['type'] ?? 'object',
        ...(Object.keys(mergedProps).length > 0
          ? {
              properties: {
                ...mergedProps,
                ...((rest['properties'] as Record<string, unknown> | undefined) ?? {}),
              },
            }
          : {}),
        ...(mergedReq.size > 0
          ? {
              required: [
                ...new Set([
                  ...mergedReq,
                  ...((Array.isArray(rest['required']) ? rest['required'] : []) as string[]),
                ]),
              ],
            }
          : {}),
        ...(mergedDesc === undefined ? {} : { description: mergedDesc }),
      };
    }

    const out: Record<string, unknown> = {};
    const hints: string[] = [];

    for (const [k, v] of Object.entries(src)) {
      if (ALWAYS_STRIP_KEYS.has(k)) continue;
      if (opts.geminiStrict && GEMINI_STRIP_KEYS.has(k)) {
        if (
          opts.preserveHints &&
          (CONSTRAINT_HINT_KEYS as readonly string[]).includes(k) &&
          v !== undefined
        ) {
          hints.push(`${k}=${JSON.stringify(v)}`);
        }
        continue;
      }
      out[k] = v;
    }

    // 4. 处理 type: ["string", "null"] 等数组形态
    if (Array.isArray(out['type'])) {
      const types = (out['type'] as unknown[]).filter((t): t is string => typeof t === 'string');
      const nonNullTypes = types.filter((t) => t !== 'null');
      if (types.includes('null')) {
        out['nullable'] = true;
      }
      if (opts.geminiStrict || nonNullTypes.length === 1) {
        out['type'] = nonNullTypes[0] ?? 'string';
      } else if (nonNullTypes.length > 0) {
        out['type'] = nonNullTypes;
      } else {
        out['type'] = 'string';
      }
    }

    // 5. const → enum
    if ('const' in out) {
      const cVal = out['const'];
      delete out['const'];
      if (cVal === null) {
        out['nullable'] = true;
      } else {
        out['enum'] = [cVal];
        if (out['type'] === undefined) {
          const inferred = typeof cVal;
          if (inferred === 'string' || inferred === 'number' || inferred === 'boolean') {
            out['type'] = inferred;
          }
        }
      }
    }

    // 6. Gemini 严格要求 enum 元素与 type 匹配（尤其 string enum）
    if (opts.geminiStrict && Array.isArray(out['enum'])) {
      const enumVals = out['enum'] as unknown[];
      if (out['type'] === undefined && enumVals.length > 0) {
        out['type'] = 'string';
      }
      if (out['type'] === 'string') {
        out['enum'] = enumVals.map((v) => (typeof v === 'string' ? v : String(v)));
      }
    }

    // 7. 递归清洗 properties & 校验 required
    if (
      out['properties'] !== null &&
      typeof out['properties'] === 'object' &&
      !Array.isArray(out['properties'])
    ) {
      const rawProps = out['properties'] as Record<string, unknown>;
      const cleanProps: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(rawProps)) {
        cleanProps[pk] = walk(pv, visitedRefs, depth + 1);
      }
      out['properties'] = cleanProps;
      if (out['type'] === undefined) out['type'] = 'object';

      if (Array.isArray(out['required'])) {
        const validReq = (out['required'] as unknown[]).filter(
          (r): r is string => typeof r === 'string' && Object.prototype.hasOwnProperty.call(cleanProps, r),
        );
        if (validReq.length > 0) {
          out['required'] = [...new Set(validReq)];
        } else {
          delete out['required'];
        }
      }
    } else if (Array.isArray(out['required'])) {
      delete out['required'];
    }

    // 8. 递归清洗 array items（Gemini 要求 array 必带 items）
    if (out['type'] === 'array') {
      if (out['items'] === undefined) {
        out['items'] = { type: 'string' };
      } else if (Array.isArray(out['items'])) {
        out['items'] =
          out['items'].length > 0 ? walk(out['items'][0], visitedRefs, depth + 1) : { type: 'string' };
      } else {
        out['items'] = walk(out['items'], visitedRefs, depth + 1);
      }
    }

    // 9. 递归清洗剩余的 anyOf / oneOf（非 geminiStrict）
    for (const unionKey of ['anyOf', 'oneOf'] as const) {
      if (Array.isArray(out[unionKey])) {
        out[unionKey] = (out[unionKey] as unknown[]).map((v) => walk(v, visitedRefs, depth + 1));
      }
    }

    // 10. 附加保留的约束提示到 description
    if (hints.length > 0) {
      const hintStr = `[constraints: ${hints.join(', ')}]`;
      out['description'] =
        typeof out['description'] === 'string' && out['description'].trim() !== ''
          ? `${out['description']} ${hintStr}`
          : hintStr;
    }

    return out;
  }

  return walk(root, new Set<string>(), 0) as JSONSchema;
}

/** 合法化工具名：仅保留 [a-zA-Z0-9_-]（兼容 OpenAI/DeepSeek/Gemini 共同子集），首字符为字母或下划线，最长 64。 */
export function sanitizeToolName(name: string): string {
  let clean = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (clean.length === 0 || !/^[a-zA-Z_]/.test(clean)) {
    clean = `fn_${clean}`;
  }
  return clean.slice(0, 64);
}

/** 尝试修复轻度损坏的 tool_use JSON 参数串。 */
export function tryRepairJsonObject(raw: string): Record<string, unknown> | undefined {
  let text = raw.trim();
  if (text === '') return undefined;

  // 去掉 markdown 围栏
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fenceMatch !== null) text = fenceMatch[1]!.trim();

  // 去掉对象/数组闭合前的尾逗号
  const tryParse = (s: string): Record<string, unknown> | undefined => {
    try {
      const parsed: unknown = JSON.parse(s);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
    return undefined;
  };

  const direct = tryParse(text);
  if (direct !== undefined) return direct;

  const noTrailingComma = text.replace(/,\s*([}\]])/g, '$1');
  const parsed2 = tryParse(noTrailingComma);
  if (parsed2 !== undefined) return parsed2;

  // 尝试补齐截断的闭合花括号
  const openBraces = (noTrailingComma.match(/\{/g) ?? []).length;
  const closeBraces = (noTrailingComma.match(/\}/g) ?? []).length;
  if (openBraces > closeBraces && openBraces - closeBraces <= 3) {
    const padded = noTrailingComma + '}'.repeat(openBraces - closeBraces);
    const parsed3 = tryParse(padded);
    if (parsed3 !== undefined) return parsed3;
  }
  return undefined;
}

export function createToolCallingFixPlugin(): Plugin {
  let cfg: ToolCallingFixConfig = { ...DEFAULT_CONFIG };
  let schemasSanitized = 0;
  let argsRepaired = 0;

  return {
    manifest: {
      name: 'tool-calling-fix',
      title: 'Tool Calling Schema 清洗与修补',
      description:
        '清洗下游发来的工具 JSON Schema（展开 $ref、移除 Gemini 拒绝的关键字、简化 nullable），并修补异常工具参数。',
      version: '1.0.0',
      hooks: ['onRequest', 'onResponse'],
      mount_targets: ['data_plane'],
      order: 25,
      config_schema: {
        type: 'object',
        properties: {
          target_mode: {
            type: 'string',
            enum: ['auto', 'gemini_strict', 'standard'],
            title: '清洗严格级别',
            default: 'auto',
          },
          preserve_constraints_in_description: {
            type: 'boolean',
            title: '将剥离的约束写入 description',
            default: true,
          },
          sanitize_response_schema: {
            type: 'boolean',
            title: '同步清洗 response_format.json_schema',
            default: true,
          },
          sanitize_tool_names: {
            type: 'boolean',
            title: '合法化工具名并在响应侧还原',
            default: true,
          },
          repair_tool_arguments: {
            type: 'boolean',
            title: '自动修复轻度损坏的工具调用 JSON 参数',
            default: true,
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
        schemas_sanitized: schemasSanitized,
        args_repaired: argsRepaired,
        target_mode: cfg.target_mode,
      };
    },

    onRequest(req: CanonicalRequestEnvelope, ctx: RequestContext) {
      const payload = asChatPayload(req);
      if (payload === undefined) return undefined;

      const geminiStrict =
        cfg.target_mode === 'gemini_strict' ||
        (cfg.target_mode === 'auto' &&
          (ctx.provider_format === 'gemini.generateContent' ||
            (ctx.route?.provider ?? '').startsWith('gemini')));

      let changed = false;
      const renameMap = new Map<string, string>(); // sanitized -> original
      let nextTools: CanonicalTool[] | undefined = payload.tools;

      if (payload.tools !== undefined && payload.tools.length > 0) {
        nextTools = payload.tools.map((tool) => {
          if (tool.type !== 'function') return tool;
          const fnTool = tool as FunctionTool;
          const sanitizedParams = sanitizeJsonSchema(fnTool.parameters, {
            geminiStrict,
            preserveHints: cfg.preserve_constraints_in_description,
          });
          let nextName = fnTool.name;
          if (cfg.sanitize_tool_names) {
            const cleanName = sanitizeToolName(fnTool.name);
            if (cleanName !== fnTool.name) {
              nextName = cleanName;
              renameMap.set(cleanName, fnTool.name);
            }
          }
          const paramsChanged =
            JSON.stringify(sanitizedParams) !== JSON.stringify(fnTool.parameters);
          if (paramsChanged || nextName !== fnTool.name) {
            changed = true;
            schemasSanitized += 1;
            return {
              ...fnTool,
              name: nextName,
              parameters: sanitizedParams,
            };
          }
          return tool;
        });
      }

      if (renameMap.size > 0) {
        ctx.state[STATE_TOOL_NAME_MAP] = Object.fromEntries(renameMap);
      }

      // 同步更新 tool_choice 中被引用的工具名；若强制指定具体函数工具，剥离冲突的 builtin 工具（如 DeepSeek 禁止 forced tool_choice 与 deepseek_web_search 同传）
      let nextToolChoice = payload.tool_choice;
      if (
        typeof nextToolChoice === 'object' &&
        nextToolChoice !== null &&
        nextToolChoice.type === 'tool'
      ) {
        if (renameMap.size > 0) {
          const clean = sanitizeToolName(nextToolChoice.name);
          if (clean !== nextToolChoice.name) {
            nextToolChoice = { type: 'tool', name: clean };
          }
        }
        if (nextTools !== undefined && nextTools.some((t) => t.type === 'builtin')) {
          nextTools = nextTools.filter((t) => t.type !== 'builtin');
          changed = true;
        }
      }

      // 可选：同步清洗 response_format.json_schema.schema
      let nextParams = payload.params;
      if (
        cfg.sanitize_response_schema &&
        payload.params?.response_format?.type === 'json_schema' &&
        payload.params.response_format.json_schema !== undefined
      ) {
        const origSchema = payload.params.response_format.json_schema.schema;
        const cleanSchema = sanitizeJsonSchema(origSchema, {
          geminiStrict,
          preserveHints: cfg.preserve_constraints_in_description,
        });
        if (JSON.stringify(cleanSchema) !== JSON.stringify(origSchema)) {
          changed = true;
          schemasSanitized += 1;
          nextParams = {
            ...payload.params,
            response_format: {
              ...payload.params.response_format,
              json_schema: {
                ...payload.params.response_format.json_schema,
                schema: cleanSchema,
              },
            },
          };
        }
      }

      if (!changed) return undefined;
      return {
        ...req,
        payload: {
          ...payload,
          ...(nextTools === undefined ? {} : { tools: nextTools }),
          ...(nextToolChoice === undefined ? {} : { tool_choice: nextToolChoice }),
          ...(nextParams === undefined ? {} : { params: nextParams }),
        },
      };
    },

    onResponse(res: CanonicalResponseEnvelope, ctx: RequestContext) {
      const payload = asChatResponsePayload(res);
      if (payload === undefined) return undefined;

      const renameMap = ctx.state[STATE_TOOL_NAME_MAP] as Record<string, string> | undefined;
      let changed = false;

      const nextParts: Part[] = payload.message.parts.map((part) => {
        if (part.type !== 'tool_use') return part;
        let nextPart: ToolUsePart = part;

        if (renameMap !== undefined && renameMap[part.name] !== undefined) {
          nextPart = { ...nextPart, name: renameMap[part.name]! };
          changed = true;
        }

        if (
          cfg.repair_tool_arguments &&
          typeof nextPart.raw_arguments === 'string' &&
          nextPart.raw_arguments.trim() !== '' &&
          Object.keys(nextPart.input).length === 0
        ) {
          const repaired = tryRepairJsonObject(nextPart.raw_arguments);
          if (repaired !== undefined) {
            nextPart = { ...nextPart, input: repaired };
            changed = true;
            argsRepaired += 1;
            ctx.warn('tool_calling_fix_repaired_args', nextPart.name);
          }
        }
        return nextPart;
      });

      if (!changed) return undefined;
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
  };
}
