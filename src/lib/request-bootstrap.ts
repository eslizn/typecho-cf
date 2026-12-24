import { env } from 'cloudflare:workers';
import { getDb, getPrimaryDb } from '@/db';
import { setRequestCoreContext, type RequestCoreContext } from '@/lib/context';
import { ensureDatabaseReady, TablesMissingError } from '@/lib/isolate-boot';
import { ensureSecret, invalidateOptionsSnapshot, loadOptions, type SiteOptions } from '@/lib/options';
import { parsePageNumber } from '@/lib/input';
import {
  doHook,
  getPluginActivationPlan,
  loadPluginConfig,
  parseActivatedPlugins,
  setActivatedPlugins,
  type HookContext,
} from '@/lib/plugin';
import { getCurrentPluginRoutesVersion, resolvePluginRoutesSnapshot } from '@/lib/plugin-routes';
import { getOptionsSnapshotGeneration } from '@/lib/options-snapshot-generation';
import { hasContentPasswordCookie } from '@/lib/content-password';
import { hasUnapprovedCommentCookie } from '@/lib/pending-comment';
import { applySecurityHeaders } from '@/lib/security-headers';
import { createCoreRequestI18n, createRequestI18n } from '@/lib/i18n-runtime';
import type { I18n, ResolvedLocale } from '@/lib/i18n';
import { createRequestCapabilityRuntime } from '@/lib/request-capability';
import { loadPluginSecurityOptions } from '@/lib/security-options';
import { peekCacheVersion, putCacheSafely, resetCacheVersionMemo } from '@/lib/cache';

export interface RequestTarget {
  originalUrl: URL;
  effectiveUrl: URL;
  originalPath: string;
  effectivePath: string;
  /** Internal Astro route target, present for Typecho pagination URLs. */
  routeTarget?: string;
}

export interface BootstrapSuccess {
  ok: true;
  core: RequestCoreContext;
}

export interface BootstrapFailure {
  ok: false;
  response: Response;
}

export type BootstrapResult = BootstrapSuccess | BootstrapFailure;

export interface ResponseFinalization {
  request: Request;
  pluginCtx?: HookContext;
  cacheKey?: Request | null;
  executionContext?: { waitUntil(promise: Promise<unknown>): void } | null;
  i18n?: I18n;
  resolvedLocale?: ResolvedLocale;
  autoLocale?: boolean;
}

// A request can pass through several early-return branches in middleware
// (plugin route, cache hit, whitelist rejection, or the normal route). Keep
// request:end exactly-once at the finalization boundary.
const finalizedRequests = new WeakSet<Request>();
const authenticatedRequests = new WeakSet<Request>();

/** Mark a request as having authenticated a user so it can never be written to shared edge cache. */
export function markRequestAuthenticated(request: Request): void {
  authenticatedRequests.add(request);
}

/** Resolve Typecho pagination & comment-page URL syntaxes without short-circuiting middleware. */
export function resolveRequestTarget(request: Request, locals: App.Locals): RequestTarget {
  const originalUrl = new URL(request.url);
  const effectiveUrl = new URL(originalUrl);
  const originalPath = originalUrl.pathname;
  const method = request.method.toUpperCase();
  const isReadMethod = method === 'GET' || method === 'HEAD';
  let routeTarget: string | undefined;

  if (isReadMethod) {
    // 1. Upstream comment pagination: `.../comment-page-{N}/`
    const commentPageMatch = originalPath.match(/^(.*)\/comment-page-([1-9]\d*)\/?$/);
    if (commentPageMatch) {
      const basePath = commentPageMatch[1] || '';
      const commentPage = parsePageNumber(commentPageMatch[2]);
      (locals as App.Locals & { _commentPage?: number })._commentPage = commentPage;
      effectiveUrl.pathname = basePath === '' ? '/' : basePath;
      effectiveUrl.searchParams.set('commentPage', String(commentPage));
      routeTarget = `${effectiveUrl.pathname}${effectiveUrl.search}`;
    } else {
      // 2. Standard `/page/{N}/` syntax
      const pageMatch = originalPath.match(/^(.*)\/page\/(\d+)\/?$/);
      if (pageMatch) {
        const basePath = pageMatch[1] || '';
        (locals as App.Locals & { _page?: number })._page = parsePageNumber(pageMatch[2]);
        effectiveUrl.pathname = basePath === '' ? '/' : `${basePath}/`;
        routeTarget = `${effectiveUrl.pathname}${originalUrl.search}`;
      } else {
        // 3. Upstream Typecho archive pagination: `/category/{slug}/{N}/`, `/tag/{slug}/{N}/`,
        //    `/author/{uid}/{N}/`, `/search/{q}/{N}/`
        const upstreamArchiveMatch = originalPath.match(/^\/(category|tag|author|search)\/([^/]+)\/([1-9]\d*)\/?$/);
        if (upstreamArchiveMatch) {
          const [, kind, param, pageStr] = upstreamArchiveMatch;
          (locals as App.Locals & { _page?: number })._page = parsePageNumber(pageStr);
          effectiveUrl.pathname = `/${kind}/${param}/`;
          routeTarget = `${effectiveUrl.pathname}${originalUrl.search}`;
        }
      }
    }
  }

  return {
    originalUrl,
    effectiveUrl,
    originalPath,
    effectivePath: effectiveUrl.pathname,
    routeTarget,
  };
}

export interface BootstrapOptions {
  executionContext?: { waitUntil(promise: Promise<unknown>): void } | null;
  /** Refresh plugin routing and credentials from D1 primary on auth-bearing requests. */
  refreshPluginSecurity?: boolean;
}

function pluginSecurityOptionsDiffer(before: SiteOptions, after: SiteOptions): boolean {
  if ((before.activatedPlugins ?? '') !== (after.activatedPlugins ?? '')) return true;
  const beforeRec = before as Record<string, unknown>;
  const afterRec = after as Record<string, unknown>;
  const keys = new Set([
    ...Object.keys(beforeRec).filter((k) => k.startsWith('plugin:')),
    ...Object.keys(afterRec).filter((k) => k.startsWith('plugin:')),
  ]);
  for (const key of keys) {
    if (beforeRec[key] !== afterRec[key]) return true;
  }
  return false;
}

/** Initialize the database, Site Options, and activated Hook Context once. */
export async function bootstrapRequestCore(
  request: Request,
  locals: App.Locals,
  bootstrapOptions: BootstrapOptions = {},
): Promise<BootstrapResult> {
  const d1 = env.DB;
  try {
    await ensureDatabaseReady(d1, bootstrapOptions.executionContext);
  } catch (error) {
    if (error instanceof TablesMissingError) {
      return { ok: false, response: new Response(null, { status: 302, headers: { Location: '/install' } }) };
    }
    console.error({ event: 'request_bootstrap_failed', stage: 'database_ready', error: safeError(error) });
    const runtime = createCoreRequestI18n(request);
    return { ok: false, response: new Response(runtime.i18n.t('core.error.serviceUnavailable'), { status: 500 }) };
  }

  const db = getDb(d1);
  try {
    const primaryFallback = () => getPrimaryDb(d1);
    let options = await loadOptions(db, primaryFallback);
    if (!options.installed) {
      return { ok: false, response: new Response(null, { status: 302, headers: { Location: '/install' } }) };
    }
    if (!options.secret) {
      await ensureSecret(db, primaryFallback);
      options = await loadOptions(db, primaryFallback);
    }
    let authoritativePluginOptions = false;
    let routeOptionsVersion = Number(options.cacheVersion ?? 0);
    if (!Number.isFinite(routeOptionsVersion)) routeOptionsVersion = 0;
    if (bootstrapOptions.refreshPluginSecurity) {
      const primaryDb = getPrimaryDb(d1);
      const refreshed = await loadPluginSecurityOptions(primaryDb, options);
      authoritativePluginOptions = true;
      if (pluginSecurityOptionsDiffer(options, refreshed)) {
        // Another PoP updated plugin activation or config while this isolate's
        // public memo was warm. Drop the stale public snapshot and sync the
        // version memo from primary so subsequent public requests do not flip
        // global activation state back and thrash activationGeneration.
        resetCacheVersionMemo();
        invalidateOptionsSnapshot();
        const syncedVersion = await peekCacheVersion(primaryDb).catch(() => undefined);
        const parsedSynced = Number(syncedVersion);
        if (Number.isFinite(parsedSynced)) routeOptionsVersion = parsedSynced;
      }
      options = refreshed;
    }

    // Plugins are always activated before the route, cache, and capability
    // decisions below: the request-local route claims and the capability
    // runtime both derive from the activation set, and skipping activation
    // would let plugin-owned paths enter the edge cache.
    const pluginCtx: HookContext = { activatedPlugins: new Set<string>() };
    const requestedPluginIds = parseActivatedPlugins(options.activatedPlugins as string | undefined);
    const currentRoutesVersion = getCurrentPluginRoutesVersion();
    const isStalePublicSnapshot = !authoritativePluginOptions
      && currentRoutesVersion !== null
      && routeOptionsVersion < currentRoutesVersion;
    if (isStalePublicSnapshot) {
      // Keep the newer primary-refreshed module-level activation set and
      // activationGeneration intact; compute only a request-local plan here.
      const plan = getPluginActivationPlan(requestedPluginIds);
      pluginCtx.requestedPlugins = plan.requested;
      pluginCtx.activationDiagnostics = [...plan.diagnostics];
      pluginCtx.activatedPlugins = new Set(plan.effective);
    } else {
      await setActivatedPlugins(pluginCtx, requestedPluginIds);
    }
    const activationSetKey = [...pluginCtx.activatedPlugins].sort().join('\u0000');
    const routeCacheKey = `${getOptionsSnapshotGeneration()}:${routeOptionsVersion}:${activationSetKey}`;
    const routeSnapshot = resolvePluginRoutesSnapshot(
      pluginCtx.activatedPlugins,
      pluginId => loadPluginConfig(options, pluginId),
      {
        version: routeOptionsVersion,
        authoritative: authoritativePluginOptions,
        // Never reuse a public cached route table on a primary-refreshed request
        // whose plugin:* rows may have changed independently of cacheVersion.
        cacheKey: authoritativePluginOptions ? undefined : routeCacheKey,
      },
    );
    pluginCtx.routeResolverFailures = routeSnapshot.failedOwners;
    pluginCtx.routeClaims = routeSnapshot.claims;
    const runtime = createRequestI18n(
      options.lang,
      request,
      pluginCtx.activatedPlugins,
    );
    pluginCtx.i18n = runtime.i18n;
    pluginCtx.resolvedLocale = runtime.resolvedLocale;
    const capabilityRuntime = createRequestCapabilityRuntime({
      request,
      db,
      options,
      activatedPlugins: pluginCtx.activatedPlugins,
      activationGeneration: pluginCtx.activationGeneration,
    });
    pluginCtx.capabilityRuntime = capabilityRuntime;
    const core = {
      db,
      options,
      pluginCtx,
      i18n: runtime.i18n,
      resolvedLocale: runtime.resolvedLocale,
      autoLocale: runtime.autoLocale,
      capabilityRuntime,
    };
    setRequestCoreContext(locals, core, request);
    return { ok: true, core };
  } catch (error) {
    console.error({ event: 'request_bootstrap_failed', stage: 'site_options', error: safeError(error) });
    const runtime = createCoreRequestI18n(request);
    return { ok: false, response: new Response(runtime.i18n.t('core.error.serviceUnavailable', {}, 'Service unavailable'), { status: 500 }) };
  }
}

/** Apply common headers and optionally persist one safe public cache entry. */
export async function finalizeRequestResponse(
  response: Response,
  finalization: ResponseFinalization,
): Promise<Response> {
  let finalized = await applySecurityHeaders(
    response,
    { request: finalization.request, i18n: finalization.i18n },
    finalization.pluginCtx,
  );
  const isAuthenticated = authenticatedRequests.has(finalization.request);
  const isReadMethod = finalization.request.method === 'GET' || finalization.request.method === 'HEAD';
  const requestCookieHeader = finalization.request.headers.get('cookie');
  const requestSearchParams = isReadMethod ? new URL(finalization.request.url).searchParams : null;
  const isVisitorPrivateResponse = isReadMethod && (
    requestSearchParams!.has('password')
    || requestSearchParams!.has('password_error')
    || hasContentPasswordCookie(requestCookieHeader)
    || hasUnapprovedCommentCookie(requestCookieHeader)
  );
  if (finalization.autoLocale || isVisitorPrivateResponse || isAuthenticated) {
    const headers = new Headers(finalized.headers);
    if (finalization.autoLocale) headers.set('Vary', mergeVary(headers.get('Vary'), ['Accept-Language']));
    if (isVisitorPrivateResponse || isAuthenticated) headers.set('Cache-Control', 'private, no-store');
    finalized = new Response(finalized.body, {
      status: finalized.status,
      statusText: finalized.statusText,
      headers,
    });
  }
  // Public HTML is cached for 5 minutes; a not-found response gets a short
  // negative TTL so a bot walking random /{slug} URLs cannot force a D1 lookup
  // (or a full page render) on every single request.
  const cacheableStatus = finalized.status === 200 || finalized.status === 404;
  // Cookie-setting responses may contain visitor-specific HTML. Removing
  // only Set-Cookie would still share that body with other visitors.
  const cacheControl = finalized.headers.get('Cache-Control') || '';
  const varyHeader = finalized.headers.get('Vary') || '';
  const hasWildcardVary = /(?:^|,)\s*\*\s*(?:$|,)/.test(varyHeader);
  const responseIsPublic = !isAuthenticated
    && !finalized.headers.has('Set-Cookie')
    && !/(?:^|,)\s*(?:private|no-store|no-cache)\b/i.test(cacheControl)
    && !hasWildcardVary;
  if (finalization.cacheKey && cacheableStatus && responseIsPublic) {
    const isNotFound = finalized.status === 404;
    const cacheHeaders = new Headers(finalized.headers);
    if (!cacheHeaders.has('Cache-Control')) {
      cacheHeaders.set('Cache-Control', isNotFound ? 'public, s-maxage=60' : 'public, s-maxage=300');
    }
    const vary = ['Cookie', 'Accept-Encoding'];
    if (finalization.autoLocale) vary.push('Accept-Language');
    cacheHeaders.set('Vary', mergeVary(cacheHeaders.get('Vary'), vary));
    const cacheable = new Response(finalized.clone().body, {
      status: finalized.status,
      statusText: finalized.statusText,
      headers: cacheHeaders,
    });
    const cacheWrite = putCacheSafely(finalization.cacheKey, cacheable);
    if (finalization.executionContext) finalization.executionContext.waitUntil(cacheWrite);
    else await cacheWrite;
  }

  if (finalization.pluginCtx && !finalizedRequests.has(finalization.request)) {
    finalizedRequests.add(finalization.request);
    await doHook(finalization.pluginCtx, 'request:end', {
      request: finalization.request,
      response: finalized,
      i18n: finalization.i18n,
      resolvedLocale: finalization.resolvedLocale,
      capabilityRuntime: finalization.pluginCtx.capabilityRuntime,
    });
  }
  return finalized;
}

export function mergeVary(existing: string | null, additions: string[]): string {
  const tokens = new Set<string>();
  if (existing) for (const token of existing.split(',')) tokens.add(token.trim());
  for (const token of additions) tokens.add(token);
  return [...tokens].filter(Boolean).join(', ');
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
