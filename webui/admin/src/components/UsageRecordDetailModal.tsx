import React, { useEffect, useState } from 'react';
import { adminApi } from '../api/client.js';
import type { UsageCostDetailDto, UsageDashboardResponse, UsageRecordDetailDto } from '../api/types.js';
import { CopyButton, Modal, StatusBadge } from './ui.js';
import { formatCurrencyAmount, formatDateTime, formatInt } from '../format.js';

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

export function UsageRecordDetailModal({ row, onClose }: { row: RecentRequest; onClose: () => void }) {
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
