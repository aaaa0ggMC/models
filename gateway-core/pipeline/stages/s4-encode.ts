/**
 * gateway-core/pipeline/stages/s4-encode.ts —— S4 Encode（canonical → 上游格式）。
 *
 * 职责（20 §S4）：provider codec 编码；fast path 时输出原始字节。
 *
 * 非 fast path 时（20 §S4，逐条落地）：
 *   - 按 10 §9 的字段映射表逐字段转换；
 *   - 目标格式不支持的 canonical 能力 → 按 loss_policy 三档处置；
 *   - **转换诊断是一等公民**，进响应信封 degraded[] 与 RequestTrace，不允许只打日志；
 *   - 记录 conversion_chain；
 *   - 反向 passthrough：canonical 的 raw.unmapped 若带 source_format == provider_format，
 *     则原样写回请求体（同一格式互转时的无损保证）。
 *
 * ⚠️ D-fastpath-1：**非 fast path 时本阶段触发完整 canonical 物化**。
 * fast path 时**不物化**——直接用 S1 保留的原始字节透传。
 */

import type { PipelineDeps, PipelineState, Stage } from '../types.js';
import type { EncodedRequest } from '../../../adaptors/types.js';
import { createCanonicalError } from '../../../ir/index.js';
import { endpointPathFor, mutateEncodedBodyFor } from '../provider-profile.js';

export class S4Encode implements Stage {
  readonly id = 'S4';
  readonly name = 'Encode';

  async execute(state: PipelineState, deps: PipelineDeps): Promise<void> {
    const started = deps.clock.now();
    const { ctx } = state;
    const lazy = state.lazy;
    if (lazy === undefined) throw new Error('S4 需要 S1 的惰性请求句柄');

    const providerAdaptor = deps.adaptors.find(ctx.provider_format, state.modality);
    if (providerAdaptor === undefined) {
      throw createCanonicalError(
        'capability_unsupported',
        `上游格式 ${ctx.provider_format} 没有适配 ${state.modality} 模态的 adaptor`,
        ctx.request_id,
      );
    }
    state.providerAdaptor = providerAdaptor;

    const hintEndpointPath = deps.credentialResolver?.accessPath(ctx.route.access_path)
      ?.transport_hints?.endpoint_path;

    if (ctx.fast_path) {
      // fast path：透传原始字节，**不物化 canonical**（D-fastpath-1）
      const rawBytes = lazy.raw;
      const adaptorFastPath = providerAdaptor.resolveFastPath?.(ctx, state.shallow);
      const encoded: EncodedRequest = {
        body: undefined,
        raw_bytes: rawBytes,
        fast_path: true,
        // 路径仍然要按 provider 解析：dialect 默认路径（/v1/chat/completions）对
        // DeepSeek 是错的（官方是 /chat/completions）；动态路径（如 Gemini）由 adaptor 自身给出。
        path:
          resolveHintEndpointPath(hintEndpointPath, ctx.route.model) ??
          endpointPathFor(deps.providerProfiles, ctx.route.access_path) ??
          adaptorFastPath ??
          state.shallow?.default_path ??
          '/v1/chat/completions',
      };
      state.encoded = encoded;
      ctx.recordStage(
        this.id,
        deps.clock.now() - started,
        'fast_path:passthrough',
        rawBytes.byteLength,
      );
      deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'fast_path' });
      return;
    }

    // 慢路径：优先消费 S3 插件改写后的 state.canonical（或工具循环的 canonical_override），
    // 再兜底物化 lazy.full()（D-fastpath-1 的第二个物化触发点）。
    const req = state.canonical_override ?? state.canonical ?? lazy.full();
    // 同 S3：补上 provider 侧真实 model id（S3 已物化时这里通常是同一对象）。
    if (req.resolved_model === undefined) req.resolved_model = ctx.route.model;
    // 40 §2.3：流式请求在 S4 自动补 include_usage，确保 OpenAI Chat 等上游在末 chunk 返回 usage
    if (req.stream?.enabled === true && req.stream.include_usage === undefined) {
      req.stream = { ...req.stream, include_usage: true };
    }
    state.canonical = req;
    state.materialized = true;

    const encoded = providerAdaptor.encode(req, ctx);
    encoded.headers = encoded.headers ?? {};
    mutateEncodedBodyFor(
      deps.providerProfiles, ctx.route.access_path, encoded.body, encoded.headers,
      ctx.route.session_key, ctx.route.provider_format,
    );
    const resolvedHint = resolveHintEndpointPath(hintEndpointPath, req.resolved_model ?? req.model);
    if (resolvedHint !== undefined) {
      encoded.path = resolvedHint;
    }
    state.encoded = encoded;
    if (encoded.diagnostics !== undefined) {
      state.diagnostics.push(...encoded.diagnostics);
    }
    for (const w of encoded.warnings ?? []) ctx.warn(w);
    for (const d of encoded.dropped ?? []) {
      state.dropped_capabilities.push(d);
    }

    ctx.recordStage(
      this.id,
      deps.clock.now() - started,
      `slow:${ctx.client_format}->${ctx.provider_format}`,
    );
    deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'slow' });
  }
}

function resolveHintEndpointPath(hint: string | undefined, model: string): string | undefined {
  if (hint === undefined) return undefined;
  const cleanModel = model.replace(/^models\//, '');
  return hint.includes('{model}') ? hint.replace(/\{model\}/g, encodeURIComponent(cleanModel)) : hint;
}
