import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { adminApi, ApiRequestError, type ActionableError } from '../api/client.js';
import type {
  ProviderConfig,
  ProviderTelemetrySnapshotDto,
  SubscriptionWindowQuotaDto,
} from '../api/types.js';
import { ProviderIcon } from '../components/ProviderIcon.js';
import {
  EmptyState,
  ErrorBanner,
  Modal,
  PageHeader,
  StatStrip,
  StatusBadge,
  useSimulatedProgress,
} from '../components/ui.js';
import { formatUsd } from '../format.js';

const CNY_PER_USD = 7.2;

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatCompactCredits(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '-';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '<1m';
  const mins = Math.ceil(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 24) return remM > 0 ? `${hrs}h${remM}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remH = hrs % 24;
  return remH > 0 ? `${days}天${remH}h` : `${days}天`;
}

function remainingWindow(win: SubscriptionWindowQuotaDto, fetchedAt: number | undefined, nowSec: number) {
  const deadline = win.reset_at && win.reset_at > 0 ? win.reset_at
    : fetchedAt && win.reset_after_seconds !== undefined ? fetchedAt / 1000 + win.reset_after_seconds : undefined;
  return deadline === undefined ? win.reset_after_seconds : Math.max(0, Math.ceil(deadline - nowSec));
}

function formatReset(seconds?: number): string {
  if (seconds === undefined) return '';
  return seconds > 0 ? `${formatDuration(seconds)} 后重置` : '待更新';
}

function estimateWindowProjection(
  win: SubscriptionWindowQuotaDto,
  pct: number | undefined,
  defaultWindowSeconds: number,
  remSec: number | undefined,
): { text: string; warn: boolean } | null {
  if (pct === undefined || pct <= 0 || pct >= 100) return null;
  const winSec = win.limit_window_seconds ?? defaultWindowSeconds;
  if (remSec === undefined || remSec <= 0 || remSec >= winSec) return null;
  const elapsedSec = winSec - remSec;
  if (elapsedSec < 60) return null;
  const ratePerSec = pct / elapsedSec;
  const projectedPct = Math.round(pct * (winSec / elapsedSec) * 10) / 10;
  if (projectedPct > 100) {
    const exhaustSec = (100 - pct) / ratePerSec;
    return { text: `预计 ${formatDuration(exhaustSec)}后耗尽`, warn: true };
  }
  if (win.used_usd !== undefined && win.limit_usd !== undefined && win.limit_usd > 0) {
    const projectedUsd = win.used_usd * (winSec / elapsedSec);
    return { text: `预计重置前 ${projectedPct}% (${formatUsd(projectedUsd)})`, warn: false };
  }
  return { text: `预计重置前 ${projectedPct}%`, warn: false };
}

function estimateCreditsProjection(
  s: ProviderTelemetrySnapshotDto,
  nowMs: number,
): { text: string; warn: boolean } | null {
  if (
    !s.period_start ||
    !s.period_end ||
    s.used_credits === undefined ||
    s.used_credits <= 0 ||
    s.total_credits === undefined ||
    s.total_credits <= 0
  ) {
    return null;
  }
  const startMs = Date.parse(s.period_start);
  const endMs = Date.parse(s.period_end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  if (nowMs <= startMs || nowMs >= endMs) return null;
  const elapsedMs = nowMs - startMs;
  if (elapsedMs < 60_000) return null;
  const totalMs = endMs - startMs;
  const projectedPct =
    Math.round(((s.used_credits * (totalMs / elapsedMs)) / s.total_credits) * 1000) / 10;
  if (s.remaining_credits !== undefined && s.remaining_credits > 0 && projectedPct > 100) {
    const exhaustSec = s.remaining_credits / (s.used_credits / elapsedMs) / 1000;
    return { text: `预计 ${formatDuration(exhaustSec)}后耗尽`, warn: true };
  }
  if (projectedPct <= 100) {
    return { text: `周期末预计 ${projectedPct}%`, warn: false };
  }
  return null;
}

function estimateCashProjection(
  s: ProviderTelemetrySnapshotDto,
): { daysText: string; dailyText: string; warn: boolean } | null {
  if (s.balance === undefined || s.balance <= 0) return null;
  let dailyUsd = 0;
  if ((s.windows?.weekly?.cash_usd ?? 0) > 0) {
    dailyUsd = (s.windows?.weekly?.cash_usd ?? 0) / 7;
  } else if ((s.windows?.monthly?.cash_usd ?? 0) > 0) {
    dailyUsd = (s.windows?.monthly?.cash_usd ?? 0) / 30;
  } else if (s.window_5h.cash_usd > 0) {
    dailyUsd = (s.window_5h.cash_usd / 5) * 24;
  }
  if (dailyUsd <= 0) return null;
  const cur = (s.currency ?? 'USD').toUpperCase();
  const balanceUsd = cur === 'CNY' ? s.balance / CNY_PER_USD : s.balance;
  const daysLeft = balanceUsd / dailyUsd;
  const daysText =
    daysLeft < 1
      ? `~${Math.max(1, Math.round(daysLeft * 24))}小时`
      : daysLeft < 365
        ? `~${Math.round(daysLeft)}天`
        : '>1年';
  const dailyInCur = cur === 'CNY' ? dailyUsd * CNY_PER_USD : dailyUsd;
  const sym = cur === 'CNY' ? '¥' : cur === 'USD' ? '$' : `${cur} `;
  return {
    daysText,
    dailyText: `${sym}${dailyInCur.toFixed(2)}`,
    warn: daysLeft < 3,
  };
}

function hasUpstreamQuotaData(s: ProviderTelemetrySnapshotDto): boolean {
  return (
    s.balance_supported === true || s.credit_usage_pct !== undefined ||
    s.window_5h.upstream_remaining_tokens !== undefined ||
    s.quota_status === 'unauthorized' ||
    s.balance !== undefined ||
    s.remaining_credits !== undefined ||
    s.total_credits !== undefined ||
    pickPrimaryWindow(s) !== null ||
    s.window_5h.upstream_remaining_requests !== undefined
  );
}

function ProgressBar({ pct }: { pct: number }): React.JSX.Element {
  const clamped = Math.min(100, Math.max(0, pct));
  return (
    <div
      role="progressbar" aria-label="已用配额" aria-valuenow={clamped}
      style={{
        height: 6,
        borderRadius: 999,
        background: 'var(--ag-border)',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          height: '100%',
          width: `${clamped}%`,
          transition: 'width 240ms var(--ag-ease)',
          borderRadius: 999,
          background:
            clamped >= 90
              ? 'var(--ag-danger)'
              : clamped >= 70
                ? 'var(--ag-warning)'
                : 'var(--ag-accent)',
        }}
      />
    </div>
  );
}

function WindowRow({
  nowSec,
  fetchedAt,
  label,
  win,
  defaultWindowSeconds,
}: {
  nowSec: number;
  fetchedAt: number | undefined;
  label: string;
  win?: SubscriptionWindowQuotaDto;
  defaultWindowSeconds: number;
}): React.JSX.Element | null {
  if (!win) return null;
  const hasPct = win.used_percent !== undefined;
  const hasLocal = (win.requests ?? 0) > 0 || (win.tokens ?? 0) > 0 || (win.cash_usd ?? 0) > 0;
  if (!hasPct && !hasLocal) return null;

  const pct = hasPct ? Math.min(100, Math.max(0, Math.round((win.used_percent ?? 0) * 10) / 10)) : undefined;
  const remPct = pct !== undefined ? Math.max(0, Math.round((100 - pct) * 10) / 10) : undefined;
  const remaining = remainingWindow(win, fetchedAt, nowSec);
  const resetText = formatReset(remaining);
  const usdQuota =
    win.used_usd !== undefined && win.limit_usd !== undefined
      ? ` · ${formatUsd(win.used_usd)} / ${formatUsd(win.limit_usd)}`
      : '';
  const projection = estimateWindowProjection(
    win,
    pct,
    defaultWindowSeconds,
    remaining,
  );

  return (
    <div style={{ display: 'grid', gap: 5 }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          fontSize: 12,
          gap: '2px 8px',
        }}
      >
        <span className="ag-secondary">{label}</span>
        <span className="ag-mono ag-tabular" style={{ fontWeight: 500 }}>
          {pct !== undefined
            ? `已用 ${pct}% / 剩余 ${remPct}%${usdQuota}`
            : `${win.requests ?? 0} 次 · ${formatTokens(win.tokens ?? 0)}`}
          {resetText ? ` (${resetText})` : ''}
        </span>
      </div>
      {pct !== undefined && <ProgressBar pct={pct} />}
      {projection && (
        <div
          className="ag-mono ag-tabular"
          style={{
            fontSize: 11,
            color: projection.warn ? 'var(--ag-warning)' : 'var(--ag-text-secondary)',
          }}
        >
          {projection.text}
        </div>
      )}
      {pct !== undefined && hasLocal && (
        <div className="ag-secondary ag-mono ag-tabular" style={{ fontSize: 11 }}>
          网关统计：{win.requests ?? 0} 次 · {formatTokens(win.tokens ?? 0)}
          {(win.cash_usd ?? 0) > 0 ? ` · ${formatUsd(win.cash_usd ?? 0)}` : ''}
        </div>
      )}
    </div>
  );
}

function pickPrimaryWindow(
  s: ProviderTelemetrySnapshotDto,
): { label: string; win: SubscriptionWindowQuotaDto; defaultSec: number } | null {
  const candidates: Array<{
    label: string;
    win: SubscriptionWindowQuotaDto | undefined;
    defaultSec: number;
  }> = [
    { label: '5小时', win: s.windows?.h5, defaultSec: 5 * 3600 },
    { label: '7天', win: s.windows?.weekly, defaultSec: 7 * 86400 },
    { label: '30天', win: s.windows?.monthly, defaultSec: 30 * 86400 },
  ];
  const withPct = candidates.filter((c): c is { label: string; win: SubscriptionWindowQuotaDto; defaultSec: number } =>
    c.win?.used_percent !== undefined || c.win?.limit_usd !== undefined,
  );
  if (withPct.length === 0) return null;
  withPct.sort((a, b) => (b.win.used_percent ?? 0) - (a.win.used_percent ?? 0));
  return withPct[0] ?? null;
}

function balanceStatus(s: ProviderTelemetrySnapshotDto, enabled: boolean) {
  if (!enabled) return ['neutral', '已停用'] as const;
  if (s.quota_status === 'unauthorized') return ['warning', '无权限'] as const;
  if (s.window_5h.upstream_remaining_requests === 0 || s.window_5h.upstream_remaining_tokens === 0 ||
      (pickPrimaryWindow(s)?.win.used_percent ?? 0) >= 100) return ['warning', '限流'] as const;
  return s.available ? ['success', '可用'] as const : ['danger', '异常'] as const;
}

function BalanceSummary({ s, nowSec }: { s: ProviderTelemetrySnapshotDto; nowSec: number }) {
  if (s.quota_status === 'unauthorized') return <span className="ag-secondary">无查询权限</span>;
  const primary = pickPrimaryWindow(s);
  const cash = estimateCashProjection(s);
  const pct = s.credit_usage_pct ?? primary?.win.used_percent;
  const reset = primary && formatReset(remainingWindow(primary.win, s.fetched_at, nowSec));
  const { upstream_remaining_requests: requests, upstream_remaining_tokens: tokens } = s.window_5h;
  let amount = '—';
  if (s.balance !== undefined) amount = `${s.balance.toFixed(2)} ${s.currency ?? ''}`;
  else if (s.remaining_credits !== undefined || s.total_credits !== undefined) {
    amount = `剩 ${formatCompactCredits(s.remaining_credits)} / ${formatCompactCredits(s.total_credits)}`;
  } else if (primary) {
    amount = primary.win.used_percent !== undefined
      ? `${primary.label}剩余 ${Math.max(0, 100 - primary.win.used_percent).toFixed(1)}%`
      : `${primary.label}上限 ${formatUsd(primary.win.limit_usd!)}`;
  } else if (requests !== undefined) amount = `剩 ${requests} 次`;
  else if (tokens !== undefined) amount = `剩 ${formatTokens(tokens)} Token`;
  return <div className="ag-balance-summary">
    <strong className="ag-mono">{amount}</strong>
    {pct !== undefined && <ProgressBar pct={pct} />}
    <small className="ag-secondary">{[
      pct !== undefined && `已用 ${Math.round(pct * 10) / 10}%`,
      cash && `预计可用 ${cash.daysText}`, reset,
    ].filter(Boolean).join(' · ')}</small>
  </div>;
}

export function ProviderBalancesPage(): React.JSX.Element {
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const tick = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 30_000);
    return () => window.clearInterval(tick);
  }, []);
  const [snapshots, setSnapshots] = useState<Record<string, ProviderTelemetrySnapshotDto>>({});
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [refreshingOne, setRefreshingOne] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [refreshProgress, setRefreshProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const simulatedProgress = useSimulatedProgress(refreshing && refreshProgress === null);
  const [error, setError] = useState<ActionableError | null>(null);
  const runIdRef = useRef<number>(0);

  const loadData = useCallback(async (doRefresh = false) => {
    const runId = ++runIdRef.current;
    if (doRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const [telRes, pRes] = await Promise.all([
        adminApi.getRoutingTelemetry(),
        adminApi.listProviders(),
      ]);
      if (runIdRef.current !== runId) return;

      const baseSnapshots = telRes.snapshots ?? {};
      setProviders(pRes.items);
      setLoading(false);

      setSnapshots(baseSnapshots);
      if (!doRefresh) return;
      const targetIds = pRes.items.filter(p => p.enabled).map(p => p.id);
      let done = 0;
      setRefreshProgress({ done: 0, total: targetIds.length });

      let failures = 0;
      async function probe(pid: string) {
          try {
            const res = await adminApi.refreshRoutingTelemetry(pid);
            if (runIdRef.current !== runId) return;
            const snap = res.snapshots?.[pid];
            if (snap !== undefined) {
              setSnapshots((prev) => ({ ...prev, [pid]: snap }));
            } else failures++;
          } catch {
            failures++;
          } finally {
            if (runIdRef.current !== runId) return;
            done += 1;
            setRefreshProgress({ done, total: targetIds.length });
          }
      }
      const queue = targetIds.values();
      await Promise.all(Array.from({ length: Math.min(6, targetIds.length) }, async () => {
        for (const pid of queue) {
          if (runIdRef.current !== runId) return;
          await probe(pid);
        }
      }));
      if (failures && runIdRef.current === runId) {
        setError({ category: '余量探测未完成', message: `${failures} 个渠道失败，请重试` });
      }
    } catch (err) {
      if (runIdRef.current !== runId) return;
      setError(
        err instanceof ApiRequestError
          ? err.actionable
          : { category: '加载失败', message: err instanceof Error ? err.message : '加载失败' },
      );
    } finally {
      if (runIdRef.current === runId) {
        setLoading(false);
        setRefreshing(false);
        setRefreshProgress(null);
      }
    }
  }, []);

  const refreshSingle = useCallback(async (pid: string) => {
    setRefreshingOne(pid);
    try {
      const res = await adminApi.refreshRoutingTelemetry(pid);
      const snap = res.snapshots?.[pid];
      if (snap !== undefined) {
        setSnapshots((prev) => ({ ...prev, [pid]: snap }));
      }
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.actionable
          : { category: '刷新失败', message: err instanceof Error ? err.message : '刷新失败' },
      );
    } finally {
      setRefreshingOne((cur) => (cur === pid ? null : cur));
    }
  }, []);

  useEffect(() => {
    void loadData();
    return () => { runIdRef.current++; };
  }, [loadData]);

  const rows = useMemo(() => providers.flatMap(provider => {
    const s = snapshots[provider.id];
    if (!s || s.provider !== provider.id) return [];
    return [{ provider, s, status: balanceStatus(s, provider.enabled), supported: hasUpstreamQuotaData(s) }];
  }), [providers, snapshots]);
  const supported = rows.filter(row => row.supported);
  const term = query.trim().toLowerCase();
  const visible = (showAll ? rows : supported).filter(({ provider, s }) =>
    `${provider.label} ${provider.id} ${s.plan_type ?? ''}`.toLowerCase().includes(term));
  const selected = rows.find(row => row.provider.id === selectedId);
  const selectedSnapshot = selected?.s;
  const selectedTitle = selected?.provider.label || selectedId;
  const busy = loading || refreshing || refreshingOne !== null;
  const selectedHasCash = selectedSnapshot?.balance !== undefined;
  const selectedHasCredits =
    selectedSnapshot !== undefined &&
    (selectedSnapshot.remaining_credits !== undefined ||
      selectedSnapshot.total_credits !== undefined);
  const selectedCashProj = selectedSnapshot ? estimateCashProjection(selectedSnapshot) : null;
  const selectedCreditsProj = selectedSnapshot
    ? estimateCreditsProjection(selectedSnapshot, Date.now())
    : null;

  return (
    <div className="ag-page">
      <PageHeader
        title="余额与配额"
        helpSection="usage"
        actions={
          <button
            type="button"
            className="ag-btn ag-btn-primary ag-tabular"
            disabled={busy}
            onClick={() => void loadData(true)}
          >
            {refreshing
              ? refreshProgress !== null && refreshProgress.total > 0
                ? `刷新中 ${refreshProgress.done}/${refreshProgress.total} (${Math.round((refreshProgress.done / refreshProgress.total) * 100)}%)`
                : `刷新中 ${simulatedProgress}%`
              : '刷新余量'}
          </button>
        }
      />

      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <StatStrip items={[
        ['余额与配额', supported.length],
        ['有窗口配额', supported.filter(({ s }) => pickPrimaryWindow(s)).length],
        ['待处理', supported.filter(({ status }) => status[0] === 'warning' || status[0] === 'danger').length],
      ]} />
      <div className="ag-toolbar">
        <input type="search" className="ag-input" aria-label="搜索渠道" placeholder="搜索渠道或套餐"
          value={query} onChange={e => setQuery(e.target.value)} />
        <label style={{ marginLeft: 'auto' }}><input type="checkbox" checked={showAll}
          onChange={e => setShowAll(e.target.checked)} /> 全部渠道</label>
      </div>
      {loading ? <div className="ag-card ag-secondary">加载中…</div> : !visible.length ? (
        <EmptyState message={term ? '未找到渠道' : '请先配置余额或配额'} />
      ) : (
        <div className="ag-table-wrap">
          <table className="ag-table ag-balances ag-tabular">
            <thead><tr>
              <th>渠道</th>
              <th>状态</th>
              <th>余额 / 配额</th>
              <th>30 天用量</th>
              <th>更新时间</th>
              <th>操作</th>
            </tr></thead>
            <tbody>{visible.map(({ provider, s, status }) => {
              const monthly = s.windows?.monthly;
              return <tr key={provider.id}>
                <td><div className="ag-toolbar">
                  <ProviderIcon providerId={provider.id} size={20} />
                  <div><strong>{provider.label || provider.id}</strong><br /><code className="ag-secondary">{provider.id}</code></div>
                  {s.plan_type && <StatusBadge tone="info">{s.plan_type}</StatusBadge>}
                  {s.is_off_peak && <StatusBadge tone="success">闲时</StatusBadge>}
                </div></td>
                <td><StatusBadge tone={status[0]}>{status[1]}</StatusBadge></td>
                <td><BalanceSummary s={s} nowSec={nowSec} /></td>
                <td>{monthly ? <>{monthly.requests ?? 0} 次 · {formatTokens(monthly.tokens ?? 0)} Token<br />
                  <small className="ag-secondary">日均 {formatUsd((monthly.cash_usd ?? 0) / 30)}</small></> : '—'}</td>
                <td className="ag-mono">{s.fetched_at === undefined ? '—' : new Date(s.fetched_at).toLocaleTimeString('zh-CN', { hour12: false })}</td>
                <td><button className="ag-btn ag-btn-sm" disabled={busy || !provider.enabled}
                  onClick={() => void refreshSingle(provider.id)}>{refreshingOne === provider.id ? '刷新中' : '刷新'}</button>{' '}
                  <button className="ag-btn ag-btn-sm" onClick={() => setSelectedId(provider.id)}>详情</button></td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      )}

      <Modal
        open={selectedSnapshot !== undefined}
        title={selectedTitle || '配额详情'}
        onClose={() => setSelectedId(null)}
        footer={
          selectedSnapshot && (
            <>
              <span
                className="ag-secondary ag-mono"
                style={{ fontSize: 11, marginRight: 'auto' }}
              >
                {selectedSnapshot.fetched_at !== undefined
                  ? `更新：${new Date(selectedSnapshot.fetched_at).toLocaleTimeString('zh-CN')}`
                  : ''}
              </span>
              <button
                type="button"
                className="ag-btn ag-btn-sm"
                disabled={busy || !selected?.provider.enabled}
                onClick={() => void refreshSingle(selectedSnapshot.provider)}
              >
                {refreshingOne === selectedSnapshot.provider ? '刷新中…' : '刷新此渠道'}
              </button>
              <button
                type="button"
                className="ag-btn ag-btn-primary ag-btn-sm"
                onClick={() => setSelectedId(null)}
              >
                关闭
              </button>
            </>
          )
        }
      >
        {selectedSnapshot && (
          <div style={{ display: 'grid', gap: 14 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <ProviderIcon providerId={selectedSnapshot.provider} size={22} />
                <span className="ag-secondary ag-mono" style={{ fontSize: 12 }}>
                  {selectedSnapshot.provider}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {selectedSnapshot.plan_type && (
                  <StatusBadge tone="info">{selectedSnapshot.plan_type}</StatusBadge>
                )}
                {selectedSnapshot.quota_status === 'unauthorized' && (
                  <StatusBadge tone="warning">无查询权限</StatusBadge>
                )}
                {selectedSnapshot.is_off_peak !== undefined && (
                  <StatusBadge tone={selectedSnapshot.is_off_peak ? 'success' : 'neutral'}>
                    {selectedSnapshot.is_off_peak ? '闲时优惠' : '标准时段'}
                  </StatusBadge>
                )}
                <StatusBadge tone={selectedSnapshot.available ? 'success' : 'danger'}>
                  {selectedSnapshot.available ? '可用' : '不可用'}
                </StatusBadge>
              </div>
            </div>

            {selectedSnapshot.quota_status === 'unauthorized' && (
              <div
                className="ag-secondary"
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--ag-surface-raised)',
                  fontSize: 12,
                }}
              >
                {selectedSnapshot.quota_message ?? '凭据无权限'}
              </div>
            )}

            {selectedHasCash && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: 'var(--ag-surface-raised)',
                  display: 'grid',
                  gap: 6,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'baseline',
                    gap: 8,
                  }}
                >
                  <span className="ag-secondary" style={{ fontSize: 12 }}>
                    账户余额
                  </span>
                  <span className="ag-mono ag-tabular" style={{ fontSize: 20, fontWeight: 700 }}>
                    {selectedSnapshot.balance?.toFixed(2)} {selectedSnapshot.currency ?? ''}
                  </span>
                </div>
                {(selectedSnapshot.granted_balance !== undefined ||
                  selectedSnapshot.topped_up_balance !== undefined) && (
                  <div
                    className="ag-secondary ag-mono ag-tabular"
                    style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11 }}
                  >
                    <span>赠金 {selectedSnapshot.granted_balance?.toFixed(2) ?? '-'}</span>
                    <span>充值 {selectedSnapshot.topped_up_balance?.toFixed(2) ?? '-'}</span>
                  </div>
                )}
                {selectedCashProj && (
                  <div
                    className="ag-mono ag-tabular"
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 11,
                      color: selectedCashProj.warn
                        ? 'var(--ag-warning)'
                        : 'var(--ag-text-secondary)',
                    }}
                  >
                    <span>预计可用 {selectedCashProj.daysText}</span>
                    <span>日均 {selectedCashProj.dailyText}</span>
                  </div>
                )}
              </div>
            )}

            {selectedHasCredits && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: 'var(--ag-surface-raised)',
                  display: 'grid',
                  gap: 6,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    justifyContent: 'space-between',
                    alignItems: 'baseline',
                    gap: '2px 8px',
                  }}
                >
                  <span className="ag-secondary" style={{ fontSize: 12 }}>
                    订阅积分
                  </span>
                  <span
                    className="ag-mono ag-tabular"
                    style={{ fontSize: 13, fontWeight: 600, wordBreak: 'break-all' }}
                  >
                    {`剩 ${selectedSnapshot.remaining_credits?.toLocaleString() ?? '-'} / ${selectedSnapshot.total_credits?.toLocaleString() ?? '-'}`}
                    {selectedSnapshot.credit_usage_pct !== undefined
                      ? ` (已用 ${Math.round(selectedSnapshot.credit_usage_pct * 10) / 10}%)`
                      : ''}
                  </span>
                </div>
                {selectedSnapshot.credit_usage_pct !== undefined && (
                  <ProgressBar pct={selectedSnapshot.credit_usage_pct} />
                )}
                {(selectedSnapshot.period_start || selectedSnapshot.period_end) && (
                  <div className="ag-secondary ag-mono" style={{ fontSize: 11 }}>
                    周期：{selectedSnapshot.period_start ?? '?'} ~ {selectedSnapshot.period_end ?? '?'}
                  </div>
                )}
                {selectedCreditsProj && (
                  <div
                    className="ag-mono ag-tabular"
                    style={{
                      fontSize: 11,
                      color: selectedCreditsProj.warn
                        ? 'var(--ag-warning)'
                        : 'var(--ag-text-secondary)',
                    }}
                  >
                    {selectedCreditsProj.text}
                  </div>
                )}
              </div>
            )}

            <div style={{ display: 'grid', gap: 10 }}>
              <WindowRow
                nowSec={nowSec} fetchedAt={selectedSnapshot.fetched_at}
                label="5小时窗口"
                defaultWindowSeconds={5 * 3600}
                win={
                  selectedSnapshot.windows?.h5 ?? {
                    requests: selectedSnapshot.window_5h.requests,
                    tokens: selectedSnapshot.window_5h.tokens,
                    cash_usd: selectedSnapshot.window_5h.cash_usd,
                  }
                }
              />
              <WindowRow
                nowSec={nowSec} fetchedAt={selectedSnapshot.fetched_at}
                label="7天窗口"
                defaultWindowSeconds={7 * 86400}
                win={selectedSnapshot.windows?.weekly}
              />
              <WindowRow
                nowSec={nowSec} fetchedAt={selectedSnapshot.fetched_at}
                label="30天窗口"
                defaultWindowSeconds={30 * 86400}
                win={selectedSnapshot.windows?.monthly}
              />
              {selectedSnapshot.window_5h.upstream_remaining_requests !== undefined && (
                <div
                  className="ag-secondary ag-mono ag-tabular"
                  style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11 }}
                >
                  <span>上游剩余请求</span>
                  <span>{selectedSnapshot.window_5h.upstream_remaining_requests}</span>
                </div>
              )}
              {selectedSnapshot.window_5h.upstream_remaining_tokens !== undefined && (
                <div
                  className="ag-secondary ag-mono ag-tabular"
                  style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11 }}
                >
                  <span>上游剩余 Token</span>
                  <span>{formatTokens(selectedSnapshot.window_5h.upstream_remaining_tokens)}</span>
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
