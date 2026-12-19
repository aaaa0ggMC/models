/**
 * gateway-core/pipeline/stages/s6-provider-decode.ts —— S6 ProviderDecode。
 *
 * 职责（20 §S6）：provider codec 解码；fast path 时只抽取 usage 信封。
 *
 * ⚠️ D-fastpath-1（仓库主人拍板）：
 *   - fast path 下响应侧**只抽取 usage 信封并直通原始字节**，不做结构转换；
 *   - 非 fast path 时本阶段触发完整 canonical 物化（响应侧对应点）。
 *
 * 各 provider 原生流事件如何折叠进 7 种 CanonicalStreamEvent，是 codec 的核心工作
 * （20 §S6 的折叠表）。
 */

import type { PipelineDeps, PipelineState, Stage } from '../types.js';
import type {
  CanonicalError,
  CanonicalResponseEnvelope,
  CanonicalStreamEvent,
  CanonicalUsage,
  FinishReason,
  Part,
  StreamPart,
} from '../../../ir/index.js';
import {
  asChatResponsePayload,
  createCanonicalError,
  emptyUsage,
  IR_VERSION,
} from '../../../ir/index.js';
import { IncrementalUsageSniffer, type UsageSnifferOptions } from '../usage-sniffer.js';

export class S6ProviderDecode implements Stage {
  readonly id = 'S6';
  readonly name = 'ProviderDecode';

  async execute(state: PipelineState, deps: PipelineDeps): Promise<void> {
    const started = deps.clock.now();
    const { ctx } = state;
    const upstream = state.upstream;
    const providerAdaptor = state.providerAdaptor;
    if (upstream === undefined || providerAdaptor === undefined) {
      throw new Error('S6 需要 S5 的上游响应与 S4 的 provider adaptor');
    }

    const streaming = state.shallow?.stream === true;

    if (streaming) {
      if (ctx.fast_path) {
        // fast path：**不读流**。只创建嗅探器交给 S8——S8 一边把字节写给客户端，
        // 一边喂给嗅探器，两者互不等待，保持"零延迟透传"（20 §4.2、设计原则 3）。
        state.sniffer = new IncrementalUsageSniffer(snifferOptionsFor(ctx.provider_format, deps));
        ctx.recordStage(this.id, deps.clock.now() - started, 'fast_path:sniffer-armed');
        deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'fast_path' });
        return;
      }

      // 若上游（或测试桩 ScriptedTransport）在 stream:true 下返回了完整 body 而非 chunks
      if (upstream.chunks === undefined && upstream.body !== undefined) {
        const bodyText = upstream.body.toString('utf8');
        const trimmed = bodyText.trim();
        if (trimmed.startsWith('{')) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch (err) {
            throw createCanonicalError(
              'canonical_decode_error',
              `上游响应不是合法 JSON: ${err instanceof Error ? err.message : String(err)}`,
              ctx.request_id,
            );
          }
          const response = providerAdaptor.decodeResponse(parsed, ctx);
          checkResponseStatus(response, state);
          state.response = response;
          state.usage = response.usage;
          state.finish_reason = response.finish_reason as State['finish_reason'];
          for (const w of response.warnings) ctx.warn(w);
          const events = synthesizeStreamEventsFromResponse(response);
          state.stream_events = events;
          state.canonical_stream = iterateEvents(events);
          ctx.recordStage(
            this.id,
            deps.clock.now() - started,
            `slow:json-fallback(events=${events.length})`,
          );
          deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'slow' });
          return;
        }
        const events = await collectEvents(providerAdaptor, bodyText, ctx);
        state.stream_events = events;
        state.canonical_stream = iterateEvents(events);
        const lastUsage = [...events].reverse().find((e) => e.type === 'usage');
        const finish = [...events].reverse().find((e) => e.type === 'finish');
        if (lastUsage !== undefined && lastUsage.type === 'usage') state.usage = lastUsage.usage;
        if (finish !== undefined && finish.type === 'finish') {
          state.finish_reason = finish.finish_reason;
        }
        ctx.recordStage(this.id, deps.clock.now() - started, `slow:events=${events.length}`);
        deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'slow' });
        return;
      }

      // 慢路径实时流式：不在此阶段阻塞等待整条流结束，而是挂载增量 SSE 解码生成器，
      // 由 S7 逐帧跑插件、S8 逐帧编码并立即 flush 到客户端，彻底消除缓冲导致的首字延迟与假高 TPS。
      const sseBlocks = readSseBlocksIncremental(
        upstream.chunks,
        () => deps.sink.closed,
        ctx.request_id,
        () => ctx.abort_signal?.aborted === true,
      );

      async function* decodeLive(): AsyncGenerator<CanonicalStreamEvent> {
        for await (const frame of providerAdaptor!.decodeStream(sseBlocks, ctx)) {
          const ev = frameToEvent(frame);
          if (ev === undefined) continue;
          if (ev.type === 'usage') {
            state.usage = ev.usage;
          } else if (ev.type === 'finish') {
            state.finish_reason = ev.finish_reason;
            if (ev.usage !== undefined && Object.keys(ev.usage.units).length > 0) {
              state.usage = ev.usage;
            }
          }
          yield ev;
        }
      }

      state.canonical_stream = decodeLive();
      ctx.recordStage(this.id, deps.clock.now() - started, 'slow:stream-armed');
      deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'slow' });
      return;
    }

    // 非流式
    // 若客户端要求非流式，但 provider 强制上游走流式（如 ChatGPT Codex），则消费上游 SSE 并聚合成非流式响应。
    if (!ctx.fast_path && upstream.chunks !== undefined) {
      const sseBlocks = readSseBlocksIncremental(
        upstream.chunks,
        () => deps.sink.closed,
        ctx.request_id,
        () => ctx.abort_signal?.aborted === true,
      );
      const events: CanonicalStreamEvent[] = [];
      for await (const frame of providerAdaptor.decodeStream(sseBlocks, ctx)) {
        const ev = frameToEvent(frame);
        if (ev !== undefined) events.push(ev);
      }
      const response = aggregateStreamEventsToResponse(
        events,
        ctx.request_id,
        ctx.provider_format,
        ctx.route.model,
      );
      state.response = response;
      state.usage = response.usage;
      state.finish_reason = response.finish_reason as State['finish_reason'];
      for (const w of response.warnings) ctx.warn(w);
      ctx.recordStage(
        this.id,
        deps.clock.now() - started,
        `slow:aggregateStream(events=${events.length})`,
      );
      deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'slow' });
      return;
    }

    const bodyText = upstream.body?.toString('utf8') ?? '';
    if (!ctx.fast_path) {
      const trimmedBody = bodyText.trimStart();
      if (trimmedBody.startsWith('event:') || trimmedBody.startsWith('data:')) {
        const events = await collectEvents(providerAdaptor, bodyText, ctx);
        const response = aggregateStreamEventsToResponse(
          events,
          ctx.request_id,
          ctx.provider_format,
          ctx.route.model,
        );
        state.response = response;
        state.usage = response.usage;
        state.finish_reason = response.finish_reason as State['finish_reason'];
        for (const w of response.warnings) ctx.warn(w);
        ctx.recordStage(
          this.id,
          deps.clock.now() - started,
          `slow:aggregateStreamBody(events=${events.length})`,
        );
        deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'slow' });
        return;
      }
    }
    if (ctx.fast_path) {
      // fast path 非流式：只抽 usage（finish_reason 归一见 §4.3）
      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        parsed = undefined;
      }
      state.usage = providerAdaptor.extractUsage(parsed);
      if (state.usage.units.tokens === undefined) ctx.warn('usage_missing');
      ctx.recordStage(this.id, deps.clock.now() - started, 'fast_path:usage-only');
      deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'fast_path' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch (err) {
      throw createCanonicalError(
        'canonical_decode_error',
        `上游响应不是合法 JSON: ${err instanceof Error ? err.message : String(err)}`,
        ctx.request_id,
      );
    }
    const response = providerAdaptor.decodeResponse(parsed, ctx);
    checkResponseStatus(response, state);
    state.response = response;
    state.usage = response.usage;
    state.finish_reason = response.finish_reason as State['finish_reason'];
    for (const w of response.warnings) ctx.warn(w);
    ctx.recordStage(this.id, deps.clock.now() - started, 'slow:decodeResponse');
    deps.metrics.increment('pipeline.stage', 1, { stage: this.id, mode: 'slow' });
  }
}

type State = PipelineState;

function checkResponseStatus(response: CanonicalResponseEnvelope, state: State): void {
  if (state.ctx.provider_format !== 'openai.responses') return;
  const incompleteTool = response.raw.finish_reason_provider === 'incomplete' &&
    asChatResponsePayload(response)?.message.parts.some(p => p.type === 'tool_use');
  if (response.finish_reason !== 'error' && !incompleteTool) return;
  state.usage = response.usage;
  throw createCanonicalError('upstream_error', incompleteTool ? 'Responses 工具调用未完成' : 'Responses 上游返回失败',
    state.ctx.request_id, { origin: 'upstream', http_status: 502, retryable: false });
}

function snifferOptionsFor(providerFormat: string, deps: PipelineDeps): UsageSnifferOptions {
  const flavor: UsageSnifferOptions['flavor'] =
    providerFormat === 'openai.chat'
      ? 'openai_chat'
      : providerFormat === 'openai.responses'
        ? 'openai_responses'
        : providerFormat === 'anthropic.messages'
          ? 'anthropic'
          : providerFormat === 'gemini.generateContent'
            ? 'gemini'
            : 'generic';
  return { max_bytes: deps.config.usageSnifferMaxBytes, flavor };
}

/** 增量从上游字节流切出 SSE 事件块（兼容 LF 与 CRLF，收到完整事件立即 yield）。 */
async function* readSseBlocksIncremental(
  chunks: AsyncIterable<Buffer> | undefined,
  isClosed: () => boolean,
  requestId: string,
  isClientAborted: () => boolean,
): AsyncGenerator<string> {
  if (chunks === undefined) return;
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let pendingCR = false;
  try {
    for await (const chunk of chunks) {
      if (isClosed()) throw new Error('client closed');
      let decoded = decoder.decode(chunk, { stream: true });
      if (decoded === '') continue;
      // CR 已在前一块转成 LF，下一块开头的 LF 不能再算一次换行。
      if (pendingCR && decoded.startsWith('\n')) decoded = decoded.slice(1);
      pendingCR = decoded.endsWith('\r');
      buffer += decoded.replace(/\r\n?/g, '\n');
      for (;;) {
        const boundaryIdx = buffer.indexOf('\n\n');
        if (boundaryIdx === -1) break;
        const block = buffer.slice(0, boundaryIdx);
        buffer = buffer.slice(boundaryIdx + 2);
        if (block.trim() !== '') {
          yield block;
        }
      }
    }
  } catch (err) {
    if (isClientAborted() || isClosed()) {
      throw createCanonicalError('upstream_error', '客户端已断开连接，中止上游流', requestId, {
        http_status: 499,
        retryable: false,
      });
    }
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw createCanonicalError('upstream_timeout', err.message === 'idle' ? '上游流空闲超时' : '上游流超过整体时限', requestId);
    }
    const message = err instanceof Error ? err.message : String(err);
    throw createCanonicalError('upstream_error', `上游流读取中断: ${message}`, requestId, {
      http_status: 502,
      retryable: true,
      origin: 'upstream',
    });
  }
  buffer += decoder.decode();
  for (const block of buffer.split(/\n\n/)) {
    if (block.trim() !== '') {
      yield block;
    }
  }
}

async function* iterateEvents(
  events: readonly CanonicalStreamEvent[],
): AsyncGenerator<CanonicalStreamEvent> {
  for (const ev of events) {
    yield ev;
  }
}

/** 将非流式 CanonicalResponseEnvelope 合成为 CanonicalStreamEvent 序列（供流式下 JSON 响应降级与测试桩复用）。 */
export function synthesizeStreamEventsFromResponse(
  response: CanonicalResponseEnvelope,
): CanonicalStreamEvent[] {
  const payload = asChatResponsePayload(response);
  const model = payload?.model ?? '';
  const events: CanonicalStreamEvent[] = [
    { type: 'start', message: { id: response.request_id, model, role: 'assistant' } },
  ];
  const parts = payload?.message.parts ?? [];
  parts.forEach((part, index) => {
    if (part.type === 'thinking') {
      if (part.thinking !== '') {
        events.push({ type: 'part.delta', index, delta: { type: 'thinking', thinking: part.thinking } });
      }
    } else if (part.type === 'text') {
      if (part.text !== '') {
        events.push({ type: 'part.delta', index, delta: { type: 'text', text: part.text } });
      }
    } else if (part.type === 'refusal') {
      if (part.reason !== '') {
        events.push({ type: 'part.delta', index, delta: { type: 'refusal', refusal: part.reason } });
      }
    } else if (part.type === 'tool_use') {
      const rawArgs = part.raw_arguments ?? JSON.stringify(part.input ?? {});
      events.push({
        type: 'part.begin',
        index,
        part: { type: 'tool_use', id: part.id, name: part.name, input: {} },
      });
      if (rawArgs !== '') {
        events.push({
          type: 'part.delta',
          index,
          delta: { type: 'tool_input_json', partial_json: rawArgs },
        });
      }
      events.push({
        type: 'part.end',
        index,
        part: {
          type: 'tool_use',
          id: part.id,
          name: part.name,
          input: part.input,
          raw_arguments: rawArgs,
        },
      });
    }
  });
  if (Object.keys(response.usage.units).length > 0) {
    events.push({ type: 'usage', usage: response.usage });
  }
  events.push({
    type: 'finish',
    finish_reason: (response.finish_reason as FinishReason) ?? 'stop',
    usage: response.usage,
  });
  return events;
}

/**
 * 将流式 CanonicalStreamEvent 序列聚合为单个非流式 CanonicalResponseEnvelope。
 *
 * 用于「客户端请求 stream: false，但上游强制要求 stream: true（如 ChatGPT Codex）」的场景。
 */
export function aggregateStreamEventsToResponse(
  events: readonly CanonicalStreamEvent[],
  requestId: string,
  sourceProvider: string,
  fallbackModel: string,
): CanonicalResponseEnvelope {
  let model = fallbackModel;
  let usage: CanonicalUsage = emptyUsage('provider');
  let finishReason: FinishReason = 'stop';

  type AccPart =
    | { type: 'text'; text: string }
    | { type: 'thinking'; thinking: string }
    | { type: 'refusal'; reason: string }
    | { type: 'tool_use'; id: string; name: string; raw_arguments: string; input?: unknown };

  const partMap = new Map<number, AccPart>();
  const orderedIndices: number[] = [];
  const ensureIndex = (idx: number): void => {
    if (!orderedIndices.includes(idx)) orderedIndices.push(idx);
  };

  for (const ev of events) {
    if (ev.type === 'start') {
      if (ev.message.model !== undefined && ev.message.model !== '') {
        model = ev.message.model;
      }
    } else if (ev.type === 'part.begin') {
      ensureIndex(ev.index);
      if (ev.part.type === 'tool_use') {
        partMap.set(ev.index, {
          type: 'tool_use',
          id: ev.part.id,
          name: ev.part.name,
          raw_arguments: ev.part.raw_arguments ?? '',
          input: ev.part.input,
        });
      }
    } else if (ev.type === 'part.delta') {
      ensureIndex(ev.index);
      const existing = partMap.get(ev.index);
      if (ev.delta.type === 'text') {
        if (existing?.type === 'text') {
          existing.text += ev.delta.text;
        } else {
          partMap.set(ev.index, { type: 'text', text: ev.delta.text });
        }
      } else if (ev.delta.type === 'thinking') {
        if (existing?.type === 'thinking') {
          existing.thinking += ev.delta.thinking;
        } else {
          partMap.set(ev.index, { type: 'thinking', thinking: ev.delta.thinking });
        }
      } else if (ev.delta.type === 'refusal') {
        if (existing?.type === 'refusal') {
          existing.reason += ev.delta.refusal;
        } else {
          partMap.set(ev.index, { type: 'refusal', reason: ev.delta.refusal });
        }
      } else if (ev.delta.type === 'tool_input_json') {
        if (existing?.type === 'tool_use') {
          existing.raw_arguments += ev.delta.partial_json;
        }
      }
    } else if (ev.type === 'part.end') {
      ensureIndex(ev.index);
      if (ev.part.type === 'tool_use') {
        const existing = partMap.get(ev.index);
        partMap.set(ev.index, {
          type: 'tool_use',
          id: ev.part.id,
          name: ev.part.name,
          raw_arguments:
            ev.part.raw_arguments ??
            (existing?.type === 'tool_use' ? existing.raw_arguments : ''),
          input: ev.part.input,
        });
      }
    } else if (ev.type === 'usage') {
      if (Object.keys(ev.usage.units).length > 0) usage = ev.usage;
    } else if (ev.type === 'finish') {
      finishReason = ev.finish_reason;
      if (ev.usage !== undefined && Object.keys(ev.usage.units).length > 0) {
        usage = ev.usage;
      }
    }
  }

  const parts: Part[] = [];
  for (const idx of orderedIndices) {
    const acc = partMap.get(idx);
    if (acc === undefined) continue;
    if (acc.type === 'text') {
      if (acc.text !== '') parts.push({ type: 'text', text: acc.text });
    } else if (acc.type === 'thinking') {
      if (acc.thinking !== '') parts.push({ type: 'thinking', thinking: acc.thinking });
    } else if (acc.type === 'refusal') {
      if (acc.reason !== '') parts.push({ type: 'refusal', reason: acc.reason });
    } else if (acc.type === 'tool_use') {
      let parsedInput: Record<string, unknown> = {};
      if (acc.raw_arguments !== '') {
        try {
          const parsed = JSON.parse(acc.raw_arguments) as unknown;
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            parsedInput = parsed as Record<string, unknown>;
          }
        } catch {
          // 保持空对象，raw_arguments 原样保留
        }
      } else if (
        typeof acc.input === 'object' &&
        acc.input !== null &&
        !Array.isArray(acc.input)
      ) {
        parsedInput = acc.input as Record<string, unknown>;
      }
      parts.push({
        type: 'tool_use',
        id: acc.id,
        name: acc.name,
        input: parsedInput,
        ...(acc.raw_arguments !== '' ? { raw_arguments: acc.raw_arguments } : {}),
      });
    }
  }

  return {
    ir_version: IR_VERSION,
    kind: 'chat',
    request_id: requestId,
    usage,
    finish_reason: finishReason,
    payload: {
      model,
      message: {
        role: 'assistant',
        parts,
      },
    },
    warnings: [],
    raw: {
      source_provider: sourceProvider,
    },
  };
}

/** 用 codec 的 decodeStream 把 SSE 文本折叠成 CanonicalStreamEvent。 */
async function collectEvents(
  adaptor: NonNullable<State['providerAdaptor']>,
  sseText: string,
  ctx: State['ctx'],
): Promise<CanonicalStreamEvent[]> {
  const events: CanonicalStreamEvent[] = [];
  async function* upstream() {
    // 按 SSE 事件边界切（兼容 \r\n\r\n 与 \n\n），让 codec 看到"一个事件一个元素"
    for (const block of sseText.replace(/\r\n/g, '\n').split(/\n\n/)) {
      if (block.trim() === '') continue;
      yield block;
    }
  }
  for await (const frame of adaptor.decodeStream(upstream(), ctx)) {
    const ev = frameToEvent(frame);
    if (ev !== undefined) events.push(ev);
  }
  return events;
}

/**
 * 把 codec 产出的 `StreamFrame` 折叠成 `CanonicalStreamEvent`（20 §S6 的折叠表）。
 *
 * `event: "delta"` 一律映射到 `part.delta`；part 边界（`meta` 帧带 phase/part/index）
 * 还原成 `part.begin` / `part.end`——part 边界是 tool_use 的"开户/销户"，
 * 丢掉它客户端侧就只剩悬空的参数增量（Anthropic 的 content_block_start 带 id/name）。
 * 帧与事件不总是 1:1（一个 `end` 帧可能同时携带 finish 与 usage），因此返回单个事件。
 */
function frameToEvent(frame: unknown): CanonicalStreamEvent | undefined {
  const f = frame as { event: string; data: Record<string, unknown> };
  switch (f.event) {
    case 'start':
      return {
        type: 'start',
        message: { model: String(f.data['model'] ?? ''), role: 'assistant' },
      };
    case 'delta': {
      const d = f.data as {
        kind?: string;
        index?: number;
        text?: string;
        thinking?: string;
        tool_input_json?: string;
        refusal?: string;
      };
      const index = typeof d.index === 'number' ? d.index : 0;
      if (d.tool_input_json !== undefined) {
        return {
          type: 'part.delta',
          index,
          delta: { type: 'tool_input_json', partial_json: d.tool_input_json },
        };
      }
      if (d.thinking !== undefined) {
        return { type: 'part.delta', index, delta: { type: 'thinking', thinking: d.thinking } };
      }
      if (d.refusal !== undefined) {
        return { type: 'part.delta', index, delta: { type: 'refusal', refusal: d.refusal } };
      }
      return { type: 'part.delta', index, delta: { type: 'text', text: d.text ?? '' } };
    }
    case 'meta': {
      const note = partNoteFrom(f.data);
      if (note !== undefined) {
        return note.phase === 'begin'
          ? { type: 'part.begin', index: note.index, part: note.part }
          : { type: 'part.end', index: note.index, part: note.part };
      }
      // 无正文的元数据不能合成为索引 0 的文本，否则会覆盖该位置的工具调用。
      return undefined;
    }
    case 'end':
      return {
        type: 'finish',
        finish_reason: (f.data['finish_reason'] as FinishReason) ?? 'stop',
        usage: (f.data['usage'] as CanonicalUsage) ?? emptyUsage('provider'),
      };
    case 'usage':
      return {
        type: 'usage',
        usage: (f.data['usage'] as CanonicalUsage) ?? emptyUsage('provider'),
      };
    case 'error':
      // 交给 runner 统一发送协议错误、更新 trace 和失败计量。
      throw (f.data['error'] as CanonicalError) ??
        createCanonicalError('upstream_error', 'unknown stream error', '');
    default:
      return undefined;
  }
}

/**
 * 从 meta 帧里取 part 边界信息。
 *
 * 兼容两种载体，直到 codec 全部切到 `ir/stream.ts` 新加的 `PartBeginData` /
 * `PartEndData`（`event: "delta"` + `data: {kind:"chat", index, part}`）：
 *   A. 顶层 `{phase, index, part}`（类型化载体）；
 *   B. `notes` 里任意键挂的 `{phase, index, part}`（codec 此前的逃生舱，
 *      键名各 codec 不同：openai.chat.part / anthropic.part）。
 * 之所以不按 key 名匹配：键名是 codec 私有约定，管道不该知道。
 */
function partNoteFrom(
  data: Record<string, unknown>,
): { phase: 'begin' | 'end'; index: number; part: StreamPart } | undefined {
  const candidates: unknown[] = [data];
  const notes = data['notes'];
  if (typeof notes === 'object' && notes !== null) {
    candidates.push(...Object.values(notes as Record<string, unknown>));
  }
  for (const c of candidates) {
    if (typeof c !== 'object' || c === null) continue;
    const rec = c as Record<string, unknown>;
    const phase = rec['phase'];
    if (phase !== 'begin' && phase !== 'end') continue;
    const part = rec['part'];
    if (!isStreamPart(part)) continue;
    const idx = rec['index'];
    return { phase, index: typeof idx === 'number' ? idx : 0, part };
  }
  return undefined;
}

/** part 边界帧的结构守卫。 */
function isStreamPart(v: unknown): v is StreamPart {
  return typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string';
}
