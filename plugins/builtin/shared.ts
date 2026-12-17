/**
 * plugins/builtin/shared.ts —— 内置数据面插件共用辅助（配置 schema 作用域字段、类型安全读参）。
 */

import type { JSONSchema } from '../../ir/index.js';

/** 所有内置数据面插件共用的细粒度作用域配置 schema 属性（由 PluginHost 统一消费）。 */
export const COMMON_SCOPE_SCHEMA_PROPERTIES: Record<string, JSONSchema> = {
  scope_virtual_keys: {
    type: 'array',
    items: { type: 'string' },
    title: '生效 Virtual Key 列表',
    description: '留空表示对全部 Virtual Key 生效；支持 * 通配符。',
    default: [],
  },
  scope_providers: {
    type: 'array',
    items: { type: 'string' },
    title: '生效渠道列表',
    description: '留空表示对全部上游渠道生效（如 bingyan、deepseek、gemini-2）。',
    default: [],
  },
  scope_models: {
    type: 'array',
    items: { type: 'string' },
    title: '生效模型列表',
    description: '留空表示对全部模型生效；支持 * 通配符（如 deepseek-*）。',
    default: [],
  },
};

export function readBool(cfg: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const v = cfg[key];
  return typeof v === 'boolean' ? v : fallback;
}

export function readNum(
  cfg: Record<string, unknown>,
  key: string,
  fallback: number,
  min?: number,
  max?: number,
): number {
  const v = cfg[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  let n = v;
  if (min !== undefined && n < min) n = min;
  if (max !== undefined && n > max) n = max;
  return n;
}

export function readStr(cfg: Record<string, unknown>, key: string, fallback: string): string {
  const v = cfg[key];
  return typeof v === 'string' ? v : fallback;
}
