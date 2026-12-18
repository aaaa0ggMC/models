export interface UsageSummaryQuery {
  from_ts?: number | undefined;
  to_ts?: number | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  status?: string | undefined;
  q?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

interface Searchable {
  ts: number;
  request_id: string;
  provider: string;
  model: string;
  model_alias?: string;
  status: string;
  auth?: { key_id?: string };
}

function group(status: string) {
  return status === 'ok' ? 'success' : status === 'failed' ? 'error' : status;
}

export function pagination({ limit = 50, offset = 0 }: UsageSummaryQuery) {
  return {
    limit: Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.trunc(limit))) : 50,
    offset: Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0,
  };
}

/** Input is ascending. Seek the upper bound, then count and collect only the requested page. */
export function querySortedSummaries<T extends Searchable>(rows: readonly T[], query: UsageSummaryQuery) {
  const { limit, offset } = pagination(query);
  const { from_ts = -Infinity, to_ts = Infinity, provider, model } = query;
  const status = group(query.status ?? '');
  const q = query.q?.trim().toLowerCase();
  const providers = new Set<string>();
  const items: T[] = [];
  let total = 0;
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.ts <= to_ts) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.ts < from_ts) break;
    providers.add(r.provider);
    if (provider && r.provider !== provider) continue;
    if (model && r.model !== model) continue;
    if (status && group(r.status) !== status) continue;
    if (q && ![r.request_id, r.model, r.model_alias, r.provider, r.auth?.key_id]
      .some(value => value?.toLowerCase().includes(q))) continue;
    if (total >= offset && items.length < limit) items.push(r);
    total++;
  }
  return { items, total, providers: [...providers].sort() };
}
