/**
 * gateway-core/routing-telemetry.ts —— 路由遥测聚合中心（5小时滑窗 / 余额 / 积分 / 闲时状态）。
 *
 * 为路由图引擎提供**同步、零 IO 阻塞**的节点条件数据源：
 *   - 5小时滚动窗口统计：结合本地 live 记账与 `usageReader`（按 request_id 去重），
 *     加上 S5 捕获的上游限流响应头（`x-ratelimit-remaining-*` / `x-codex-*`）；
 *   - 余额 / 订阅积分：由后台或手动刷新写入内存快照；
 *   - 服务商注入条件：从 `ProviderProfile.routingNodeOptions()` 读取各厂商专属字段，
 *     与通用 5 小时窗口条件合并供前端与引擎共用。
 *
 * 严格遵守架构解耦约束：本文件不 import `providers/*`。
 */

import type { Clock } from '../ir/clock.js';
import type {
  ProviderExtensionPointSpec,
  ProviderProfileRegistry,
  ProviderRoutingOptionSpec,
} from '../di/ports.js';
import { toUsdAmount } from '../metering/pricing.js';

export const FIVE_HOURS_MS = 5 * 3600_000;
export const SEVEN_DAYS_MS = 7 * 24 * 3600_000;
export const THIRTY_DAYS_MS = 30 * 24 * 3600_000;

export interface SubscriptionWindowQuota {
  used_percent?: number;
  limit_window_seconds?: number;
  reset_after_seconds?: number;
  reset_at?: number;
  used_usd?: number;
  limit_usd?: number;
  requests?: number;
  tokens?: number;
  cash_usd?: number;
}

export interface ProviderTelemetrySnapshot {
  provider: string;
  available: boolean;
  consecutive_failures: number;
  balance_supported?: boolean;
  quota_status?: 'ok' | 'unauthorized' | 'unsupported';
  quota_message?: string;
  plan_type?: string;
  period_start?: string;
  period_end?: string;
  balance?: number;
  granted_balance?: number;
  topped_up_balance?: number;
  currency?: string;
  remaining_credits?: number;
  used_credits?: number;
  total_credits?: number;
  credit_usage_pct?: number;
  is_off_peak?: boolean;
  window_5h: {
    requests: number;
    tokens: number;
    cash_usd: number;
    upstream_remaining_requests?: number;
    upstream_remaining_tokens?: number;
    updated_at?: number;
  };
  windows?: {
    h5?: SubscriptionWindowQuota;
    weekly?: SubscriptionWindowQuota;
    monthly?: SubscriptionWindowQuota;
  };
  fetched_at?: number;
}

export interface RoutingUsageSample {
  request_id?: string;
  attempts?: number;
  ts: number;
  provider: string;
  usage: { units: { tokens?: { input_tokens?: number; output_tokens?: number } } };
  cost: { cash: { total: number }; currency?: string };
  agentic_usage?: Array<{
    provider: string;
    usage: RoutingUsageSample['usage'];
    pricing?: { cost: RoutingUsageSample['cost'] };
  }>;
}

/** 同一请求在每个渠道只计一次，费用和 token 按实际完成该轮的渠道归属。 */
export function usageByProvider(record: RoutingUsageSample) {
  const totals = new Map<string, { tokens: number; cash_usd: number }>();
  for (const turn of record.agentic_usage ?? []) {
    const row = totals.get(turn.provider) ?? { tokens: 0, cash_usd: 0 };
    const tokens = turn.usage.units.tokens;
    row.tokens += (tokens?.input_tokens ?? 0) + (tokens?.output_tokens ?? 0);
    const cost = turn.pricing?.cost;
    if (cost) row.cash_usd += toUsdAmount(cost.cash.total, cost.currency);
    totals.set(turn.provider, row);
  }
  return totals;
}

export interface RoutingTelemetryHubDeps {
  clock: Clock;
  providerProfiles?: ProviderProfileRegistry;
  usageReader?: {
    list(fromTs: number, toTs: number): ReadonlyArray<RoutingUsageSample>;
  };
  providerState?: {
    isUnavailable(provider: string): boolean;
    isConfigured?(provider: string): boolean;
    consecutiveFailures?(provider: string): number;
  };
}

export interface RoutingTelemetryHub {
  snapshotFor(
    provider: string,
    overrides?: Partial<ProviderTelemetrySnapshot>,
  ): ProviderTelemetrySnapshot;
  allSnapshots(
    providers: readonly string[],
    overrides?: Record<string, Partial<ProviderTelemetrySnapshot>>,
  ): Record<string, ProviderTelemetrySnapshot>;
  optionsForProvider(provider: string, accessPath?: string): ProviderRoutingOptionSpec[];
  extensionsForProvider?(provider: string, accessPath?: string): ProviderExtensionPointSpec[];
  knownProviders?(): string[];
  removeProvider?(provider: string): void;
  updateBalance(
    provider: string,
    data: {
      balance: number;
      granted_balance?: number;
      topped_up_balance?: number;
      currency?: string;
      available?: boolean;
      fetched_at?: number;
    },
  ): void;
  updateCredits(
    provider: string,
    data: {
      remaining_credits: number;
      used_credits: number;
      total_credits: number;
      fetched_at?: number;
    },
  ): void;
  updateSubscriptionQuota(
    provider: string,
    data: {
      balance_supported?: boolean;
      quota_status?: 'ok' | 'unauthorized' | 'unsupported';
      quota_message?: string;
      plan_type?: string;
      period_start?: string;
      period_end?: string;
      h5?: SubscriptionWindowQuota;
      weekly?: SubscriptionWindowQuota;
      monthly?: SubscriptionWindowQuota;
      fetched_at?: number;
    },
  ): void;
  recordUpstreamHeaders(provider: string, headers: Record<string, string>): void;
  recordUsageEvent(event: {
    request_id: string;
    ts: number;
    provider: string;
    tokens: number;
    cash_usd: number;
  }): void;
}

export const UNIVERSAL_ROUTING_OPTIONS: readonly ProviderRoutingOptionSpec[] = [
  {
    key: 'max_5h_requests',
    label: '5小时请求上限',
    unit: '次/5h',
    type: 'number',
    telemetry_field: 'window_5h_requests',
    operator: 'lte',
  },
  {
    key: 'max_5h_tokens',
    label: '5小时Token上限',
    unit: 'Tokens/5h',
    type: 'number',
    telemetry_field: 'window_5h_tokens',
    operator: 'lte',
  },
  {
    key: 'max_5h_cost_usd',
    label: '5小时费用上限',
    unit: 'USD/5h',
    type: 'number',
    telemetry_field: 'window_5h_cost_usd',
    operator: 'lte',
  },
];

export const UNIVERSAL_EXTENSION_POINTS: readonly ProviderExtensionPointSpec[] = [
  {
    port: 'quota_exceeded',
    label: '限额耗尽分流',
    kind: 'branch',
    telemetry_field: 'upstream_remaining_requests',
    operator: 'lte',
    default_threshold: 0,
    tone: 'amber',
  },
];

interface CachedBalance {
  balance: number;
  granted_balance?: number;
  topped_up_balance?: number;
  currency?: string;
  available?: boolean;
  fetched_at: number;
}

interface CachedCredits {
  remaining_credits: number;
  used_credits: number;
  total_credits: number;
  credit_usage_pct: number;
  fetched_at: number;
}

interface CachedRateHeaders {
  upstream_remaining_requests?: number;
  upstream_remaining_tokens?: number;
  updated_at: number;
}

interface CachedSubscriptionQuota {
  balance_supported?: boolean;
  quota_status?: 'ok' | 'unauthorized' | 'unsupported';
  quota_message?: string;
  plan_type?: string;
  period_start?: string;
  period_end?: string;
  h5?: SubscriptionWindowQuota;
  weekly?: SubscriptionWindowQuota;
  monthly?: SubscriptionWindowQuota;
  fetched_at: number;
}

interface LiveUsageEvent {
  request_id: string;
  ts: number;
  provider: string;
  tokens: number;
  cash_usd: number;
}

export class DefaultRoutingTelemetryHub implements RoutingTelemetryHub {
  private readonly balances = new Map<string, CachedBalance>();
  private readonly credits = new Map<string, CachedCredits>();
  private readonly rateHeaders = new Map<string, CachedRateHeaders>();
  private readonly quotas = new Map<string, CachedSubscriptionQuota>();
  private readonly liveEvents: LiveUsageEvent[] = [];

  constructor(private readonly deps: RoutingTelemetryHubDeps) {}

  removeProvider(provider: string): void {
    this.balances.delete(provider);
    this.credits.delete(provider);
    this.rateHeaders.delete(provider);
    this.quotas.delete(provider);
  }

  updateBalance(
    provider: string,
    data: {
      balance: number;
      granted_balance?: number;
      topped_up_balance?: number;
      currency?: string;
      available?: boolean;
      fetched_at?: number;
    },
  ): void {
    this.balances.set(provider, {
      balance: data.balance,
      ...(data.granted_balance === undefined ? {} : { granted_balance: data.granted_balance }),
      ...(data.topped_up_balance === undefined
        ? {}
        : { topped_up_balance: data.topped_up_balance }),
      ...(data.currency === undefined ? {} : { currency: data.currency }),
      ...(data.available === undefined ? {} : { available: data.available }),
      fetched_at: data.fetched_at ?? this.deps.clock.now(),
    });
  }

  updateCredits(
    provider: string,
    data: {
      remaining_credits: number;
      used_credits: number;
      total_credits: number;
      fetched_at?: number;
    },
  ): void {
    const pct =
      data.total_credits > 0
        ? Math.min(100, Math.max(0, (data.used_credits / data.total_credits) * 100))
        : 0;
    this.credits.set(provider, {
      remaining_credits: data.remaining_credits,
      used_credits: data.used_credits,
      total_credits: data.total_credits,
      credit_usage_pct: Math.round(pct * 100) / 100,
      fetched_at: data.fetched_at ?? this.deps.clock.now(),
    });
  }

  updateSubscriptionQuota(
    provider: string,
    data: {
      balance_supported?: boolean;
      quota_status?: 'ok' | 'unauthorized' | 'unsupported';
      quota_message?: string;
      plan_type?: string;
      period_start?: string;
      period_end?: string;
      h5?: SubscriptionWindowQuota;
      weekly?: SubscriptionWindowQuota;
      monthly?: SubscriptionWindowQuota;
      fetched_at?: number;
    },
  ): void {
    // 带状态的是完整探测结果；仅补余额支持标记时才合并旧窗口。
    const prev = data.quota_status === undefined ? this.quotas.get(provider) : undefined;
    this.quotas.set(provider, {
      ...(data.balance_supported === undefined
        ? prev?.balance_supported !== undefined
          ? { balance_supported: prev.balance_supported }
          : {}
        : { balance_supported: data.balance_supported }),
      ...(data.quota_status === undefined
        ? prev?.quota_status !== undefined
          ? { quota_status: prev.quota_status }
          : {}
        : { quota_status: data.quota_status }),
      ...(data.quota_message === undefined
        ? prev?.quota_message !== undefined
          ? { quota_message: prev.quota_message }
          : {}
        : { quota_message: data.quota_message }),
      ...(data.plan_type === undefined
        ? prev?.plan_type !== undefined
          ? { plan_type: prev.plan_type }
          : {}
        : { plan_type: data.plan_type }),
      ...(data.period_start === undefined
        ? prev?.period_start !== undefined
          ? { period_start: prev.period_start }
          : {}
        : { period_start: data.period_start }),
      ...(data.period_end === undefined
        ? prev?.period_end !== undefined
          ? { period_end: prev.period_end }
          : {}
        : { period_end: data.period_end }),
      ...(data.h5 === undefined
        ? prev?.h5 !== undefined
          ? { h5: prev.h5 }
          : {}
        : { h5: data.h5 }),
      ...(data.weekly === undefined
        ? prev?.weekly !== undefined
          ? { weekly: prev.weekly }
          : {}
        : { weekly: data.weekly }),
      ...(data.monthly === undefined
        ? prev?.monthly !== undefined
          ? { monthly: prev.monthly }
          : {}
        : { monthly: data.monthly }),
      // 仅更新余额标志时不能延长原订阅窗口的相对重置时间。
      fetched_at: prev && !data.h5 && !data.weekly && !data.monthly
        ? prev.fetched_at : data.fetched_at ?? this.deps.clock.now(),
    });
  }

  recordUpstreamHeaders(provider: string, headers: Record<string, string>): void {
    const lower: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      lower[k.toLowerCase()] = v;
    }
    const remReq =
      parseHeaderNum(lower['x-codex-5h-remaining-requests']) ??
      parseHeaderNum(lower['x-ratelimit-remaining-requests']) ??
      parseHeaderNum(lower['anthropic-ratelimit-requests-remaining']);
    const remTok =
      parseHeaderNum(lower['x-codex-5h-remaining-tokens']) ??
      parseHeaderNum(lower['x-ratelimit-remaining-tokens']) ??
      parseHeaderNum(lower['anthropic-ratelimit-tokens-remaining']);
    if (remReq === undefined && remTok === undefined) return;
    const prev = this.rateHeaders.get(provider);
    this.rateHeaders.set(provider, {
      ...(remReq !== undefined
        ? { upstream_remaining_requests: remReq }
        : prev?.upstream_remaining_requests !== undefined
          ? { upstream_remaining_requests: prev.upstream_remaining_requests }
          : {}),
      ...(remTok !== undefined
        ? { upstream_remaining_tokens: remTok }
        : prev?.upstream_remaining_tokens !== undefined
          ? { upstream_remaining_tokens: prev.upstream_remaining_tokens }
          : {}),
      updated_at: this.deps.clock.now(),
    });
  }

  recordUsageEvent(event: LiveUsageEvent): void {
    const cutoff = this.deps.clock.now() - FIVE_HOURS_MS;
    while (this.liveEvents.length > 0 && this.liveEvents[0]!.ts < cutoff) {
      this.liveEvents.shift();
    }
    this.liveEvents.push(event);
    if (this.liveEvents.length > 10_000) {
      this.liveEvents.splice(0, this.liveEvents.length - 10_000);
    }
  }

  optionsForProvider(provider: string, accessPath?: string): ProviderRoutingOptionSpec[] {
    const profile =
      this.deps.providerProfiles?.forProvider?.(provider) ??
      (accessPath ? this.deps.providerProfiles?.forAccessPath(accessPath) : undefined) ??
      this.deps.providerProfiles?.forAccessPath(`${provider}.openai-chat`) ??
      this.deps.providerProfiles?.forAccessPath(`${provider}.openai-responses`);
    const providerSpecs = profile?.routingNodeOptions?.() ?? [];
    const seen = new Set<string>();
    const out: ProviderRoutingOptionSpec[] = [];
    for (const spec of providerSpecs) {
      if (seen.has(spec.key)) continue;
      seen.add(spec.key);
      out.push(spec);
    }
    for (const spec of UNIVERSAL_ROUTING_OPTIONS) {
      if (seen.has(spec.key)) continue;
      seen.add(spec.key);
      out.push(spec);
    }
    return out;
  }

  extensionsForProvider(provider: string, accessPath?: string): ProviderExtensionPointSpec[] {
    const profile =
      this.deps.providerProfiles?.forProvider?.(provider) ??
      (accessPath ? this.deps.providerProfiles?.forAccessPath(accessPath) : undefined) ??
      this.deps.providerProfiles?.forAccessPath(`${provider}.openai-chat`) ??
      this.deps.providerProfiles?.forAccessPath(`${provider}.openai-responses`);
    const providerExts = profile?.routingExtensionPoints?.() ?? [];
    const seen = new Set<string>();
    const out: ProviderExtensionPointSpec[] = [];
    for (const ext of providerExts) {
      if (seen.has(ext.port)) continue;
      seen.add(ext.port);
      out.push(ext);
    }
    for (const ext of UNIVERSAL_EXTENSION_POINTS) {
      if (seen.has(ext.port)) continue;
      seen.add(ext.port);
      out.push(ext);
    }
    return out;
  }

  knownProviders(): string[] {
    return Array.from(
      new Set([
        ...(this.deps.providerProfiles?.list() ?? []).map((p) => p.id),
        ...this.balances.keys(),
        ...this.credits.keys(),
        ...this.quotas.keys(),
      ]),
    );
  }

  snapshotFor(
    provider: string,
    overrides?: Partial<ProviderTelemetrySnapshot>,
  ): ProviderTelemetrySnapshot {
    const now = this.deps.clock.now();
    const windows = this.computeWindowsForProviders([provider], now).get(provider) ?? {
      h5: { requests: 0, tokens: 0, cash_usd: 0 },
      weekly: { requests: 0, tokens: 0, cash_usd: 0 },
      monthly: { requests: 0, tokens: 0, cash_usd: 0 },
    };
    return this.buildSnapshot(provider, now, windows, overrides);
  }

  allSnapshots(
    providers: readonly string[],
    overrides?: Record<string, Partial<ProviderTelemetrySnapshot>>,
  ): Record<string, ProviderTelemetrySnapshot> {
    const now = this.deps.clock.now();
    const windowsByProvider = this.computeWindowsForProviders(providers, now);
    const out: Record<string, ProviderTelemetrySnapshot> = {};
    for (const p of providers) {
      const windows = windowsByProvider.get(p) ?? {
        h5: { requests: 0, tokens: 0, cash_usd: 0 },
        weekly: { requests: 0, tokens: 0, cash_usd: 0 },
        monthly: { requests: 0, tokens: 0, cash_usd: 0 },
      };
      out[p] = this.buildSnapshot(p, now, windows, overrides?.[p]);
    }
    return out;
  }

  private buildSnapshot(
    provider: string,
    now: number,
    windows: {
      h5: { requests: number; tokens: number; cash_usd: number };
      weekly: { requests: number; tokens: number; cash_usd: number };
      monthly: { requests: number; tokens: number; cash_usd: number };
    },
    overrides?: Partial<ProviderTelemetrySnapshot>,
  ): ProviderTelemetrySnapshot {
    const windowAgg = windows.h5;
    const weeklyAgg = windows.weekly;
    const monthlyAgg = windows.monthly;
    const bal = this.balances.get(provider);
    const cred = this.credits.get(provider);
    const quota = this.quotas.get(provider);
    const headers = this.rateHeaders.get(provider);
    const profile =
      this.deps.providerProfiles?.forProvider?.(provider) ??
      this.deps.providerProfiles?.forAccessPath(`${provider}.openai-chat`) ??
      this.deps.providerProfiles?.forAccessPath(`${provider}.openai-responses`);
    const isOffPeak = profile?.isOffPeakNow?.(now);
    const unavailable = this.deps.providerState?.isUnavailable(provider) === true;
    const failures = this.deps.providerState?.consecutiveFailures?.(provider) ?? 0;

    const balanceSupported =
      quota?.balance_supported ??
      (bal !== undefined || cred !== undefined ? true : undefined);

    // 已重置的窗口不能继续阻断路由；下次探测前额度未知。
    const active = (win?: SubscriptionWindowQuota) => {
      if (!win || !quota) return {};
      const reset = win.reset_at !== undefined ? (win.reset_at > 1e12 ? win.reset_at : win.reset_at * 1000) :
        win.reset_after_seconds === undefined ? undefined : quota.fetched_at + win.reset_after_seconds * 1000;
      if (reset === undefined) return win;
      return reset <= now ? {} : { ...win, reset_after_seconds: Math.ceil((reset - now) / 1000) };
    };
    const h5Window: SubscriptionWindowQuota = {
      requests: windowAgg.requests,
      tokens: windowAgg.tokens,
      cash_usd: windowAgg.cash_usd,
      ...active(quota?.h5),
    };
    const weeklyWindow: SubscriptionWindowQuota = {
      requests: weeklyAgg.requests,
      tokens: weeklyAgg.tokens,
      cash_usd: weeklyAgg.cash_usd,
      ...active(quota?.weekly),
    };
    const monthlyWindow: SubscriptionWindowQuota = {
      requests: monthlyAgg.requests,
      tokens: monthlyAgg.tokens,
      cash_usd: monthlyAgg.cash_usd,
      ...active(quota?.monthly),
    };

    const fetchedCandidates = [bal?.fetched_at, cred?.fetched_at, quota?.fetched_at].filter(
      (n): n is number => n !== undefined && n > 0,
    );

    const base: ProviderTelemetrySnapshot = {
      provider,
      available: !unavailable && bal?.available !== false,
      consecutive_failures: failures,
      ...(balanceSupported === undefined ? {} : { balance_supported: balanceSupported }),
      ...(quota?.quota_status === undefined ? {} : { quota_status: quota.quota_status }),
      ...(quota?.quota_message === undefined ? {} : { quota_message: quota.quota_message }),
      ...(quota?.plan_type === undefined ? {} : { plan_type: quota.plan_type }),
      ...(quota?.period_start === undefined ? {} : { period_start: quota.period_start }),
      ...(quota?.period_end === undefined ? {} : { period_end: quota.period_end }),
      ...(bal === undefined
        ? {}
        : {
            balance: bal.balance,
            ...(bal.granted_balance === undefined ? {} : { granted_balance: bal.granted_balance }),
            ...(bal.topped_up_balance === undefined
              ? {}
              : { topped_up_balance: bal.topped_up_balance }),
            ...(bal.currency === undefined ? {} : { currency: bal.currency }),
          }),
      ...(cred === undefined
        ? {}
        : {
            remaining_credits: cred.remaining_credits,
            used_credits: cred.used_credits,
            total_credits: cred.total_credits,
            credit_usage_pct: cred.credit_usage_pct,
          }),
      ...(isOffPeak === undefined ? {} : { is_off_peak: isOffPeak }),
      window_5h: {
        requests: windowAgg.requests,
        tokens: windowAgg.tokens,
        cash_usd: windowAgg.cash_usd,
        ...(headers?.upstream_remaining_requests === undefined
          ? {}
          : { upstream_remaining_requests: headers.upstream_remaining_requests }),
        ...(headers?.upstream_remaining_tokens === undefined
          ? {}
          : { upstream_remaining_tokens: headers.upstream_remaining_tokens }),
        ...(headers?.updated_at === undefined ? {} : { updated_at: headers.updated_at }),
      },
      windows: {
        h5: h5Window,
        weekly: weeklyWindow,
        monthly: monthlyWindow,
      },
      ...(fetchedCandidates.length > 0 ? { fetched_at: Math.max(...fetchedCandidates) } : {}),
    };

    if (!overrides) return base;
    return {
      ...base,
      ...overrides,
      provider,
      window_5h: {
        ...base.window_5h,
        ...(overrides.window_5h ?? {}),
      },
    };
  }

  private computeWindowsForProviders(
    providers: readonly string[],
    now: number,
  ): Map<
    string,
    {
      h5: { requests: number; tokens: number; cash_usd: number };
      weekly: { requests: number; tokens: number; cash_usd: number };
      monthly: { requests: number; tokens: number; cash_usd: number };
    }
  > {
    const providerSet = new Set(providers);
    const out = new Map<
      string,
      {
        h5: { requests: number; tokens: number; cash_usd: number };
        weekly: { requests: number; tokens: number; cash_usd: number };
        monthly: { requests: number; tokens: number; cash_usd: number };
      }
    >();
    const seenByProvider = new Map<string, Set<string>>();
    for (const p of providers) {
      out.set(p, {
        h5: { requests: 0, tokens: 0, cash_usd: 0 },
        weekly: { requests: 0, tokens: 0, cash_usd: 0 },
        monthly: { requests: 0, tokens: 0, cash_usd: 0 },
      });
      seenByProvider.set(p, new Set<string>());
    }

    const from5h = now - FIVE_HOURS_MS;
    const from7d = now - SEVEN_DAYS_MS;
    const from30d = now - THIRTY_DAYS_MS;

    const addSample = (provider: string, ts: number, tokens: number, cashUsd: number) => {
      const entry = out.get(provider);
      if (entry === undefined) return;
      if (ts >= from30d && ts <= now) {
        entry.monthly.requests += 1;
        entry.monthly.tokens += tokens;
        entry.monthly.cash_usd += cashUsd;
      }
      if (ts >= from7d && ts <= now) {
        entry.weekly.requests += 1;
        entry.weekly.tokens += tokens;
        entry.weekly.cash_usd += cashUsd;
      }
      if (ts >= from5h && ts <= now) {
        entry.h5.requests += 1;
        entry.h5.tokens += tokens;
        entry.h5.cash_usd += cashUsd;
      }
    };

    if (this.deps.usageReader !== undefined) {
      const records = this.deps.usageReader.list(from30d, now + 1);
      for (const r of records) {
        if (r.attempts === 0) continue;
        if (r.agentic_usage?.length) {
          for (const [provider, row] of usageByProvider(r)) {
            if (r.request_id) seenByProvider.get(provider)?.add(r.request_id);
            addSample(provider, r.ts, row.tokens, row.cash_usd);
          }
          continue;
        }
        if (!providerSet.has(r.provider)) continue;
        if (r.request_id) seenByProvider.get(r.provider)?.add(r.request_id);
        const tokens =
          (r.usage.units.tokens?.input_tokens ?? 0) +
          (r.usage.units.tokens?.output_tokens ?? 0);
        const cashUsd = toUsdAmount(r.cost.cash.total, r.cost.currency ?? 'USD');
        addSample(r.provider, r.ts, tokens, cashUsd);
      }
    }

    for (const ev of this.liveEvents) {
      if (ev.ts < from30d || ev.ts > now) continue;
      if (!providerSet.has(ev.provider)) continue;
      const seen = seenByProvider.get(ev.provider);
      if (seen !== undefined) {
        if (seen.has(ev.request_id)) continue;
        seen.add(ev.request_id);
      }
      addSample(ev.provider, ev.ts, ev.tokens, ev.cash_usd);
    }

    for (const entry of out.values()) {
      entry.h5.cash_usd = Math.round(entry.h5.cash_usd * 1_000_000) / 1_000_000;
      entry.weekly.cash_usd = Math.round(entry.weekly.cash_usd * 1_000_000) / 1_000_000;
      entry.monthly.cash_usd = Math.round(entry.monthly.cash_usd * 1_000_000) / 1_000_000;
    }

    return out;
  }
}

function parseHeaderNum(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}
