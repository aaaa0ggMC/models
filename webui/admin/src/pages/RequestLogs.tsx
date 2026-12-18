import React, { useEffect, useState } from 'react';
import { adminApi } from '../api/client.js';
import type { UsageRecordListItemDto, UsageRecordsResponse } from '../api/types.js';
import { PageHeader, SegmentedControl, StatStrip, StatusBadge } from '../components/ui.js';
import { UsageRecordDetailModal } from '../components/UsageRecordDetailModal.js';
import { formatDateTime, formatInt, formatUsd } from '../format.js';
import { updateQueryParams } from '../router.js';

const ranges = [
  { value: '24h', label: '24 小时', days: 1 },
  { value: '7d', label: '7 天', days: 7 },
  { value: '30d', label: '30 天', days: 30 },
  { value: 'all', label: '全部', days: 0 },
];

export function RequestLogsPage({ query }: { query: URLSearchParams }) {
  const range = ranges.find(r => r.value === query.get('range')) ?? ranges[0]!;
  const provider = query.get('provider') ?? '';
  const status = query.get('status') ?? '';
  const q = query.get('q') ?? '';
  const pageSize = [20, 50, 100].find(n => n === Number(query.get('pageSize'))) ?? 50;
  const rawPage = Number(query.get('page'));
  const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const [draft, setDraft] = useState(q);
  const [selected, setSelected] = useState<UsageRecordListItemDto>();
  const [result, setResult] = useState<UsageRecordsResponse>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  // Keep the upper bound fixed across pages so new requests don't shift offsets.
  const [until, setUntil] = useState(Date.now);
  const pages = Math.max(1, Math.ceil((result?.total ?? 0) / pageSize));
  const go = (n: number) => updateQueryParams('logs', { page: String(Math.min(pages, Math.max(1, n))) });
  const filter = (changes: Record<string, string>) => {
    updateQueryParams('logs', { ...changes, page: '1' });
    setUntil(Date.now());
  };

  useEffect(() => setDraft(q), [q]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setFailed(false);
    adminApi.listUsageRecords({
      ...(range.days ? { from_ts: until - range.days * 86400_000 } : {}),
      to_ts: until, provider, status, q, limit: pageSize, offset: (page - 1) * pageSize,
    }, signal).then(data => {
      if (signal.aborted) return;
      const last = Math.max(1, Math.ceil(data.total / pageSize));
      if (page > last) {
        updateQueryParams('logs', { page: String(last) });
        return;
      }
      setResult(data);
      setLoading(false);
    }, () => {
      if (signal.aborted) return;
      setFailed(true);
      setLoading(false);
      setResult(undefined);
    });
    return () => controller.abort();
  }, [range, provider, status, q, page, pageSize, until]);

  const providers = result?.providers ?? [];
  const first = loading || page <= 1;
  const last = loading || page >= pages;
  return (
    <div className="ag-page">
      <PageHeader title="请求日志" />
      <StatStrip items={[[ '匹配请求数', result?.total ?? 0 ], ['当前页码', page], ['每页条数', pageSize]]} />
      <div className="ag-card" style={{ padding: 0 }}>
        <div className="ag-toolbar" style={{ padding: 14 }}>
          <SegmentedControl options={ranges} value={range.value} onChange={range => filter({ range })} />
          <form className="ag-toolbar" onSubmit={e => { e.preventDefault(); filter({ q: draft.trim() }); }}>
            <input className="ag-input" type="search" value={draft} aria-label="关键词"
              style={{ width: 240 }} placeholder="请求 ID / 模型 / 别名 / 密钥"
              onChange={e => setDraft(e.target.value)} />
            <button className="ag-btn">搜索</button>
          </form>
          <select className="ag-select" aria-label="渠道" style={{ width: 'auto' }} value={provider}
            onChange={e => filter({ provider: e.target.value })}>
            <option value="">全部渠道</option>
            {provider && !providers.includes(provider) && <option>{provider}</option>}
            {providers.map(p => <option key={p}>{p}</option>)}
          </select>
          <select className="ag-select" aria-label="状态" style={{ width: 'auto' }} value={status}
            onChange={e => filter({ status: e.target.value })}>
            <option value="">全部状态</option><option value="success">成功</option><option value="error">失败</option>
          </select>
          <button className="ag-btn" onClick={() => {
            setDraft('');
            filter({ range: '24h', q: '', status: '', provider: '' });
          }}>重置筛选</button>
          <button className="ag-btn" disabled={loading} onClick={() => setUntil(Date.now())}>刷新</button>
        </div>
        <div className="ag-table-wrap">
          <table className="ag-table ag-tabular" aria-busy={loading}>
            <thead><tr>
              <th>时间</th>
              <th>请求标识</th>
              <th>渠道</th>
              <th>模型</th>
              <th>Token 入 / 出 · 缓存命中率</th>
              <th>耗时</th>
              <th>费用</th>
              <th>状态</th>
              <th>详情</th>
            </tr></thead>
            <tbody>
              {loading || !result?.items.length ? (
                <tr><td colSpan={9} style={{ textAlign: 'center' }}>
                  {loading ? '加载中…' : failed ? '加载失败，请刷新' : '暂无匹配请求'}
                </td></tr>
              ) : result.items.map(r => {
                const hit = r.input_tokens > 0 ? Math.min(1, Math.max(0, r.cache_read_tokens / r.input_tokens)) : 0;
                const ok = r.status === 'ok' || r.status === 'success';
                return (
                  <tr className="ag-request-row" key={r.request_id} onClick={() => setSelected(r)}>
                    <td className="ag-secondary">{formatDateTime(r.ts)}</td>
                    <td className="ag-mono" title={r.request_id} style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.request_id}</td>
                    <td>{r.provider}</td>
                    <td>{r.model}{r.model_alias && r.model_alias !== r.model && <div className="ag-secondary">{r.model_alias}</div>}</td>
                    <td>{formatInt(r.input_tokens)} / {formatInt(r.output_tokens)} <span className="ag-request-hit">{(hit * 100).toFixed(1)}%</span></td>
                    <td>{r.total_ms == null ? '—' : `${formatInt(r.total_ms)} ms`}</td>
                    <td>{formatUsd(Math.max(r.cash_total, r.as_api_total))}</td>
                    <td><StatusBadge tone={ok ? 'success' : 'warning'}>{r.status}</StatusBadge></td>
                    <td><button className="ag-btn ag-btn-sm" aria-haspopup="dialog">详情</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="ag-toolbar" style={{ padding: 14 }}>
          <span className="ag-secondary" style={{ marginRight: 'auto' }}>共 {formatInt(result?.total ?? 0)} 条 · 第 {page} / {pages} 页</span>
          <select className="ag-select" style={{ width: 'auto' }} aria-label="每页条数" value={pageSize}
            onChange={e => filter({ pageSize: e.target.value })}>
            {[20, 50, 100].map(n => <option key={n} value={n}>每页 {n} 条</option>)}
          </select>
          <button className="ag-btn" disabled={first} onClick={() => go(1)}>首页</button>
          <button className="ag-btn" disabled={first} onClick={() => go(page - 1)}>上一页</button>
          <button className="ag-btn" disabled={last} onClick={() => go(page + 1)}>下一页</button>
          <button className="ag-btn" disabled={last} onClick={() => go(pages)}>末页</button>
          <form className="ag-toolbar" onSubmit={e => {
            e.preventDefault();
            go(Number(new FormData(e.currentTarget).get('page')));
          }}>
            <input className="ag-input" key={page} name="page" aria-label="页码" type="number" required
              min={1} max={pages} defaultValue={page} style={{ width: 80 }} />
            <button className="ag-btn" disabled={loading || pages === 1}>跳转</button>
          </form>
        </div>
      </div>
      {selected && <UsageRecordDetailModal key={selected.request_id} row={selected} onClose={() => setSelected(undefined)} />}
    </div>
  );
}
