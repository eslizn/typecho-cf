import {
  AI_REQUEST_LIMITS,
  buildProviderEndpoint,
  selectAiModel,
  type AiRequestLimits,
  type AiModelCandidate,
} from './provider';
import { AiCapabilityError, AI_ERROR_CODES } from './errors';
import { aiTimeoutError, isRecord, readBoundedBytes, readWithDeadline } from './io';
import { binaryBase64, binaryDataUrl, isStringOrBinary } from './chat-binary';
import {
  createChatStream,
  normalizeAudio,
  normalizeToolCalls,
  isFiniteNumber,
  normalizeUsage,
  numberOr,
} from './chat-stream';
import { createAiProgressReporter } from './telemetry';
import type {
  AiChatGenerationService,
  AiChatMessage,
  AiChatRequest,
  AiChatResponse,
  AiChatResult,
  AiChatStreamChunk,
  AiConfig,
  AiContentPart,
  AiGenerationOptions,
  AiFunctionCall,
  AiModelConfig,
  AiNormalizedMessage,
  AiToolCall,
  AiRuntimeContext,
  AiTool,
} from './types';

const MAX_UPSTREAM_RETRIES = 3;
const DEFAULT_RETRY_BACKOFF_MS = [100, 200, 400] as const;
const MAX_RETRY_BACKOFF_MS = 1_000;

/**
 * Context budgeting is intentionally conservative: UTF-8 bytes / 3 over-
 * estimates English, and fixed media estimates leave room for model-specific
 * image/audio tokenization. Limits only ever clamp a caller's max_tokens.
 */
const CONTEXT_SAFETY_MARGIN_TOKENS = 512;
const MESSAGE_OVERHEAD_TOKENS = 4;
const LOW_DETAIL_IMAGE_TOKENS = 85;
const IMAGE_INPUT_TOKENS = 1_024;
const AUDIO_INPUT_TOKENS = 1_024;
const TOKEN_ESTIMATOR_ENCODER = new TextEncoder();

const TEXT_DECODER = new TextDecoder();

export interface AiChatServiceOptions {
  fetcher?: typeof fetch;
  limits?: AiRequestLimits;
  /** Internal test seam; production uses the bounded defaults above. */
  retryBackoffMs?: readonly number[];
}

export function createAiChatService(
  runtime: AiRuntimeContext,
  config: AiConfig,
  options: AiChatServiceOptions = {},
): AiChatGenerationService {
  const fetcher = options.fetcher ?? fetch;
  const limits = options.limits ?? AI_REQUEST_LIMITS;
  const initialTimeoutMs = options.limits?.initialTimeoutMs ?? (
    options.limits
      ? limits.timeoutMs
      : (config.streamInitialTimeoutSeconds ?? (AI_REQUEST_LIMITS.initialTimeoutMs / 1_000)) * 1_000
  );
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;

  return {
    async generate(request: AiChatRequest, options?: AiGenerationOptions): Promise<AiChatResult> {
      const reporter = createAiProgressReporter(request, options?.onProgress);
      reporter.reportPhase('queued');
      try {
        validateChatRequest(request, limits);
        reporter.reportPhase('requesting');
        let estimatedInput: number | undefined;
        const hasOutputLimit = request.max_tokens !== undefined || request.max_completion_tokens !== undefined;
        const outputLimit = (model: AiModelConfig) => {
          if (model.contextWindow !== undefined) estimatedInput ??= estimateRequestTokens(request);
          return modelOutputTokenLimit(model, estimatedInput);
        };
        const selection = selectAiModel(config, request, hasOutputLimit
          ? model => (outputLimit(model) ?? Infinity) >= 1
          : undefined);
        if (selection.reason === 'context-exceeded') {
          throw new AiCapabilityError(
            AI_ERROR_CODES.invalidRequest,
            'The prompt exceeds the available model context windows.',
            400,
            false,
          );
        }
        if (!selection.candidate) {
          throw new AiCapabilityError(
            selection.reason === 'model-not-found'
              ? AI_ERROR_CODES.modelNotFound
              : selection.reason === 'unsupported-modality'
                ? AI_ERROR_CODES.unsupportedModality
                : AI_ERROR_CODES.noAvailableModel,
            selection.reason === 'model-not-found'
              ? 'The requested model is not available.'
              : selection.reason === 'unsupported-modality'
                ? 'The selected model does not support the requested modality.'
                : 'No enabled AI model is available.',
          );
        }

        const candidate = selection.candidate;
        const boundedRequest = hasOutputLimit ? clampOutputTokenLimits(request, outputLimit(candidate.model)) : request;
        const preparationDeadline = Date.now() + limits.timeoutMs;
        const upstreamMessages = await convertMessages(boundedRequest.messages, limits.maxMediaBytes, runtime.signal, preparationDeadline);
        const upstreamRequest = withDefaultStreamUsage(boundedRequest);
        const encodedBody = encodeRequestBody(upstreamRequest, candidate, upstreamMessages, limits.requestBodyBytes);

        if (boundedRequest.stream === true) {
          return createRetryingChatStream(
            async (retryCount, attemptSignal) => {
              if (retryCount > 0) reporter.reportPhase('requesting');
              const attemptStartedAt = Date.now();
              const responseDeadline = attemptStartedAt + initialTimeoutMs;
              const streamDeadline = attemptStartedAt + limits.timeoutMs;
              const response = await openUpstreamResponse(
                candidate,
                upstreamRequest,
                upstreamMessages,
                encodedBody,
                true,
                attemptSignal,
                fetcher,
                responseDeadline,
                limits.requestBodyBytes,
              );
              if (!response.body) {
                throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream returned an empty stream.');
              }
              let deliveredInAttempt = false;
              return createChatStream(
                response.body,
                candidate,
                limits.responseBodyBytes,
                limits.maxMediaBytes,
                attemptSignal,
                streamDeadline,
                {
                  onChunk: chunk => {
                    deliveredInAttempt = true;
                    reporter.reportChunk(chunk);
                  },
                  onComplete: reporter.complete,
                  onError: () => {
                    if (deliveredInAttempt) reporter.fail();
                  },
                },
              );
            },
            runtime.signal,
            initialTimeoutMs,
            retryBackoffMs,
            () => reporter.fail(),
          );
        }

        let retryCount = 0;
        while (true) {
          try {
            if (retryCount > 0) reporter.reportPhase('requesting');
            const deadline = Date.now() + limits.timeoutMs;
            const response = await openUpstreamResponse(
              candidate,
              upstreamRequest,
              upstreamMessages,
              encodedBody,
              false,
              runtime.signal,
              fetcher,
              deadline,
              limits.requestBodyBytes,
            );
            const upstream = await readJsonBounded(response, limits.responseBodyBytes, runtime.signal, deadline);
            const normalized = normalizeChatResponse(upstream, candidate, limits.maxMediaBytes);
            reporter.complete(normalized.usage);
            return normalized;
          } catch (error) {
            if (!canRetry(error, runtime.signal, retryCount)) throw error;
            const delayMs = retryDelayMs(retryBackoffMs, retryCount);
            retryCount += 1;
            await waitBeforeRetry(delayMs, runtime.signal);
            if (runtime.signal.aborted) throw error;
          }
        }
      } catch (error) {
        reporter.fail();
        throw error;
      }
    },
  };
}

async function openUpstreamResponse(
  candidate: AiModelCandidate,
  request: AiChatRequest,
  messages: AiChatMessage[],
  body: string,
  stream: boolean,
  signal: AbortSignal,
  fetcher: typeof fetch,
  deadline: number,
  maxRequestBodyBytes: number,
): Promise<Response> {
  let response = await fetchUpstream(candidate, body, stream, signal, fetcher, deadline);
  if (
    !response.ok
    && stream
    && request.stream_options?.include_usage === true
    && await providerRejectedStreamUsage(response, signal, deadline)
  ) {
    const fallbackRequest = withoutStreamUsage(request);
    const fallbackBody = encodeRequestBody(fallbackRequest, candidate, messages, maxRequestBodyBytes);
    response = await fetchUpstream(candidate, fallbackBody, true, signal, fetcher, deadline);
  }
  if (!response.ok) throw await upstreamError(response);
  return response;
}

function canRetry(error: unknown, signal: AbortSignal, retryCount: number): boolean {
  return retryCount < MAX_UPSTREAM_RETRIES
    && !signal.aborted
    && error instanceof AiCapabilityError
    && error.retryable;
}

function retryDelayMs(delays: readonly number[], retryCount: number): number {
  if (delays.length === 0) return 0;
  const configured = delays[Math.min(retryCount, delays.length - 1)];
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured <= 0) return 0;
  return Math.min(configured, MAX_RETRY_BACKOFF_MS);
}

async function waitBeforeRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal.aborted) return;
  await new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function createRetryingChatStream(
  open: (retryCount: number, signal: AbortSignal) => Promise<ReadableStream<AiChatStreamChunk>>,
  signal: AbortSignal,
  firstChunkTimeoutMs: number,
  retryBackoffMs: readonly number[],
  onFinalError: () => void,
): ReadableStream<AiChatStreamChunk> {
  let cancelled = false;
  let settled = false;
  let activeReader: ReadableStreamDefaultReader<AiChatStreamChunk> | undefined;
  const streamAbort = new AbortController();

  return new ReadableStream<AiChatStreamChunk>({
    async start(controller) {
      const abortController = (): void => {
        if (!streamAbort.signal.aborted) streamAbort.abort(signal.reason);
        if (cancelled || settled) return;
        settled = true;
        onFinalError();
        void activeReader?.cancel().catch(() => {});
        try {
          controller.error(
            signal.reason instanceof Error
              ? signal.reason
              : new AiCapabilityError(AI_ERROR_CODES.upstreamTimeout, 'The upstream request was aborted.'),
          );
        } catch { /* the consumer may have cancelled */ }
      };
      if (signal.aborted) {
        abortController();
        return;
      }
      signal.addEventListener('abort', abortController, { once: true });
      let deliveredChunk = false;
      try {
        for (let retryCount = 0; ; retryCount += 1) {
          if (cancelled) return;
          if (signal.aborted) {
            abortController();
            return;
          }
          let reader: ReadableStreamDefaultReader<AiChatStreamChunk> | undefined;
          try {
            const stream = await open(retryCount, streamAbort.signal);
            if (cancelled || signal.aborted || streamAbort.signal.aborted) {
              await stream.cancel().catch(() => {});
              if (signal.aborted) abortController();
              return;
            }
            reader = stream.getReader();
            activeReader = reader;
            let firstRead = true;
            while (true) {
              const next = firstRead
                ? await readWithDeadline(reader, Date.now() + firstChunkTimeoutMs, streamAbort.signal, aiTimeoutError())
                : await reader.read();
              firstRead = false;
              if (next.done) {
                if (cancelled) return;
                if (signal.aborted) {
                  abortController();
                  return;
                }
                if (!settled) {
                  settled = true;
                  controller.close();
                }
                return;
              }
              deliveredChunk = true;
              if (!settled && !cancelled) controller.enqueue(next.value);
            }
          } catch (error) {
            if (cancelled) return;
            if (signal.aborted) {
              abortController();
              return;
            }
            if (!deliveredChunk && canRetry(error, streamAbort.signal, retryCount)) {
              await waitBeforeRetry(retryDelayMs(retryBackoffMs, retryCount), streamAbort.signal);
              if (cancelled) return;
              if (signal.aborted) {
                abortController();
                return;
              }
              continue;
            }
            if (!settled) {
              settled = true;
              onFinalError();
              try { controller.error(error); } catch { /* the consumer may have cancelled */ }
            }
            return;
          } finally {
            if (activeReader === reader) activeReader = undefined;
            try { reader?.releaseLock(); } catch { /* already released */ }
          }
        }
      } finally {
        signal.removeEventListener('abort', abortController);
      }
    },
    cancel() {
      cancelled = true;
      settled = true;
      if (!streamAbort.signal.aborted) streamAbort.abort();
      void activeReader?.cancel().catch(() => {});
    },
  });
}

function estimateTextTokens(text: string): number {
  return text ? Math.ceil(TOKEN_ESTIMATOR_ENCODER.encode(text).byteLength / 3) : 0;
}

function estimateContentTokens(content: AiChatMessage['content']): number {
  if (typeof content === 'string') return estimateTextTokens(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (part.type === 'text') {
      total += estimateTextTokens(part.text);
    } else if (part.type === 'image_url') {
      total += part.image_url.detail === 'low' ? LOW_DETAIL_IMAGE_TOKENS : IMAGE_INPUT_TOKENS;
    } else if (part.type === 'input_audio') {
      total += AUDIO_INPUT_TOKENS;
    }
  }
  return total;
}

function estimateMessageTokens(message: AiChatMessage): number {
  let total = MESSAGE_OVERHEAD_TOKENS + estimateContentTokens(message.content);
  if (message.name) total += estimateTextTokens(message.name);
  if (message.tool_call_id) total += estimateTextTokens(message.tool_call_id);
  for (const call of message.tool_calls ?? []) {
    total += MESSAGE_OVERHEAD_TOKENS
      + estimateTextTokens(call.function.name)
      + estimateTextTokens(call.function.arguments);
  }
  if (message.function_call) {
    total += MESSAGE_OVERHEAD_TOKENS
      + estimateTextTokens(message.function_call.name)
      + estimateTextTokens(message.function_call.arguments);
  }
  return total;
}

function estimateRequestTokens(request: AiChatRequest): number {
  let total = request.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  if (request.tools !== undefined) total += estimateTextTokens(JSON.stringify(request.tools));
  if (request.functions !== undefined) total += estimateTextTokens(JSON.stringify(request.functions));
  return total;
}

/** Remaining output budget allowed by the selected model, if it is known. */
function modelOutputTokenLimit(model: AiModelConfig, estimatedInput: number | undefined): number | undefined {
  const limits: number[] = [];
  if (model.maxOutputTokens !== undefined) limits.push(model.maxOutputTokens);
  if (model.contextWindow !== undefined && estimatedInput !== undefined) {
    const margin = Math.max(CONTEXT_SAFETY_MARGIN_TOKENS, Math.ceil(estimatedInput / 10));
    limits.push(model.contextWindow - estimatedInput - margin);
  }
  return limits.length > 0 ? Math.min(...limits) : undefined;
}

function clampOutputTokenLimits(request: AiChatRequest, limit: number | undefined): AiChatRequest {
  if (limit === undefined) return request;
  return {
    ...request,
    ...(request.max_tokens === undefined ? {} : { max_tokens: Math.min(request.max_tokens, limit) }),
    ...(request.max_completion_tokens === undefined ? {} : {
      max_completion_tokens: Math.min(request.max_completion_tokens, limit),
    }),
  };
}

export function validateChatRequest(request: AiChatRequest, limits: AiRequestLimits = AI_REQUEST_LIMITS): void {
  if (!request || !Array.isArray(request.messages) || request.messages.length === 0) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'messages must be a non-empty array.');
  }
  if (request.messages.length > limits.maxMessages) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Too many messages.');
  }
  if (request.model !== undefined && (typeof request.model !== 'string' || !request.model.trim())) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'model must be a non-empty string when provided.');
  }
  for (const message of request.messages) validateMessage(message, limits.maxTextBytes);
  if (request.tools !== undefined && (!Array.isArray(request.tools) || request.tools.length > limits.maxTools)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Too many tools.');
  }
  if (request.tools !== undefined) {
    const schemaBytes = jsonByteLength(request.tools);
    if (schemaBytes > limits.maxToolSchemaBytes) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Tool definitions are too large.');
    }
    if (request.tools.some(tool => (
      !isRecord(tool)
      || tool.type !== 'function'
      || !isRecord(tool.function)
      || typeof tool.function.name !== 'string'
      || !tool.function.name.trim()
    ))) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Invalid tool definition.');
    }
  }
  if (request.functions !== undefined) {
    if (!Array.isArray(request.functions) || request.functions.length > limits.maxTools) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Too many functions.');
    }
    const schemaBytes = jsonByteLength(request.functions);
    if (schemaBytes > limits.maxToolSchemaBytes) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Function definitions are too large.');
    }
    if (request.functions.some(fn => (
      !isRecord(fn) || typeof fn.name !== 'string' || !fn.name.trim()
    ))) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Invalid function definition.');
    }
  }
  if (request.temperature !== undefined && (!isFiniteNumber(request.temperature) || request.temperature < 0 || request.temperature > 2)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'temperature must be between 0 and 2.');
  }
  if (request.top_p !== undefined && (!isFiniteNumber(request.top_p) || request.top_p < 0 || request.top_p > 1)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'top_p must be between 0 and 1.');
  }
  for (const key of ['max_tokens', 'max_completion_tokens'] as const) {
    if (request[key] !== undefined && (!Number.isSafeInteger(request[key]) || request[key] < 1)) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, `${key} must be a positive integer.`);
    }
  }
  if (request.modalities !== undefined && (!Array.isArray(request.modalities) || request.modalities.some(value => value !== 'text' && value !== 'audio'))) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Unsupported output modality.');
  }
  if (request.stream !== undefined && typeof request.stream !== 'boolean') {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'stream must be boolean.');
  }
  if (request.parallel_tool_calls !== undefined && typeof request.parallel_tool_calls !== 'boolean') {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'parallel_tool_calls must be boolean.');
  }
  if (request.logprobs !== undefined && typeof request.logprobs !== 'boolean') {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'logprobs must be boolean.');
  }
  if (request.store !== undefined && typeof request.store !== 'boolean') {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'store must be boolean.');
  }
  if (request.tool_choice !== undefined && !isValidToolChoice(request.tool_choice)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Invalid tool_choice.');
  }
  if (request.function_call !== undefined && !isValidFunctionCallChoice(request.function_call)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Invalid function_call.');
  }
  if (request.audio !== undefined && (
    !isRecord(request.audio)
    || typeof request.audio.voice !== 'string'
    || typeof request.audio.format !== 'string'
    || request.audio.voice.length > 128
    || request.audio.format.length > 32
  )) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'audio must contain a bounded voice and format.');
  }
  if (request.n !== undefined && (!Number.isSafeInteger(request.n) || request.n < 1 || request.n > 16)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'n must be an integer between 1 and 16.');
  }
  for (const key of ['presence_penalty', 'frequency_penalty'] as const) {
    const val = request[key];
    if (val !== undefined && (!isFiniteNumber(val) || val < -2 || val > 2)) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, `${key} must be between -2 and 2.`);
    }
  }
  if (request.top_logprobs !== undefined && (!Number.isSafeInteger(request.top_logprobs) || request.top_logprobs < 0 || request.top_logprobs > 20)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'top_logprobs must be between 0 and 20.');
  }
  if (request.stop !== undefined && request.stop !== null && !isStringOrStringArray(request.stop)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'stop must be a string or string array.');
  }
  if (request.user !== undefined && (typeof request.user !== 'string' || request.user.length > 1024)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'user is too long.');
  }
  if (request.response_format !== undefined && !isRecord(request.response_format)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'response_format must be an object.');
  }
  if (request.stream_options !== undefined && !isRecord(request.stream_options)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'stream_options must be an object.');
  }
  if (request.logit_bias !== undefined) {
    if (!isRecord(request.logit_bias) || Object.keys(request.logit_bias).length > 4096
      || Object.values(request.logit_bias).some(value => !isFiniteNumber(value))) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'logit_bias must contain finite numeric values.');
    }
  }
  if (request.seed !== undefined && !Number.isSafeInteger(request.seed)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'seed must be a safe integer.');
  }
  for (const key of ['reasoning_effort', 'service_tier'] as const) {
    if (request[key] !== undefined && (typeof request[key] !== 'string' || request[key].length > 128)) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, `${key} must be a bounded string.`);
    }
  }
  if (request.metadata !== undefined && (
    !isRecord(request.metadata)
    || Object.keys(request.metadata).length > 64
    || Object.entries(request.metadata).some(([key, value]) => key.length > 128 || typeof value !== 'string' || value.length > 1024)
  )) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'metadata must contain bounded string values.');
  }
  if (request.tools !== undefined && request.tools.some(tool => !isValidTool(tool, limits.maxTextBytes))) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Invalid tool definition.');
  }
  if (request.functions !== undefined && request.functions.some(fn => !isValidFunction(fn, limits.maxTextBytes))) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Invalid function definition.');
  }
}

async function convertMessages(
  messages: AiChatMessage[],
  maxMediaBytes: number,
  signal: AbortSignal,
  deadline: number,
): Promise<AiChatMessage[]> {
  const converted: AiChatMessage[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      converted.push({ ...message });
      continue;
    }
    const content: AiContentPart[] = [];
    for (const part of message.content) {
      if (part.type === 'text') {
        content.push({ type: 'text', text: part.text });
      } else if (part.type === 'image_url') {
        const value = typeof part.image_url.url === 'string'
          ? part.image_url.url
          : await binaryDataUrl(part.image_url.url, part.image_url.mimeType || 'image/jpeg', maxMediaBytes, signal, deadline);
        content.push({ type: 'image_url', image_url: { url: value, detail: part.image_url.detail } });
      } else if (part.type === 'input_audio') {
        const value = typeof part.input_audio.data === 'string'
          ? part.input_audio.data
          : await binaryBase64(part.input_audio.data, maxMediaBytes, signal, deadline);
        content.push({ type: 'input_audio', input_audio: { data: value, format: part.input_audio.format } });
      } else {
        throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Unsupported content part.');
      }
    }
    converted.push({ ...message, content });
  }
  return converted;
}

function buildUpstreamBody(
  request: AiChatRequest,
  candidate: AiModelCandidate,
  messages: AiChatMessage[],
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: candidate.model.model,
    messages,
    stream: request.stream === true,
  };
  for (const key of [
    'temperature', 'top_p', 'max_tokens', 'max_completion_tokens',
    'modalities', 'audio', 'user',
    'n', 'stop', 'presence_penalty', 'frequency_penalty', 'logit_bias',
    'logprobs', 'top_logprobs', 'response_format', 'stream_options', 'seed',
    'reasoning_effort', 'metadata', 'prediction', 'store', 'service_tier',
  ] as const) {
    if (request[key] !== undefined) body[key] = request[key];
  }
  if (request.tools !== undefined || request.functions === undefined) {
    if (request.tools !== undefined) body.tools = request.tools;
    if (request.tool_choice !== undefined) body.tool_choice = request.tool_choice;
    if (request.parallel_tool_calls !== undefined) body.parallel_tool_calls = request.parallel_tool_calls;
    if (request.tools === undefined && request.functions === undefined && request.function_call !== undefined) {
      body.function_call = request.function_call;
    }
  } else {
    body.functions = request.functions;
    if (request.function_call !== undefined) body.function_call = request.function_call;
  }
  return body;
}

function withDefaultStreamUsage(request: AiChatRequest): AiChatRequest {
  if (request.stream !== true || request.stream_options?.include_usage !== undefined) return request;
  return {
    ...request,
    stream_options: { ...(request.stream_options ?? {}), include_usage: true },
  };
}

function withoutStreamUsage(request: AiChatRequest): AiChatRequest {
  if (!request.stream_options) return request;
  const streamOptions = { ...request.stream_options };
  delete streamOptions.include_usage;
  return {
    ...request,
    stream_options: Object.keys(streamOptions).length > 0 ? streamOptions : undefined,
  };
}

function encodeRequestBody(
  request: AiChatRequest,
  candidate: AiModelCandidate,
  messages: AiChatMessage[],
  maxBytes: number,
): string {
  const encoded = JSON.stringify(buildUpstreamBody(request, candidate, messages));
  if (TOKEN_ESTIMATOR_ENCODER.encode(encoded).byteLength > maxBytes) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'The AI request body is too large.');
  }
  return encoded;
}

async function providerRejectedStreamUsage(
  response: Response,
  signal: AbortSignal,
  deadline: number,
): Promise<boolean> {
  if (response.status !== 400 && response.status !== 422) return false;
  try {
    const bytes = await readBoundedBytes(response.body, {
      maxBytes: 8192,
      signal,
      deadline,
      declaredLength: response.headers.get('content-length'),
      tooLarge: () => new AiCapabilityError(AI_ERROR_CODES.upstreamClientError, 'The upstream error is too large.'),
    });
    if (!bytes) return false;
    return /include_usage|stream_options/i.test(TEXT_DECODER.decode(bytes));
  } catch {
    return false;
  }
}

async function fetchUpstream(
  candidate: AiModelCandidate,
  body: string,
  stream: boolean,
  signal: AbortSignal,
  fetcher: typeof fetch,
  deadline: number,
): Promise<Response> {
  if (signal.aborted) {
    throw new AiCapabilityError(AI_ERROR_CODES.upstreamTimeout, 'The upstream request timed out.');
  }
  const controller = new AbortController();
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new AiCapabilityError(AI_ERROR_CODES.upstreamTimeout, 'The upstream request timed out.');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort: ((reason?: unknown) => void) | undefined;
  const timeoutError = () => new AiCapabilityError(AI_ERROR_CODES.upstreamTimeout, 'The upstream request timed out.');
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutError());
    }, remaining);
  });
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(timeoutError());
  });
  const abort = () => {
    controller.abort();
    rejectAbort?.();
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const headers = new Headers({
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json',
    });
    if (candidate.provider.apiKey) headers.set('Authorization', `Bearer ${candidate.provider.apiKey}`);
    return await Promise.race([
      fetcher(buildProviderEndpoint(candidate.provider.baseUrl, '/chat/completions'), {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: controller.signal,
      }),
      timeout,
      aborted,
    ]);
  } catch (error) {
    if (error instanceof AiCapabilityError) throw error;
    if (controller.signal.aborted || signal.aborted) {
      throw new AiCapabilityError(AI_ERROR_CODES.upstreamTimeout, 'The upstream request timed out.');
    }
    throw new AiCapabilityError(
      AI_ERROR_CODES.upstreamServerError,
      error instanceof Error ? `The upstream request failed: ${error.message}` : 'The upstream request failed.',
      502,
      true,
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

async function upstreamError(response: Response): Promise<AiCapabilityError> {
  const status = response.status;
  await response.body?.cancel().catch(() => {});
  const code = status >= 500 || status === 429
    ? AI_ERROR_CODES.upstreamServerError
    : AI_ERROR_CODES.upstreamClientError;
  return new AiCapabilityError(code, `The upstream returned HTTP ${status}.`, 502, code === AI_ERROR_CODES.upstreamServerError);
}

function normalizeChatResponse(body: unknown, candidate: AiModelCandidate, maxMediaBytes: number): AiChatResponse {
  if (!isRecord(body) || !Array.isArray(body.choices)) {
    throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream returned an invalid chat response.', 502, false);
  }
  const choices = body.choices.map((choice, index) => {
    if (!isRecord(choice)) throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream returned an invalid choice.', 502, false);
    const message = isRecord(choice.message) ? choice.message : {};
    return {
      index: numberOr(index, choice.index),
      message: normalizeAssistantMessage(message, maxMediaBytes),
      finish_reason: typeof choice.finish_reason === 'string' || choice.finish_reason === null ? choice.finish_reason : null,
    };
  });
  return {
    id: typeof body.id === 'string' ? body.id : crypto.randomUUID(),
    object: 'chat.completion',
    created: numberOr(Math.floor(Date.now() / 1000), body.created),
    model: candidate.logicalModel,
    choices,
    usage: normalizeUsage(body.usage),
  };
}

function normalizeAssistantMessage(message: Record<string, unknown>, maxMediaBytes: number): AiNormalizedMessage {
  const toolCalls = normalizeToolCalls(message.tool_calls);
  let legacyFunctionCall: AiFunctionCall | undefined;
  if (toolCalls.length === 0 && isRecord(message.function_call)) {
    const call = message.function_call;
    if (typeof call.name === 'string') {
      legacyFunctionCall = {
        name: call.name,
        arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
      };
      toolCalls.push({
        id: 'call_legacy_0',
        type: 'function',
        function: legacyFunctionCall,
      });
    }
  }
  const normalized: AiNormalizedMessage = {
    role: 'assistant',
    content: typeof message.content === 'string' || message.content === null ? message.content : null,
  };
  if (toolCalls.length > 0) normalized.tool_calls = toolCalls;
  if (legacyFunctionCall) normalized.function_call = legacyFunctionCall;
  if (isRecord(message.audio) && typeof message.audio.data === 'string') {
    normalized.audio = normalizeAudio(message.audio, maxMediaBytes);
  }
  return normalized;
}

function validateMessage(message: AiChatMessage, maxTextBytes: number): void {
  if (!isRecord(message) || !['developer', 'system', 'user', 'assistant', 'tool'].includes(String(message.role))) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Unsupported message role.');
  }
  if (message.name !== undefined && (typeof message.name !== 'string' || message.name.length > 256)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Message name is invalid.');
  }
  if (message.tool_call_id !== undefined && (typeof message.tool_call_id !== 'string' || message.tool_call_id.length > 256)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'tool_call_id is invalid.');
  }
  if (message.tool_calls !== undefined && (
    !Array.isArray(message.tool_calls)
    || message.tool_calls.length > 64
    || message.tool_calls.some(call => !isValidToolCall(call, maxTextBytes))
  )) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Invalid tool call.');
  }
  if (message.function_call !== undefined && !isValidFunctionCall(message.function_call, maxTextBytes)) {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Invalid function call.');
  }
  if (typeof message.content === 'string') {
    if (TOKEN_ESTIMATOR_ENCODER.encode(message.content).byteLength > maxTextBytes) {
      throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Message content is too large.');
    }
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!isRecord(part) || !['text', 'image_url', 'input_audio'].includes(String(part.type))) {
        throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Unsupported content part.');
      }
      if (part.type === 'text') {
        if (typeof part.text !== 'string' || TOKEN_ESTIMATOR_ENCODER.encode(part.text).byteLength > maxTextBytes) {
          throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Message text part is invalid or too large.');
        }
      } else if (part.type === 'image_url') {
        if (!isRecord(part.image_url)) {
          throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'image_url must be an object.');
        }
        if (!isStringOrBinary(part.image_url.url) || (typeof part.image_url.url === 'string' && part.image_url.url.length > maxTextBytes)) {
          throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'image_url.url is invalid or too large.');
        }
        if (part.image_url.detail !== undefined && !['auto', 'low', 'high'].includes(String(part.image_url.detail))) {
          throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Unsupported image detail.');
        }
        if (part.image_url.mimeType !== undefined && (typeof part.image_url.mimeType !== 'string' || part.image_url.mimeType.length > 128)) {
          throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'image MIME type is invalid.');
        }
      } else if (part.type === 'input_audio') {
        if (!isRecord(part.input_audio)
          || !isStringOrBinary(part.input_audio.data)
          || typeof part.input_audio.format !== 'string'
          || !part.input_audio.format
          || part.input_audio.format.length > 32
        ) {
          throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'input_audio is invalid.');
        }
        if (typeof part.input_audio.data === 'string' && part.input_audio.data.length > maxTextBytes) {
          throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'input_audio data is too large.');
        }
      }
    }
  }
}

function isValidTool(value: unknown, maxTextBytes: number): value is AiTool {
  if (!isRecord(value) || value.type !== 'function' || !isRecord(value.function)) return false;
  const fn = value.function;
  if (typeof fn.name !== 'string' || !fn.name.trim() || fn.name.length > 256) return false;
  if (fn.description !== undefined && (typeof fn.description !== 'string' || fn.description.length > maxTextBytes)) return false;
  if (fn.strict !== undefined && typeof fn.strict !== 'boolean') return false;
  return fn.parameters === undefined || isRecord(fn.parameters);
}

function isValidFunction(value: unknown, maxTextBytes: number): value is NonNullable<AiChatRequest['functions']>[number] {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 256) return false;
  if (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > maxTextBytes)) return false;
  return value.parameters === undefined || isRecord(value.parameters);
}

function isValidToolCall(value: unknown, maxTextBytes: number): value is AiToolCall {
  if (!isRecord(value) || (value.id !== undefined && (typeof value.id !== 'string' || value.id.length > 256))) return false;
  if (value.type !== undefined && value.type !== 'function') return false;
  if (!isRecord(value.function) || typeof value.function.name !== 'string' || !value.function.name.trim()) return false;
  return typeof value.function.arguments === 'string'
    && TOKEN_ESTIMATOR_ENCODER.encode(value.function.arguments).byteLength <= maxTextBytes;
}

function isValidFunctionCall(value: unknown, maxTextBytes: number): value is AiFunctionCall {
  return isRecord(value)
    && typeof value.name === 'string'
    && !!value.name.trim()
    && value.name.length <= 256
    && typeof value.arguments === 'string'
    && TOKEN_ESTIMATOR_ENCODER.encode(value.arguments).byteLength <= maxTextBytes;
}

function isValidToolChoice(value: unknown): value is AiChatRequest['tool_choice'] {
  if (value === 'none' || value === 'auto' || value === 'required') return true;
  return isRecord(value)
    && value.type === 'function'
    && isRecord(value.function)
    && typeof value.function.name === 'string'
    && !!value.function.name.trim()
    && value.function.name.length <= 256;
}

function isValidFunctionCallChoice(value: unknown): value is AiChatRequest['function_call'] {
  if (value === 'none' || value === 'auto') return true;
  return isRecord(value)
    && typeof value.name === 'string'
    && !!value.name.trim()
    && value.name.length <= 256;
}

async function readJsonBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  deadline: number,
): Promise<unknown> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readBoundedBytes(response.body, {
      maxBytes,
      signal,
      deadline,
      declaredLength: response.headers.get('content-length'),
      tooLarge: () => new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream response is too large.', 502, false),
    });
  } catch (error) {
    if (error instanceof AiCapabilityError) throw error;
    throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream response could not be read.', 502, true, { cause: error });
  }
  if (!bytes) return null;
  try {
    return JSON.parse(TEXT_DECODER.decode(bytes));
  } catch {
    throw new AiCapabilityError(AI_ERROR_CODES.upstreamServerError, 'The upstream returned malformed JSON.', 502, false);
  }
}

function isStringOrStringArray(value: unknown): value is string | string[] {
  return typeof value === 'string' || (Array.isArray(value) && value.every(item => typeof item === 'string'));
}


function jsonByteLength(value: unknown): number {
  try {
    return TOKEN_ESTIMATOR_ENCODER.encode(JSON.stringify(value)).byteLength;
  } catch {
    throw new AiCapabilityError(AI_ERROR_CODES.invalidRequest, 'Request contains a non-serializable value.');
  }
}
