/**
 * http/subscription-quota-endpoint.ts —— 数据面订阅额度查询端点（GET /v1/subscription/quota）。
 *
 * 用途：允许持有合法数据面 API Key 的客户端（如副总监 deputy 的 `deputy_wait_sub`）
 * 查询订阅类模型/渠道的当前窗口用量与重置倒计时，以便在额度耗尽时自动等待重置。
 *
 * 安全边界：
 *   - 挂载在 `/v1/*` 下，强制过 `dataPlaneAuth` 与 `stealthGate`；
 *   - 只读，不暴露任何凭据、邮箱、account_id 或上游密钥；
 *   - 上游刷新带冷却窗口（默认 15s），防止客户端轮询打爆上游额度接口。
 */

import type {
  ProviderTelemetrySnapshot,
  RoutingTelemetryHub,
  SubscriptionWindowQuota,
} from '../gateway-core/routing-telemetry.js';

export interface SubscriptionQuotaHttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface SubscriptionQuotaQuery {
  allowedProviders?: readonly string[];
  provider?: string;
  model?: string;
  refresh?: boolean;
}

export interface SubscriptionQuotaEndpointPort {
  getQuota(query: SubscriptionQuotaQuery): Promise<SubscriptionQuotaHttpResult>;
}

export interface SubscriptionQuotaWindowView {
  used_percent?: number;
  remaining_percent?: number;
  limit_window_seconds?: number;
  reset_after_seconds?: number;
  reset_at?: number;
  used_usd?: number;
  limit_usd?: number;
}

export interface ProviderSubscriptionQuotaView {
  provider: string;
  supported: boolean;
  quota_status: 'ok' | 'unauthorized' | 'unsupported' | 'unknown';
  plan_type?: string;
  available: boolean;
  short_window_exhausted?: boolean;
  weekly_exhausted?: boolean;
  used_percent?: number;
  remaining_percent?: number;
  limiting_window?: 'h5' | 'weekly' | 'monthly';
  reset_after_seconds?: number;
  reset_at?: number;
  windows?: {
    h5?: SubscriptionQuotaWindowView;
    weekly?: SubscriptionQuotaWindowView;
    monthly?: SubscriptionQuotaWindowView;
  };
  fetched_at?: number;
}

export interface SubscriptionQuotaEndpointDeps {
  telemetry: RoutingTelemetryHub;
  refreshTelemetry?: (provider?: string) => Promise<void>;
  resolveProviderForModel?: (model: string) => Promise<string | undefined> | string | undefined;
  knownProviders?: () => string[];
  clock?: { now(): number };
  refreshCooldownMs?: number;
}

const DEFAULT_REFRESH_COOLDOWN_MS = 15_000;

const KNOWN_DIALECT_SUFFIXES = [
  '.openai-responses',
  '.openai-chat',
  '.anthropic-messages',
  '.gemini-generateContent',
  '.openai-images',
  '.openai-audio',
];

function stripDialectSuffix(raw: string): string {
  for (const suffix of KNOWN_DIALECT_SUFFIXES) {
    if (raw.endsWith(suffix)) {
      return raw.slice(0, -suffix.length);
    }
  }
  return raw;
}

function normalizeWindow(
  win: SubscriptionWindowQuota | undefined,
  nowMs: number,
): SubscriptionQuotaWindowView | undefined {
  if (win === undefined || (win.used_percent === undefined && win.limit_usd === undefined &&
      win.used_usd === undefined && win.limit_window_seconds === undefined &&
      win.reset_at === undefined && win.reset_after_seconds === undefined)) return undefined;
  const used =
    typeof win.used_percent === 'number' && Number.isFinite(win.used_percent)
      ? Math.round(win.used_percent * 100) / 100
      : undefined;
  const remaining =
    used === undefined ? undefined : Math.max(0, Math.round((100 - used) * 100) / 100);
  let resetAfter = win.reset_after_seconds;
  if (typeof win.reset_at === 'number' && Number.isFinite(win.reset_at)) {
    const resetAtMs = win.reset_at > 1e12 ? win.reset_at : win.reset_at * 1000;
    resetAfter = Math.max(0, Math.ceil((resetAtMs - nowMs) / 1000));
  }
  return {
    ...(used === undefined ? {} : { used_percent: used }),
    ...(remaining === undefined ? {} : { remaining_percent: remaining }),
    ...(win.limit_window_seconds === undefined
      ? {}
      : { limit_window_seconds: win.limit_window_seconds }),
    ...(resetAfter === undefined ? {} : { reset_after_seconds: resetAfter }),
    ...(win.reset_at === undefined ? {} : { reset_at: win.reset_at }),
    ...(win.used_usd === undefined ? {} : { used_usd: win.used_usd }),
    ...(win.limit_usd === undefined ? {} : { limit_usd: win.limit_usd }),
  };
}

export function buildProviderQuotaView(
  provider: string,
  snap: ProviderTelemetrySnapshot | undefined,
  nowMs: number,
): ProviderSubscriptionQuotaView {
  if (snap === undefined) {
    return {
      provider,
      supported: false,
      quota_status: 'unsupported',
      available: true,
    };
  }

  const h5 = normalizeWindow(snap.windows?.h5, nowMs);
  const weekly = normalizeWindow(snap.windows?.weekly, nowMs);
  const monthly = normalizeWindow(snap.windows?.monthly, nowMs);
  const hasWindows = h5 !== undefined || weekly !== undefined || monthly !== undefined;

  const quotaStatus: ProviderSubscriptionQuotaView['quota_status'] =
    snap.quota_status ?? (hasWindows ? 'ok' : 'unsupported');
  const supported = quotaStatus === 'ok' && hasWindows;

  const candidates: Array<{ name: 'h5' | 'weekly' | 'monthly'; win: SubscriptionQuotaWindowView }> =
    [];
  if (h5 !== undefined && h5.used_percent !== undefined) candidates.push({ name: 'h5', win: h5 });
  if (weekly !== undefined && weekly.used_percent !== undefined) {
    candidates.push({ name: 'weekly', win: weekly });
  }
  if (monthly !== undefined && monthly.used_percent !== undefined) {
    candidates.push({ name: 'monthly', win: monthly });
  }

  // 取最紧的窗口（used_percent 最高；并列时优先短周期 h5 > weekly > monthly）
  let limiting: { name: 'h5' | 'weekly' | 'monthly'; win: SubscriptionQuotaWindowView } | undefined;
  for (const c of candidates) {
    if (
      limiting === undefined ||
      (c.win.used_percent ?? 0) > (limiting.win.used_percent ?? 0)
    ) {
      limiting = c;
    }
  }

  const usedPercent = limiting?.win.used_percent;
  const remainingPercent = limiting?.win.remaining_percent;
  const h5IsLongWindow =
    h5?.limit_window_seconds !== undefined && h5.limit_window_seconds >= 86400;
  const shortWindowExhausted =
    !h5IsLongWindow && h5?.used_percent !== undefined && h5.used_percent >= 100;
  const weeklyExhausted =
    (h5IsLongWindow && h5?.used_percent !== undefined && h5.used_percent >= 100) ||
    (weekly?.used_percent !== undefined && weekly.used_percent >= 100) ||
    (monthly?.used_percent !== undefined && monthly.used_percent >= 100);
  const available =
    snap.available && !shortWindowExhausted && !weeklyExhausted && (usedPercent === undefined || usedPercent < 100);

  return {
    provider,
    supported,
    quota_status: quotaStatus,
    ...(snap.plan_type === undefined ? {} : { plan_type: snap.plan_type }),
    available,
    ...(supported ? { short_window_exhausted: shortWindowExhausted, weekly_exhausted: weeklyExhausted } : {}),
    ...(usedPercent === undefined ? {} : { used_percent: usedPercent }),
    ...(remainingPercent === undefined ? {} : { remaining_percent: remainingPercent }),
    ...(limiting === undefined ? {} : { limiting_window: limiting.name }),
    ...(limiting?.win.reset_after_seconds === undefined
      ? {}
      : { reset_after_seconds: limiting.win.reset_after_seconds }),
    ...(limiting?.win.reset_at === undefined ? {} : { reset_at: limiting.win.reset_at }),
    ...(hasWindows
      ? {
          windows: {
            ...(h5 === undefined ? {} : { h5 }),
            ...(weekly === undefined ? {} : { weekly }),
            ...(monthly === undefined ? {} : { monthly }),
          },
        }
      : {}),
    ...(snap.fetched_at === undefined ? {} : { fetched_at: snap.fetched_at }),
  };
}

export function createSubscriptionQuotaEndpoint(
  deps: SubscriptionQuotaEndpointDeps,
): SubscriptionQuotaEndpointPort {
  const clock = deps.clock ?? { now: () => Date.now() };
  const cooldownMs = deps.refreshCooldownMs ?? DEFAULT_REFRESH_COOLDOWN_MS;
  const lastRefreshByTarget = new Map<string, number>();

  const resolveTargetProvider = async (
    query: SubscriptionQuotaQuery,
  ): Promise<string | undefined> => {
    if (query.provider !== undefined && query.provider.trim() !== '') {
      return stripDialectSuffix(query.provider.trim());
    }
    if (query.model === undefined || query.model.trim() === '') return undefined;

    let raw = query.model.trim();
    if (raw.startsWith('models/')) raw = raw.slice('models/'.length);

    // 1. 先让调用方按路由表 / 模型目录解析（覆盖别名、路由图、完整模型 ID）
    const resolved = await deps.resolveProviderForModel?.(raw);
    if (resolved !== undefined && resolved !== '') {
      return stripDialectSuffix(resolved);
    }

    // 2. 兜底按 `<provider>/<model>` 前缀解析
    const slashIdx = raw.indexOf('/');
    if (slashIdx > 0) {
      return stripDialectSuffix(raw.slice(0, slashIdx));
    }

    // 3. 直接作为 provider id
    return stripDialectSuffix(raw);
  };

  return {
    async getQuota(query: SubscriptionQuotaQuery): Promise<SubscriptionQuotaHttpResult> {
      const nowMs = clock.now();
      const targetProvider = await resolveTargetProvider(query);
      const allowed = query.allowedProviders?.length ? new Set(query.allowedProviders) : undefined;
      if (allowed && targetProvider !== undefined && !allowed.has(targetProvider)) {
        return {
          status: 403,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          body: JSON.stringify({ error: { code: 'auth_failed', message: '无权查看此渠道额度' } }),
        };
      }
      const providerIds = new Set((deps.knownProviders?.() ?? []).filter(id => !allowed || allowed.has(id)));

      if (query.refresh === true && deps.refreshTelemetry !== undefined) {
        const targets = allowed && targetProvider === undefined ? providerIds : [targetProvider];
        for (const target of targets) {
          const key = target ?? '*';
          const last = lastRefreshByTarget.get(key);
          if (last !== undefined && nowMs - last < cooldownMs) continue;
          lastRefreshByTarget.set(key, nowMs);
          try {
            await deps.refreshTelemetry(target);
          } catch {
            // 刷新失败时退回已有快照，不报错打断调用方
          }
        }
      }

      const afterMs = clock.now();

      if (targetProvider !== undefined) {
        const snap = deps.telemetry.snapshotFor(targetProvider);
        const view = buildProviderQuotaView(targetProvider, snap, afterMs);
        return {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
          body: JSON.stringify({
            ok: true,
            ts: afterMs,
            query: {
              ...(query.model === undefined ? {} : { model: query.model }),
              provider: targetProvider,
            },
            ...view,
          }),
        };
      }

      const providers: Record<string, ProviderSubscriptionQuotaView> = {};
      const snapshots = deps.telemetry.allSnapshots([...providerIds]);
      for (const pid of providerIds) {
        providers[pid] = buildProviderQuotaView(pid, snapshots[pid], afterMs);
      }

      return {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
        body: JSON.stringify({
          ok: true,
          ts: afterMs,
          providers,
        }),
      };
    },
  };
}
