/**
 * Chat stream handling: SSE parsing for streaming completions, plus the
 * message/usage/audio normalizers shared with the non-streaming response
 * path in chat.ts.
 */
import { readWithDeadline, aiTimeoutError, decodeBase64, isRecord } from './io';
import { AiCapabilityError, AI_ERROR_CODES } from './errors';
import type {
  AiAudioOutput,
  AiChatStreamChunk,
  AiToolCall,
  AiUsage,
} from './types';
import type { AiModelCandidate } from './provider';
export function numberOr(fallback: number, value: unknown): number {
  return Number.isSafeInteger(value) ? value as number : fallback;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
export function normalizeToolCalls(value: unknown): AiToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((call, index) => {
    const fn = isRecord(call.function) ? call.function : {};
    return {
      id: typeof call.id === 'string' ? call.id : `call_${index}`,
      type: 'function' as const,
      function: {
        name: typeof fn.name === 'string' ? fn.name : '',
        arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      },
    };
  }).filter(call => call.function.name.length > 0);
}

/** Preserve argument-only fragments in streaming tool calls. */
export function normalizeStreamToolCalls(value: unknown): AiToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((call, index) => {
    const fn = isRecord(call.function) ? call.function : {};
    return {
      id: typeof call.id === 'string' ? call.id : `call_${index}`,
      type: 'function' as const,
      function: {
        name: typeof fn.name === 'string' ? fn.name : '',
        arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
      },
    };
  }).filter(call => call.function.name.length > 0 || call.function.arguments.length > 0);
}

export function normalizeUsage(value: unknown): AiUsage | undefined {
  if (!isRecord(value)) return undefined;
  const usage: AiUsage = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens'] as const) {
    if (isNonNegativeSafeInteger(value[key])) usage[key] = value[key] as number;
  }
  if (isRecord(value.prompt_tokens_details) && isNonNegativeSafeInteger(value.prompt_tokens_details.cached_tokens)) {
    usage.prompt_tokens_details = { cached_tokens: value.prompt_tokens_details.cached_tokens as number };
  }
  if (isRecord(value.completion_tokens_details) && isNonNegativeSafeInteger(value.completion_tokens_details.reasoning_tokens)) {
    usage.completion_tokens_details = { reasoning_tokens: value.completion_tokens_details.reasoning_tokens as number };
  }
  if (isRecord(value.input_tokens_details) && isNonNegativeSafeInteger(value.input_tokens_details.cached_tokens)) {
    usage.input_tokens_details = { cached_tokens: value.input_tokens_details.cached_tokens as number };
  }
  if (isRecord(value.output_tokens_details) && isNonNegativeSafeInteger(value.output_tokens_details.reasoning_tokens)) {
    usage.output_tokens_details = { reasoning_tokens: value.output_tokens_details.reasoning_tokens as number };
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function mergeUsage(previous: AiUsage | undefined, next: AiUsage): AiUsage {
  return {
    ...(previous ?? {}),
    ...next,
    ...(previous?.prompt_tokens_details || next.prompt_tokens_details
      ? { prompt_tokens_details: { ...previous?.prompt_tokens_details, ...next.prompt_tokens_details } }
      : {}),
    ...(previous?.completion_tokens_details || next.completion_tokens_details
      ? { completion_tokens_details: { ...previous?.completion_tokens_details, ...next.completion_tokens_details } }
      : {}),
    ...(previous?.input_tokens_details || next.input_tokens_details
      ? { input_tokens_details: { ...previous?.input_tokens_details, ...next.input_tokens_details } }
      : {}),
    ...(previous?.output_tokens_details || next.output_tokens_details
      ? { output_tokens_details: { ...previous?.output_tokens_details, ...next.output_tokens_details } }
      : {}),
  };
}

export function normalizeAudio(value: Record<string, unknown>, maxMediaBytes: number): AiAudioOutput {
  const data = typeof value.data === 'string' ? decodeBase64(value.data, maxMediaBytes) : new Uint8Array();
  return {
    data,
    id: typeof value.id === 'string' ? value.id : undefined,
    format: typeof value.format === 'string' ? value.format : undefined,
    expires_at: Number.isSafeInteger(value.expires_at) ? value.expires_at as number : undefined,
    transcript: typeof value.transcript === 'string' ? value.transcript : undefined,
  };
}
const TEXT_ENCODER = new TextEncoder();

export function createChatStream(
  body: ReadableStream<Uint8Array>,
  candidate: AiModelCandidate,
  maxOutputBytes: number,
  maxMediaBytes: number,
  signal: AbortSignal,
  deadline: number,
  callbacks: AiChatStreamCallbacks = {},
): ReadableStream<AiChatStreamChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let bufferBytes = 0;
  let pendingCr = false;
  let outputBytes = 0;
  let wireBytes = 0;
  let done = false;
  let cancelled = false;
  let lastUsage: AiUsage | undefined;

  function appendDecoded(raw: string): void {
    if (!raw) return;
    let chunk = pendingCr ? `\r${raw}` : raw;
    pendingCr = false;
    if (chunk.endsWith('\r')) {
      pendingCr = true;
      chunk = chunk.slice(0, -1);
    }
    const normalized = chunk.replace(/\r\n/g, '\n');
    if (!normalized) return;
    buffer += normalized;
    bufferBytes += TEXT_ENCODER.encode(normalized).byteLength;
    if (bufferBytes > maxOutputBytes) {
      throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream stream is too large.', 502, false);
    }
  }

  function flushPendingCr(): void {
    if (!pendingCr) return;
    pendingCr = false;
    buffer += '\r';
    bufferBytes += 1;
    if (bufferBytes > maxOutputBytes) {
      throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream stream is too large.', 502, false);
    }
  }

  function notify(callback: (() => void) | undefined): void {
    try {
      callback?.();
    } catch {
      // Stream delivery must not depend on an observer callback.
    }
  }

  return new ReadableStream<AiChatStreamChunk>({
    async pull(controller) {
      if (cancelled) return;
      if (done) {
        controller.close();
        return;
      }
      try {
        while (true) {
          const eventEnd = findSseEventEnd(buffer);
          if (eventEnd >= 0) {
            const event = buffer.slice(0, eventEnd);
            buffer = buffer.slice(eventEnd + 2);
            bufferBytes = Math.max(0, bufferBytes - TEXT_ENCODER.encode(event).byteLength - 2);
            const data = sseData(event);
            if (!data) continue;
            if (data === '[DONE]') {
              done = true;
              notify(() => callbacks.onComplete?.(lastUsage));
              controller.close();
              return;
            }
            const parsed = parseStreamJson(data);
            const chunk = normalizeStreamChunk(parsed, candidate, maxMediaBytes);
            if (chunk.usage) lastUsage = mergeUsage(lastUsage, chunk.usage);
            outputBytes += chunkOutputBytes(chunk);
            if (outputBytes > maxOutputBytes) throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream stream is too large.', 502, false);
            notify(() => callbacks.onChunk?.(chunk));
            controller.enqueue(chunk);
            return;
          }
          const next = await readWithDeadline(reader, deadline, signal, aiTimeoutError());
          if (next.done) {
            if (cancelled) return;
            appendDecoded(decoder.decode());
            flushPendingCr();
            const data = sseData(buffer);
            buffer = '';
            bufferBytes = 0;
            done = true;
            if (data && data !== '[DONE]') {
              const chunk = normalizeStreamChunk(parseStreamJson(data), candidate, maxMediaBytes);
              if (chunk.usage) lastUsage = mergeUsage(lastUsage, chunk.usage);
              outputBytes += chunkOutputBytes(chunk);
              if (outputBytes > maxOutputBytes) throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream stream is too large.', 502, false);
              notify(() => callbacks.onChunk?.(chunk));
              controller.enqueue(chunk);
            }
            notify(() => callbacks.onComplete?.(lastUsage));
            controller.close();
            return;
          }
          wireBytes += next.value.byteLength;
          if (wireBytes > maxOutputBytes) {
            throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream stream is too large.', 502, false);
          }
          appendDecoded(decoder.decode(next.value, { stream: true }));
        }
      } catch (error) {
        done = true;
        void reader.cancel().catch(() => {});
        notify(callbacks.onError);
        controller.error(error instanceof AiCapabilityError ? error : new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream stream is invalid.', 502, true));
      }
    },
    cancel() {
      cancelled = true;
      done = true;
      void reader.cancel().catch(() => {});
    },
  });
}

export interface AiChatStreamCallbacks {
  onChunk?: (chunk: AiChatStreamChunk) => void;
  onComplete?: (usage?: AiUsage) => void;
  onError?: () => void;
}

export function normalizeStreamChunk(body: unknown, candidate: AiModelCandidate, maxMediaBytes: number): AiChatStreamChunk {
  if (!isRecord(body)) throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream returned an invalid stream chunk.', 502, false);
  const choices = Array.isArray(body.choices) ? body.choices.map((choice, index) => {
    const raw = isRecord(choice) ? choice : {};
    const delta = isRecord(raw.delta) ? raw.delta : {};
    const normalizedDelta: AiChatStreamChunk['choices'][number]['delta'] = {};
    if (delta.role === 'assistant') normalizedDelta.role = 'assistant';
    if (typeof delta.content === 'string' || delta.content === null) normalizedDelta.content = delta.content;
    const calls = normalizeStreamToolCalls(delta.tool_calls);
    if (calls.length > 0) normalizedDelta.tool_calls = calls;
    if (isRecord(delta.function_call)) {
      const legacy = {
        id: 'call_legacy_0',
        type: 'function' as const,
        function: {
          name: typeof delta.function_call.name === 'string' ? delta.function_call.name : '',
          arguments: typeof delta.function_call.arguments === 'string' ? delta.function_call.arguments : '',
        },
      };
      normalizedDelta.tool_calls = [...(normalizedDelta.tool_calls ?? []), legacy];
    }
    if (isRecord(delta.audio) && typeof delta.audio.data === 'string') normalizedDelta.audio = normalizeAudio(delta.audio, maxMediaBytes);
    return {
      index: numberOr(index, raw.index),
      delta: normalizedDelta,
      finish_reason: typeof raw.finish_reason === 'string' || raw.finish_reason === null ? raw.finish_reason : undefined,
    };
  }) : [];
  return {
    id: typeof body.id === 'string' ? body.id : crypto.randomUUID(),
    object: 'chat.completion.chunk',
    created: numberOr(Math.floor(Date.now() / 1000), body.created),
    model: candidate.logicalModel,
    choices,
    usage: normalizeUsage(body.usage),
  };
}

export function chunkOutputBytes(chunk: AiChatStreamChunk): number {
  let bytes = 0;
  for (const choice of chunk.choices) {
    if (choice.delta.content) bytes += TEXT_ENCODER.encode(choice.delta.content).byteLength;
    if (choice.delta.audio?.data) bytes += choice.delta.audio.data.byteLength;
    for (const call of choice.delta.tool_calls ?? []) bytes += TEXT_ENCODER.encode(call.function.arguments).byteLength;
  }
  return bytes;
}
export function findSseEventEnd(value: string): number {
  const lf = value.indexOf('\n\n');
  return lf;
}

export function sseData(event: string): string {
  return event.split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart())
    .join('\n')
    .trim();
}

function parseStreamJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream returned malformed stream data.', 502, false);
  }
}
