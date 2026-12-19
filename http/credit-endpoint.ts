import type { Clock } from '../ir/clock.js';
import { toUsdAmount } from '../metering/pricing.js';
import type { VirtualKeyStore } from '../storage/virtual-keys.js';

export interface CreditUsageRecordLike {
  request_id?: string;
  auth?: { key_id?: string };
  cost: { cash: { total: number }; as_api: { total: number }; currency?: string };
  price_snapshot?: { currency?: string } | null;
}

export interface KeyUsageTotals {
  used_micros: number;
  used_cash_micros: number;
  used_as_api_micros: number;
  total_requests: number;
}

export interface KeyUsageAggregator {
  getTotals(keyId: string): KeyUsageTotals;
  getUsedMicros(keyId: string): number;
}

const zero = { used_micros: 0, used_cash_micros: 0, used_as_api_micros: 0, total_requests: 0 };

export function createKeyUsageAggregator({ usageReader, pending, cacheTtlMs = 0 }: {
  pending?: () => Iterable<CreditUsageRecordLike>;
  usageReader: {
    list(fromTs: number, toTs: number): ReadonlyArray<CreditUsageRecordLike>;
    getRevision?: () => number;
  };
  cacheTtlMs?: number;
}): KeyUsageAggregator {
  let revision: number | undefined;
  let expiresAt = 0;
  let totals = new Map<string, KeyUsageTotals>();
  // 只需记住刷新快照时恰好也在队列中的 ID（异步写已提交、Promise 尚未返回）。
  let committed = new Set<string>();

  function add(row: KeyUsageTotals, r: CreditUsageRecordLike): void {
    const currency = r.cost.currency ?? r.price_snapshot?.currency ?? 'USD';
    const cash = toUsdAmount(r.cost.cash.total, currency);
    const asApi = toUsdAmount(r.cost.as_api.total, currency);
    // 每笔单独取较大值，订阅请求即使现金支出为零也消耗预算。
    row.used_micros += Math.round(Math.max(cash, asApi) * 1_000_000);
    row.used_cash_micros += Math.round(cash * 1_000_000);
    row.used_as_api_micros += Math.round(asApi * 1_000_000);
    row.total_requests++;
  }

  function getTotals(keyId: string): KeyUsageTotals {
    const current = usageReader.getRevision?.();
    if (current !== undefined ? current !== revision : cacheTtlMs <= 0 || Date.now() >= expiresAt) {
      const next = new Map<string, KeyUsageTotals>();
      const queued = new Set(Array.from(pending?.() ?? [], r => r.request_id));
      committed = new Set();
      for (const r of usageReader.list(0, Number.MAX_SAFE_INTEGER)) {
        const id = r.auth?.key_id;
        if (id === undefined) continue;
        if (r.request_id && queued.has(r.request_id)) committed.add(r.request_id);
        const row = next.get(id) ?? { ...zero };
        add(row, r);
        next.set(id, row);
      }
      totals = next;
      revision = current;
      expiresAt = Date.now() + cacheTtlMs;
    }
    const result = { ...(totals.get(keyId) ?? zero) };
    for (const r of pending?.() ?? []) {
      if (r.auth?.key_id === keyId && !(r.request_id && committed.has(r.request_id))) add(result, r);
    }
    return result;
  }
  return { getTotals, getUsedMicros: (keyId) => getTotals(keyId).used_micros };
}

export interface CreditHttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface CreditAuthContext {
  key_id: string;
  via?: 'virtual_key' | 'access_token' | 'permissive' | 'deny';
}

export interface CreditEndpointPort {
  getCredit(auth: CreditAuthContext): Promise<CreditHttpResult>;
}

const usd = (micros: number) => Math.round(micros) / 1_000_000;

export function createCreditEndpoint(deps: {
  usageAggregator: Pick<KeyUsageAggregator, 'getTotals'>;
  virtualKeys?: Pick<VirtualKeyStore, 'get'>;
  clock: Clock;
}): CreditEndpointPort {
  return {
    async getCredit(auth) {
      const totals = deps.usageAggregator.getTotals(auth.key_id);
      const record = auth.via === 'virtual_key' ? await deps.virtualKeys?.get(auth.key_id) : undefined;
      const limit = record?.budget_micros;
      const budget = limit !== undefined && limit > 0 ? limit : null;
      const remaining = budget === null ? null : Math.max(0, budget - totals.used_micros);
      const budgetUsd = budget === null ? null : usd(budget);
      const usedUsd = usd(totals.used_micros);
      const rate = record?.rate_limit;
      return {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        body: JSON.stringify({
          object: 'credit',
          key_id: auth.key_id,
          name: record?.name ?? null,
          auth_mode: auth.via ?? null,
          currency: 'USD',
          unlimited: budget === null,
          exhausted: budget !== null && totals.used_micros >= budget,
          budget_usd: budgetUsd,
          budget_micros: budget,
          used_usd: usedUsd,
          used_micros: totals.used_micros,
          used_cash_usd: usd(totals.used_cash_micros),
          used_as_api_usd: usd(totals.used_as_api_micros),
          remaining_usd: remaining === null ? null : usd(remaining),
          remaining_micros: remaining,
          total_requests: totals.total_requests,
          rate_limit: rate == null ? null : { rpm: rate.rpm, tpm: rate.tpm },
          expires_at: record?.expires_at ?? null,
          fetched_at: deps.clock.now(),
          data: { total_credits: budgetUsd, total_usage: usedUsd },
        }),
      };
    },
  };
}
