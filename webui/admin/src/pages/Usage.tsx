import React, { useCallback, useEffect, useRef, useState } from 'react';
import { adminApi, ApiRequestError, type ActionableError } from '../api/client.js';
import type {
  BalanceProbeResponse,
  UsageDashboardResponse,
  UsageRecordDetailDto,
  UsageCostDetailDto,
  UsageTimeseriesResponse,
} from '../api/types.js';
import { RankedBarChart, TimeSeriesChart } from '../components/charts.js';
import {
  CopyButton,
  Modal,
  ErrorBanner,
  PageHeader,
  SegmentedControl,
  StatusBadge,
} from '../components/ui.js';
import {
  formatCompactNumber,
  formatCurrencyAmount,
  formatDateTime,
  formatInt,
  formatPercent,
  formatUsd,
} from '../format.js';
import { updateQueryParams } from '../router.js';

export type UsageRangeKey = '1h' | '24h' | '7d' | '30d';

const USAGE_RANGES: Record<
  UsageRangeKey,
  { label: string; durationMs: number; bucketMs: number }
> = {
  '1h': { label: '近 1 小时', durationMs: 3600_000, bucketMs: 300_000 },
  '24h': { label: '近 24 小时', durationMs: 24 * 3600_000, bucketMs: 3600_000 },
  '7d': { label: '近 7 天', durationMs: 7 * 24 * 3600_000, bucketMs: 6 * 3600_000 },
  '30d': { label: '近 30 天', durationMs: 30 * 24 * 3600_000, bucketMs: 24 * 3600_000 },
};

export function UsagePage({
  query,
}: {
  query: URLSearchParams;
}): React.JSX.Element {
  const rawRange = query.get('range');
  const range: UsageRangeKey =
    rawRange === '1h' || rawRange === '24h' || rawRange === '7d' || rawRange === '30d'
      ? rawRange
      : '24h';

  const [selected, setSelected] = useState<RecentRequest>();
  const [usage, setUsage] = useState<UsageDashboardResponse | null>(null);
  const [timeseries, setTimeseries] = useState<UsageTimeseriesResponse | null>(null);
  const [probedBalance, setProbedBalance] = useState<BalanceProbeResponse | null>(null);

  const [loading, setLoading] = useState<boolean>(true);
  const [probingBalance, setProbingBalance] = useState<boolean>(false);
  const [error, setError] = useState<ActionableError | null>(null);

  const pending = useRef<AbortController>();
  const loadUsage = useCallback(async () => {
    pending.current?.abort();
    const { signal } = (pending.current = new AbortController());
    setLoading(true);
    setError(null);
    const spec = USAGE_RANGES[range];
    const now = Date.now();
    const fromTs = now - spec.durationMs;

    try {
      const [uRes, tsRes] = await Promise.all([
        adminApi.getUsageDashboard(fromTs, now, signal),
        adminApi.getUsageTimeseries(fromTs, now, spec.bucketMs, signal),
      ]);
      if (signal.aborted) return;
      setUsage(uRes);
      setTimeseries(tsRes);
    } catch (err) {
      if (signal.aborted) return;
      setError(
        err instanceof ApiRequestError
          ? err.actionable
          : { category: '加载失败', message: err instanceof Error ? err.message : '加载失败' },
      );
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [range]);

  useEffect(() => {
    void loadUsage();
    return () => pending.current?.abort();
  }, [loadUsage]);

  async function handleProbeBalance() {
    const atStart = pending.current;
    setProbingBalance(true);
    setError(null);
    try {
      const res = await adminApi.probeBalance();
      if (!res.ok) {
        setError({
          category: '余额查询未完成',
          message: res.error ?? '上游未返回余额数据',
        });
        return;
      }
      setProbedBalance(res);
      if (atStart === pending.current && !atStart?.signal.aborted) await loadUsage();
    } catch (err) {
      setError({
        category: '余额查询异常',
        message: err instanceof Error ? err.message : '请求失败',
      });
    } finally {
      setProbingBalance(false);
    }
  }

  const summary = usage?.summary;
  const buckets = timeseries?.buckets ?? [];
  const balances = probedBalance?.balances ?? usage?.balance ?? [];
  const recon = usage?.reconciliation;

  return (
    <div className="ag-page">
      <PageHeader
        title="用量看板"
        helpSection="usage"
        actions={
          <>
            <SegmentedControl
              value={range}
              options={[
                { value: '1h', label: '1 小时' },
                { value: '24h', label: '24 小时' },
                { value: '7d', label: '7 天' },
                { value: '30d', label: '30 天' },
              ]}
              onChange={(next) => updateQueryParams('usage', { range: next })}
            />
            <button
              type="button"
              className="ag-btn"
              onClick={() => void handleProbeBalance()}
              disabled={probingBalance}
            >
              {probingBalance ? '查询中…' : '查余额'}
            </button>
            <button
              type="button"
              className="ag-btn"
              onClick={() => void loadUsage()}
              disabled={loading}
            >
              {loading ? '刷新中…' : '刷新'}
            </button>
          </>
        }
      />

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {/* 对账偏差醒目告警横幅（97 §2.1 #3：偏差超过阈值要显眼，不要藏在表格里） */}
      {recon && recon.alert && (
        <div className="ag-alert" role="alert">
          <div className="ag-alert-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <StatusBadge tone="danger">对账偏差超阈值</StatusBadge>
              <strong className="ag-tabular">
                当前偏差 {formatPercent(recon.deviation_ratio)}（阈值{' '}
                {formatPercent(recon.alert_threshold)}）
              </strong>
            </div>
            <span className="ag-tabular">
              估算花费 {recon.currency} {recon.estimated_cash.toFixed(4)} · 实扣差额{' '}
              {(recon.actual_topped_up_delta + recon.actual_granted_delta).toFixed(4)}
            </span>
          </div>
        </div>
      )}

      {/* 1. 核心指标统计卡 */}
      <div className="ag-grid-4 ag-stat-strip">
        <div className="ag-stat-card">
          <span className="ag-stat-label">区间等价额度</span>
          <div className="ag-stat-value">
            {formatUsd(Math.max(summary?.cash_total ?? 0, summary?.as_api_total ?? 0))}
          </div>
          <span className="ag-secondary">{USAGE_RANGES[range].label}</span>
          {summary?.by_currency && Object.keys(summary.by_currency).length > 0 && (
            <span className="ag-secondary ag-tabular" style={{ fontSize: 12 }}>
              {Object.entries(summary.by_currency)
                .map(
                  ([cur, v]) =>
                    `${cur} ${formatCurrencyAmount(Math.max(v.cash_total, v.as_api_total), cur)}`,
                )
                .join(' · ')}
            </span>
          )}
        </div>

        <div className="ag-stat-card">
          <span className="ag-stat-label">请求总数</span>
          <div className="ag-stat-value">{formatInt(summary?.request_count)}</div>
          <span className="ag-secondary">{USAGE_RANGES[range].label}</span>
        </div>

        <div className="ag-stat-card">
          <span className="ag-stat-label">输入 / 输出 Token</span>
          <div className="ag-stat-value">
            {formatCompactNumber(
              (summary?.input_tokens ?? 0) + (summary?.output_tokens ?? 0),
            )}
          </div>
          <span className="ag-secondary ag-tabular">
            输入 {formatInt(summary?.input_tokens)} · 输出 {formatInt(summary?.output_tokens)}
          </span>
        </div>

        <div className="ag-stat-card">
          <span className="ag-stat-label">未定价请求数</span>
          <div className="ag-stat-value">{formatInt(summary?.unpriced_count)}</div>
          <div>
            {(summary?.unpriced_count ?? 0) > 0 ? (
              <StatusBadge tone="warning">含缺失定价表记录</StatusBadge>
            ) : (
              <StatusBadge tone="success">全部已计价</StatusBadge>
            )}
          </div>
        </div>
      </div>

      {/* 2. 时序趋势图（费用 + Token） */}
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
          title="Token 消耗趋势"
          buckets={buckets}
          available={timeseries?.available ?? true}
          valueOf={(b) => b.input_tokens + b.output_tokens}
          formatValue={(v) => formatCompactNumber(v)}
          unitLabel="Token"
        />
      </div>

      {/* 3. 三维分布（按模型 / 按渠道 / 按上游凭据，97 §2.1 #2 & §2.3 #2） */}
      <div className="ag-grid-3">
        <RankedBarChart
          title="按模型花费与请求"
          items={[...(summary?.by_model ?? [])]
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

        <RankedBarChart
          title="按渠道花费与请求"
          items={[...(summary?.by_provider ?? [])]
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
          title="按凭据归因花费"
          items={[...(summary?.by_credential ?? [])]
            .sort(
              (a, b) =>
                Math.max(b.cash_total, b.as_api_total ?? 0) -
                  Math.max(a.cash_total, a.as_api_total ?? 0) ||
                b.request_count - a.request_count,
            )
            .map((c) => {
              const val = Math.max(c.cash_total, c.as_api_total ?? 0);
              return {
                key: c.credential,
                label: c.credential,
                value: val,
                formattedValue: formatUsd(val),
                subLabel: `${formatInt(c.request_count)} 次`,
                mono: true,
              };
            })}
        />
      </div>

      {/* 4. 上游余额快照与对账卡 */}
      <div className="ag-grid-2">
        <div className="ag-card">
          <div className="ag-card-header">
            <h3 className="ag-card-title">上游余额快照</h3>
            {probedBalance?.checked_at && (
              <span className="ag-secondary ag-tabular">
                更新于 {formatDateTime(probedBalance.checked_at)}
              </span>
            )}
          </div>
          {balances.length === 0 ? (
            <div className="ag-secondary">暂无余额快照</div>
          ) : (
            <table className="ag-table">
              <thead>
                <tr>
                  <th>币种</th>
                  <th>总余额</th>
                  <th>充值余额</th>
                  <th>赠送余额</th>
                </tr>
              </thead>
              <tbody>
                {balances.map((b) => (
                  <tr key={b.currency}>
                    <td className="ag-mono">{b.currency}</td>
                    <td className="ag-tabular" style={{ fontWeight: 600 }}>
                      {b.total_balance}
                    </td>
                    <td className="ag-tabular">{b.topped_up_balance}</td>
                    <td className="ag-tabular">{b.granted_balance}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="ag-card">
          <div className="ag-card-header">
            <h3 className="ag-card-title">最近一次账单对账</h3>
            {recon && (
              <StatusBadge tone={recon.alert ? 'danger' : 'success'}>
                {recon.alert ? '偏差告警' : '对账正常'}
              </StatusBadge>
            )}
          </div>
          {!recon ? (
            <div className="ag-secondary">尚无对账快照记录。</div>
          ) : (
            <div className="ag-grid-2" style={{ gap: 12 }}>
              <div>
                <div className="ag-secondary">本地估算费用</div>
                <div className="ag-tabular" style={{ fontSize: 18, fontWeight: 600 }}>
                  {recon.currency} {recon.estimated_cash.toFixed(4)}
                </div>
              </div>
              <div>
                <div className="ag-secondary">上游扣减合计</div>
                <div className="ag-tabular" style={{ fontSize: 18, fontWeight: 600 }}>
                  {recon.currency}{' '}
                  {(recon.actual_topped_up_delta + recon.actual_granted_delta).toFixed(4)}
                </div>
              </div>
              <div>
                <div className="ag-secondary">偏差比例</div>
                <div className="ag-tabular" style={{ fontWeight: 600 }}>
                  {formatPercent(recon.deviation_ratio)}
                </div>
              </div>
              <div>
                <div className="ag-secondary">覆盖请求数</div>
                <div className="ag-tabular" style={{ fontWeight: 600 }}>
                  {formatInt(recon.request_count)} 次
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 5. 最近请求明细表（已脱敏，不含请求体与密钥） */}
      <div className="ag-card" style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '18px 24px 0' }}>
          <h3 className="ag-card-title">最近请求明细</h3>
        </div>
        <div className="ag-table-wrap">
          <table className="ag-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>请求标识</th>
                <th>渠道</th>
                <th>模型</th>
                <th>输入 / 输出 Token</th>
                <th>费用</th>
                <th>结束原因 / 状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {(usage?.recent ?? []).length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center' }}>
                    <span className="ag-secondary">区间内暂无请求记录</span>
                  </td>
                </tr>
              ) : (
                (usage?.recent ?? []).map((r) => (
                  <tr className="ag-request-row" key={r.request_id} onClick={() => setSelected(r)}>
                    <td className="ag-tabular ag-secondary">{formatDateTime(r.ts)}</td>
                    <td className="ag-mono">{r.request_id}</td>
                    <td className="ag-mono">{r.provider}</td>
                    <td className="ag-mono">
                      {r.model}
                      {r.model_alias && r.model_alias !== r.model && (
                        <span className="ag-secondary"> ({r.model_alias})</span>
                      )}
                    </td>
                    <td className="ag-tabular">
                      {formatInt(r.input_tokens)} / {formatInt(r.output_tokens)}
                    </td>
                    <td className="ag-tabular">
                      {formatUsd(Math.max(r.cash_total, r.as_api_total ?? 0))}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <StatusBadge
                          tone={r.status === 'ok' || r.status === 'success' ? 'success' : 'warning'}
                        >
                          {r.status}
                        </StatusBadge>
                        {r.finish_reason && (
                          <span className="ag-mono ag-secondary">{r.finish_reason}</span>
                        )}
                      </div>
                    </td>
                    <td><button type="button" className="ag-btn ag-btn-sm" aria-haspopup="dialog">详情</button></td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
      {selected && <RequestDetail key={selected.request_id} row={selected} onClose={() => setSelected(undefined)} />}
    </div>
  );
}

type RecentRequest = UsageDashboardResponse['recent'][number];

const chargeRows: Array<[keyof UsageCostDetailDto, string]> = [
  ['input', '输入'], ['cache_read', '缓存命中'], ['cache_write', '缓存写入'],
  ['output', '输出'], ['reasoning', '推理'], ['builtin_tools', '工具'], ['external', '外部服务'], ['total', '合计'],
];
const rateNames: Record<string, string> = {
  input_cache_hit: '缓存命中', input_cache_miss: '普通输入', input_cache_write: '缓存写入',
  input: '输入', output: '输出', reasoning: '推理', cache_read: '缓存命中', cache_write: '缓存写入',
  per_request: '每次请求', per_1000_requests: '每千次请求', per_1000_pages: '每千页',
  per_10000_characters: '每万字符', per_hour: '每小时', per_image: '每张图',
};

function RequestDetail({ row, onClose }: { row: RecentRequest; onClose: () => void }) {
  const [detail, setDetail] = useState<UsageRecordDetailDto>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    adminApi.getUsageRecordDetail(row.request_id, signal).then(
      result => { if (!signal.aborted) setDetail(result); },
      () => { if (!signal.aborted) setFailed(true); },
    );
    return () => controller.abort();
  }, [row.request_id]);

  const record = detail ?? row;
  const snapshot = detail?.price_snapshot;
  const ok = record.status === 'ok' || record.status === 'success';
  const ms = (n?: number) => n == null ? '—' : `${formatInt(n)} ms`;
  const amount = (n?: number) => n == null ? '—' : formatCurrencyAmount(n, detail?.currency);
  const count = (n?: number) => n == null ? '—' : formatInt(n);
  const fields = (items: Array<[string, React.ReactNode]>) => (
    <dl className="ag-request-grid">
      {items.map(([title, value]) => <div key={title}><dt>{title}</dt><dd>{value ?? '—'}</dd></div>)}
    </dl>
  );
  return (
    <Modal open large title="请求详情" onClose={onClose}>
      <div className="ag-request-detail ag-tabular">
        <div className="ag-request-heading">
          <StatusBadge tone={ok ? 'success' : 'warning'}>{record.status}</StatusBadge>
          <code>{record.request_id}</code><CopyButton text={record.request_id} />
          <span className="ag-secondary">{formatDateTime(record.ts)}</span>
        </div>
        {fields([
          ['渠道', record.provider], ['模型', record.model], ['模型别名', record.model_alias],
          ['结束原因', record.finish_reason], ['耗时', ms(detail?.latency_ms)], ['首字节耗时', ms(detail?.ttfb_ms)],
          ['接入格式', detail?.client_format], ['上游格式', detail?.provider_format], ['接入路径', detail?.access_path],
          ['转发方式', record.fast_path ? '直通' : '转换'], ['凭据标识', detail?.credential_id],
          ['密钥标识', detail?.key_id], ['追踪标识', detail?.trace_id],
        ])}
        {!detail && <span role="status">{failed ? '详情加载失败' : '加载详情中…'}</span>}
        <section>
          <strong>Token 与缓存</strong>
          {fields([
            ['输入', formatInt(record.input_tokens)], ['缓存命中', count(detail?.cache_read_tokens)],
            ['缓存命中率', <b className="ag-request-hit">{detail ? `${(detail.cache_hit_rate * 100).toFixed(1)}%` : '—'}</b>],
            ['缓存写入', count(detail?.cache_write_tokens)], ['输出', formatInt(record.output_tokens)],
            ['推理', count(detail?.reasoning_tokens)], ['总计', count(detail?.total_tokens)],
          ])}
        </section>
        <section>
          <strong>费用明细</strong> <span className="ag-secondary">{detail?.currency} {detail?.cost_status}</span>
          <div className="ag-table-wrap">
            <table className="ag-table">
              <thead><tr><th>分项</th><th>现金费用</th><th>等价 API 费用</th></tr></thead>
              <tbody>{chargeRows.map(([key, title]) => (
                <tr key={key}>
                  <td>{title}</td>
                  <td>{amount(detail?.cash[key] ?? (key === 'total' ? row.cash_total : undefined))}</td>
                  <td>{amount(detail?.as_api[key] ?? (key === 'total' ? row.as_api_total : undefined))}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </section>
        {snapshot && <section>
          <strong>费率快照</strong> <span className="ag-secondary">{snapshot.source} · {snapshot.currency}</span>
          {fields(Object.entries(snapshot.rates).map(([key, rate]) => [rateNames[key] ?? key,
            key.startsWith('per_') ? rate : `${rate} / 百万 Token`]))}
        </section>}
        {detail && (detail.error || detail.warnings.length > 0) && <section>
          <strong>诊断与告警</strong>
          {detail.error && <div>{detail.error}</div>}
          {detail.warnings.map((w, i) => <div key={i}>{w}</div>)}
        </section>}
        {detail?.message_preview && <details>
          <summary>消息预览（脱敏）</summary>
          {fields([['请求', detail.message_preview.request], ['响应', detail.message_preview.response]])}
        </details>}
      </div>
    </Modal>
  );
}
