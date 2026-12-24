import { afterEach, describe, expect, it, vi } from 'vitest';
import init, { ANTISPAM_TOKEN_PATH } from './index';
import { normalizeHookPoint } from '@/lib/plugin';
import type { PluginRouteResolver } from 'typecho/plugin-sdk';

const HONEYPOT_FIELD = 'address_confirm';
const TOKEN_FIELD = 'antispam_token';

function collectHooks() {
  const hooks = new Map<string, Function>();
  let routeResolver: PluginRouteResolver | null = null;
  init({
    pluginId: 'typecho-plugin-antispam',
    HookPoints: {} as any,
    addHook: (point: string, _pluginId: string, handler: Function) => {
      hooks.set(point, handler);
    },
    registerRouteResolver: (resolver: PluginRouteResolver) => {
      routeResolver = resolver;
    },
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
  const get = hooks.get.bind(hooks);
  hooks.get = ((point: string) => get(normalizeHookPoint(point))) as typeof hooks.get;
  return Object.assign(hooks, { getRouteResolver: () => routeResolver });
}

function options(settings: Record<string, unknown>) {
  return {
    'plugin:typecho-plugin-antispam': JSON.stringify(settings),
    secret: 'test-site-secret-key',
  };
}

async function generateValidToken(secret: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(String(now)));
  const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `${now.toString(16)}:${hex}`;
}

describe('typecho-plugin-antispam', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('registers comment check, token route, and archive footer hooks', () => {
    const hooks = collectHooks();

    expect([...hooks.keys()].sort()).toEqual([
      'comment:beforeSave',
      'frontend:footer',
      'plugin:config:beforeSave',
      'request:route',
    ]);
    const resolver = hooks.getRouteResolver();
    expect(resolver).toBeTypeOf('function');
    expect(resolver!({ config: { timeCheck: '1' } })).toEqual([{ path: ANTISPAM_TOKEN_PATH, match: 'exact' }]);
    expect(resolver!({ config: { timeCheck: '0' } })).toEqual([]);
  });

  // ── Honeypot ──

  it('rejects comment when honeypot field is filled (discard mode)', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const formData = new FormData();
    formData.set('address_confirm', 'I am a bot');

    const result = await handler({}, {
      options: options({ mode: 'discard' }),
      formData,
      request: new Request('https://blog.example.com/post'),
    });

    expect(result).toMatchObject({ _rejected: '检测到垃圾评论特征' });
  });

  it('marks comment as spam when honeypot is filled in spam mode', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const formData = new FormData();
    formData.set('address_confirm', 'bot data');

    const result = await handler({}, {
      options: options({ mode: 'spam' }),
      formData,
      request: new Request('https://blog.example.com/post'),
    });

    expect(result).toMatchObject({ status: 'spam' });
  });

  it('marks comment as waiting when honeypot is filled in waiting mode', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const formData = new FormData();
    formData.set('address_confirm', 'bot data');

    const result = await handler({}, {
      options: options({ mode: 'waiting' }),
      formData,
      request: new Request('https://blog.example.com/post'),
    });

    expect(result).toMatchObject({ status: 'waiting' });
  });

  it('passes comment when honeypot field is empty', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const result = await handler({}, {
      options: options({ honeypot: true, timeCheck: false, linkCheck: false }),
      formData: new FormData(),
      request: new Request('https://blog.example.com/post'),
    });

    expect(result).not.toHaveProperty('_rejected');
    expect(result).not.toHaveProperty('status');
  });

  // ── Time check ──

  it('rejects when time token is missing', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const result = await handler({}, {
      options: options({ timeCheck: true, honeypot: false, linkCheck: false, mode: 'discard' }),
      formData: new FormData(),
      request: new Request('https://blog.example.com/post'),
    });

    expect(result).toMatchObject({ _rejected: '安全令牌缺失' });
  });

  it('rejects when time token is invalid', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const formData = new FormData();
    formData.set('antispam_token', 'bad:token');

    const result = await handler({}, {
      options: options({ timeCheck: true, honeypot: false, linkCheck: false, mode: 'discard' }),
      formData,
      request: new Request('https://blog.example.com/post'),
    });

    expect(result._rejected).toBeTruthy();
  });

  it('passes when time token is valid', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const token = await generateValidToken('test-site-secret-key');
    const formData = new FormData();
    formData.set('antispam_token', token);

    // minTime: 0 avoids the "submitted too fast" guard
    const result = await handler({}, {
      options: options({ timeCheck: true, honeypot: false, linkCheck: false, minTime: 0 }),
      formData,
      request: new Request('https://blog.example.com/post'),
    });

    expect(result).not.toHaveProperty('_rejected');
    expect(result).not.toHaveProperty('status');
  });

  it('rejects when time token is too old (outside maxTime window)', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    // Create a token with epoch 0 timestamp
    const past = 0;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw', encoder.encode('test-site-secret-key'),
      { name: 'HMAC', hash: 'SHA-256' },
      false, ['sign'],
    );
    const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(String(past)));
    const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
    const token = `${past.toString(16)}:${hex}`;

    const formData = new FormData();
    formData.set('antispam_token', token);

    // discard mode so we can assert _rejected
    const result = await handler({}, {
      options: options({ timeCheck: true, honeypot: false, linkCheck: false, maxTime: 60, mode: 'discard' }),
      formData,
      request: new Request('https://blog.example.com/post'),
    });

    expect(result._rejected).toContain('页面已过期');
  });

  // ── Link check ──

  it('passes comment with links within limit', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const result = await handler({ text: 'Check https://example.com and https://test.com' }, {
      options: options({ honeypot: false, timeCheck: false, linkCheck: true, maxLinks: 2 }),
      formData: new FormData(),
      request: new Request('https://blog.example.com/post'),
    });

    expect(result).not.toHaveProperty('_rejected');
  });

  it('rejects comment with too many links', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const result = await handler({
      text: 'https://a.com https://b.com https://c.com',
    }, {
      options: options({ honeypot: false, timeCheck: false, linkCheck: true, maxLinks: 2, mode: 'discard' }),
      formData: new FormData(),
      request: new Request('https://blog.example.com/post'),
    });

    expect(result._rejected).toContain('链接数量');
  });

  it('rejects any link when maxLinks is 0', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const result = await handler({ text: 'See https://example.com' }, {
      options: options({ honeypot: false, timeCheck: false, linkCheck: true, maxLinks: 0, mode: 'discard' }),
      formData: new FormData(),
      request: new Request('https://blog.example.com/post'),
    });

    expect(result._rejected).toBe('评论中不允许包含链接');
  });

  // ── General ──

  it('skips all checks for logged-in users', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('feedback:comment')!;

    const formData = new FormData();
    formData.set('address_confirm', 'bot'); // honeypot filled

    const result = await handler({}, {
      options: options({ mode: 'discard' }),
      formData,
      request: new Request('https://blog.example.com/post'),
      isLoggedIn: true,
    });

    expect(result).not.toHaveProperty('_rejected');
    expect(result).not.toHaveProperty('status');
  });

  // ── archive:footer pageContext guard ──

  it('injects antispam fields and client token loader without baking an SSR timestamp', () => {
    const hooks = collectHooks();
    const handler = hooks.get('archive:footer')!;

    const result = handler('', {
      options: { ...options({ honeypot: true, timeCheck: true }), secret: 'test-secret' },
      pageContext: { hasComments: true },
    });

    expect(result).toContain(HONEYPOT_FIELD);
    expect(result).toContain(TOKEN_FIELD);
    expect(result).toMatch(new RegExp(`name="${HONEYPOT_FIELD}"[^>]*form="comment-form"`));
    expect(result).toMatch(new RegExp(`name="${TOKEN_FIELD}"[^>]*value=""[^>]*form="comment-form"`));
    expect(result).toContain(ANTISPAM_TOKEN_PATH);
  });

  it('mints an uncached valid token via /_antispam/token and rejects non-GET methods', async () => {
    const hooks = collectHooks();
    const routeHandler = hooks.get('request:route')!;
    const commentHandler = hooks.get('comment:beforeSave')!;
    const opts = options({ honeypot: false, timeCheck: true, linkCheck: false, minTime: 0, mode: 'discard' });

    const methodNotAllowed = await routeHandler({ handled: false }, {
      request: new Request(`https://blog.example.com${ANTISPAM_TOKEN_PATH}`, { method: 'POST' }),
      path: ANTISPAM_TOKEN_PATH,
      options: opts,
    });
    expect(methodNotAllowed.handled).toBe(true);
    expect(methodNotAllowed.response.status).toBe(405);
    expect(methodNotAllowed.response.headers.get('Cache-Control')).toBe('private, no-store');

    const minted = await routeHandler({ handled: false }, {
      request: new Request(`https://blog.example.com${ANTISPAM_TOKEN_PATH}`, { method: 'GET' }),
      path: ANTISPAM_TOKEN_PATH,
      options: opts,
    });
    expect(minted.handled).toBe(true);
    expect(minted.response.status).toBe(200);
    expect(minted.response.headers.get('Cache-Control')).toBe('private, no-store');
    const body = await minted.response.json() as { token: string };
    expect(body.token).toMatch(/^[0-9a-f]+:[0-9a-f]{64}$/);

    // Token returned by /_antispam/token passes comment:beforeSave validation
    const formData = new FormData();
    formData.set(TOKEN_FIELD, body.token);
    const verified = await commentHandler({}, {
      options: opts,
      formData,
      request: new Request('https://blog.example.com/post'),
    });
    expect(verified).not.toHaveProperty('_rejected');
    expect(verified).not.toHaveProperty('status');

    // Disabled timeCheck leaves the route unhandled
    const disabled = await routeHandler({ handled: false }, {
      request: new Request(`https://blog.example.com${ANTISPAM_TOKEN_PATH}`, { method: 'GET' }),
      path: ANTISPAM_TOKEN_PATH,
      options: options({ timeCheck: false }),
    });
    expect(disabled).toEqual({ handled: false });
  });

  it('skips injection when page lacks comment form', () => {
    const hooks = collectHooks();
    const handler = hooks.get('archive:footer')!;

    const result = handler('', {
      options: options({}),
      pageContext: { hasComments: false },
    });

    expect(result).toBe('');
  });

  it('rejects time tokens with non-hex timestamp suffixes', async () => {
    const hooks = collectHooks();
    const handler = hooks.get('comment:beforeSave')!;
    const valid = await generateValidToken('test-site-secret-key');
    const [tsHex, sig] = valid.split(':');
    const formData = new FormData();
    formData.set(TOKEN_FIELD, `${tsHex}xyz:${sig}`);

    const result = await handler({}, {
      options: options({ timeCheck: true, honeypot: false, linkCheck: false, minTime: 0, mode: 'discard' }),
      formData,
      request: new Request('https://blog.example.com/post'),
    });

    expect(result._rejected).toBeTruthy();
  });

  it('uses requestSubmit with re-entrancy guard in the client token loader', () => {
    const hooks = collectHooks();
    const handler = hooks.get('frontend:footer')!;

    const html = handler('', {
      options: { ...options({ honeypot: false, timeCheck: true }), secret: 'test-secret' },
      pageContext: { hasComments: true },
    });

    expect(html).toContain('form.requestSubmit()');
    expect(html).toContain('submitting');
  });

  it('validates minTime and maxTime bounds in plugin:config:beforeSave', () => {
    const hooks = collectHooks();
    const beforeSave = hooks.get('plugin:config:beforeSave')!;

    const inverted = beforeSave({ success: true }, {
      pluginId: 'typecho-plugin-antispam',
      settings: { minTime: '100', maxTime: '50' },
    });
    expect(inverted.success).toBe(false);

    const nonInteger = beforeSave({ success: true }, {
      pluginId: 'typecho-plugin-antispam',
      settings: { minTime: '1.5', maxTime: '60' },
    });
    expect(nonInteger.success).toBe(false);

    const ok = beforeSave({ success: true }, {
      pluginId: 'typecho-plugin-antispam',
      settings: { minTime: '0', maxTime: '120' },
    });
    expect(ok).toEqual({
      success: true,
      settings: { minTime: '0', maxTime: '120' },
    });
  });
});
