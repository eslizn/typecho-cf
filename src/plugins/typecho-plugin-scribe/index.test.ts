import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCapabilityRuntimeContext,
  registerCapability,
  resetCapabilityRegistry,
  setCapabilityActivation,
} from '@/lib/capability';
import init from './index';
import { createTestDb, disposeTestDb } from '../../../tests/helpers';
import { schema } from '@/db';

function collectHooks() {
  const hooks = new Map<string, Function[]>();
  init({
    pluginId: 'typecho-plugin-scribe',
    HookPoints: {} as any,
    addHook: (point: string, _pluginId: string, handler: Function) => {
      const list = hooks.get(point) || [];
      list.push(handler);
      hooks.set(point, list);
    },
    registerRouteResolver: () => {},
    registerAdminPath: () => {},
    registerTranslations: () => {},
    registerScheduledTask: () => {},
    registerAsyncTask: () => {},
    enqueueAsyncTask: async () => ({
      jobId: 'test-job',
      taskKey: 'test-task',
      idempotencyKey: 'test-key',
    }),
  });
  return hooks;
}

/**
 * Publish the AI plugin's chat capability and model catalog, then return the
 * request-scoped runtime Scribe resolves both through.
 */
function aiRuntime(generate: ReturnType<typeof vi.fn>, models: string[] = ['glm-4.7-flash']) {
  resetCapabilityRegistry();
  registerCapability('typecho-plugin-ai', {
    capability: 'ai.chat.generate',
    version: 1,
    factory: () => ({ generate }),
  });
  registerCapability('typecho-plugin-ai', {
    capability: 'ai.models.list',
    version: 1,
    factory: () => ({ listOptions: () => models.map(value => ({ value, label: value })) }),
  });
  setCapabilityActivation(new Set(['typecho-plugin-ai']), 1);
  return createCapabilityRuntimeContext({
    request: new Request('https://blog.example/admin/write-post'),
    db: {} as never,
    activatedPlugins: new Set(['typecho-plugin-ai']),
    activationGeneration: 1,
  });
}

/** Minimal chat chunk stream in the shape the AI capability returns. */
function chatChunks(parts: string[]): ReadableStream<{ choices: Array<{ delta: { content: string } }> }> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue({ choices: [{ delta: { content: part } }] });
      controller.close();
    },
  });
}

function scribeOptions(overrides: Record<string, unknown> = {}) {
  return {
    siteUrl: 'https://blog.example',
    'plugin:typecho-plugin-scribe': JSON.stringify({ model: 'glm-4.7-flash', ...overrides }),
  };
}

describe('typecho-plugin-scribe', () => {
  beforeEach(() => {
    resetCapabilityRegistry();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetCapabilityRegistry();
  });

  it('registers editor, config validation, and action hooks', () => {
    const hooks = collectHooks();

    expect([...hooks.keys()].sort()).toEqual([
      'admin:writePage:bottom',
      'admin:writePost:bottom',
      'plugin:config:beforeSave',
      'plugin:typecho-plugin-scribe:action',
      'plugin:typecho-plugin-scribe:action:authorize',
    ]);
  });

  it('injects the AI writer editor control into post and page editors', () => {
    const hooks = collectHooks();
    const postHtml = hooks.get('admin:writePost:bottom')![0]('');
    const pageHtml = hooks.get('admin:writePage:bottom')![0]('');

    expect(postHtml).toContain('typecho-scribe');
    expect(postHtml).toContain('data-content-type="post"');
    expect(postHtml).toContain('AI 生成');
    expect(postHtml).toContain('AI 润色');
    expect(postHtml).toContain('AI 纠错');
    expect(pageHtml).toContain('data-content-type="page"');
    expect(postHtml).toContain('typecho-scribe-status');
    expect(postHtml).toContain('上行 Token');
    expect(postHtml).toContain('下行 Token');
    expect(postHtml).toContain('readScribeEventStream');
    expect(postHtml).toContain('text.value = nextText');
    expect(postHtml).toContain('SCRIBE_STATUS_HIDE_DELAY_MS = 3000');
    expect(postHtml).toContain('scheduleStatusHide');
    expect(postHtml).toContain('clearStatusHideTimer');
  });

  it('ignores config validation for other plugins', async () => {
    const hooks = collectHooks();
    const validate = hooks.get('plugin:config:beforeSave')![0];
    const original = { success: true, settings: { model: '' } };

    await expect(validate(original, {
      pluginId: 'other-plugin',
      settings: {},
    })).resolves.toBe(original);
  });

  it('rejects a save without a selected model', async () => {
    const hooks = collectHooks();
    const validate = hooks.get('plugin:config:beforeSave')![0];

    const result = await validate({ success: true, settings: {} }, {
      pluginId: 'typecho-plugin-scribe',
      capabilityRuntime: aiRuntime(vi.fn()),
      settings: { model: '' },
    });

    expect(result).toMatchObject({ success: false, error: '请选择 AI 插件中可用的模型' });
  });

  it('rejects a save while the AI plugin publishes no catalog', async () => {
    const hooks = collectHooks();
    const validate = hooks.get('plugin:config:beforeSave')![0];

    const result = await validate({ success: true, settings: {} }, {
      pluginId: 'typecho-plugin-scribe',
      settings: { model: 'glm-4.7-flash' },
    });

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('typecho-plugin-ai');
  });

  it('rejects a model the AI plugin does not publish', async () => {
    const hooks = collectHooks();
    const validate = hooks.get('plugin:config:beforeSave')![0];

    const result = await validate({ success: true, settings: {} }, {
      pluginId: 'typecho-plugin-scribe',
      capabilityRuntime: aiRuntime(vi.fn(), ['gpt-5']),
      settings: { model: 'glm-4.7-flash' },
    });

    expect(result).toMatchObject({ success: false, error: '模型不存在：glm-4.7-flash' });
  });
  it('explains the 1.1.0 migration when the stored config still has an endpoint', async () => {
    const hooks = collectHooks();
    const validate = hooks.get('plugin:config:beforeSave')![0];

    const result = await validate({ success: true, settings: {} }, {
      pluginId: 'typecho-plugin-scribe',
      capabilityRuntime: aiRuntime(vi.fn()),
      options: {
        'plugin:typecho-plugin-scribe': JSON.stringify({
          endpoint: 'https://open.bigmodel.cn/api/paas/v4/',
          apiKey: 'legacy-key',
          model: '',
        }),
      },
      settings: { model: '' },
    });

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('1.1.0');
  });

  it('reports an empty AI model catalog separately from a missing model', async () => {
    const hooks = collectHooks();
    const validate = hooks.get('plugin:config:beforeSave')![0];

    const result = await validate({ success: true, settings: {} }, {
      pluginId: 'typecho-plugin-scribe',
      capabilityRuntime: aiRuntime(vi.fn(), []),
      settings: { model: 'glm-4.7-flash' },
    });

    expect(result).toMatchObject({
      success: false,
      error: 'AI 插件中没有启用的对话模型，请先在 AI 插件中配置模型',
    });
  });


  it('accepts a save when the catalog publishes the selected model', async () => {
    const hooks = collectHooks();
    const validate = hooks.get('plugin:config:beforeSave')![0];

    const result = await validate({ success: true, settings: {} }, {
      pluginId: 'typecho-plugin-scribe',
      capabilityRuntime: aiRuntime(vi.fn()),
      settings: { model: 'glm-4.7-flash', outputLanguage: 'en' },
    });

    expect(result.success).toBe(true);
    expect(result.settings.model).toBe('glm-4.7-flash');
    expect(result.settings.outputLanguage).toBe('en');
  });

  it('rejects unsupported writing profile config before saving', async () => {
    const hooks = collectHooks();
    const validate = hooks.get('plugin:config:beforeSave')![0];

    const result = await validate({ success: true, settings: {} }, {
      pluginId: 'typecho-plugin-scribe',
      capabilityRuntime: aiRuntime(vi.fn()),
      settings: { model: 'glm-4.7-flash', outputLanguage: 'fr' },
    });

    expect(result).toMatchObject({ success: false, error: '输出语言配置不正确' });
  });

  it('returns not handled for unsupported plugin actions', async () => {
    const hooks = collectHooks();
    const action = hooks.get('plugin:typecho-plugin-scribe:action')![0];
    const original = { handled: false };

    await expect(action(original, { action: 'unknown', payload: {} })).resolves.toBe(original);
  });

  it('reports a missing AI capability instead of calling a provider itself', async () => {
    const hooks = collectHooks();
    const action = hooks.get('plugin:typecho-plugin-scribe:action')![0];

    const result = await action({ handled: false }, {
      action: 'generate',
      payload: { contentType: 'post', title: 'Test' },
      options: scribeOptions(),
    });

    expect(result).toMatchObject({ handled: true, success: false });
    expect(String(result.error)).toContain('ai.chat.generate');
  });

  it('streams the capability result and sends structured writing context', async () => {
    const hooks = collectHooks();
    const action = hooks.get('plugin:typecho-plugin-scribe:action')![0];
    const generate = vi.fn(async (_request: any) => chatChunks(['```markdown\n', '正文', '内容\n```']));

    const result = await action({ handled: false }, {
      action: 'generate',
      payload: { contentType: 'post', title: 'LLM 写作实践' },
      capabilityRuntime: aiRuntime(generate),
      options: scribeOptions({
        outputLanguage: 'en',
        targetAudience: '后端工程师',
        lengthPreset: 'detailed',
        factPolicy: 'conservative',
        userPrompt: '避免营销腔。',
      }),
    });

    expect(result.handled).toBe(true);
    expect(result.success).toBe(true);
    expect(result.response).toBeInstanceOf(Response);
    expect(result.response.headers.get('X-Typecho-Plugin-Stream')).toBe('1');
    expect(result.response.headers.get('Content-Type')).toContain('text/event-stream');

    const request = generate.mock.calls[0]?.[0] as any;
    expect(request.model).toBe('glm-4.7-flash');
    expect(request.stream).toBe(true);
    expect(request.messages[0].content).toContain('资深内容编辑助手');
    expect(request.messages[1].content).toContain('<style_samples>');
    expect(request.messages[1].content).toContain('<writing_profile>');
    expect(request.messages[1].content).toContain('输出语言：固定使用：en');
    expect(request.messages[1].content).toContain('目标读者：后端工程师');
    expect(request.messages[1].content).toContain('篇幅策略：深入');
    expect(request.messages[1].content).toContain('<task>');
    expect(request.messages[1].content).toContain('<output_contract>');

    const text = await result.response.text();
    expect(text).toContain('event: task');
    expect(text).toContain('"activity":"preparing"');
    expect(text).toContain('"activity":"streaming"');
    expect(text).toContain('event: progress');
    expect(text).toContain('event: done');
    expect(text).toContain('"inputTokensEstimated":true');
    expect(text).toContain('"outputTokensEstimated":true');
    expect(text).toContain('正文');
    expect(text).toContain('内容');
    // The incidental Markdown fence the model added is stripped on both ends.
    expect(text).not.toContain('```');
  });

  it('preserves a configured temperature of zero in the AI request', async () => {
    const action = collectHooks().get('plugin:typecho-plugin-scribe:action')![0];
    const generate = vi.fn(async (_request: any) => chatChunks(['正文']));
    const result = await action({ handled: false }, {
      action: 'generate', payload: { title: 'Test' },
      capabilityRuntime: aiRuntime(generate), options: scribeOptions({ temperature: '0' }),
    });
    await result.response.text();
    expect(generate.mock.calls[0][0].temperature).toBe(0);
  });

  it('defaults max_tokens to 4096 when the setting is absent', async () => {
    const action = collectHooks().get('plugin:typecho-plugin-scribe:action')![0];
    const generate = vi.fn(async (_request: any) => chatChunks(['正文']));
    const result = await action({ handled: false }, {
      action: 'generate', payload: { title: 'Test' },
      capabilityRuntime: aiRuntime(generate), options: scribeOptions(),
    });
    await result.response.text();
    expect(generate.mock.calls[0][0].max_tokens).toBe(4096);
  });

  it('does not send another author\'s attachments to AI when a contributor supplies their IDs', async () => {
    const db = await createTestDb();
    try {
      await db.insert(schema.contents).values([
        { cid: 101, type: 'post_draft', status: 'draft', authorId: 1 },
        { cid: 201, type: 'attachment', authorId: 1, parent: 101, text: JSON.stringify({ name: 'own.png', url: '/usr/uploads/own.png', type: 'image/png' }) },
        { cid: 202, type: 'attachment', authorId: 2, parent: 102, text: JSON.stringify({ name: 'private.png', url: '/usr/uploads/private.png', type: 'image/png' }) },
      ]);
      const action = collectHooks().get('plugin:typecho-plugin-scribe:action')![0];
      const generate = vi.fn(async (_request: any) => chatChunks(['正文']));
      const result = await action({ handled: false }, {
        action: 'generate', payload: { title: 'Test', cid: 101, attachmentIds: [201, 202] },
        db, user: { uid: 1, group: 'contributor' },
        capabilityRuntime: aiRuntime(generate), options: scribeOptions({ includeBodyAssets: '1', stylePostCount: '0' }),
      });
      await result.response.text();
      const request = JSON.stringify(generate.mock.calls[0][0]);
      expect(request).toContain('own.png');
      expect(request).not.toContain('private.png');
    } finally {
      await disposeTestDb(db);
    }
  });

  it('rejects another author\'s content ID before loading its attachments for a contributor', async () => {
    const db = await createTestDb();
    try {
      await db.insert(schema.contents).values([
        { cid: 102, type: 'post_draft', status: 'draft', authorId: 2 },
        { cid: 202, type: 'attachment', authorId: 2, parent: 102, text: JSON.stringify({ name: 'private.png', url: '/usr/uploads/private.png', type: 'image/png' }) },
      ]);
      const action = collectHooks().get('plugin:typecho-plugin-scribe:action')![0];
      const generate = vi.fn(async (_request: any) => chatChunks(['正文']));
      const result = await action({ handled: false }, {
        action: 'generate', payload: { title: 'Test', cid: 102 }, db,
        user: { uid: 1, group: 'contributor' }, capabilityRuntime: aiRuntime(generate),
        options: scribeOptions({ includeBodyAssets: '1', stylePostCount: '0' }),
      });
      expect(await result.response.text()).toContain('event: error');
      expect(generate).not.toHaveBeenCalled();
    } finally {
      await disposeTestDb(db);
    }
  });

  it('maps AI capability failures into localized writing errors', async () => {
    const hooks = collectHooks();
    const action = hooks.get('plugin:typecho-plugin-scribe:action')![0];
    const generate = vi.fn(async (_request: any) => {
      throw Object.assign(new Error('The requested model is not available.'), { code: 'model-not-found' });
    });

    const result = await action({ handled: false }, {
      action: 'polish',
      payload: { contentType: 'post', title: 'T', body: 'existing body' },
      capabilityRuntime: aiRuntime(generate),
      options: scribeOptions(),
    });

    expect(result).toMatchObject({ handled: true, success: true });
    const responseText = await result.response.text();
    expect(responseText).toContain('event: error');
    expect(responseText).toContain('模型不存在：glm-4.7-flash');
    expect(responseText).toContain('"phase":"failed"');
  });

  it('forwards provider progress and keeps exact usage in the final event', async () => {
    const hooks = collectHooks();
    const action = hooks.get('plugin:typecho-plugin-scribe:action')![0];
    const generate = vi.fn(async (_request: any, options: any) => {
      let sent = false;
      return new ReadableStream({
        pull(controller) {
          if (!sent) {
            sent = true;
            options.onProgress({
              phase: 'streaming',
              elapsedMs: 50,
              usage: { inputTokens: 42, outputTokens: 5, totalTokens: 47 },
              outputTokensPerSecond: 100,
            });
            controller.enqueue({ choices: [{ delta: { content: '正文' } }] });
            return;
          }
          options.onProgress({
            phase: 'completed',
            elapsedMs: 100,
            usage: { inputTokens: 42, outputTokens: 5, totalTokens: 47 },
            outputTokensPerSecond: 100,
          });
          controller.close();
        },
      });
    });

    const result = await action({ handled: false }, {
      action: 'generate',
      payload: { contentType: 'post', title: 'Test' },
      capabilityRuntime: aiRuntime(generate),
      options: scribeOptions(),
    });

    const responseText = await result.response.text();
    expect(responseText).toContain('"inputTokens":42');
    expect(responseText).toContain('"outputTokens":5');
    expect(responseText).toContain('"totalTokens":47');
    const doneEvent = responseText.slice(responseText.lastIndexOf('event: done'));
    expect(doneEvent).not.toContain('"inputTokensEstimated":true');
    expect(doneEvent).not.toContain('"outputTokensEstimated":true');
  });

  it('strips split opening code fences and preserves leading whitespace on tail flush', async () => {
    const hooks = collectHooks();
    const action = hooks.get('plugin:typecho-plugin-scribe:action')![0];
    // Enough text before the tail to trigger mid-stream flushing, with a leading space in the final tail.
    const generate = vi.fn(async () => chatChunks([
      '```',
      'mark',
      'down\n',
      'First sentence with enough length to flush',
      ' tail words\n```',
    ]));

    const result = await action({ handled: false }, {
      action: 'generate',
      payload: { contentType: 'post', title: 'Fence test' },
      capabilityRuntime: aiRuntime(generate),
      options: scribeOptions(),
    });

    const sse = await result.response.text();
    const textDeltas = [...sse.matchAll(/^event: text\ndata: (.+)$/gm)]
      .map(match => JSON.parse(match[1]).delta as string)
      .join('');
    expect(textDeltas).toBe('First sentence with enough length to flush tail words');
    expect(textDeltas).not.toContain('```');
  });

  it('excludes password-protected and future posts from style samples', async () => {
    const db = await createTestDb();
    try {
      const now = Math.floor(Date.now() / 1000);
      await db.insert(schema.contents).values([
        { cid: 1, title: 'Public Past', slug: 'public-past', type: 'post', status: 'publish', created: now - 60, text: 'Public sample body' },
        { cid: 2, title: 'Secret Post', slug: 'secret-post', type: 'post', status: 'publish', password: 'pw', created: now - 30, text: 'Secret sample body' },
        { cid: 3, title: 'Future Post', slug: 'future-post', type: 'post', status: 'publish', created: now + 3600, text: 'Future sample body' },
      ]);

      const action = collectHooks().get('plugin:typecho-plugin-scribe:action')![0];
      const generate = vi.fn(async (_request: any) => chatChunks(['正文']));
      const result = await action({ handled: false }, {
        action: 'generate',
        payload: { title: 'Test' },
        db,
        user: { uid: 1, group: 'administrator' },
        capabilityRuntime: aiRuntime(generate),
        options: scribeOptions({ stylePostCount: '5' }),
      });
      await result.response.text();

      const prompt = String(generate.mock.calls[0]?.[0]?.messages?.[1]?.content ?? '');
      expect(prompt).toContain('Public sample body');
      expect(prompt).not.toContain('Secret sample body');
      expect(prompt).not.toContain('Future sample body');
    } finally {
      await disposeTestDb(db);
    }
  });
});
