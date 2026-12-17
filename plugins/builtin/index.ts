/**
 * plugins/builtin/index.ts —— 统一导出与装配全部内置数据面插件。
 */

import type { Plugin } from '../../ir/index.js';
import { createPromptCacheOptimizerPlugin } from './prompt-cache-optimizer.js';
import { createCompatFixerPlugin } from './compat-fixer.js';
import { createToolCallingFixPlugin } from './tool-calling-fix.js';
import { createJsonEnforcerPlugin } from './json-enforcer.js';
import { createPiiSecretGuardPlugin } from './pii-secret-guard.js';
import { createLoopBudgetGuardPlugin } from './loop-budget-guard.js';
import { createBuiltinWebToolsPlugin, type BuiltinWebToolsDeps } from './builtin-web-tools.js';

export { createPromptCacheOptimizerPlugin } from './prompt-cache-optimizer.js';
export { createCompatFixerPlugin } from './compat-fixer.js';
export {
  createToolCallingFixPlugin,
  sanitizeJsonSchema,
  sanitizeToolName,
  tryRepairJsonObject,
} from './tool-calling-fix.js';
export { createJsonEnforcerPlugin, extractJsonValue } from './json-enforcer.js';
export { createPiiSecretGuardPlugin } from './pii-secret-guard.js';
export { createLoopBudgetGuardPlugin } from './loop-budget-guard.js';
export {
  createBuiltinWebToolsPlugin,
  validatePublicHttpUrl,
  htmlToReadableText,
  parseDuckDuckGoHtml,
  type BuiltinWebToolsDeps,
} from './builtin-web-tools.js';

export interface BuiltinPluginEntry {
  plugin: Plugin;
  defaultEnabled: boolean;
  defaultConfig?: Record<string, unknown>;
}

/**
 * 创建全部 7 个内置数据面插件及推荐默认启停状态。
 *
 * 默认启停策略（安全保守，不破坏存量流量，Admin UI 可一键热切换，也可经 X-AG-Plugins 单请求开关）：
 *   - prompt-cache-optimizer：默认开启（无副作用，且无缝合并下游已有断点）
 *   - tool-calling-fix：默认开启（auto 模式，Gemini 严格清洗 + 其余标准清洗）
 *   - compat-fixer：默认开启（thinking_mode='passthrough'，仅修补会触发 400 的脏请求）
 *   - json-enforcer：默认开启（仅在请求显式声明 response_format=json_* 时激活）
 *   - loop-budget-guard：默认开启（仅激活死循环检测 6次/60s，RPM/预算默认 0 不限）
 *   - pii-secret-guard：默认关闭（涉及内容改写，由管理员按需或按 Virtual Key 开启）
 *   - builtin-web-tools：默认关闭（自动注入工具会触发多轮循环，按需全局/Key/Header 开启）
 */
export function createBuiltinDataPlanePlugins(
  webDeps: BuiltinWebToolsDeps = {},
): BuiltinPluginEntry[] {
  return [
    { plugin: createLoopBudgetGuardPlugin(), defaultEnabled: true },
    { plugin: createPiiSecretGuardPlugin(), defaultEnabled: false },
    { plugin: createCompatFixerPlugin(), defaultEnabled: true },
    { plugin: createPromptCacheOptimizerPlugin(), defaultEnabled: true },
    { plugin: createToolCallingFixPlugin(), defaultEnabled: true },
    { plugin: createBuiltinWebToolsPlugin(webDeps), defaultEnabled: false },
    { plugin: createJsonEnforcerPlugin(), defaultEnabled: true },
  ];
}
