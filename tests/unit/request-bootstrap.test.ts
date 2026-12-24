import { describe, expect, it, vi } from 'vitest';
import {
  finalizeRequestResponse,
  mergeVary,
  resolveRequestTarget,
} from '@/lib/request-bootstrap';
import { addHook, removePluginHooks, type HookContext } from '@/lib/plugin';

describe('resolveRequestTarget()', () => {
  it('resolves pagination while preserving the original URL and query', () => {
    const locals = {} as App.Locals;
    const target = resolveRequestTarget(
      new Request('https://example.com/category/news/page/23/?sort=date'),
      locals,
    );
    expect(target.originalPath).toBe('/category/news/page/23/');
    expect(target.effectivePath).toBe('/category/news/');
    expect(target.routeTarget).toBe('/category/news/?sort=date');
    expect((locals as any)._page).toBe(23);
  });

  it('leaves non-numeric /page/<segment>/ paths untouched and clamps numeric pagination bounds', () => {
    const nonNumericLocals = {} as App.Locals;
    const customPage = resolveRequestTarget(new Request('https://example.com/page/about/'), nonNumericLocals);
    expect(customPage.routeTarget).toBeUndefined();
    expect(customPage.effectivePath).toBe('/page/about/');
    expect((nonNumericLocals as any)._page).toBeUndefined();

    const hostile = resolveRequestTarget(new Request('https://example.com/page/Infinity/'), nonNumericLocals);
    expect(hostile.routeTarget).toBeUndefined();
    expect(hostile.effectivePath).toBe('/page/Infinity/');
    expect((nonNumericLocals as any)._page).toBeUndefined();

    const zeroLocals = {} as App.Locals;
    const zero = resolveRequestTarget(new Request('https://example.com/page/0/'), zeroLocals);
    expect(zero.routeTarget).toBe('/');
    expect((zeroLocals as any)._page).toBe(1);

    const overflowLocals = {} as App.Locals;
    const overflow = resolveRequestTarget(new Request('https://example.com/page/999999999999/'), overflowLocals);
    expect(overflow.routeTarget).toBe('/');
    expect((overflowLocals as any)._page).toBe(10_000);
  });
});

describe('finalizeRequestResponse()', () => {
  it('applies common headers and tracks a public cache write', async () => {
    const waitUntil = vi.fn();
    const put = vi.spyOn(caches.default, 'put');
    const request = new Request('https://example.com/page/2/');
    const cacheKey = new Request('https://example.com/page/2/?v=1');
    const response = await finalizeRequestResponse(new Response('ok'),
      { request, cacheKey, executionContext: { waitUntil } });

    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(put).toHaveBeenCalledOnce();
    expect(waitUntil).toHaveBeenCalledWith(put.mock.results[0].value);
    const cached = put.mock.calls[0][1];
    expect(cached.headers.get('set-cookie')).toBeNull();
    expect(cached.headers.get('vary')).toContain('Cookie');
    put.mockRestore();
  });

  it('returns the rendered response when the cache backend rejects a write', async () => {
    const put = vi.spyOn(caches.default, 'put').mockRejectedValueOnce(new Error('cache unavailable'));
    try {
      const response = await finalizeRequestResponse(new Response('rendered'), {
        request: new Request('https://example.com/'),
        cacheKey: new Request('https://example.com/'),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('rendered');
    } finally {
      put.mockRestore();
    }
  });

  it.each<Record<string, string>>([
    { 'Set-Cookie': 'visitor=one' },
    { 'Cache-Control': 'private, max-age=60' },
    { 'Cache-Control': 'public, no-store' },
    { 'Cache-Control': 'no-cache' },
    { Vary: '*' },
  ])('does not share a visitor-specific or uncacheable response: %j', async (headers) => {
    const put = vi.spyOn(caches.default, 'put');
    const request = new Request('https://example.com/');
    const response = await finalizeRequestResponse(new Response('visitor-specific HTML', { headers }), {
      request,
      cacheKey: request,
    });
    expect(await response.text()).toBe('visitor-specific HTML');
    expect(response.headers.get('set-cookie')).toBe(headers['Set-Cookie'] ?? null);
    expect(put).not.toHaveBeenCalled();
    put.mockRestore();
  });

  it('adds Accept-Language to cached variants in automatic mode', async () => {
    const put = vi.spyOn(caches.default, 'put');
    const request = new Request('https://example.com/');
    await finalizeRequestResponse(new Response('ok'), {
      request,
      cacheKey: new Request('https://example.com/?__typecho_i18n=en@catalog-test'),
      autoLocale: true,
    });

    expect(put.mock.calls[0]?.[1].headers.get('vary')).toContain('Accept-Language');
    put.mockRestore();
  });

  it('adds Accept-Language to automatic responses that are not cached', async () => {
    const response = await finalizeRequestResponse(new Response('not found', { status: 404 }), {
      request: new Request('https://example.com/missing'),
      autoLocale: true,
    });

    expect(response.headers.get('vary')).toContain('Accept-Language');
  });

  it('fires request:end once when middleware finalizes the same request repeatedly', async () => {
    const pluginId = 'request-end-test';
    const pluginCtx: HookContext = { activatedPlugins: new Set([pluginId]) };
    const handler = vi.fn();
    addHook('request:end', pluginId, handler);
    const request = new Request('https://example.com/');

    await finalizeRequestResponse(new Response('first'), { request, pluginCtx });
    await finalizeRequestResponse(new Response('second'), { request, pluginCtx });

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0].response).toBeInstanceOf(Response);
    removePluginHooks(pluginId);
  });
});

describe('mergeVary()', () => {
  it('preserves and deduplicates tokens', () => {
    expect(mergeVary('Accept, Cookie', ['Cookie', 'Accept-Encoding']))
      .toBe('Accept, Cookie, Accept-Encoding');
  });
});

describe('plugin route snapshot caching and monotonicity', () => {
  it('caches matching snapshots and prevents stale non-authoritative refreshes from overwriting newer claims', async () => {
    const {
      isPluginRoute,
      markPluginRouteResolverReady,
      registerPluginRouteResolver,
      resetPluginRouteRegistry,
      resolvePluginRoutesSnapshot,
    } = await import('@/lib/plugin-routes');
    resetPluginRouteRegistry();
    const resolver = vi.fn(({ config }: { config: Readonly<Record<string, unknown>> }) => [
      { path: String(config.path), match: 'prefix' as const },
    ]);
    registerPluginRouteResolver('owner', resolver);
    markPluginRouteResolverReady('owner');

    try {
      const first = resolvePluginRoutesSnapshot(
        new Set(['owner']),
        () => ({ path: '/v2' }),
        { version: 2, authoritative: true, cacheKey: '1:2:owner' },
      );
      expect(isPluginRoute('/v2/file', first.claims)).toBe(true);
      expect(isPluginRoute('/v2/file')).toBe(true);
      expect(resolver).toHaveBeenCalledTimes(1);

      const cached = resolvePluginRoutesSnapshot(
        new Set(['owner']),
        () => ({ path: '/should-not-read' }),
        { version: 2, authoritative: false, cacheKey: '1:2:owner' },
      );
      expect(cached.claims).toBe(first.claims);
      expect(resolver).toHaveBeenCalledTimes(1);

      const stale = resolvePluginRoutesSnapshot(
        new Set(['owner']),
        () => ({ path: '/v1' }),
        { version: 1, authoritative: false, cacheKey: '0:1:owner' },
      );
      expect(isPluginRoute('/v1/file', stale.claims)).toBe(true);
      // Module-level claims stay at authoritative version 2.
      expect(isPluginRoute('/v2/file')).toBe(true);
      expect(isPluginRoute('/v1/file')).toBe(false);
    } finally {
      resetPluginRouteRegistry();
    }
  });
});
