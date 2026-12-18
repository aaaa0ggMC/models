import React, { useState } from 'react';
import type { UsageTimeseriesResponse } from '../api/types.js';
import { formatInt } from '../format.js';
import { SegmentedControl, StatusBadge } from './ui.js';

export const DAY_MS = 86_400_000;
export function heatmapRange(now: number) {
  const toTs = new Date(now).setHours(24, 0, 0, 0);
  const todayDow = (new Date(toTs - DAY_MS / 2).getDay() + 6) % 7;
  const totalDays = 15 * 7 + todayDow + 1;
  return { fromTs: toTs - totalDays * DAY_MS, toTs, totalDays };
}

type Metric = 'requests' | 'tokens' | 'cost' | 'cache';
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 10 });
const dateLabel = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });
const pctLabel = (v: number) => `${v.toFixed(1)}%`;

export function UsageHeatmap({ data, initialMetric = 'requests' }: {
  data: UsageTimeseriesResponse | null;
  initialMetric?: Metric;
}) {
  const [metric, setMetric] = useState<Metric>(initialMetric);
  const [hover, setHover] = useState<number>();
  const [focus, setFocus] = useState<number>();
  const title = <h3 className="ag-card-title">使用热力图 <small className="ag-secondary">近 16 周</small></h3>;
  const range = data && heatmapRange(data.to_ts - 1);
  if (!data || !data.available || !range || data.from_ts !== range.fromTs || data.to_ts !== range.toTs ||
      data.buckets.length !== range.totalDays || data.buckets.some((b, i) => b.from_ts !== range.fromTs + i * DAY_MS)) {
    return <section className="ag-card"><div className="ag-card-header">
      {title}<StatusBadge tone="neutral">{!data ? '加载中' : data.available ? '日数据不完整' : '无数据源'}</StatusBadge>
    </div></section>;
  }

  const days = data.buckets.map(b => {
    // Midpoints keep weekday labels stable across a local DST transition.
    const date = new Date(b.from_ts + DAY_MS / 2);
    const tokens = b.input_tokens + b.output_tokens;
    const cost = Math.max(b.cash_total, b.as_api_total);
    const cacheRead = b.cache_read_tokens ?? 0;
    const cache = b.input_tokens > 0 ? Math.min(100, (cacheRead / b.input_tokens) * 100) : 0;
    return {
      date, requests: b.request_count, tokens, cost, cache,
      input: b.input_tokens, cacheRead,
      detail: `${dateLabel.format(date)} · 请求 ${formatInt(b.request_count)} · Token ${formatInt(tokens)} · 缓存 ${pctLabel(cache)} · 费用 ${dollars.format(cost)}`,
    };
  });
  const peak = Math.max(...days.map(d => d[metric]));
  const totalInput = days.reduce((sum, d) => sum + d.input, 0);
  const totalCacheRead = days.reduce((sum, d) => sum + d.cacheRead, 0);
  const total = metric === 'cache'
    ? (totalInput > 0 ? Math.min(100, (totalCacheRead / totalInput) * 100) : 0)
    : days.reduce((sum, d) => sum + d[metric], 0);
  const format = metric === 'cost' ? dollars.format : metric === 'cache' ? pctLabel : formatInt;
  const last = days.length - 1;
  let lastMonthColumn = 0;
  return <section className="ag-card ag-heat">
    <div className="ag-card-header">
      {title}
      <SegmentedControl<Metric> value={metric} onChange={setMetric} options={[
        { value: 'requests', label: '请求' },
        { value: 'tokens', label: 'Token' },
        { value: 'cost', label: '费用' },
        { value: 'cache', label: '缓存' },
      ]} />
    </div>
    <div className="ag-heat-body">
      <div className="ag-heat-detail">{days[hover ?? focus ?? last]?.detail}</div>
      <div className="ag-heat-grid" onMouseLeave={() => setHover(undefined)}>
        {['一', '', '三', '', '五', '', ''].map((label, i) => label &&
          <span key={label} style={{ gridColumn: 1, gridRow: i + 2 }}>{label}</span>)}
        {days.map(({ date, detail, ...values }, i) => {
          const column = Math.floor(i / 7) + 2;
          const showMonth = i % 7 === 0 && date.getMonth() !== days[i - 7]?.date.getMonth() && column - lastMonthColumn >= 2;
          if (showMonth) lastMonthColumn = column;
          const level = values[metric] > 0 ? Math.ceil(4 * Math.sqrt(values[metric] / peak)) : 0;
          return <React.Fragment key={i}>
            {showMonth && <span style={{ gridRow: 1, gridColumn: column, justifySelf: column === 17 ? 'end' : 'start' }}>{date.getMonth() + 1}月</span>}
            <button type="button" className="ag-heat-cell" data-level={level} aria-label={detail}
              style={{ gridColumn: column, gridRow: i % 7 + 2 }}
              tabIndex={i === (focus ?? last) ? 0 : -1}
              onMouseEnter={() => setHover(i)} onFocus={() => { setHover(undefined); setFocus(i); }}
              onBlur={() => setFocus(undefined)} onClick={e => e.currentTarget.focus()}
              onKeyDown={e => {
                const step = new Map([['ArrowLeft', -7], ['ArrowRight', 7], ['ArrowUp', -1], ['ArrowDown', 1]]).get(e.key);
                if (!step) return;
                e.preventDefault();
                const row = i % 7;
                if ((row === 0 && step === -1) || (row === 6 && step === 1)) return;
                const next = i + step;
                if (next < 0 || next > last) return;
                e.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
              }} />
          </React.Fragment>;
        })}
      </div>
      <div className="ag-heat-info">
        <div>活跃天数 <strong>{days.filter(d => d.requests > 0).length}</strong></div>
        <div>16 周总计 <strong>{format(total)}</strong></div>
        <div>单日峰值 <strong>{format(peak)}</strong></div>
        <div className="ag-heat-scale">少 {[0, 1, 2, 3, 4].map(n => <i key={n} data-level={n} />)} 多</div>
      </div>
    </div>
  </section>;
}
