import React, { useState } from 'react';
import type { UsageTimeseriesResponse } from '../api/types.js';
import { formatInt } from '../format.js';
import { SegmentedControl, StatusBadge } from './ui.js';

export const DAY_MS = 86_400_000;
export function heatmapRange(now: number) {
  const toTs = new Date(now).setHours(24, 0, 0, 0);
  return { fromTs: toTs - 112 * DAY_MS, toTs };
}

type Metric = 'requests' | 'tokens' | 'cost';
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 10 });
const dateLabel = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });

export function UsageHeatmap({ data, initialMetric = 'requests' }: {
  data: UsageTimeseriesResponse | null;
  initialMetric?: Metric;
}) {
  const [metric, setMetric] = useState<Metric>(initialMetric);
  const [hover, setHover] = useState<number>();
  const [focus, setFocus] = useState<number>();
  const title = <h3 className="ag-card-title">使用热力图 <small className="ag-secondary">近 16 周</small></h3>;
  if (!data || !data.available || data.buckets.length !== 112) {
    return <section className="ag-card"><div className="ag-card-header">
      {title}<StatusBadge tone="neutral">{!data ? '加载中' : data.available ? '日数据不完整' : '无数据源'}</StatusBadge>
    </div></section>;
  }

  const days = data.buckets.map(b => {
    // Midpoints keep weekday labels stable across a local DST transition.
    const date = new Date(b.from_ts + DAY_MS / 2);
    const tokens = b.input_tokens + b.output_tokens;
    const cost = Math.max(b.cash_total, b.as_api_total);
    return {
      date, requests: b.request_count, tokens, cost,
      detail: `${dateLabel.format(date)} · 请求 ${formatInt(b.request_count)} · Token ${formatInt(tokens)} · 费用 ${dollars.format(cost)}`,
    };
  });
  const peak = Math.max(...days.map(d => d[metric]));
  const total = days.reduce((sum, d) => sum + d[metric], 0);
  const format = metric === 'cost' ? dollars.format : formatInt;
  return <section className="ag-card ag-heat">
    <div className="ag-card-header">
      {title}
      <SegmentedControl<Metric> value={metric} onChange={setMetric} options={[
        { value: 'requests', label: '请求' }, { value: 'tokens', label: 'Token' }, { value: 'cost', label: '费用' },
      ]} />
    </div>
    <div className="ag-heat-body">
      <div className="ag-heat-detail">{days[hover ?? focus ?? 111]?.detail}</div>
      <div className="ag-heat-grid" onMouseLeave={() => setHover(undefined)}>
        {['一', '', '三', '', '五', '', ''].map((label, i) => label &&
          <span key={label} style={{ gridColumn: 1, gridRow: i + 2 }}>{label}</span>)}
        {days.map(({ date, detail, ...values }, i) => {
          const column = Math.floor(i / 7) + 2;
          const level = values[metric] > 0 ? Math.ceil(4 * Math.sqrt(values[metric] / peak)) : 0;
          return <React.Fragment key={i}>
            {i % 7 === 0 && date.getMonth() !== days[i - 7]?.date.getMonth() &&
              <span style={{ gridRow: 1, gridColumn: column }}>{date.getMonth() + 1}月</span>}
            <button type="button" className="ag-heat-cell" data-level={level} aria-label={detail}
              style={{ gridColumn: column, gridRow: (date.getDay() + 6) % 7 + 2 }}
              tabIndex={i === (focus ?? 111) ? 0 : -1}
              onMouseEnter={() => setHover(i)} onFocus={() => { setHover(undefined); setFocus(i); }}
              onBlur={() => setFocus(undefined)} onClick={e => e.currentTarget.focus()}
              onKeyDown={e => {
                const step = new Map([['ArrowLeft', -7], ['ArrowRight', 7], ['ArrowUp', -1], ['ArrowDown', 1]]).get(e.key);
                if (!step) return;
                e.preventDefault();
                const row = (date.getDay() + 6) % 7;
                if ((row === 0 && step === -1) || (row === 6 && step === 1)) return;
                const next = Math.abs(step) === 7 ? i + step : i - i % 7 + (i + step + 7) % 7;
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
