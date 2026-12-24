import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCapabilityRuntimeContext,
  registerCapability,
  resetCapabilityRegistry,
  setCapabilityActivation,
} from '@/lib/capability';
import init, {
  AI_CAPABILITIES,
  AI_CONFIG_FIELDS,
  AI_REQUEST_LIMITS,
  AI_MODEL_CATALOG_CAPABILITY,
  createAiChatService,
  handleAiHttpRequest,
  isAiHttpRoutePath,
  isValidHttpBasePath,
  normalizeAiConfig,
  normalizeBaseUrl,
  parseChatRequest,
  selectAiModel,
  validateAiConfig,
  validateRawModelLimits,
  type AiChatResponse,
  type AiChatResult,
  type AiConfig,
} from './index';
import type { I18n, PluginInitContext } from 'typecho/plugin-sdk';

const BASE_URL = 'https://provider.example.com/v1';

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    providers: [{
      name: 'example',
      baseUrl: BASE_URL,
      apiKey: 'upstream-secret',
      models: [{
        model: 'gpt-upstream',
        alias: 'chat',
        enabled: true,
        capabilities: [AI_CAPABILITIES.chatGenerate],
        modalities: ['text', 'image', 'audio_input', 'audio_output'],
      }],
    }],
    http: { enabled: false, basePath: '/ai', tokens: [] },
    ...overrides,
  };
}

function initContext(overrides: Partial<PluginInitContext> = {}): {
  context: PluginInitContext;
  hooks: Map<string, Function>;
  translations: Map<string, Record<string, string>>;
} {
  const hooks = new Map<string, Function>();
  const translations = new Map<string, Record<string, string>>();
  const context: PluginInitContext = {
    pluginId: 'typecho-plugin-ai',
    HookPoints: {} as any,
    addHook: (point, _pluginId, handler) => hooks.set(point, handler),
    registerCapability: () => {},
    registerRouteResolver: () => {},
    registerAdminPath: () => {},
    registerTranslations: (locale, messages) => { translations.set(locale, messages); },
    registerScheduledTask: () => {},
    registerAsyncTask: () => {},
    enqueueAsyncTask: async () => ({ jobId: 'job', taskKey: 'task', idempotencyKey: 'key' }),
    ...overrides,
  };
  return { context, hooks, translations };
}

function runtime(signal?: AbortSignal) {
  return createCapabilityRuntimeContext({
    request: new Request('https://example.com/', { signal }),
    db: {} as any,
    env: {},
    options: {},
    activatedPlugins: new Set(['typecho-plugin-ai']),
    activationGeneration: 1,
  });
}

function upstreamJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function readStream<T>(stream: ReadableStream<T>): Promise<T[]> {
  const reader = stream.getReader();
  const values: T[] = [];
  while (true) {
    const next = await reader.read();
    if (next.done) return values;
    values.push(next.value);
  }
}

describe('typecho-plugin-ai', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exposes the agreed configuration schema with nested provider models', () => {
    expect(AI_CONFIG_FIELDS.providers.type).toBe('repeatable');
    expect(AI_CONFIG_FIELDS.providers.itemFields?.models.type).toBe('repeatable');
    expect(AI_CONFIG_FIELDS.providers.itemFields?.models.itemFields?.capabilities.type).toBe('checkbox');
    expect(AI_CONFIG_FIELDS.http.type).toBe('object');
    // Availability is controlled per model; providers have no enable switch.
    expect(AI_CONFIG_FIELDS.providers.itemFields?.enabled).toBeUndefined();
    expect(AI_CONFIG_FIELDS.providers.statusField).toBeUndefined();
    expect(AI_CONFIG_FIELDS.providers.summaryFields).toEqual(['name', 'baseUrl']);
    expect(AI_CONFIG_FIELDS.providers.summaryFormat).toBe('parenthesized');
    expect(AI_CONFIG_FIELDS.providers.summaryAsTitle).toBe(true);
    expect(AI_CONFIG_FIELDS.providers.itemFields?.models.summaryFields).toEqual(['alias', 'model']);
    expect(AI_CONFIG_FIELDS.providers.itemFields?.models.summaryFormat).toBe('parenthesized');
    expect(AI_CONFIG_FIELDS.providers.itemFields?.models.summaryAsTitle).toBe(true);
    expect(AI_CONFIG_FIELDS.providers.itemFields?.models.itemFields?.enabled.type).toBe('select');
    expect(AI_CONFIG_FIELDS.providers.itemFields?.models.itemFields?.contextWindow.type).toBe('text');
    expect(AI_CONFIG_FIELDS.providers.itemFields?.models.itemFields?.maxOutputTokens.type).toBe('text');
  });

  it('uses a 15s first-response budget without shortening the stream budget', () => {
    expect(AI_REQUEST_LIMITS.initialTimeoutMs).toBe(15_000);
    expect(AI_REQUEST_LIMITS.timeoutMs).toBe(120_000);
  });
  it('publishes the chat model catalog capability for other plugins', () => {
    const { context } = initContext();
    const registrations: any[] = [];
    context.registerCapability = (registration: any) => { registrations.push(registration); };

    init(context);

    const catalog = registrations.find(entry => entry.capability === AI_MODEL_CATALOG_CAPABILITY);
    expect(catalog?.version).toBe(1);

    const service = catalog!.factory({
      getOwnPluginConfig: () => ({
        providers: [
          {
            name: '智谱',
            baseUrl: BASE_URL,
            apiKey: 'key',
            models: [
              { model: 'glm-4.7-flash', alias: 'chat', enabled: true, capabilities: ['ai.chat.generate'], modalities: ['text'] },
              { model: 'glm-4.7-air', enabled: true, capabilities: ['ai.chat.generate'], modalities: ['text'] },
              { model: 'disabled-model', alias: 'off', enabled: false, capabilities: ['ai.chat.generate'], modalities: ['text'] },
            ],
          },
          {
            name: 'broken',
            baseUrl: 'http://localhost/v1',
            apiKey: 'key',
            models: [{ model: 'local', alias: 'local', enabled: true, capabilities: ['ai.chat.generate'], modalities: ['text'] }],
          },
        ],
        http: { enabled: false, basePath: '/ai', tokens: [] },
      }),
    });

    // Enabled text chat models behind valid public HTTPS providers are published
    // under their alias when set, or their upstream model name when unaliased.
    expect(service.listOptions()).toEqual([
      { value: 'chat', label: 'chat' },
      { value: 'glm-4.7-air', label: 'glm-4.7-air' },
    ]);
  });

  it('reports the capability failure to authenticated callers only', async () => {
    const { context, hooks } = initContext();
    init(context);
    const routeHook = hooks.get('request:route')!;
    const options = {
      'plugin:typecho-plugin-ai': JSON.stringify(config({
        http: { enabled: true, basePath: '/ai', tokens: [{ id: 't1', token: 'access-secret-token-1234' }] },
      })),
    };

    // A registered capability whose factory throws resolves as factory-failed.
    resetCapabilityRegistry();
    registerCapability('typecho-plugin-ai', {
      capability: AI_CAPABILITIES.chatGenerate,
      version: 1,
      factory: () => { throw new Error('boom'); },
    });
    setCapabilityActivation(new Set(['typecho-plugin-ai']), 1);
    const runtime = createCapabilityRuntimeContext({
      request: new Request('https://example.com/ai/v1/models'),
      db: {} as never,
      env: {},
      options: {},
      activatedPlugins: new Set(['typecho-plugin-ai']),
      activationGeneration: 1,
    });

    const anonymous = await routeHook({ handled: false }, {
      request: new Request('https://example.com/ai/v1/models'),
      path: '/ai/v1/models',
      options,
      capabilityRuntime: runtime,
    });
    expect(anonymous.handled).toBe(true);
    expect(anonymous.response.status).toBe(401);
    expect((await anonymous.response.json()).error.code).toBe('invalid_api_key');

    const authorized = await routeHook({ handled: false }, {
      request: new Request('https://example.com/ai/v1/models', {
        headers: { authorization: 'Bearer access-secret-token-1234' },
      }),
      path: '/ai/v1/models',
      options,
      capabilityRuntime: runtime,
    });
    expect(authorized.response.status).toBe(503);
    expect((await authorized.response.json()).error.code).toBe('factory-failed');

    resetCapabilityRegistry();
  });

  it('disables the reserved capability options instead of labeling them', () => {
    const capabilities = AI_CONFIG_FIELDS.providers.itemFields?.models.itemFields?.capabilities;
    expect(capabilities?.optionDisabled).toEqual([
      'ai.image.generate',
      'ai.audio.speech.generate',
      'ai.audio.transcribe',
      'ai.embeddings.create',
    ]);
    for (const label of Object.values(capabilities?.options ?? {})) {
      expect(String(label).toLowerCase()).not.toContain('reserved');
    }
  });

  it('rejects non-public provider URLs and reserved HTTP paths', () => {
    expect(normalizeBaseUrl('http://provider.example.com/v1')).toBeNull();
    expect(normalizeBaseUrl('https://localhost/v1')).toBeNull();
    expect(normalizeBaseUrl('https://127.0.0.1/v1')).toBeNull();
    expect(normalizeBaseUrl('https://provider.example.com/v1?key=secret')).toBeNull();
    expect(isValidHttpBasePath('/ai')).toBe(true);
    expect(isValidHttpBasePath('/custom/ai')).toBe(true);
    expect(isValidHttpBasePath('/api/ai')).toBe(false);
    expect(isValidHttpBasePath('/sitemap.xml')).toBe(false);
    expect(isValidHttpBasePath('/custom/../ai')).toBe(false);
  });

  it('selects a logical alias and never accepts an upstream name after aliasing', () => {
    const alias = selectAiModel(config(), { model: 'chat', messages: [] });
    expect(alias.candidate?.logicalModel).toBe('chat');

    const upstreamName = selectAiModel(config(), { model: 'gpt-upstream', messages: [] });
    expect(upstreamName).toEqual({ reason: 'model-not-found' });

    const unaliasedConfig = config({
      providers: [{
        name: 'primary',
        baseUrl: BASE_URL,
        apiKey: 'secret-key',
        models: [{
          model: 'glm-4.7-air',
          enabled: true,
          capabilities: ['ai.chat.generate'],
          modalities: ['text'],
        }],
      }],
    });
    const unaliased = selectAiModel(unaliasedConfig, { model: 'glm-4.7-air', messages: [] });
    expect(unaliased.candidate?.logicalModel).toBe('glm-4.7-air');
  });

  it('validates enabled upstream models through /models and falls back to one model endpoint', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/models')) return new Response(null, { status: 404 });
      return upstreamJson({ id: 'gpt-upstream' });
    }) as unknown as typeof fetch;

    await validateAiConfig(config(), fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String((fetcher as any).mock.calls[0][0])).toBe(`${BASE_URL}/models`);
    expect(String((fetcher as any).mock.calls[1][0])).toBe(`${BASE_URL}/models/gpt-upstream`);
  });

  it('fails closed when a fallback model endpoint does not identify the requested model', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/models')) return new Response(null, { status: 404 });
      return upstreamJson({});
    }) as unknown as typeof fetch;

    await expect(validateAiConfig(config(), fetcher)).rejects.toThrow('did not confirm model gpt-upstream');
  });

  it('discovers optional model limits from /models metadata', async () => {
    const fetcher = vi.fn(async () => upstreamJson({
      data: [{
        id: 'gpt-upstream',
        context_length: 128_000,
        top_provider: { max_completion_tokens: 16_384 },
      }],
    })) as unknown as typeof fetch;

    const discoveries = await validateAiConfig(config(), fetcher);

    expect(discoveries).toEqual([{
      providerName: 'example',
      model: 'gpt-upstream',
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
    }]);
  });

  it('discovers model limits from the single-model fallback endpoint', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/models')) return new Response(null, { status: 404 });
      return upstreamJson({
        id: 'gpt-upstream',
        context_window: '32768',
        max_output_tokens: 8_192,
      });
    }) as unknown as typeof fetch;

    const discoveries = await validateAiConfig(config(), fetcher);

    expect(discoveries).toEqual([{
      providerName: 'example',
      model: 'gpt-upstream',
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
    }]);
  });

  it('bounds a provider response body by the total validation budget', async () => {
    let sent = false;
    const fetcher = vi.fn(async () => ({
      status: 200,
      ok: true,
      headers: new Headers(),
      body: {
        getReader() {
          return {
            read: () => {
              if (!sent) {
                sent = true;
                return Promise.resolve({ done: false, value: new TextEncoder().encode('{') });
              }
              return new Promise<never>(() => {});
            },
            cancel: async () => {},
            releaseLock: () => {},
          };
        },
      },
    } as unknown as Response)) as unknown as typeof fetch;
    await expect(validateAiConfig(config(), fetcher, {
      concurrency: 1,
      requestTimeoutMs: 20,
      totalBudgetMs: 50,
      responseBodyBytes: 1024,
    })).rejects.toThrow('timed out');
  });

  it('forwards one selected upstream request with tools and binary image input', async () => {
    let sentBody: Record<string, any> | undefined;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body));
      return upstreamJson({
        id: 'chat-1',
        model: 'gpt-upstream',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
          },
        }],
      });
    }) as unknown as typeof fetch;

    const service = createAiChatService(runtime(), config(), { fetcher });
    const result = await service.generate({
      model: 'chat',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Find this.' },
          { type: 'image_url', image_url: { url: new Uint8Array([1, 2]), detail: 'low', mimeType: 'image/png' } },
        ],
      }],
      tools: [{
        type: 'function',
        function: { name: 'lookup', description: 'Look up a value', parameters: { type: 'object' } },
      }],
      tool_choice: 'auto',
    });

    expect(sentBody?.model).toBe('gpt-upstream');
    expect(sentBody?.tools).toHaveLength(1);
    expect(sentBody?.messages[0].content[1].image_url.url).toBe('data:image/png;base64,AQI=');
    expect((result as AiChatResponse).model).toBe('chat');
    expect((result as AiChatResponse).choices[0].message.tool_calls?.[0].function.name).toBe('lookup');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('supports audio output, retries transient upstream errors, and keeps client errors single-attempt', async () => {
    const fetcher = vi.fn(async () => upstreamJson({
      id: 'audio-1',
      choices: [{
        message: {
          role: 'assistant',
          content: 'spoken',
          audio: { data: 'AQI=', format: 'wav', transcript: 'spoken' },
        },
        finish_reason: 'stop',
      }],
    })) as unknown as typeof fetch;
    const service = createAiChatService(runtime(), config(), { fetcher });
    const result = await service.generate({
      model: 'chat',
      messages: [{ role: 'user', content: 'Say it.' }],
      modalities: ['text', 'audio'],
      audio: { voice: 'alloy', format: 'wav' },
    });
    expect((result as AiChatResponse).choices[0].message.audio?.data).toEqual(new Uint8Array([1, 2]));

    const failingFetcher = vi.fn(async () => upstreamJson({}, 503)) as unknown as typeof fetch;
    const failingService = createAiChatService(runtime(), config(), {
      fetcher: failingFetcher,
      retryBackoffMs: [0, 0, 0],
    });
    await expect(failingService.generate({ model: 'chat', messages: [{ role: 'user', content: 'x' }] }))
      .rejects.toMatchObject({ code: 'upstream-server-error' });
    expect(failingFetcher).toHaveBeenCalledTimes(4);

    const clientErrorFetcher = vi.fn(async () => upstreamJson({ error: { message: 'bad request' } }, 400)) as unknown as typeof fetch;
    const clientErrorService = createAiChatService(runtime(), config(), {
      fetcher: clientErrorFetcher,
      retryBackoffMs: [0, 0, 0],
    });
    await expect(clientErrorService.generate({ model: 'chat', messages: [{ role: 'user', content: 'x' }] }))
      .rejects.toMatchObject({ code: 'upstream-client-error' });
    expect(clientErrorFetcher).toHaveBeenCalledTimes(1);
  });

  it('clamps max_tokens to the configured model output limit', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body));
      return upstreamJson({
        id: 'limited-1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });
    }) as unknown as typeof fetch;
    const limited = config();
    limited.providers[0].models[0].maxOutputTokens = 4_096;
    const service = createAiChatService(runtime(), limited, { fetcher });

    await service.generate({
      model: 'chat',
      messages: [{ role: 'user', content: 'x' }],
      max_tokens: 32_000,
      max_completion_tokens: 32_000,
    });

    expect(sentBody?.max_tokens).toBe(4_096);
    expect(sentBody?.max_completion_tokens).toBe(4_096);
  });

  it('clamps max_tokens to the remaining context window', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body));
      return upstreamJson({
        id: 'context-1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });
    }) as unknown as typeof fetch;
    const limited = config();
    limited.providers[0].models[0].contextWindow = 4_000;
    const service = createAiChatService(runtime(), limited, { fetcher });

    await service.generate({
      model: 'chat',
      messages: [{ role: 'user', content: 'x'.repeat(3_000) }],
      max_tokens: 32_000,
    });

    expect(sentBody?.max_tokens).toBeGreaterThan(0);
    expect(sentBody?.max_tokens).toBeLessThan(4_000);
  });

  it('selects a model with enough context among providers sharing an alias', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL) => upstreamJson({
      id: 'context-2',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }));
    const settings = config();
    const first = settings.providers[0];
    first.models[0].contextWindow = 2_000;
    settings.providers.push({
      ...first,
      name: 'large-model-provider',
      baseUrl: 'https://large-model.example.com/v1',
      models: [{ ...first.models[0], contextWindow: 16_000 }],
    });
    const service = createAiChatService(runtime(), settings, { fetcher });
    await service.generate({
      model: 'chat',
      messages: [{ role: 'user', content: 'x'.repeat(9_000) }],
      max_tokens: 1_000,
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('large-model.example.com');
  });

  it('rejects a prompt that cannot fit the configured context window', async () => {
    const fetcher = vi.fn() as unknown as typeof fetch;
    const limited = config();
    limited.providers[0].models[0].contextWindow = 100;
    const service = createAiChatService(runtime(), limited, { fetcher });

    await expect(service.generate({
      model: 'chat',
      messages: [{ role: 'user', content: 'x'.repeat(1_000) }],
      max_tokens: 1_024,
    })).rejects.toMatchObject({ code: 'invalid-request' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('leaves max_tokens unchanged when the model has no limits', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body));
      return upstreamJson({
        id: 'unlimited-1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });
    }) as unknown as typeof fetch;
    const service = createAiChatService(runtime(), config(), { fetcher });

    await service.generate({
      model: 'chat',
      messages: [{ role: 'user', content: 'x' }],
      max_tokens: 32_000,
    });

    expect(sentBody?.max_tokens).toBe(32_000);
  });

  it('aborts a hanging upstream fetch within the single request deadline', async () => {
    let aborted = false;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
      return await new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
    const service = createAiChatService(runtime(), config(), {
      fetcher,
      retryBackoffMs: [0, 0, 0],
      limits: {
        timeoutMs: 20,
        requestBodyBytes: 1024,
        responseBodyBytes: 1024,
        maxMessages: 10,
        maxTools: 4,
        maxToolSchemaBytes: 1024,
        maxTextBytes: 1024,
        maxMediaBytes: 1024,
      },
    });

    await expect(service.generate({ model: 'chat', messages: [{ role: 'user', content: 'x' }] }))
      .rejects.toMatchObject({ code: 'upstream-timeout' });
    expect(aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('retries a transient response read failure', async () => {
    let call = 0;
    const fetcher = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error('connection reset'));
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return upstreamJson({
        id: 'retry-1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });
    }) as unknown as typeof fetch;
    const service = createAiChatService(runtime(), config(), {
      fetcher,
      retryBackoffMs: [0, 0, 0],
      limits: {
        timeoutMs: 100,
        initialTimeoutMs: 20,
        requestBodyBytes: 1024,
        responseBodyBytes: 1024,
        maxMessages: 10,
        maxTools: 4,
        maxToolSchemaBytes: 1024,
        maxTextBytes: 1024,
        maxMediaBytes: 1024,
      },
    });

    const result = await service.generate({ model: 'chat', messages: [{ role: 'user', content: 'x' }] });

    expect((result as AiChatResponse).choices[0].message.content).toBe('ok');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('normalizes streaming tool-call fragments through the same capability', async () => {
    const encoder = new TextEncoder();
    const events = [
      { choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '{"q":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, finish_reason: 'tool_calls' }] },
    ].map(item => `data: ${JSON.stringify(item)}\n\n`).join('') + 'data: [DONE]\n\n';
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(events));
        controller.close();
      },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })) as unknown as typeof fetch;

    const service = createAiChatService(runtime(), config(), { fetcher });
    const result = await service.generate({ model: 'chat', messages: [{ role: 'user', content: 'x' }], stream: true });
    const chunks = await readStream(result as ReadableStream<any>);
    expect(chunks[1].choices[0].delta.tool_calls?.[0].function.name).toBe('lookup');
    expect(chunks[2].choices[0].delta.tool_calls?.[0].function.arguments).toBe('"x"}');
  });

  it('reports chat progress and forwards streaming usage requests', async () => {
    const encoder = new TextEncoder();
    const events = [
      { choices: [{ delta: { content: '正文' } }] },
      { choices: [], usage: { prompt_tokens: 12 } },
      { choices: [], usage: { completion_tokens: 3, total_tokens: 15 } },
    ].map(item => `data: ${JSON.stringify(item)}\n\n`).join('') + 'data: [DONE]\n\n';
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(events));
          controller.close();
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )) as unknown as typeof fetch;
    const progress = vi.fn();
    const service = createAiChatService(runtime(), config(), { fetcher });

    const result = await service.generate(
      { model: 'chat', messages: [{ role: 'user', content: 'x' }], stream: true, stream_options: { include_usage: true } },
      { onProgress: progress },
    );
    await readStream(result as ReadableStream<unknown>);

    expect(progress).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'completed',
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
    }));
    const sentBody = JSON.parse(String((fetcher as any).mock.calls[0][1].body));
    expect(sentBody.stream_options).toEqual({ include_usage: true });
  });

  it('retries a stream timeout before the first chunk', async () => {
    const encoder = new TextEncoder();
    let call = 0;
    const fetcher = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<never>(() => {});
          },
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
          controller.close();
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    const service = createAiChatService(runtime(), config(), {
      fetcher,
      retryBackoffMs: [0, 0, 0],
      limits: {
        timeoutMs: 100,
        initialTimeoutMs: 10,
        requestBodyBytes: 1024,
        responseBodyBytes: 1024,
        maxMessages: 10,
        maxTools: 4,
        maxToolSchemaBytes: 1024,
        maxTextBytes: 1024,
        maxMediaBytes: 1024,
      },
    });

    const progress = vi.fn();
    const result = await service.generate(
      { model: 'chat', messages: [{ role: 'user', content: 'x' }], stream: true },
      { onProgress: progress },
    );
    const chunks = await readStream(result as ReadableStream<any>);

    expect(chunks[0].choices[0].delta.content).toBe('ok');
    expect(fetcher).toHaveBeenCalledTimes(2);
    const completed = progress.mock.calls.filter(([event]) => event.phase === 'completed');
    expect(completed).toHaveLength(1);
    expect(completed[0][0]).toEqual(expect.objectContaining({ timeToFirstTokenMs: expect.any(Number) }));
  });

  it('does not retry a stream after delivering the first chunk', async () => {
    const encoder = new TextEncoder();
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
      },
      pull() {
        return new Promise<never>(() => {});
      },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })) as unknown as typeof fetch;
    const service = createAiChatService(runtime(), config(), {
      fetcher,
      retryBackoffMs: [0, 0, 0],
      limits: {
        timeoutMs: 20,
        initialTimeoutMs: 10,
        requestBodyBytes: 1024,
        responseBodyBytes: 1024,
        maxMessages: 10,
        maxTools: 4,
        maxToolSchemaBytes: 1024,
        maxTextBytes: 1024,
        maxMediaBytes: 1024,
      },
    });

    const result = await service.generate({ model: 'chat', messages: [{ role: 'user', content: 'x' }], stream: true });
    const reader = (result as ReadableStream<any>).getReader();
    const first = await reader.read();
    expect(first.value.choices[0].delta.content).toBe('partial');
    await expect(reader.read()).rejects.toMatchObject({ code: 'upstream-timeout' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not retry after the caller aborts the request', async () => {
    const abortController = new AbortController();
    const fetcher = vi.fn(async () => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const service = createAiChatService(runtime(abortController.signal), config(), {
      fetcher,
      retryBackoffMs: [0, 0, 0],
      limits: {
        timeoutMs: 100,
        initialTimeoutMs: 20,
        requestBodyBytes: 1024,
        responseBodyBytes: 1024,
        maxMessages: 10,
        maxTools: 4,
        maxToolSchemaBytes: 1024,
        maxTextBytes: 1024,
        maxMediaBytes: 1024,
      },
    });

    const pending = service.generate({ model: 'chat', messages: [{ role: 'user', content: 'x' }] });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    abortController.abort();
    await expect(pending).rejects.toMatchObject({ code: 'upstream-timeout' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('retries a stream once without include_usage when the provider rejects that option', async () => {
    const encoder = new TextEncoder();
    let call = 0;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      call += 1;
      if (call === 1) return upstreamJson({ error: { message: 'include_usage is not supported' } }, 400);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }) as unknown as typeof fetch;
    const service = createAiChatService(runtime(), config(), { fetcher });

    const result = await service.generate({ model: 'chat', messages: [{ role: 'user', content: 'x' }], stream: true });
    await readStream(result as ReadableStream<unknown>);

    expect(fetcher).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String((fetcher as any).mock.calls[0][1].body));
    const retryBody = JSON.parse(String((fetcher as any).mock.calls[1][1].body));
    expect(firstBody.stream_options).toEqual({ include_usage: true });
    expect(retryBody.stream_options).toBeUndefined();
  });

  it('converts deprecated HTTP functions to modern tools and requires Bearer auth', async () => {
    const parsed = parseChatRequest({
      messages: [{ role: 'user', content: 'x' }],
      functions: [{ name: 'lookup', parameters: { type: 'object' } }],
      function_call: { name: 'lookup' },
    });
    expect(parsed.functions).toBeUndefined();
    expect(parsed.tools?.[0].function.name).toBe('lookup');
    expect(parsed.tool_choice).toEqual({ type: 'function', function: { name: 'lookup' } });

    const service = {
      generate: vi.fn(async (): Promise<AiChatResult> => ({
        id: 'public-1', object: 'chat.completion', created: 1, model: 'chat',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      })),
    };
    const httpConfig = config({ http: { enabled: true, basePath: '/ai', tokens: [{ id: 't1', token: 'access-secret-token-1234' }] } });
    const unauthenticated = await handleAiHttpRequest({
      request: new Request('https://example.com/ai/v1/models'),
      path: '/ai/v1/models', config: httpConfig, service,
    });
    expect(unauthenticated?.status).toBe(401);

    const models = await handleAiHttpRequest({
      request: new Request('https://example.com/ai/v1/models', { headers: { authorization: 'Bearer access-secret-token-1234' } }),
      path: '/ai/v1/models', config: httpConfig, service,
    });
    expect(models?.status).toBe(200);
    expect((await models?.json() as any).data[0].id).toBe('chat');

    const completion = await handleAiHttpRequest({
      request: new Request('https://example.com/ai/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer access-secret-token-1234', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'x' }] }),
      }),
      path: '/ai/v1/chat/completions', config: httpConfig, service,
    });
    expect(completion?.status).toBe(200);
    expect(service.generate).toHaveBeenCalledOnce();
  });

  it('owns the configured base path and returns OpenAI-compatible errors', async () => {
    const httpConfig = config({ http: { enabled: true, basePath: '/ai', tokens: [{ id: 't1', token: 'access-secret-token-1234' }] } });
    const service = { generate: vi.fn() };
    expect(isAiHttpRoutePath(httpConfig, '/ai')).toBe(true);
    expect(isAiHttpRoutePath(httpConfig, '/ai/v1')).toBe(true);
    expect(isAiHttpRoutePath(httpConfig, '/aimer')).toBe(false);

    for (const path of ['/ai', '/ai/v1', '/ai/v1/models/']) {
      const response = await handleAiHttpRequest({
        request: new Request(`https://example.com${path}`, {
          headers: { authorization: 'Bearer access-secret-token-1234' },
        }),
        path,
        config: httpConfig,
      });
      expect(response?.status).toBe(404);
      expect(response?.headers.get('content-type')).toContain('application/json');
      expect(await response?.json()).toEqual({
        error: {
          message: 'The requested endpoint was not found.',
          type: 'invalid_request_error',
          param: null,
          code: 'endpoint_not_found',
        },
      });
    }

    const unauthorized = await handleAiHttpRequest({
      request: new Request('https://example.com/ai/unknown'),
      path: '/ai/unknown',
      config: httpConfig,
    });
    expect(unauthorized?.status).toBe(401);
    expect((await unauthorized?.json() as { error: Record<string, unknown> }).error).toMatchObject({
      type: 'authentication_error',
      param: null,
      code: 'invalid_api_key',
    });

    const wrongMethod = await handleAiHttpRequest({
      request: new Request('https://example.com/ai/v1/models', {
        method: 'POST',
        headers: { authorization: 'Bearer access-secret-token-1234' },
      }),
      path: '/ai/v1/models',
      config: httpConfig,
      service,
    });
    expect(wrongMethod?.status).toBe(405);
    expect(wrongMethod?.headers.get('allow')).toBe('GET');
    expect((await wrongMethod?.json() as { error: Record<string, unknown> }).error).toMatchObject({
      type: 'invalid_request_error',
      param: null,
      code: 'method_not_allowed',
    });
  });

  it('returns standard SSE and base64 encodes internal audio bytes', async () => {
    const service = {
      generate: vi.fn(async (request: any): Promise<AiChatResult> => request.stream
        ? new ReadableStream({
          start(controller) {
            controller.enqueue({
              id: 'stream-1', object: 'chat.completion.chunk', created: 1, model: 'chat',
              choices: [{ index: 0, delta: { audio: { data: new Uint8Array([1, 2]), format: 'wav' } }, finish_reason: null }],
            });
            controller.close();
          },
        })
        : ({
          id: 'normal-1', object: 'chat.completion', created: 1, model: 'chat',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: null, audio: { data: new Uint8Array([1, 2]), format: 'wav' } } }],
        })),
    };
    const httpConfig = config({ http: { enabled: true, basePath: '/ai', tokens: [{ id: 't1', token: 'access-secret-token-1234' }] } });
    const normal = await handleAiHttpRequest({
      request: new Request('https://example.com/ai/v1/chat/completions', {
        method: 'POST', headers: { authorization: 'Bearer access-secret-token-1234', 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }),
      }),
      path: '/ai/v1/chat/completions', config: httpConfig, service,
    });
    expect((await normal?.json() as any).choices[0].message.audio.data).toBe('AQI=');

    const stream = await handleAiHttpRequest({
      request: new Request('https://example.com/ai/v1/chat/completions', {
        method: 'POST', headers: { authorization: 'Bearer access-secret-token-1234', 'content-type': 'application/json' },
        body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'x' }] }),
      }),
      path: '/ai/v1/chat/completions', config: httpConfig, service,
    });
    const text = await stream?.text();
    expect(text).toContain('AQI=');
    expect(text).toContain('data: [DONE]');
  });

  it('rate-limits invalid bearer tokens without querying D1 and still accepts a valid token', async () => {
    const httpConfig = config({ http: { enabled: true, basePath: '/ai', tokens: [{ id: 't1', token: 'access-secret-token-1234' }] } });
    const request = (authorization: string) => new Request('https://example.com/ai/v1/models', {
      headers: { authorization, 'cf-connecting-ip': '203.0.113.10' },
    });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await handleAiHttpRequest({
        request: request('Bearer wrong-token'),
        path: '/ai/v1/models', config: httpConfig,
        service: { generate: vi.fn() },
      });
      expect(response?.status).toBe(401);
    }
    const limited = await handleAiHttpRequest({
      request: request('Bearer wrong-token'),
      path: '/ai/v1/models', config: httpConfig,
      service: { generate: vi.fn() },
    });
    expect(limited?.status).toBe(429);

    const valid = await handleAiHttpRequest({
      request: request('Bearer access-secret-token-1234'),
      path: '/ai/v1/models', config: httpConfig,
      service: { generate: vi.fn() },
    });
    expect(valid?.status).toBe(200);
  });

  it('registers the chat capability and exposes both locale catalogs', async () => {
    const { context, hooks, translations } = initContext();
    const capabilitySpy = vi.fn();
    context.registerCapability = capabilitySpy;
    let routeResolver: ((context: { config: Readonly<Record<string, unknown>> }) => ReadonlyArray<{ path: string; match?: 'exact' | 'prefix' }>) | undefined;
    context.registerRouteResolver = resolver => { routeResolver = resolver; };

    init(context);

    expect(capabilitySpy).toHaveBeenCalledWith(expect.objectContaining({ capability: AI_CAPABILITIES.chatGenerate, version: 1 }));
    expect([...translations.keys()]).toEqual(['en', 'zh-CN']);
    expect(Object.keys(translations.get('zh-CN')!).sort()).toEqual(Object.keys(translations.get('en')!).sort());
    expect(Object.keys(translations.get('en')!)).toContain('plugin.typecho-plugin-ai.config.http.tokens.label');
    expect(routeResolver?.({ config: { http: { enabled: 'true', basePath: '/custom', tokens: [] } } })).toEqual([
      { path: '/custom', match: 'prefix' },
    ]);

    const saveHook = hooks.get('plugin:config:beforeSave')!;
    // Existing tokens survive a save untouched; only pending rows are filled,
    // and that happens at the host save boundary.
    const result = await saveHook({ success: true }, {
      pluginId: 'typecho-plugin-ai',
      settings: { providers: [], http: { enabled: 'true', basePath: '/ai', tokens: [{ id: 't1', token: 'access-secret-token-1234' }] } },
    });
    expect(result.success).toBe(true);
    expect(result.settings.http.tokens).toEqual([{ id: 't1', token: 'access-secret-token-1234' }]);

    const invalidToken = await saveHook({ success: true }, {
      pluginId: 'typecho-plugin-ai',
      settings: { providers: [], http: { enabled: 'true', basePath: '/ai', tokens: [{ id: 't1', token: 'short' }] } },
    });
    expect(invalidToken.success).toBe(false);
    expect(invalidToken.error).toContain('16-128');
  });

  it('fills missing model limits from provider metadata during save', async () => {
    const { context, hooks } = initContext();
    init(context);
    const fetcher = vi.fn(async () => upstreamJson({
      data: [{
        id: 'gpt-upstream',
        context_length: '128000',
        max_completion_tokens: 16_384,
      }],
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetcher);

    const saveHook = hooks.get('plugin:config:beforeSave')!;
    const result = await saveHook({ success: true }, {
      pluginId: 'typecho-plugin-ai',
      settings: {
        providers: [{
          name: 'example',
          baseUrl: BASE_URL,
          apiKey: 'key',
          models: [{
            model: 'gpt-upstream',
            alias: 'chat',
            enabled: 'true',
            capabilities: ['ai.chat.generate'],
            modalities: ['text'],
          }],
        }],
        http: { enabled: 'false', basePath: '/ai', tokens: [] },
      },
    });

    expect(result.success).toBe(true);
    expect(result.settings.providers[0].models[0]).toMatchObject({
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps admin-provided model limits during save', async () => {
    const { context, hooks } = initContext();
    init(context);
    const fetcher = vi.fn(async () => upstreamJson({
      data: [{
        id: 'gpt-upstream',
        context_length: 128_000,
        max_completion_tokens: 16_384,
      }],
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetcher);

    const saveHook = hooks.get('plugin:config:beforeSave')!;
    const result = await saveHook({ success: true }, {
      pluginId: 'typecho-plugin-ai',
      settings: {
        providers: [{
          name: 'example',
          baseUrl: BASE_URL,
          apiKey: 'key',
          models: [{
            model: 'gpt-upstream',
            alias: 'chat',
            enabled: 'true',
            capabilities: ['ai.chat.generate'],
            modalities: ['text'],
            contextWindow: '64000',
            maxOutputTokens: '4096',
          }],
        }],
        http: { enabled: 'false', basePath: '/ai', tokens: [] },
      },
    });

    expect(result.success).toBe(true);
    expect(result.settings.providers[0].models[0]).toMatchObject({
      contextWindow: 64_000,
      maxOutputTokens: 4_096,
    });
  });

  it('rejects invalid raw model limit input before saving', async () => {
    const { context, hooks } = initContext();
    init(context);

    const saveHook = hooks.get('plugin:config:beforeSave')!;
    const result = await saveHook({ success: true }, {
      pluginId: 'typecho-plugin-ai',
      settings: {
        providers: [{
          name: 'example',
          baseUrl: BASE_URL,
          apiKey: 'key',
          models: [{
            model: 'gpt-upstream',
            contextWindow: '1.5',
          }],
        }],
        http: { enabled: 'false', basePath: '/ai', tokens: [] },
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('positive integer');
  });

  it('translates validation failures through the registered locale catalog', async () => {
    const { context, hooks } = initContext();
    init(context);
    const zh = (await import('./locales/zh-CN.json')).default as Record<string, string>;
    const i18n = {
      t: (key: string, variables: Record<string, string | number> = {}, fallback = '') => {
        const template = zh[key];
        if (!template) return fallback;
        return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(variables[name] ?? `{${name}}`));
      },
    } as unknown as I18n;

    const saveHook = hooks.get('plugin:config:beforeSave')!;
    const result = await saveHook({ success: true }, {
      pluginId: 'typecho-plugin-ai',
      settings: {
        providers: [{ name: '', baseUrl: 'https://api.openai.com/v1', apiKey: 'key', models: [] }],
        http: { enabled: 'false', basePath: '/ai', tokens: [] },
      },
      i18n,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('每个 Provider 都需要名称。');
  });

  it('accepts every configured token and rejects requests when all are deleted', async () => {
    const service = { generate: vi.fn() };
    const multi = config({
      http: {
        enabled: true,
        basePath: '/ai',
        tokens: [
          { id: 't1', token: 'first-token-0123456789' },
          { id: 't2', token: 'second-token-0123456789' },
        ],
      },
    });
    const call = (token: string) => handleAiHttpRequest({
      request: new Request('https://example.com/ai/v1/models', {
        headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '198.51.100.7' },
      }),
      path: '/ai/v1/models', config: multi, service,
    });

    expect((await call('first-token-0123456789'))?.status).toBe(200);
    expect((await call('second-token-0123456789'))?.status).toBe(200);
    expect((await call('third-token-0123456789'))?.status).toBe(401);

    const empty = config({ http: { enabled: true, basePath: '/ai', tokens: [] } });
    const unreachable = await handleAiHttpRequest({
      request: new Request('https://example.com/ai/v1/models', {
        headers: { authorization: 'Bearer first-token-0123456789', 'cf-connecting-ip': '198.51.100.8' },
      }),
      path: '/ai/v1/models', config: empty, service,
    });
    expect(unreachable?.status).toBe(401);
  });

  it('authenticates Bearer token before resolving capability on 503 paths', async () => {
    const { context, hooks } = initContext();
    init(context);
    const route = hooks.get('request:route')!;
    const options = {
      'plugin:typecho-plugin-ai': JSON.stringify({
        providers: [],
        http: { enabled: true, basePath: '/ai', tokens: [{ id: 't1', token: 'valid-secret-token-12345' }] },
      }),
    };

    const unauth = await route({ handled: false }, {
      request: new Request('https://example.com/ai/v1/models', {
        headers: { authorization: 'Bearer wrong-token' },
      }),
      path: '/ai/v1/models',
      options,
    });
    expect(unauth.handled).toBe(true);
    expect(unauth.response.status).toBe(401);
    expect((await unauth.response.json()).error.code).toBe('invalid_api_key');

    const authed = await route({ handled: false }, {
      request: new Request('https://example.com/ai/v1/models', {
        headers: { authorization: 'Bearer valid-secret-token-12345' },
      }),
      path: '/ai/v1/models',
      options,
    });
    expect(authed.handled).toBe(true);
    expect(authed.response.status).toBe(503);
    expect((await authed.response.json()).error.code).toBe('unavailable');
  });

  it('allows non-streaming generation longer than initialTimeoutMs within timeoutMs', async () => {
    const fetcher = vi.fn(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 30));
      return upstreamJson({
        id: 'slow-non-stream',
        choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
      });
    }) as unknown as typeof fetch;
    const service = createAiChatService(runtime(), config(), {
      fetcher,
      retryBackoffMs: [0, 0, 0],
      limits: {
        timeoutMs: 200,
        initialTimeoutMs: 10,
        requestBodyBytes: 1024,
        responseBodyBytes: 1024,
        maxMessages: 10,
        maxTools: 4,
        maxToolSchemaBytes: 1024,
        maxTextBytes: 1024,
        maxMediaBytes: 1024,
      },
    });

    const result = await service.generate({ model: 'chat', messages: [{ role: 'user', content: 'hi' }] });
    expect((result as AiChatResponse).choices[0].message.content).toBe('done');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('aborts a pending upstream fetch when the consumer cancels a retrying stream', async () => {
    let aborted = false;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
      return await new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
    const service = createAiChatService(runtime(), config(), { fetcher, retryBackoffMs: [0, 0, 0] });

    const stream = await service.generate({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], stream: true });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await (stream as ReadableStream<unknown>).cancel();
    expect(aborted).toBe(true);
  });

  it('validates streamInitialTimeoutSeconds and rejects whitespace/control chars and /sitemap basePath', () => {
    expect(() => validateRawModelLimits({ streamInitialTimeoutSeconds: '0' })).toThrow();
    expect(() => validateRawModelLimits({ streamInitialTimeoutSeconds: '121' })).toThrow();
    expect(() => validateRawModelLimits({ streamInitialTimeoutSeconds: '15.5' })).toThrow();
    expect(() => validateRawModelLimits({ streamInitialTimeoutSeconds: '30' })).not.toThrow();
    expect(normalizeAiConfig({ streamInitialTimeoutSeconds: '30' }).streamInitialTimeoutSeconds).toBe(30);
    expect(normalizeAiConfig({}).streamInitialTimeoutSeconds).toBe(15);
    expect(isValidHttpBasePath('/ai bad')).toBe(false);
    expect(isValidHttpBasePath('/ai%0a')).toBe(false);
    expect(isValidHttpBasePath('/sitemap')).toBe(false);
  });

  it('rejects out-of-range presence_penalty and frequency_penalty values', () => {
    expect(() => parseChatRequest({
      messages: [{ role: 'user', content: 'hi' }],
      presence_penalty: 3,
    })).toThrow();
    expect(() => parseChatRequest({
      messages: [{ role: 'user', content: 'hi' }],
      frequency_penalty: -2.5,
    })).toThrow();
    expect(parseChatRequest({
      messages: [{ role: 'user', content: 'hi' }],
      presence_penalty: 1.5,
      frequency_penalty: -1.5,
    })).toMatchObject({ presence_penalty: 1.5, frequency_penalty: -1.5 });
  });
});
