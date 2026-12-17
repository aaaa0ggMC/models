import { expect, it, vi } from 'vitest';
import { AdminService, type AdminServiceDeps } from '../admin/service.js';
import { InMemoryProviderRuntimeIndex } from '../admin/provider-runtime.js';
import { decodeUpstreamModelsResponse, enrichModelsWithOfflineMetadata, syncModelsWithOnlineModelsDev } from '../admin/provider-models.js';
import { InMemoryCapabilityRegistry } from '../credentials/capability-registry.js';
import { ModelCatalog } from '../catalog/registry.js';
import { createModelsDevSource } from '../catalog/offline-models-dev.js';
import { createModelsEndpoints } from '../http/models-endpoint.js';
import { createCompositePricingService } from '../metering/composite-pricing.js';
import { createModelsDevPricingService, updateOnlineModelsDevPricing } from '../metering/models-dev-pricing.js';

const sol = 'gpt-6.1-sol';
const reserve = 'gpt-reserve';
const clock = { now: () => 1_800_000_000_000 };
const usage = { source: 'provider' as const, units: { tokens: {
  input_tokens: 1_000_000, output_tokens: 100_000, total_tokens: 1_100_000,
  cache_read_tokens: 200_000, cache_write_tokens: 10_000, reasoning_tokens: 0,
} } };

function fixture() {
  const registry = new InMemoryCapabilityRegistry();
  const runtime = new InMemoryProviderRuntimeIndex();
  const rows = new Map<string, Map<string, unknown>>();
  const store = {
    listMeta: () => [],
    get: (kind: string, id: string) => rows.get(kind)?.get(id),
    put(kind: string, id: string, row: unknown) {
      if (!rows.has(kind)) rows.set(kind, new Map());
      rows.get(kind)!.set(id, structuredClone(row));
    },
    listDecrypted: (kind: string) => [...(rows.get(kind)?.values() ?? [])].map(value => ({ value })),
  };
  const pricingService = createCompositePricingService([], { channelPricing: {
    pricingFor: key => runtime.pricingFor(key), channelFor: key => runtime.channelFor(key),
  } });
  const service = new AdminService({
    store, clock, capabilityRegistry: registry, providerRuntime: runtime, pricingService,
    usageSource: { list: () => [{ request_id: 'test', provider: channel.id, model: reserve, usage,
      ts: clock.now(), cost: { status: 'pending_price', cash: { total: 0 }, as_api: { total: 0 } } }] },
    credentialResolver: { accessPath: () => undefined, credentialsFor: () => [] },
    aliasResolver: { listRules: () => [], setNamespaces: () => {} },
    metadataSync: { refresh: async () => ({ discovered: [], added: [], updated: [] }) },
    providerModels: { fetch: async () => ({ ok: true, models: [{ id: reserve, context_window: 272_000,
      pricing: { input: 2, output: 8, currency: 'USD' } }] }) },
    enrichStaticCapability: () => ({ context_window: 1_050_000 }),
  } as unknown as AdminServiceDeps);
  const catalog = new ModelCatalog({ clock, capabilityRegistry: registry, sources: [createModelsDevSource()],
    namespaceResolver: provider => runtime.namespaceFor(provider) });
  return { registry, catalog, service, pricingService };
}

const channel = {
  id: 'codex', namespace: 'cx', label: 'Codex', base_url: 'https://example.invalid',
  dialect: 'openai.chat' as const, model_source: { kind: 'static' as const, models: [sol, reserve] },
};

it('保存后已有路径、新模型和同名不同渠道的详情都取各自的运行时值', async () => {
  const { registry, catalog, service } = fixture();
  for (const owner of ['openai', 'codex']) registry.register({
    access_path: `${owner}.openai-chat`, model: sol, modality: 'chat', usage_source: 'provider',
    status: 'implemented', contract_tested: true, context_window: 1_050_000,
  });
  const actual = { id: sol, context_window: 500_000, max_output_tokens: 128_000,
    input_modalities: ['text', 'image', 'audio'], output_modalities: ['text'],
    reasoning: true, effort: { levels: ['high'], default: 'high' } };
  const decoded = decodeUpstreamModelsResponse({ models: [actual, { slug: reserve, context_window: 272_000 }] });
  expect((await service.upsertProvider('test', { ...channel,
    model_metadata: Object.fromEntries(decoded.data.map(m => [m.id, m])),
  })).ok).toBe(true);
  await service.upsertProvider('test', channel);
  expect((await service.getProvider('codex'))?.model_metadata?.[sol]).toMatchObject(actual);
  expect(service.listCapabilityMatrix().find(m => m.namespaced_id === `cx/${sol}`)).toMatchObject({
    context_window: 500_000, max_output_tokens: 128_000, effort: { supported_levels: ['high'] }, contract_tested: true,
  });
  const endpoints = createModelsEndpoints({ catalog, sync: {} as never });
  expect((await endpoints.getModel(`cx/${sol}`)).body).toMatchObject(actual);
  expect((await endpoints.listModels(new URLSearchParams())).body).toMatchObject({ data: expect.arrayContaining([
    expect.objectContaining({ id: `cx/${reserve}`, context_window: 272_000 }),
    expect.objectContaining({ id: `cx/${sol}`, context_window: 500_000, max_output_tokens: 128_000 }),
  ]) });
  expect((await catalog.get(sol, 'openai'))?.context_window).toBe(1_050_000);
  await service.upsertProvider('test', { ...channel, model_metadata: { [sol]: { id: sol, reasoning: false, context_window: 272_000 } } });
  expect(await catalog.get(sol, 'codex')).toMatchObject({ reasoning: false, context_window: 272_000 });
  expect((await catalog.get(sol, 'codex'))?.effort).toBeUndefined();
  await service.upsertProvider('test', { ...channel, enabled: false });
  expect(registry.find('codex.openai-chat', sol, 'chat')?.context_window).toBe(1_050_000);
});

it('OpenRouter 每 token → 每百万，保存后命名空间和缓存读写计入费用，手填价优先', async () => {
  const { service, pricingService } = fixture();
  const [model] = decodeUpstreamModelsResponse({ data: [{ id: reserve, pricing: {
    prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000005', input_cache_write: '0.000003',
  } }] }).data;
  const input = { ...channel, model_metadata: { [reserve]: model! }, pricing: { multiplier: 2, currency: 'CNY' } };
  await service.upsertProvider('test', input);
  const req = { provider: 'codex', model: `cx/${reserve}`, usage, ts: clock.now() };
  const result = pricingService.price(req);
  expect(result.price_snapshot).toMatchObject({ currency: 'USD', rates: {
    input_cache_miss: 4, output: 20, input_cache_hit: 1, input_cache_write: 6,
  } });
  expect(result.cost.cash.total).toBeCloseTo(5.46);
  expect(service.listCapabilityMatrix().find(m => m.model === reserve)?.pricing?.rates).toEqual(result.price_snapshot?.rates);
  await service.upsertProvider('test', { ...input, pricing: { models: { [reserve]: { input: 42, output: 1 } } } });
  expect(pricingService.price(req).price_snapshot?.rates.input_cache_miss).toBe(42);
  expect(pricingService.price({ ...req, model: `other/${reserve}` }).price_snapshot).toBeNull();
  await service.upsertProvider('test', { ...input, pricing: { currency: 'CNY', models: {
    [reserve]: { input: 5, input_cache_hit: 1, output: 30 },
  } } });
  expect((await service.usageDashboard()).summary).toMatchObject({
    as_api_total: 1, unpriced_count: 0, by_currency: { CNY: { as_api_total: 7.2 } },
  });
  expect(decodeUpstreamModelsResponse({ data: [{ id: 'x', pricing: { prompt: null, completion: '0.002' } }] }).data[0]?.pricing)
    .toEqual({ output: 2000, currency: 'USD' });
});

it('模拟在线同步不覆盖实测字段；重复同步刷新通用费率，内置兜底计入未命中输入', async () => {
  const payload = (price: number) => ({ sample: { models: { [sol]: {
    limit: { context: 1_050_000, output: 64_000 }, cost: { input: price, output: 2 },
  } } } });
  vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => payload(1) }));
  try {
    const result = await syncModelsWithOnlineModelsDev(enrichModelsWithOfflineMetadata([{ id: sol, context_window: 500_000 }]));
    expect(result).toMatchObject({ ok: true, models: [{ context_window: 500_000, max_output_tokens: 64_000 }] });
    const fallback = createModelsDevPricingService({ snapshotData: {} });
    const req = { model: sol, ts: clock.now(), usage };
    expect(fallback.price(req).price_snapshot?.rates.input_cache_miss).toBe(1);
    updateOnlineModelsDevPricing(payload(3));
    expect(fallback.price(req).price_snapshot?.rates.input_cache_miss).toBe(3);
    expect(fallback.price({ ...req, model: 'gpt-sol' }).cost.cash.input).toBeCloseTo(1.6);
    expect(fallback.price({ ...req, model: `${sol}:free` }).cost.cash.total).toBe(0);
    const { service, pricingService, catalog } = fixture();
    await service.upsertProvider('test', channel);
    expect(await service.triggerSync('test', 'upstream_discovery')).toMatchObject({ ok: true });
    await service.refreshProviderRuntime();
    expect((await service.getProvider('codex'))?.model_metadata?.[reserve]?.context_window).toBe(272_000);
    expect((await catalog.get(reserve))?.context_window).toBe(272_000);
    expect(pricingService.price({ ...req, provider: 'codex', model: reserve }).price_snapshot?.rates.output).toBe(8);
  } finally {
    vi.unstubAllGlobals();
  }
});
