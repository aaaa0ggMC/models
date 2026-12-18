import { DAY_MS, heatmapRange, UsageHeatmap } from '../components/UsageHeatmap.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { adminApi, ApiRequestError, type ActionableError } from '../api/client.js';
import { isProviderAutoDisabled } from '../api/model-availability.js';
import type {
  AliasRuleDto,
  ProviderConfig,
  UsageDashboardResponse,
  UsageTimeseriesResponse,
  VirtualKeyDto,
} from '../api/types.js';
import { RankedBarChart, Sparkline, TimeSeriesChart } from '../components/charts.js';
import {
  DeltaBadge,
  ErrorBanner,
  PageHeader,
  SegmentedControl,
  StatusBadge,
} from '../components/ui.js';
import { formatCompactNumber, formatInt, formatUsd } from '../format.js';
import { helpHref, navigate, updateQueryParams } from '../router.js';

export type OverviewRangeKey = '24h' | '7d' | '30d';

const RANGE_SPECS: Record<
  OverviewRangeKey,
  { label: string; durationMs: number; bucketMs: number }
> = {
  '24h': { label: '近 24 小时', durationMs: 24 * 3600_000, bucketMs: 3600_000 },
  '7d': { label: '近 7 天', durationMs: 7 * 24 * 3600_000, bucketMs: 6 * 3600_000 },
  '30d': { label: '近 30 天', durationMs: 30 * 24 * 3600_000, bucketMs: 24 * 3600_000 },
};

function computeDelta(curr: number, prev: number): number | null {
  if (!Number.isFinite(curr) || !Number.isFinite(prev)) return null;
  if (prev === 0) return curr === 0 ? 0 : null;
  return (curr - prev) / prev;
}

export function OverviewPage({
  query,
}: {
  query: URLSearchParams;
}): React.JSX.Element {
  const rawRange = query.get('range');
  const range: OverviewRangeKey =
    rawRange === '7d' || rawRange === '30d' ? rawRange : '24h';

  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<ActionableError | null>(null);

  const [usage, setUsage] = useState<UsageDashboardResponse | null>(null);
  const [prevUsage, setPrevUsage] = useState<UsageDashboardResponse | null>(null);
  const [daily, setDaily] = useState<UsageTimeseriesResponse | null>();
  const [timeseries, setTimeseries] = useState<UsageTimeseriesResponse | null>(null);
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [aliases, setAliases] = useState<AliasRuleDto[]>([]);
  const [virtualKeys, setVirtualKeys] = useState<VirtualKeyDto[] | null>(null);

  const pending = useRef<AbortController>();
  const loadData = useCallback(
    async (isBackground = false) => {
      pending.current?.abort();
      const { signal } = (pending.current = new AbortController());
      if (isBackground) setRefreshing(true);
      else setLoading(true);
      setError(null);

      const spec = RANGE_SPECS[range];
      const now = Date.now();
      const dailyRange = heatmapRange(now);
      const dailyRequest = adminApi.getUsageTimeseries(dailyRange.fromTs, dailyRange.toTs, DAY_MS, signal)
        .then(result => { if (!signal.aborted) setDaily(result); })
        .catch(() => { if (!signal.aborted) setDaily(null); });
      const fromTs = now - spec.durationMs;
      const prevFromTs = fromTs - spec.durationMs;

      try {
        const [u, pu, ts, provs, als, vks] = await Promise.all([
          adminApi.getUsageDashboard(fromTs, now, signal),
          adminApi.getUsageDashboard(prevFromTs, fromTs, signal),
          adminApi.getUsageTimeseries(fromTs, now, spec.bucketMs, signal),
          adminApi.listProviders(),
          adminApi.listAliases(),
          adminApi.listVirtualKeys(signal).catch(() => null),
        ]);

        if (signal.aborted) return;
        setUsage(u);
        setPrevUsage(pu);
        setTimeseries(ts);
        setProviders(provs.items);
        setAliases(als.items);
        setVirtualKeys(vks?.items ?? null);
      } catch (err) {
        if (signal.aborted) return;
        setError(
          err instanceof ApiRequestError
            ? err.actionable
            : { category: '加载失败', message: err instanceof Error ? err.message : '加载失败' },
        );
      } finally {
        await dailyRequest;
        if (!signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [range],
  );

  useEffect(() => {
    void loadData(false);
    return () => pending.current?.abort();
  }, [loadData]);

  function handleRangeChange(next: OverviewRangeKey) {
    updateQueryParams('overview', { range: next });
  }

  const buckets = timeseries?.buckets ?? [];
  const costSpark = buckets.map((b) => Math.max(b.cash_total, b.as_api_total));
  const reqSpark = buckets.map((b) => b.request_count);
  const tokSpark = buckets.map((b) => b.input_tokens + b.output_tokens);
  const unpricedSpark = buckets.map((b) => b.unpriced_count);

  const currSummary = usage?.summary;
  const prevSummary = prevUsage?.summary;

  const totalTokens = (currSummary?.input_tokens ?? 0) + (currSummary?.output_tokens ?? 0);
  const prevTotalTokens = (prevSummary?.input_tokens ?? 0) + (prevSummary?.output_tokens ?? 0);
  const cacheHitRate =
    currSummary && currSummary.input_tokens > 0
      ? Math.min(100, ((currSummary.cache_read_tokens ?? 0) / currSummary.input_tokens) * 100)
      : null;

  const enabledChannels = providers.filter(
    (p) => p.enabled && !isProviderAutoDisabled(p.auto_disabled),
  ).length;
  const autoDisabledChannels = providers.filter((p) =>
    isProviderAutoDisabled(p.auto_disabled),
  ).length;
  const errorCreds = providers.filter((p) => p.credential_health === 'error').length;
  const activeVks = virtualKeys?.filter((k) => k.status === 'active').length ?? '—';

  return (
    <div className="ag-page">
      <PageHeader
        title="概览"
        helpSection="overview"
        actions={
          <>
            <SegmentedControl
              value={range}
              options={[
                { value: '24h', label: '24 小时' },
                { value: '7d', label: '7 天' },
                { value: '30d', label: '30 天' },
              ]}
              onChange={handleRangeChange}
            />
            <button
              type="button"
              className="ag-btn"
              onClick={() => void loadData(true)}
              disabled={loading || refreshing}
            >
              {refreshing ? '刷新中' : '刷新'}
            </button>
          </>
        }
      />

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {usage && <div className="ag-ops">
        <StatusBadge tone={autoDisabledChannels || errorCreds ? 'warning' : 'success'}>
          {autoDisabledChannels || errorCreds ? '待处理' : '运行正常'}
        </StatusBadge>
        <button onClick={() => navigate('channels')}>启用渠道 <b>{enabledChannels}/{providers.length}</b></button>
        <button onClick={() => navigate('keys')}>活跃密钥 <b>{activeVks}</b></button>
        <button onClick={() => navigate('aliases')}>别名规则 <b>{aliases.length}</b></button>
      </div>}

      {/* 1. 四张 KPI 统计卡（区间费用 / 请求数 / Token / 未定价请求，97 §2.1 #1） */}
      {loading && !usage ? (
        <div className="ag-grid-4 ag-bento">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="ag-stat-card">
              <div className="ag-skeleton" style={{ width: '45%', height: 14 }} />
              <div className="ag-skeleton" style={{ width: '70%', height: 32 }} />
              <div className="ag-skeleton" style={{ width: '100%', height: 22 }} />
            </div>
          ))}
        </div>
      ) : (
        <div className="ag-grid-4 ag-bento">
          <div className="ag-stat-card">
            <div className="ag-stat-top">
              <span className="ag-stat-label">区间费用</span>
              <DeltaBadge
                deltaRatio={computeDelta(
                  Math.max(currSummary?.cash_total ?? 0, currSummary?.as_api_total ?? 0),
                  Math.max(prevSummary?.cash_total ?? 0, prevSummary?.as_api_total ?? 0),
                )}
                metricKind="cost"
              />
            </div>
            <div className="ag-stat-value">
              {formatUsd(
                Math.max(currSummary?.cash_total ?? 0, currSummary?.as_api_total ?? 0),
              )}
            </div>
            <div className="ag-stat-bottom">
              <span className="ag-secondary ag-tabular">等价额度</span>
              <Sparkline values={costSpark} />
            </div>
          </div>

          <div className="ag-stat-card">
            <div className="ag-stat-top">
              <span className="ag-stat-label">请求总数</span>
              <DeltaBadge
                deltaRatio={computeDelta(
                  currSummary?.request_count ?? 0,
                  prevSummary?.request_count ?? 0,
                )}
                metricKind="activity"
              />
            </div>
            <div className="ag-stat-value">{formatInt(currSummary?.request_count)}</div>
            <div className="ag-stat-bottom">
              <span className="ag-secondary">{RANGE_SPECS[range].label}</span>
              <Sparkline values={reqSpark} />
            </div>
          </div>

          <div className="ag-stat-card">
            <div className="ag-stat-top">
              <span className="ag-stat-label">Token 总量</span>
              <DeltaBadge
                deltaRatio={computeDelta(totalTokens, prevTotalTokens)}
                metricKind="activity"
              />
            </div>
            <div className="ag-stat-value">{formatCompactNumber(totalTokens)}</div>
            <div className="ag-stat-bottom">
              <span className="ag-secondary ag-tabular">
                入 {formatCompactNumber(currSummary?.input_tokens)} · 出{' '}
                {formatCompactNumber(currSummary?.output_tokens)}
                {cacheHitRate !== null ? ` · 缓存 ${cacheHitRate.toFixed(1)}%` : ''}
              </span>
              <Sparkline values={tokSpark} />
            </div>
          </div>

          <div className="ag-stat-card">
            <div className="ag-stat-top">
              <span className="ag-stat-label">未定价请求</span>
              <DeltaBadge deltaRatio={computeDelta(currSummary?.unpriced_count ?? 0,
                prevSummary?.unpriced_count ?? 0)} metricKind="cost" />
            </div>
            <div className="ag-stat-value">{formatInt(currSummary?.unpriced_count)}</div>
            <div className="ag-stat-bottom">
              <a className="ag-help-link" href={helpHref('usage')}>
                计费口径 →
              </a>
              <Sparkline values={unpricedSpark} color="var(--ag-warning)" />
            </div>
          </div>
        </div>
      )}

      {daily === null ? <div className="ag-card">热力图加载失败</div> : <UsageHeatmap data={daily ?? null} />}

      {/* 2. 成本与请求量两条时序趋势（点击下钻到带同一时间筛选的用量页，97 §3.3） */}
      <div className="ag-grid-2">
        <TimeSeriesChart
          title="费用趋势"
          buckets={buckets}
          available={timeseries?.available ?? true}
          valueOf={(b) => Math.max(b.cash_total, b.as_api_total)}
          formatValue={(v) => formatUsd(v)}
          unitLabel="USD"
        />
        <TimeSeriesChart
          title="请求量趋势"
          buckets={buckets}
          available={timeseries?.available ?? true}
          valueOf={(b) => b.request_count}
          formatValue={(v) => formatInt(v)}
          unitLabel="次"
          onDrillDown={() => navigate('usage', { range })}
        />
      </div>

      {/* 3. 按渠道与按模型的花费分布（水平条形图，不画饼环图，97 §2.1 #1 & §5 #14） */}
      <div className="ag-grid-2">
        <RankedBarChart
          title="按渠道花费"
          items={[...(currSummary?.by_provider ?? [])]
            .sort(
              (a, b) =>
                Math.max(b.cash_total, b.as_api_total ?? 0) -
                  Math.max(a.cash_total, a.as_api_total ?? 0) ||
                b.request_count - a.request_count,
            )
            .map((p) => {
              const val = Math.max(p.cash_total, p.as_api_total ?? 0);
              return {
                key: p.provider,
                label: p.provider,
                value: val,
                formattedValue: formatUsd(val),
                subLabel: `${formatInt(p.request_count)} 次`,
                mono: true,
              };
            })}
        />
        <RankedBarChart
          title="按模型花费"
          items={[...(currSummary?.by_model ?? [])]
            .sort(
              (a, b) =>
                Math.max(b.cash_total, b.as_api_total ?? 0) -
                  Math.max(a.cash_total, a.as_api_total ?? 0) ||
                b.request_count - a.request_count,
            )
            .map((m) => {
              const val = Math.max(m.cash_total, m.as_api_total ?? 0);
              return {
                key: m.model,
                label: m.model,
                value: val,
                formattedValue: formatUsd(val),
                subLabel: `${formatInt(m.request_count)} 次`,
                mono: true,
              };
            })}
        />
      </div>

      {(autoDisabledChannels > 0 || errorCreds > 0) && (
        <div className="ag-card ag-card-header">
          <strong>待处理</strong>
          <span>渠道暂停 {autoDisabledChannels} · 密钥异常 {errorCreds}</span>
        </div>
      )}
    </div>
  );
}
