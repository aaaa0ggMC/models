/**
 * tests/virtual-key-scope-and-routing.test.ts
 *
 * 验证：
 * 1. `GET /v1/models` 与 `GET /v1/models/{id}` 严格按 Virtual Key 的
 *    `allowed_providers` / `allowed_models` / `allowed_modalities` 过滤
 *    （含路由图模型的 `target_providers` 可见性判定）；
 * 2. `createHttpServer` 鉴权后将 `allowed_providers` / `allowed_models` /
 *    `allowed_modalities` 传给 `/v1/models` 端点；
 * 3. `S2Route` 在 `allowed_providers` 启用时，过滤整张 `attempt_plan`（含主节点
 *    与所有 fallback 节点），防止路由图在主节点失败时回退到未授权 provider。
 */

import { describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { Buffer } from 'node:buffer';
import { createHttpServer } from '../http/server.js';
import { createModelsEndpoints } from '../http/models-endpoint.js';
import { S2Route } from '../gateway-core/pipeline/stages/s2-route.js';
import { MutableRequestContext } from '../gateway-core/context.js';
import type { PipelineDeps, PipelineState } from '../gateway-core/pipeline/types.js';
import type { PipelineRunner } from '../gateway-core/pipeline/runner.js';
import { ModelCatalog, type CanonicalModelRecord } from '../catalog/index.js';
import type { ModelSyncService } from '../catalog/sync.js';
import { MemoryMetrics, type Clock } from '../di/index.js';

const NOW = 1_800_000_000_000;
const clock: Clock = { now: () => NOW };

function makeModel(overrides: Partial<CanonicalModelRecord> & { id: string; provider: string }): CanonicalModelRecord {
  return {
    object: 'model',
    created: Math.floor(NOW / 1000),
    owned_by: overrides.provider,
    canonical_id: overrides.id,
    display_name: overrides.id,
    modalities: ['chat'],
    input_modalities: ['text'],
    output_modalities: ['text'],
    status: 'active',
    capabilities: {
      streaming: true,
      tool_calling: true,
      reasoning: false,
      structured_output: false,
      vision: false,
    },
    ...overrides,
  };
}

function makeFakeCatalog(records: CanonicalModelRecord[]): ModelCatalog {
  return {
    async list() {
      return { object: 'list', data: records };
    },
    async get(id: string) {
      return records.find(
        (r) =>
          r.id === id ||
          (r.namespaced_ids?.includes(id) ?? false) ||
          (r.aliases?.includes(id) ?? false),
      );
    },
  } as unknown as ModelCatalog;
}

const FAKE_SYNC = {
  async start() {},
  getStatus() {
    return { syncing: false, last_sync_at: NOW };
  },
  async syncNow() {
    return { synced: 0, skipped: 0, errors: [] };
  },
} as unknown as ModelSyncService;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  return `http://127.0.0.1:${port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('Models endpoint Virtual Key scope filtering', () => {
  const records: CanonicalModelRecord[] = [
    makeModel({
      id: 'deepseek-chat',
      provider: 'deepseek',
      namespaced_ids: ['ds/deepseek-chat'],
      modalities: ['chat'],
    }),
    makeModel({
      id: 'gpt-4o',
      provider: 'openai',
      namespaced_ids: ['oai/gpt-4o'],
      modalities: ['chat'],
    }),
    makeModel({
      id: 'gpt-image-1',
      provider: 'openai',
      namespaced_ids: ['oai/gpt-image-1'],
      modalities: ['image'],
    }),
    makeModel({
      id: 'smart-deepseek',
      provider: 'router',
      target_providers: ['deepseek', 'opencode-go'],
      modalities: ['chat'],
    }),
    makeModel({
      id: 'smart-openai',
      provider: 'router',
      target_providers: ['openai', 'anthropic'],
      modalities: ['chat'],
    }),
  ];

  const endpoints = createModelsEndpoints({
    catalog: makeFakeCatalog(records),
    sync: FAKE_SYNC,
  });

  it('filters GET /v1/models by allowed_providers including route-graph target_providers', async () => {
    const res = await endpoints.listModels(new URLSearchParams(), {
      allowed_providers: ['deepseek'],
    });
    expect(res.status).toBe(200);
    const data = (res.body as { data: Array<{ id: string }> }).data;
    expect(data.map((m) => m.id).sort()).toEqual(['ds/deepseek-chat', 'smart-deepseek']);
  });

  it('returns 404 on GET /v1/models/{id} for models outside allowed_providers', async () => {
    const allowed = await endpoints.getModel('deepseek-chat', {
      allowed_providers: ['deepseek'],
    });
    expect(allowed.status).toBe(200);

    const routeAllowed = await endpoints.getModel('smart-deepseek', {
      allowed_providers: ['deepseek'],
    });
    expect(routeAllowed.status).toBe(200);

    const denied = await endpoints.getModel('gpt-4o', {
      allowed_providers: ['deepseek'],
    });
    expect(denied.status).toBe(404);

    const routeDenied = await endpoints.getModel('smart-openai', {
      allowed_providers: ['deepseek'],
    });
    expect(routeDenied.status).toBe(404);
  });

  it('filters by allowed_models (exact, namespaced, and wildcard) and allowed_modalities', async () => {
    const byModel = await endpoints.listModels(new URLSearchParams(), {
      allowed_models: ['oai/gpt-4o', 'smart-*'],
    });
    expect(byModel.status).toBe(200);
    expect((byModel.body as { data: Array<{ id: string }> }).data.map((m) => m.id).sort()).toEqual([
      'oai/gpt-4o',
      'smart-deepseek',
      'smart-openai',
    ]);

    const byModality = await endpoints.listModels(new URLSearchParams(), {
      allowed_providers: ['openai'],
      allowed_modalities: ['image'],
    });
    expect(byModality.status).toBe(200);
    expect((byModality.body as { data: Array<{ id: string }> }).data.map((m) => m.id)).toEqual([
      'oai/gpt-image-1',
    ]);
  });

  it('createHttpServer forwards Virtual Key scope to GET /v1/models and GET /v1/models/{id}', async () => {
    const server = createHttpServer({
      port: 0,
      host: '127.0.0.1',
      runner: { async run() { return { status: 200 }; } } as unknown as PipelineRunner,
      models: endpoints,
      authenticator: {
        async authenticate() {
          return {
            ok: true as const,
            key_id: 'vk_scoped',
            via: 'virtual_key' as const,
            allowed_providers: ['deepseek'],
          };
        },
      },
    });
    const base = await listen(server);
    try {
      const listRes = await fetch(`${base}/v1/models`, {
        headers: { authorization: 'Bearer ag_test_scoped_key' },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { data: Array<{ id: string }> };
      expect(listJson.data.map((m) => m.id).sort()).toEqual(['ds/deepseek-chat', 'smart-deepseek']);

      const blockedRes = await fetch(`${base}/v1/models/gpt-4o`, {
        headers: { authorization: 'Bearer ag_test_scoped_key' },
      });
      expect(blockedRes.status).toBe(404);
    } finally {
      await close(server);
    }
  });

  it('real ModelCatalog retains route-graph target_providers through projection and ?fields=id', async () => {
    const realCatalog = new ModelCatalog({
      clock,
      capabilityRegistry: {
        list: () => [],
      } as never,
      routeGraphSource: () => [
        {
          id: 'smart-deepseek',
          label: 'Smart DeepSeek',
          nodes: [
            {
              id: 'n1',
              kind: 'provider_target',
              label: 'DeepSeek',
              position: { x: 0, y: 0 },
              target: { provider: 'deepseek', model: 'deepseek-chat' },
            },
            {
              id: 'n2',
              kind: 'provider_target',
              label: 'OpenCode Go',
              position: { x: 100, y: 0 },
              target: { provider: 'opencode-go', model: 'deepseek-v3' },
            },
          ],
        },
      ],
    });
    const realEndpoints = createModelsEndpoints({ catalog: realCatalog, sync: FAKE_SYNC });

    const allowedDefault = await realEndpoints.listModels(new URLSearchParams(), {
      allowed_providers: ['deepseek'],
    });
    expect(allowedDefault.status).toBe(200);
    expect((allowedDefault.body as { data: Array<{ id: string }> }).data.map((m) => m.id)).toEqual([
      'smart-deepseek',
    ]);

    const allowedSparseFields = await realEndpoints.listModels(
      new URLSearchParams('fields=id'),
      { allowed_providers: ['opencode-go'] },
    );
    expect(allowedSparseFields.status).toBe(200);
    expect(
      (allowedSparseFields.body as { data: Array<{ id: string }> }).data.map((m) => m.id),
    ).toEqual(['smart-deepseek']);

    const disallowed = await realEndpoints.listModels(new URLSearchParams(), {
      allowed_providers: ['openai'],
    });
    expect(disallowed.status).toBe(200);
    expect((disallowed.body as { data: Array<{ id: string }> }).data).toEqual([]);
  });

  it('real ModelCatalog synthesizes effort and pricing for route-graph models', async () => {
    const realCatalog = new ModelCatalog({
      clock,
      capabilityRegistry: {
        list: () => [
          {
            access_path: 'deepseek.direct',
            model: 'deepseek-v4-pro',
            modality: 'chat',
            streaming: { mode: 'sse' },
            usage_source: 'provider',
            effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
          },
          {
            access_path: 'opencode-go.direct',
            model: 'deepseek-v4-pro',
            modality: 'chat',
            streaming: { mode: 'sse' },
            usage_source: 'provider',
            effort: { supported_levels: ['high', 'max'] },
          },
        ],
      } as never,
      sources: [
        {
          id: 'test-pricing',
          layer: 'offline',
          async load() {
            return {
              fetched_at: NOW,
              models: [
                {
                  id: 'deepseek-v4-pro',
                  provider: 'deepseek',
                  pricing: {
                    currency: 'USD',
                    unit: 'per_1m_tokens',
                    rates: { input_cache_miss: 0.66, output: 1.98 },
                    tiers: [],
                  },
                },
              ],
            };
          },
        },
      ],
      routeGraphSource: () => [
        {
          id: 'smart-deepseek-min',
          label: 'Smart Min',
          ability_mode: 'min',
          nodes: [
            {
              id: 'n1',
              kind: 'provider_target',
              label: 'DeepSeek',
              position: { x: 0, y: 0 },
              target: { provider: 'deepseek', access_path: 'deepseek.direct', model: 'deepseek-v4-pro' },
            },
            {
              id: 'n2',
              kind: 'provider_target',
              label: 'OpenCode Go',
              position: { x: 100, y: 0 },
              target: { provider: 'opencode-go', access_path: 'opencode-go.direct', model: 'deepseek-v4-pro' },
            },
          ],
        },
        {
          id: 'smart-deepseek-max',
          label: 'Smart Max',
          ability_mode: 'max',
          nodes: [
            {
              id: 'n1',
              kind: 'provider_target',
              label: 'DeepSeek',
              position: { x: 0, y: 0 },
              target: { provider: 'deepseek', access_path: 'deepseek.direct', model: 'deepseek-v4-pro' },
            },
            {
              id: 'n2',
              kind: 'provider_target',
              label: 'OpenCode Go',
              position: { x: 100, y: 0 },
              target: { provider: 'opencode-go', access_path: 'opencode-go.direct', model: 'deepseek-v4-pro' },
            },
          ],
        },
      ],
    });
    const realEndpoints = createModelsEndpoints({ catalog: realCatalog, sync: FAKE_SYNC });
    const res = await realEndpoints.listModels(new URLSearchParams(), {
      allowed_providers: ['deepseek'],
    });
    expect(res.status).toBe(200);
    const items = (res.body as { data: Array<Record<string, unknown>> }).data;
    const minItem = items.find((m) => m['id'] === 'smart-deepseek-min');
    const maxItem = items.find((m) => m['id'] === 'smart-deepseek-max');
    expect(minItem?.['effort']).toEqual({ levels: ['high', 'max'], default: 'high' });
    expect(maxItem?.['effort']).toEqual({ levels: ['low', 'high', 'max'], default: 'high' });
    expect((minItem?.['pricing'] as { rates?: { input_cache_miss?: number } })?.rates?.input_cache_miss).toBe(0.66);
  });
});

describe('S2Route attempt_plan filtering against allowed_providers', () => {
  function makeStateAndDeps(
    allowedProviders: string[] | undefined,
    attemptPlan: Array<{
      provider: string;
      access_path: string;
      provider_format: 'openai-chat-completions';
      model: string;
    }>,
  ): { state: PipelineState; deps: PipelineDeps } {
    const ctx = new MutableRequestContext({
      request_id: 'req_test_1',
      trace_id: 'trace_test_1',
      client_format: 'openai-chat-completions',
      client_raw_headers: {},
      started_at: NOW,
      deadline: NOW + 30_000,
      auth: {
        key_id: 'vk_1',
        ...(allowedProviders ? { allowed_providers: allowedProviders } : {}),
      },
    });
    const raw = Buffer.from(JSON.stringify({ model: 'smart-deepseek', messages: [] }), 'utf8');
    const state: PipelineState = {
      ctx,
      modality: 'chat',
      raw_body: raw,
      shallow: { model: 'smart-deepseek', stream: false },
      lazy: {
        raw,
        shallow: () => ({ model: 'smart-deepseek', stream: false }),
        full: () =>
          ({
            version: 'ag-ir/1',
            model: 'smart-deepseek',
            messages: [],
            stream: false,
          }) as never,
      },
      materialized: false,
      route_ready: false,
      conversion_chain: [],
    };
    const primary = attemptPlan[0]!;
    const deps = {
      clock,
      metrics: new MemoryMetrics(),
      config: { lossPolicy: 'allow' },
      fastPathAdmission: {
        allowed: () => false,
        reason: () => 'test',
      },
      router: {
        resolve() {
          return {
            ok: true as const,
            route: {
              provider: primary.provider,
              access_path: primary.access_path,
              provider_format: primary.provider_format,
              model: primary.model,
              route_graph_id: 'smart-deepseek',
              fast_path_eligible: false,
              attempt_plan: attemptPlan,
            },
            capability: {},
          };
        },
      },
    } as unknown as PipelineDeps;
    return { state, deps };
  }

  it('strips unauthorized fallback targets from attempt_plan so fallback cannot bypass allowed_providers', async () => {
    const stage = new S2Route();
    const { state, deps } = makeStateAndDeps(['deepseek'], [
      {
        provider: 'deepseek',
        access_path: 'deepseek.direct',
        provider_format: 'openai-chat-completions',
        model: 'deepseek-chat',
      },
      {
        provider: 'openai',
        access_path: 'openai.direct',
        provider_format: 'openai-chat-completions',
        model: 'gpt-4o',
      },
    ]);

    await stage.execute(state, deps);
    expect(state.ctx.route?.provider).toBe('deepseek');
    expect(state.ctx.route?.attempt_plan.map((a) => a.provider)).toEqual(['deepseek']);
  });

  it('promotes the first allowed fallback target when primary target is outside allowed_providers', async () => {
    const stage = new S2Route();
    const { state, deps } = makeStateAndDeps(['deepseek'], [
      {
        provider: 'openai',
        access_path: 'openai.direct',
        provider_format: 'openai-chat-completions',
        model: 'gpt-4o',
      },
      {
        provider: 'deepseek',
        access_path: 'deepseek.direct',
        provider_format: 'openai-chat-completions',
        model: 'deepseek-chat',
      },
    ]);

    await stage.execute(state, deps);
    expect(state.ctx.route?.provider).toBe('deepseek');
    expect(state.ctx.route?.model).toBe('deepseek-chat');
    expect(state.ctx.route?.attempt_plan.map((a) => a.provider)).toEqual(['deepseek']);
  });

  it('rejects with 403 auth_failed when none of the route targets are in allowed_providers', async () => {
    const stage = new S2Route();
    const { state, deps } = makeStateAndDeps(['deepseek'], [
      {
        provider: 'openai',
        access_path: 'openai.direct',
        provider_format: 'openai-chat-completions',
        model: 'gpt-4o',
      },
      {
        provider: 'anthropic',
        access_path: 'anthropic.direct',
        provider_format: 'openai-chat-completions',
        model: 'claude-sonnet-4',
      },
    ]);

    await expect(stage.execute(state, deps)).rejects.toMatchObject({
      code: 'auth_failed',
      http_status: 403,
    });
  });
});
