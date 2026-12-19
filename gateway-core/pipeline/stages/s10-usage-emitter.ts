/**
 * gateway-core/pipeline/stages/s10-usage-emitter.ts —— S10 UsageEmitter。
 *
 * 职责（20 §S10）：产出 UsageRecord 写入内存队列 → 批量刷到存储。
 *
 * 硬约束（逐条落地）：
 *   - **永不抛异常影响主链路**；队列满时按 drop_policy（默认丢弃最旧 + 计数告警）；
 *   - 异步、批量、可重放；
 *   - 旁路，**插件不参与**（20 §2 阶段表）。
 *
 * 本阶段同时把 RequestTrace 补齐（20 §8），它是 dog-fooding agent 的主要数据面之一。
 */

import type { PipelineDeps, PipelineState, Stage } from '../types.js';
import { applyProviderUsageProfile } from '../provider-profile.js';
import { usageByProvider } from '../../routing-telemetry.js';
import { createUsageRecord, zeroCost, type ToolCallUsage } from '../../../metering/usage-record.js';
import { toUsdAmount, type PricingResult } from '../../../metering/pricing.js';
import { asChatResponsePayload, emptyUsage, mergeTokenUsage, CTX_STATE_KEYS } from '../../../ir/index.js';
import type { UsageRecord } from '../../../metering/usage-record.js';

export class S10UsageEmitter implements Stage {
  readonly id = 'S10';
  readonly name = 'UsageEmitter';

  async execute(state: PipelineState, deps: PipelineDeps): Promise<void> {
    try {
      this.emit(state, deps);
    } catch {
      // 定价、用量归一或旁路实现异常均不应触发已成功响应的二次写出。
      state.ctx.warn('metering_failed');
      deps.logger.warn('S10 metering failed', { request_id: state.ctx.request_id });
    }
  }

  private emit(state: PipelineState, deps: PipelineDeps): void {
    const started = deps.clock.now();
    const { ctx } = state;
    if (!ctx.route) return;

    const toolCalls: ToolCallUsage[] = [];
    const traceTools =
      (ctx.state['trace'] as Array<{ tool: string; duration_ms: number; ok: boolean }>) ?? [];
    for (const t of traceTools) {
      toolCalls.push({ name: t.tool, ok: t.ok, duration_ms: t.duration_ms });
    }

    const usedCredentialId = ctx.state[CTX_STATE_KEYS.ATTEMPT_CREDENTIAL_ID] as string | undefined;
    // 按轮归一、定价：合并后再定价会跨越上下文价格档位，也会丢掉换钥信息。
    const inputs = state.turn_usages ?? [{
      provider: ctx.route.provider, model: ctx.route.model, access_path: ctx.route.access_path,
      credential_id: usedCredentialId, usage: state.usage ?? emptyUsage('provider'),
      estimateText: estimateTextOf(state),
    }];
    const turns = inputs.map(({ estimateText, ...turn }) => {
      const { provider, model, access_path, credential_id } = turn;
      const usage = applyProviderUsageProfile(turn.usage, access_path, deps.providerProfiles) ?? turn.usage;
      const credential = credential_id === undefined ? undefined :
        deps.credentialResolver.credentialsFor(access_path).find(c => c.id === credential_id);
      const subscription = deps.credentialResolver.billingModeFor?.(access_path, credential) === 'subscription';
      let pricing: PricingResult | undefined;
      try {
        pricing = deps.pricingService?.price({
          ts: ctx.started_at, provider, model, access_path, usage, estimateText,
          ...(subscription ? { subscription: true } : {}),
        });
      } catch {
        // 定价暂时不可用时保留 token 和凭据归属，避免漏掉整笔记录。
        ctx.warn('pricing_failed');
        pricing = { cost: { cash: zeroCost(), as_api: zeroCost(), status: 'pending_price' }, price_snapshot: null };
      }
      return { ...turn, usage: pricing?.estimated_usage ?? usage, pricing };
    });
    const usage = turns.length === 1 ? turns[0]!.usage : emptyUsage('provider');
    if (turns.length > 1) {
      for (const turn of turns) {
        if (turn.usage.source === 'estimated') usage.source = 'estimated';
        const tokens = turn.usage.units.tokens;
        if (!tokens) { ctx.warn('usage_missing'); continue; }
        usage.units.tokens = usage.units.tokens ? mergeTokenUsage(usage.units.tokens, tokens) : tokens;
      }
    }
    state.usage = usage;
    const priced = turns.length === 1 ? turns[0]!.pricing : sumPrices(turns.flatMap(t => t.pricing ?? []));

    const record: UsageRecord = createUsageRecord({
      request_id: ctx.request_id,
      ...(ctx.trace_id === undefined ? {} : { trace_id: ctx.trace_id }),
      ts: deps.clock.now(),
      auth: {
        key_id: ctx.auth.key_id,
        ...(ctx.auth.team_id === undefined ? {} : { team_id: ctx.auth.team_id }),
        ...(ctx.auth.user_id === undefined ? {} : { user_id: ctx.auth.user_id }),
      },
      client_format: ctx.client_format,
      provider: ctx.route.provider,
      provider_format: ctx.provider_format,
      model: ctx.route.model,
      model_alias: state.shallow?.model,
      fast_path: ctx.fast_path,
      attempts: state.trace.attempts.length,
      stream: state.shallow?.stream === true,
      ttfb_ms: state.ttfb_ms ?? 0,
      total_ms: deps.clock.now() - ctx.started_at,
      status: state.status ?? 'success',
      finish_reason: state.finish_reason,
      usage: priced?.estimated_usage ?? usage,
      usage_raw: (priced?.estimated_usage ?? usage)?.raw,
      ...(ctx.route.access_path === undefined ? {} : { access_path: ctx.route.access_path }),
      // 按 key 记账：多 key 部署下"这笔用量烧在哪把 key 上"的唯一依据（60 §3）。
      // 与 cash / as_api 双口径正交——拆的是用量归属，钱照旧两个口径都记。
      ...(usedCredentialId === undefined ? {} : { credential_id: usedCredentialId }),
      ...(priced === undefined
        ? {}
        : {
            cost: priced.cost,
            ...(priced.price_snapshot === null
              ? { price_snapshot: null }
              : { price_snapshot: priced.price_snapshot }),
            ...(priced.estimate_method === undefined
              ? {}
              : { estimate_method: priced.estimate_method }),
          }),
      warnings: ctx.warnings,
      dropped_capabilities: state.dropped_capabilities,
      error_code: state.error?.code,
      tool_calls: toolCalls,
      agentic_turns: state.turns,
      ...(deps.config.saveFullMessages === true && ctx.auth.allow_message_persistence !== false
        ? {
            full_message: {
              request: state.canonical_override ?? state.canonical ?? state.shallow,
              response: state.response ?? state.stream_events ?? state.error,
            },
          }
        : {}),
    });

    // 补齐 RequestTrace（20 §8）
    state.trace.fast_path = ctx.fast_path;
    if (turns.length > 1 || (state.turn_usages && state.error)) record.agentic_usage = turns;
    const lastAttempt = state.trace.attempts.at(-1);
    if (lastAttempt && state.error) lastAttempt.error = state.error.code;
    state.trace.stages = ctx.metrics;
    state.trace.usage = usage ?? record.usage;
    state.trace.finish_reason =
      state.finish_reason === 'final' ? 'stop' : (state.finish_reason ?? 'stop');
    state.trace.warnings = ctx.warnings;
    state.trace.dropped_capabilities = state.dropped_capabilities;
    state.trace.conversion_chain = state.conversion_chain;
    state.trace.turn_count = state.turns;
    state.trace.tool_calls = toolCalls;

    // 发射：永不抛（S10 的语义）
    deps.usageEmitter.emit(record);
    try {
      const tokens =
        (record.usage.units.tokens?.input_tokens ?? 0) +
        (record.usage.units.tokens?.output_tokens ?? 0);
      const cashUsd = toUsdAmount(
        record.cost.cash.total,
        record.cost.currency ?? record.price_snapshot?.currency,
      );
      if (record.agentic_usage?.length) {
        for (const [provider, row] of usageByProvider(record)) {
          deps.routingTelemetry?.recordUsageEvent({ request_id: record.request_id, ts: record.ts, provider, ...row });
        }
      } else if (record.attempts > 0) deps.routingTelemetry?.recordUsageEvent({
        request_id: record.request_id,
        ts: record.ts,
        provider: record.provider,
        tokens,
        cash_usd: cashUsd,
      });
    } catch {
      // 遥测旁路永不抛
    }

    ctx.recordStage(this.id, deps.clock.now() - started, `depth=${deps.usageEmitter.depth()}`);
    deps.metrics.increment('pipeline.stage', 1, { stage: this.id });
    deps.metrics.gauge('metering.queue_depth', deps.usageEmitter.depth());
    if (deps.usageEmitter.dropped() > 0) {
      deps.metrics.increment('metering.dropped', deps.usageEmitter.dropped());
    }
  }
}

/**
 * 取自估算兜底的文本（usage 缺失时 as_api 用它估算 token）。
 *
 * 只取**响应侧**文本：请求侧文本在 raw_body 里，解析它会把 S10 变成第二个解码器；
 * 输入侧估算留给后续迭代（接口已留 estimateText，补上即可）。
 *
 * 取值顺序 `final_response ?? response ?? aggregated`：`final_response` 是 S9 跑完
 * `onResponse` 插件链之后的那一份。客户端拿到的就是它（非流式下 S8 的字节在 S9 之后
 * 才 flush），所以估算必须基于同一份——否则会出现「客户端拿到 A、账按 B 估」。
 */
export function estimateTextOf(state: PipelineState): string | undefined {
  const response = state.final_response ?? state.response ?? state.aggregated;
  if (response === undefined) return undefined;
  const payload = asChatResponsePayload(response);
  if (payload === undefined) return undefined;
  return payload.message.parts
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

function sumPrices(prices: PricingResult[]): PricingResult | undefined {
  if (!prices.length) return undefined;
  const currency = prices[0]!.cost.currency ?? 'USD';
  const mixed = prices.some(p => (p.cost.currency ?? 'USD') !== currency);
  const result: PricingResult = {
    cost: { cash: zeroCost(), as_api: zeroCost(), status: 'priced', currency: mixed ? 'USD' : currency },
    price_snapshot: null, // 真实快照保留在各轮，不能用末轮价格代表整笔。
  };
  for (const { cost, estimate_method } of prices) {
    if (estimate_method) result.estimate_method = estimate_method;
    if (cost.status === 'pending_price' || result.cost.status === 'priced') result.cost.status = cost.status;
    for (const side of ['cash', 'as_api'] as const) {
      for (const key of Object.keys(cost[side]) as (keyof typeof cost.cash)[]) {
        const amount = cost[side][key];
        result.cost[side][key] += mixed ? toUsdAmount(amount, cost.currency) : amount;
      }
    }
  }
  return result;
}
