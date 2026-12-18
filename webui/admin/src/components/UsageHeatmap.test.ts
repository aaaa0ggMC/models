import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DAY_MS, heatmapRange, UsageHeatmap } from './UsageHeatmap.js';

const { fromTs, toTs, totalDays } = heatmapRange(new Date(2026, 11, 18, 14).getTime());
const data = {
  from_ts: fromTs, to_ts: toTs, available: true, bucket_ms: DAY_MS,
  buckets: Array.from({ length: totalDays }, (_, i) => ({
    from_ts: fromTs + i * DAY_MS, to_ts: fromTs + (i + 1) * DAY_MS,
    request_count: [0, 1, 4, 9, 16][i] ?? 0,
    input_tokens: i === 1 ? 100 : 0, output_tokens: i === 1 ? 23 : 0,
    cache_read_tokens: i === 1 ? 80 : 0,
    cash_total: i === 2 ? .25 : 0, as_api_total: 0, unpriced_count: 0,
  })),
};

describe('UsageHeatmap', () => {
  it('aligns Monday weeks and leaves Saturday and Sunday empty after Friday', () => {
    expect(toTs).toBe(new Date(2026, 11, 19).getTime());
    expect(totalDays).toBe(110);
    const html = renderToStaticMarkup(React.createElement(UsageHeatmap, { data }));
    const cells = [...html.matchAll(/aria-label="(2026-\d\d-\d\d)[^"]*" style="grid-column:(\d+);grid-row:(\d+)"/g)]
      .map(([, date, col, row]) => ({ date, col: Number(col), row: Number(row) }));
    expect(cells).toHaveLength(110);
    for (let col = 2; col <= 17; col++) {
      const week = cells.filter(c => c.col === col).sort((a, b) => a.row - b.row);
      expect(week.map(c => c.row)).toEqual(col === 17 ? [2,3,4,5,6] : [2,3,4,5,6,7,8]);
      week.slice(1).forEach((c, i) => expect(Date.parse(c.date!) - Date.parse(week[i]!.date!)).toBe(DAY_MS));
    }
    expect(cells.at(-1)).toEqual({ date: '2026-12-18', col: 17, row: 6 });
  });

  it.each([
    ['requests', '01234', '30'],
    ['tokens', '04000', '123'],
    ['cost', '00400', '$0.25'],
    ['cache', '04000', '80.0%'],
  ] as const)('renders %s levels, details and totals', (initialMetric, levels, total) => {
    const html = renderToStaticMarkup(React.createElement(UsageHeatmap, { data, initialMetric }));
    const cells = Array.from(html.matchAll(/class="ag-heat-cell" data-level="(\d)"/g), m => m[1]);
    expect(cells).toHaveLength(totalDays);
    expect(cells.slice(0, 5).join('')).toBe(levels);
    expect(html).toContain(`16 周总计 <strong>${total}</strong>`);
    expect(html).toContain('请求 1 · Token 123 · 缓存 80.0% · 费用 $0.00');
    expect(html).toContain('2026-12-18');
  });

  it('does not render stale cells when the source is missing', () => {
    const html = renderToStaticMarkup(React.createElement(UsageHeatmap, { data: { ...data, available: false } }));
    expect(html).toContain('无数据源');
    expect(html).not.toContain('ag-heat-cell');
  });
});
