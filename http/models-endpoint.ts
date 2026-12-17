/**
 * http/models-endpoint.ts —— `GET /v1/models` 与 `GET /v1/models/{id}` 的 HTTP 处理器。
 *
 * ## 端点语义
 *
 * - `GET /v1/models`：OpenAI 兼容列表（`{object:"list", data:[…]}`）+ 扩展字段 + 查询
 *   过滤/排序（见 catalog/query.ts）。
 * - `GET /v1/models/{id}`：OpenAI 兼容详情（直接返回模型对象，不包 list 信封——与
 *   OpenAI `models.retrieve()` 一致）。找不到 → 404；已退役 → 404 且**解释为什么**
 *   （退役公告 + 被谁接管），因为 DeepSeek 实测退役名仍被上游静默重路由，一个干巴巴的
 *   not_found 会让人以为是网关漏了。
 * - `GET|POST /ag/models/sync`：管理员触发同步（token 门禁）。GET 返回状态，POST 触发。
 *
 * ## 为什么独立于 http/server.ts 的路由表
 *
 * server.ts 的 `ROUTES` 是「POST + 客户端格式」的推理端点；模型目录是**元数据面**，
 * 不进出 pipeline（S0–S10 一条阶段都不跑）。把它做成注入的 `ModelsEndpoints` 端口，
 * server.ts 只负责"路径匹配 → 调端口 → 写响应"，不需要知道目录的存在。
 *
 * ## 管理员门禁
 *
 * 令牌经 `GatewayConfig.adminToken`（只从 `AG_ADMIN_TOKEN` 环境变量读，值不进日志、
 * 不进 trace、不落盘）注入；未配置时**拒绝一切管理员请求**（503）而不是放行——"没配
 * 令牌"和"令牌不对"必须可区分，否则一次部署遗漏就变成公开的同步触发口。比较用
 * `timingSafeEqual`，避免时序侧信道。
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { ModelCatalog } from '../catalog/index.js';
import { ModelQueryError } from '../catalog/index.js';
import { parseModelQuery } from '../catalog/query.js';
import type { ModelSyncService } from '../catalog/sync.js';

/** 一个 HTTP 处理结果（server.ts 只负责 writeHead + end）。 */
export interface ModelsEndpointResult {
  status: number;
  body: unknown;
}

/** 呼叫方 Virtual Key 的可见性范围（缺省/空数组 = 不限）。 */
export interface ModelAccessScope {
  allowed_providers?: readonly string[];
  allowed_models?: readonly string[];
  allowed_modalities?: readonly string[];
}

export interface ModelsEndpoints {
  listModels(query: URLSearchParams, scope?: ModelAccessScope): Promise<ModelsEndpointResult>;
  getModel(id: string, scope?: ModelAccessScope): Promise<ModelsEndpointResult>;
  adminModelsSync(request: {
    method: 'GET' | 'POST';
    authorization?: string;
    adminTokenHeader?: string;
  }): Promise<ModelsEndpointResult>;
  /** 启动时同步（可关；由 startHttpServer 在 listen 前 await）。 */
  start(): Promise<void>;
}

export interface ModelsEndpointOptions {
  catalog: ModelCatalog;
  sync: ModelSyncService;
  /** 管理员令牌（缺省 = 拒绝一切管理员请求）。 */
  adminToken?: string;
  /** `/v1/models` 是否附带扩展元数据与跨客户端兼容字段（默认 true）。 */
  extendedMetadata?: () => boolean;
}

function projectModelItemForClient(
  item: Record<string, unknown>,
  extended: boolean,
): Record<string, unknown> {
  const nsIds = Array.isArray(item['namespaced_ids'])
    ? item['namespaced_ids'].filter((v): v is string => typeof v === 'string' && v !== '')
    : [];
  const effectiveId = nsIds[0] ?? item['id'];
  if (!extended) {
    return {
      id: effectiveId,
      object: item['object'] ?? 'model',
      ...(item['created'] !== undefined ? { created: item['created'] } : {}),
      ...(item['owned_by'] !== undefined ? { owned_by: item['owned_by'] } : {}),
    };
  }
  const ctx = typeof item['context_window'] === 'number' ? item['context_window'] : undefined;
  const maxOut =
    typeof item['max_output_tokens'] === 'number' ? item['max_output_tokens'] : undefined;
  const inMod = Array.isArray(item['input_modalities']) ? item['input_modalities'] : undefined;
  const outMod = Array.isArray(item['output_modalities']) ? item['output_modalities'] : undefined;
  return {
    ...item,
    id: effectiveId,
    ...(item['name'] === undefined && typeof effectiveId === 'string' ? { name: effectiveId } : {}),
    ...(ctx !== undefined && item['context_length'] === undefined ? { context_length: ctx } : {}),
    ...(maxOut !== undefined && item['max_tokens'] === undefined ? { max_tokens: maxOut } : {}),
    ...(ctx !== undefined || maxOut !== undefined
      ? {
          limit: {
            ...(ctx !== undefined ? { context: ctx } : {}),
            ...(maxOut !== undefined ? { output: maxOut } : {}),
          },
        }
      : {}),
    ...(inMod !== undefined || outMod !== undefined
      ? {
          architecture: {
            ...(inMod !== undefined ? { input_modalities: inMod } : {}),
            ...(outMod !== undefined ? { output_modalities: outMod } : {}),
          },
        }
      : {}),
  };
}

function matchesModelPattern(candidate: string, pattern: string): boolean {
  if (pattern === '*' || pattern === candidate) return true;
  if (pattern.endsWith('*')) {
    return candidate.startsWith(pattern.slice(0, -1));
  }
  return false;
}

function isModelVisibleToScope(
  item: Record<string, unknown>,
  scope: ModelAccessScope | undefined,
): boolean {
  if (scope === undefined) return true;

  // 1. provider 白名单
  const allowedProviders = scope.allowed_providers;
  if (allowedProviders !== undefined && allowedProviders.length > 0) {
    const allowedSet = new Set(allowedProviders);
    const provider = typeof item['provider'] === 'string' ? item['provider'] : undefined;
    const targetProviders = Array.isArray(item['target_providers'])
      ? item['target_providers'].filter((v): v is string => typeof v === 'string')
      : [];
    if (provider === 'router') {
      // 路由图模型：至少有一个目标渠道在允许列表中才可见
      if (targetProviders.length === 0 || !targetProviders.some((p) => allowedSet.has(p))) {
        return false;
      }
    } else if (provider === undefined || !allowedSet.has(provider)) {
      return false;
    }
  }

  // 2. model 白名单（匹配原始 id 或任意 namespaced_id / alias）
  const allowedModels = scope.allowed_models;
  if (allowedModels !== undefined && allowedModels.length > 0) {
    const candidates: string[] = [];
    if (typeof item['id'] === 'string') candidates.push(item['id']);
    if (Array.isArray(item['namespaced_ids'])) {
      for (const ns of item['namespaced_ids']) {
        if (typeof ns === 'string' && ns !== '') candidates.push(ns);
      }
    }
    if (Array.isArray(item['aliases'])) {
      for (const al of item['aliases']) {
        if (typeof al === 'string' && al !== '') candidates.push(al);
      }
    }
    const hit = candidates.some((c) => allowedModels.some((pat) => matchesModelPattern(c, pat)));
    if (!hit) return false;
  }

  // 3. modality 白名单
  const allowedModalities = scope.allowed_modalities;
  if (allowedModalities !== undefined && allowedModalities.length > 0) {
    const allowedModSet = new Set(allowedModalities);
    const mods = Array.isArray(item['modalities'])
      ? item['modalities'].filter((v): v is string => typeof v === 'string')
      : [];
    if (mods.length > 0 && !mods.some((m) => allowedModSet.has(m))) {
      return false;
    }
  }

  return true;
}

export function createModelsEndpoints(options: ModelsEndpointOptions): ModelsEndpoints {
  const { catalog, sync, adminToken, extendedMetadata } = options;
  const isExtended = () => (extendedMetadata ? extendedMetadata() : true);

  return {
    async listModels(
      query: URLSearchParams,
      scope?: ModelAccessScope,
    ): Promise<ModelsEndpointResult> {
      let parsed;
      try {
        parsed = parseModelQuery(query);
      } catch (err) {
        if (err instanceof ModelQueryError) {
          return { status: 400, body: errorBody(err.message, 'invalid_request_error') };
        }
        throw err;
      }
      try {
        let predicateCalled = false;
        const scopePredicate =
          scope === undefined
            ? undefined
            : (r: unknown) => {
                predicateCalled = true;
                return isModelVisibleToScope(r as Record<string, unknown>, scope);
              };
        const response = await catalog.list(parsed, scopePredicate);
        const ext = isExtended();
        const visible = predicateCalled
          ? response.data
          : response.data.filter((m) =>
              isModelVisibleToScope(m as unknown as Record<string, unknown>, scope),
            );
        const total =
          visible.length !== response.data.length ? visible.length : response.total;
        return {
          status: 200,
          body: {
            ...response,
            ...(total === undefined ? {} : { total }),
            data: visible.map((m) =>
              projectModelItemForClient(m as unknown as Record<string, unknown>, ext),
            ),
          },
        };
      } catch (err) {
        // 双保险：目录承诺不抛（各层失败都已降级），到这里说明是真 bug
        return { status: 500, body: errorBody(describe(err), 'internal_error') };
      }
    },

    async getModel(id: string, scope?: ModelAccessScope): Promise<ModelsEndpointResult> {
      const decoded = decodeURIComponent(id);
      if (decoded === '') {
        return { status: 400, body: errorBody('模型 id 不能为空', 'invalid_request_error') };
      }
      let record = await catalog.get(decoded);
      if (record === undefined) {
        const listRes = await catalog.list({});
        const hit = listRes.data.find(
          (m) => Array.isArray(m.namespaced_ids) && m.namespaced_ids.includes(decoded),
        );
        if (hit !== undefined) {
          record = await catalog.get(hit.id, hit.provider);
        }
      }
      if (
        record === undefined ||
        !isModelVisibleToScope(record as unknown as Record<string, unknown>, scope)
      ) {
        return {
          status: 404,
          body: errorBody(`模型不存在: ${decoded}`, 'invalid_request_error', 'model_not_found'),
        };
      }
      if (record.retired !== undefined) {
        // 退役别名不提供服务；解释清楚比一个干 404 有用（上游会静默重路由，见
        // providers/deepseek/catalog-metadata.ts 的 DEEPSEEK_RETIRED_MODELS）
        const succeeded = record.retired.succeeded_by;
        return {
          status: 404,
          body: errorBody(
            `模型 ${decoded} 已于 ${record.retired.retired_at} 退役：${record.retired.note}` +
              (succeeded === undefined ? '' : ` 请改用 ${succeeded}。`),
            'invalid_request_error',
            'model_not_found',
          ),
        };
      }
      return { status: 200, body: record };
    },

    async adminModelsSync(request): Promise<ModelsEndpointResult> {
      if (adminToken === undefined || adminToken === '') {
        return {
          status: 503,
          body: errorBody(
            '管理员令牌未配置（环境变量 AG_ADMIN_TOKEN）；拒绝一切管理员操作',
            'admin_token_not_configured',
          ),
        };
      }
      const presented = request.adminTokenHeader ?? bearer(request.authorization);
      if (presented === undefined || !safeEqual(presented, adminToken)) {
        return {
          status: 401,
          body: errorBody('管理员令牌缺失或不正确', 'unauthorized', 'admin_unauthorized'),
        };
      }
      if (request.method === 'GET') {
        return { status: 200, body: { object: 'models.sync.status', ...sync.status() } };
      }
      const report = await sync.syncNow('admin');
      const failed = report.sources.filter((s) => !s.ok);
      // 部分来源失败不算这次调用失败：last-known-good 仍在，端点照常可用
      return {
        status: 200,
        body: { object: 'models.sync.report', ...report, ok: failed.length === 0 },
      };
    },

    async start(): Promise<void> {
      await sync.start();
    },
  };
}

/** OpenAI 形状的错误体（客户端 SDK 按 `error.message` / `error.type` 取值）。 */
export function errorBody(
  message: string,
  type: string,
  code?: string,
): { error: { message: string; type: string; code?: string } } {
  return { error: { message, type, ...(code === undefined ? {} : { code }) } };
}

/** `Authorization: Bearer <token>` → token；不是 Bearer 形态返回 undefined。 */
function bearer(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match === null ? undefined : match[1].trim();
}

/** 定长比较（先 hash 再 timingSafeEqual，避免长度泄露也避免长度不等时抛错）。 */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
