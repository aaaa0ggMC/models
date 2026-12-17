import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DAY_MS, heatmapRange, UsageHeatmap } from './UsageHeatmap.js';

const { fromTs, toTs } = heatmapRange(new Date(2026, 3, 15, 14).getTime());
const data = {
  from_ts: fromTs, to_ts: toTs, available: true, bucket_ms: DAY_MS,
  buckets: Array.from({ length: 112 }, (_, i) => ({
    from_ts: fromTs + i * DAY_MS, to_ts: fromTs + (i + 1) * DAY_MS,
    request_count: [0, 1, 4, 9, 16][i] ?? 0,
    input_tokens: i === 1 ? 100 : 0, output_tokens: i === 1 ? 23 : 0,
    cash_total: i === 2 ? .25 : 0, as_api_total: 0, unpriced_count: 0,
  })),
};

describe('UsageHeatmap', () => {
  it('ends at next local midnight with 112 daily buckets', () => {
    expect(toTs).toBe(new Date(2026, 3, 16).getTime());
    expect(toTs - fromTs).toBe(112 * 86_400_000);
  });

  it.each([
    ['requests', '01234', '30'], ['tokens', '04000', '123'], ['cost', '00400', '$0.25'],
  ] as const)('renders %s levels, details and totals', (initialMetric, levels, total) => {
    const html = renderToStaticMarkup(React.createElement(UsageHeatmap, { data, initialMetric }));
    const cells = Array.from(html.matchAll(/class="ag-heat-cell" data-level="(\d)"/g), m => m[1]);
    expect(cells).toHaveLength(112);
    expect(cells.slice(0, 5).join('')).toBe(levels);
    expect(html).toContain(`16 周总计 <strong>${total}</strong>`);
    expect(html).toContain('请求 1 · Token 123 · 费用 $0.00');
    expect(html).toContain('2026-04-15');
  });

  it('does not render stale cells when the source is missing', () => {
    const html = renderToStaticMarkup(React.createElement(UsageHeatmap, { data: { ...data, available: false } }));
    expect(html).toContain('无数据源');
    expect(html).not.toContain('ag-heat-cell');
  });
});
