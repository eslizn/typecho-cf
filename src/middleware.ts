import { defineMiddleware } from 'astro:middleware';
import { schema } from '@/db';
import { applyFilter, doHook, isPluginAdminPath, isPluginRoute, isReservedPluginAdminPath } from '@/lib/plugin';
import { hasAuthCookies } from '@/lib/auth';
import { hasContentPasswordCookie } from '@/lib/content-password';
import { hasUnapprovedCommentCookie } from '@/lib/pending-comment';
import { createAdminErrorRedirect, getAdminUserForFlash, isAdminHtmlFormRequest, adminFallbackForApiPath } from '@/lib/admin-flash';
import { compilePermalinkPattern, decodePathnameForMatching, DEFAULT_PERMALINK_PATTERNS } from '@/lib/permalink-pattern';
import {
  bootstrapRequestCore,
  finalizeRequestResponse,
  resolveRequestTarget,
} from '@/lib/request-bootstrap';
import { parsePositiveInteger } from '@/lib/input';
import { eq, and, inArray } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { isCacheablePublicPath, matchCacheSafely, normalizeCacheKeyUrl } from '@/lib/cache';
import {
  ATTACHMENT_PATH,
  BLOG_ARCHIVE_PATH,
  DAY_ARCHIVE_PATH,
  isContentPathAllowed,
  isFrontArchiveEnabled,
  MONTH_ARCHIVE_PATH,
  YEAR_ARCHIVE_PATH,
} from '@/lib/content-path';
import { buildCategoryDirectoryMap } from '@/lib/category-tree';
import type { I18nMessage } from '@/lib/i18n';
import { i18nMessage, normalizeI18nMessage } from '@/lib/i18n';
import { getThemeTranslationCatalogVersion } from '@/lib/theme';
import { THEME_PREVIEW_QUERY_PARAM } from '@/lib/theme-preview';

// Plugin loader registration (generated at build time by plugin-loader.ts).
// Statically imported so the lazy plugin loader table exists before the first
// request of a cold isolate runs setActivatedPlugins. Vitest resolves this to
// a stub that mirrors the generated registry.
import 'virtual:typecho-plugin-registry';

// Routes that must never enter the permalink-rewrite branch (rewrite targets
// plus fixed public surfaces). Note: /archives/{cid}/ is the default post
// URL *form*, not a route — the middleware re-writes it (and any custom
// post/page pattern) to the /contents/{cid}/ entry below. CONTENT_ROUTE_PATHS
// still knows the /archives/ form so the whitelist can deprecate it once a
// custom post pattern is configured.
const BUILT_IN_ROUTES = [
  /^\/contents\/\d+\/?$/,       // unified content entry (post/page rewrite target)
  /^\/category\/[^/]+\/?$/,     // category default form + rewrite target
  /^\/category\/[^/]+\/feed\.xml$/, // category feed
  YEAR_ARCHIVE_PATH,
  MONTH_ARCHIVE_PATH,
  DAY_ARCHIVE_PATH,
  ATTACHMENT_PATH,
  /^\/tag\//,
  /^\/author\//,
  /^\/search\//,
  /^\/$/,
  /^\/sitemap\.xml$/,           // SEO
  /^\/sitemap\/[1-9]\d*\.xml$/, // SEO sitemap shards
  /^\/robots\.txt$/,            // SEO
  /^\/feed\/?$/,                // main feed
  /^\/feed\//,                  // sub feeds (atom, rss, comments)
];

export const onRequest = defineMiddleware(async (context, next) => {
  const target = resolveRequestTarget(context.request, context.locals);
  const { originalPath, effectivePath: path } = target;
  const url = target.effectiveUrl;

  // Skip middleware for static assets, install page, and install API
  if (
    path.startsWith('/css/') ||
    path.startsWith('/js/') ||
    path.startsWith('/img/') ||
    path.startsWith('/themes/') ||
    path.startsWith('/vendor/') ||
    path.startsWith('/plugin-assets/') ||
    path.startsWith('/usr/uploads/') ||
    path === '/install' ||
    path === '/api/install'
  ) {
    return await finalizeRequestResponse(await next(), { request: context.request });
  }

  const bootstrap = await bootstrapRequestCore(context.request, context.locals, {
    executionContext: context.locals.cfContext,
    refreshPluginSecurity:
      context.request.headers.has('authorization')
      || hasAuthCookies(context.request.headers.get('cookie'))
      || isPluginRoute(path)
      || isPluginRoute(originalPath),
  });
  if (!bootstrap.ok) {
    return finalizeRequestResponse(bootstrap.response, { request: context.request });
  }
  const { db, options, pluginCtx, i18n, resolvedLocale, autoLocale } = bootstrap.core;

  // Fixed system surfaces claim their paths before cache lookup and plugin
  // dispatch. This keeps route-priority decisions consistent across layers.
  const isBuiltInRoute = BUILT_IN_ROUTES.some((re) => re.test(path))
    || (BLOG_ARCHIVE_PATH.test(path) && isFrontArchiveEnabled(options));
  const isPluginMatchedRoute = isPluginRoute(originalPath, pluginCtx.routeClaims)
    || isPluginRoute(path, pluginCtx.routeClaims);

  // Typecho supports `?s=<keywords>` search redirect from any public frontend page.
  const isGetRequest = context.request.method === 'GET';
  if (
    isGetRequest &&
    !context.locals._permalinkRewrite &&
    !isPluginMatchedRoute &&
    !path.startsWith('/admin') &&
    !path.startsWith('/api/') &&
    !(path === '/feed' || path.startsWith('/feed/')) &&
    !path.startsWith('/usr/')
  ) {
    const searchQuery = target.originalUrl.searchParams.get('s')?.trim();
    if (searchQuery) {
      const previewTheme = target.originalUrl.searchParams.get(THEME_PREVIEW_QUERY_PARAM);
      const previewQuery = previewTheme
        ? `?${THEME_PREVIEW_QUERY_PARAM}=${encodeURIComponent(previewTheme)}`
        : '';
      return await finalizeRequestResponse(
        new Response(null, {
          status: 302,
          headers: { Location: `/search/${encodeURIComponent(searchQuery)}/${previewQuery}` },
        }),
        { request: context.request, pluginCtx, i18n, resolvedLocale, autoLocale },
      );
    }
  }

  // ── Edge Cache Layer ──────────────────────────────────────────────────────
  const requestCookieHeader = context.request.headers.get('cookie');
  const hasAuth = hasAuthCookies(requestCookieHeader);
  // Capability-compatible HTTP surfaces authenticate with Bearer tokens. A
  // public cache hit must never bypass that authorization header.
  const hasAuthorization = context.request.headers.has('authorization');
  const hasContentPassword =
    target.originalUrl.searchParams.has('password')
    || target.originalUrl.searchParams.has('password_error')
    || hasContentPasswordCookie(requestCookieHeader);
  const hasPendingComment = hasUnapprovedCommentCookie(requestCookieHeader);
  const isCacheable =
    options.cacheEnabled &&
    isGetRequest &&
    !hasAuth &&
    !hasAuthorization &&
    !hasContentPassword &&
    !hasPendingComment &&
    // path is the pagination-normalized effective path. The cacheable URL
    // space follows the admin permalink settings (post/page/category) plus
    // the fixed public surfaces; admin/api/usr are guarded inside the policy.
    // Internal permalink rewrite targets are never cached: the canonical
    // (configured) URL owns the cache entry, and caching the rewritten
    // built-in URL would change direct-hit semantics (e.g. page content
    // served under the post URL space instead of 302/canonical). Plugin
    // routes are never cached either — they carry their own auth and the
    // cache layer must not bypass it.
    !context.locals._permalinkRewrite &&
    !isPluginMatchedRoute &&
    isCacheablePublicPath(path, options);

  // Reuse a single Request for both cache.match and cache.put
  // Plugin activation has already completed in bootstrap. The locale and
  // catalog bundle must be known before the first cache lookup so plugin
  // overrides cannot be bypassed by a core-only cache hit.
  const cacheBundleName = `${resolvedLocale.bundleName}+${getThemeTranslationCatalogVersion(options.theme || 'typecho-theme-minimal')}`;
  const cacheKey = isCacheable
    ? new Request(withCacheVersion(context.request.url, options.cacheVersion, cacheBundleName), {
      method: 'GET',
      headers: { 'Accept-Language': cacheBundleName },
    })
    : null;

  // Declared plugin routes already force isCacheable = false (cacheKey = null).
  // Serve public edge cache hits before permalink SQL lookups and plugin hooks.
  if (cacheKey) {
    const cached = await matchCacheSafely(cacheKey);
    if (cached) {
      return await finalizeRequestResponse(cached, {
        request: context.request,
        pluginCtx,
        i18n,
        resolvedLocale,
        autoLocale,
      });
    }
  }

  // ── Permalink URL Rewriting ────────────────────────────────────────────────
  // A match is rendered with next(internalTarget) in this same middleware
  // pass, after locals._permalinkRewrite is set. The target does not re-enter
  // this branch; built-in rewrite targets are also skipped explicitly so the
  // internal route stays unclaimable.
  const postPattern = options.permalinkPattern as string | undefined;
  const pagePattern = options.pagePattern as string | undefined;
  const categoryPattern = options.categoryPattern as string | undefined;

  // URL pathnames are percent-encoded; stored slugs preserve Unicode. Keep a
  // decoded copy for permalink matching and slug lookups.
  const matchPath = decodePathnameForMatching(path);

  let permalinkTarget: string | undefined;

  if (
    !isBuiltInRoute &&
    !context.locals._permalinkRewrite &&
    !path.startsWith('/admin') &&
    !path.startsWith('/api/') &&
    !(path === '/feed' || path.startsWith('/feed/')) &&
    !path.startsWith('/usr/')
  ) {
    // ── Post permalink rewriting ──
    // The default pattern matches the default URL *form* (/archives/{cid}/),
    // which is not a built-in route: BUILT_IN_ROUTES above only lists the
    // rewrite targets. Both default-form and custom-pattern URLs land here and
    // are re-written to /contents/{cid}/.
    const postRegex = compilePermalinkPattern(postPattern ?? DEFAULT_PERMALINK_PATTERNS.post, 'post');
    if (postRegex) {
      const match = matchPath.match(postRegex);
      if (match?.groups) {
        let cid: number | null = null;

        if (match.groups.cid) {
          cid = parsePositiveInteger(match.groups.cid);
        } else if (match.groups.slug) {
          // Drafts keep the same custom URL as published posts; visibility
          // (author-only for drafts) is enforced by the route layer.
          const row = await db.query.contents.findFirst({
            columns: { cid: true },
            where: and(
              eq(schema.contents.slug, match.groups.slug),
              inArray(schema.contents.type, ['post', 'post_draft']),
            ),
          });
          if (row) {
            cid = row.cid;
          }
        }

        if (cid) {
          permalinkTarget = `/contents/${cid}/${url.search}`;
        }
      }
    }

    // ── Page permalink rewriting ──
    // Pages rewrite to the same article route as posts; the route layer
    // dispatches by type and enforces visibility (author-only for drafts).
    // First claim wins: when patterns overlap across kinds (e.g. page and
    // category share a URL shape), an earlier branch already resolved the
    // path and must not be overridden.
    if (!permalinkTarget) {
      const pageRegex = compilePermalinkPattern(pagePattern ?? DEFAULT_PERMALINK_PATTERNS.page, 'page');
      if (pageRegex) {
        const match = matchPath.match(pageRegex);
        if (match?.groups) {
          let cid: number | null = null;

          if (match.groups.cid) {
            cid = parsePositiveInteger(match.groups.cid);
          } else if (match.groups.slug) {
            const row = await db.query.contents.findFirst({
              columns: { cid: true },
              where: and(
                eq(schema.contents.slug, match.groups.slug),
                inArray(schema.contents.type, ['page', 'page_draft']),
              ),
            });
            if (row) {
              cid = row.cid;
            }
          }

          if (cid) {
            permalinkTarget = `/contents/${cid}/${url.search}`;
          }
        }
      }
    }

    // ── Category permalink rewriting ──
    // Category slugs live in the metas namespace, so a category can share a
    // slug with a page/post; the guard keeps the earlier branch's claim when
    // the category pattern overlaps a post/page pattern.
    if (!permalinkTarget) {
      const categoryRegex = compilePermalinkPattern(categoryPattern ?? DEFAULT_PERMALINK_PATTERNS.category, 'category');
      if (categoryRegex) {
        const match = matchPath.match(categoryRegex);
        if (match?.groups) {
          let slug: string | null = null;

          if (match.groups.slug) {
            slug = match.groups.slug;
          } else if (match.groups.directory) {
            const normalizedDir = match.groups.directory.replace(/^\/+|\/+$/g, '');
            const allCategories = await db
              .select({
                mid: schema.metas.mid,
                name: schema.metas.name,
                slug: schema.metas.slug,
                parent: schema.metas.parent,
                order: schema.metas.order,
              })
              .from(schema.metas)
              .where(eq(schema.metas.type, 'category'));
            const directoryMap = buildCategoryDirectoryMap(allCategories);
            const matched = allCategories.find((cat) => directoryMap.get(cat.mid) === normalizedDir);
            if (matched?.slug) {
              slug = matched.slug;
            }
          } else if (match.groups.mid) {
            const midNum = parsePositiveInteger(match.groups.mid);
            if (midNum) {
              const row = await db.query.metas.findFirst({
                columns: { slug: true },
                where: and(
                  eq(schema.metas.mid, midNum),
                  eq(schema.metas.type, 'category'),
                ),
              });
              if (row?.slug) {
                slug = row.slug;
              }
            }
          }

          if (slug) {
            permalinkTarget = `/category/${encodeURIComponent(slug)}/${url.search}`;
          }
        }
      }
    }
  }

  // ── Plugin route table ────────────────────────────────────────────────────
  // Only paths the system route table did NOT claim reach request:route
  // (priority: system fixed > system routes > plugin routes). permalinkTarget
  // is resolved above, so a plugin can never shadow a configured permalink
  // URL: once a system route claims the path, request:route is skipped. The
  // same applies to fixed built-in surfaces, reserved core paths, and the
  // internal rewrite target (locals._permalinkRewrite is set just before
  // next(internalTarget) renders it), so plugins cannot hijack core routes.
  // Registered plugin admin paths remain eligible because
  // isReservedCorePath() explicitly allows them through.
  const pluginDispatchPath = isPluginRoute(originalPath, pluginCtx.routeClaims) ? originalPath : path;
  const pluginDispatchUrl = pluginDispatchPath === originalPath ? target.originalUrl : url;
  if (
    !permalinkTarget &&
    !context.locals._permalinkRewrite &&
    !isBuiltInRoute &&
    !isReservedCorePath(pluginDispatchPath, pluginCtx)
  ) {
    const pluginRoute = await applyFilter(pluginCtx, 'request:route', { handled: false }, {
      request: context.request,
      url: pluginDispatchUrl,
      path: pluginDispatchPath,
      originalPath,
      effectivePath: path,
      db,
      options,
      env,
      capabilityRuntime: pluginCtx.capabilityRuntime,
      i18n,
      resolvedLocale,
    });
    if (pluginRoute?.handled && pluginRoute.response instanceof Response) {
      return await finalizeRequestResponse(pluginRoute.response, {
        request: context.request,
        pluginCtx,
        i18n,
        resolvedLocale,
        autoLocale,
      });
    }
  }

  // ── Content path whitelist ───────────────────────────────────────────────
  // Content-shaped URLs (default URL forms + the unified content entry) are
  // served only while they match the configured permalink patterns; once a
  // custom pattern is set, the old default URLs hard-404. Non-content paths
  // pass through (isContentPathAllowed returns true for them). Plugin routes
  // are exempt via the request-local route snapshot: request:route above already resolved
  // plugin paths (lazily registering configurable entry points), and a bare
  // plugin slug must not be mistaken for a deprecated default page form.
  // Internal rewrites set locals._permalinkRewrite before next(target), so
  // the rewrite target itself is not rejected here.
  if (
    !context.locals._permalinkRewrite &&
    !isPluginMatchedRoute &&
    !isContentPathAllowed(path, {
      permalinkPattern: postPattern,
      pagePattern,
      categoryPattern,
      frontPage: options.frontPage,
      frontArchive: options.frontArchive,
    })
  ) {
    return finalizeRequestResponse(new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 }), {
      request: context.request,
      pluginCtx,
      i18n,
      resolvedLocale,
      autoLocale,
    });
  }

  const shouldRunArchiveRenderHooks = isFrontendDocumentRequest(context.request, path)
    && !isPluginMatchedRoute;
  const archiveRenderContext = {
    request: context.request,
    requestUrl: context.request.url,
    path,
    options,
    pluginCtx,
    i18n,
    resolvedLocale,
    capabilityRuntime: pluginCtx.capabilityRuntime,
  };
  if (shouldRunArchiveRenderHooks) {
    await doHook(pluginCtx, 'archive:beforeRender', archiveRenderContext);
  }

  // Execute the route handler
  let response: Response;
  try {
    if (permalinkTarget) {
      context.locals._permalinkRewrite = true;
      // Original path that triggered the rewrite; contents/[cid].astro uses
      // it to tell "canonical custom-pattern URL" from "deprecated default
      // URL" before deciding on a canonical redirect.
      context.locals._permalinkSourcePath = path;
    }
    const internalTarget = permalinkTarget || target.routeTarget;
    response = internalTarget ? await next(internalTarget) : await next();
  } catch (err) {
    console.error({ event: 'route_handler_failed', path, error: err instanceof Error ? err.message : String(err) });
    response = new Response(i18n.t('core.error.server', {}, 'Server error'), { status: 500 });
  }
  if (response.status === 404) {
    // Only warn for admin paths (should never 404); info for everything else
    // (bots hitting non-existent routes is normal traffic noise).
    if (path.startsWith('/admin')) {
      console.warn({ event: 'admin_route_not_found', path, method: context.request.method });
    }
  }

  // Native admin forms submit directly to API routes. Convert their error
  // responses into a safe redirect with a one-time flash instead of leaving
  // the browser on an unstyled/blank API response. JSON and AJAX callers keep
  // the original machine-readable response.
  if (isAdminHtmlFormRequest(context.request) && path.startsWith('/api/admin/') && response.status >= 400) {
    const uid = await getAdminUserForFlash(context.request, options);
    if (uid) {
      let message: string | I18nMessage = response.status >= 500
        ? i18nMessage('admin.error.operationFailed', 'Operation failed')
        : i18nMessage('admin.error.invalidRequest', 'Invalid request');
      try {
        const body = await response.clone().text();
        let hasHeaderDescriptor = false;
        const responseCode = response.headers.get('X-Typecho-I18n-Code');
        const responseParams = response.headers.get('X-Typecho-I18n-Params');
        if (responseCode) {
          let variables: unknown;
          try { variables = responseParams ? JSON.parse(responseParams) : undefined; } catch { variables = undefined; }
          const descriptor = normalizeI18nMessage({
            key: responseCode,
            variables,
            fallbackText: body.trim() || undefined,
          });
          if (descriptor) {
            message = descriptor;
            hasHeaderDescriptor = true;
          }
        }
        if (body.trim()) {
          try {
            const parsed = JSON.parse(body) as { error?: unknown; code?: unknown; params?: unknown };
            if (typeof parsed.code === 'string') {
              const descriptor = normalizeI18nMessage({
                key: parsed.code,
                variables: parsed.params,
                fallbackText: typeof parsed.error === 'string' ? parsed.error : undefined,
              });
              if (descriptor) message = descriptor;
            } else if (typeof parsed.error === 'string') {
              message = parsed.error;
            }
          } catch {
            if (!hasHeaderDescriptor) message = body.trim();
          }
        }
      } catch { /* preserve generic message */ }
      response = await createAdminErrorRedirect(
        context.request,
        options,
        uid,
        message,
        adminFallbackForApiPath(path),
      );
    }
  }

  if (shouldRunArchiveRenderHooks) {
    await doHook(pluginCtx, 'archive:afterRender', { ...archiveRenderContext, response });
  }

  return finalizeRequestResponse(response, {
    request: context.request,
    pluginCtx,
    cacheKey,
    executionContext: context.locals.cfContext,
    i18n,
    resolvedLocale,
    autoLocale,
  });
});

/**
 * Paths that plugins MUST NOT be able to claim via request:route.
 * Hard-coded so a misbehaving plugin can never shadow the install
 * flow, login, or admin endpoints.
 */
export function isReservedCorePath(path: string, pluginCtx?: { activatedPlugins?: Set<string> }): boolean {
  // Collapse leading/interior duplicate slashes and decode percent-encoding
  // so spellings like `//admin/login` or `/%61dmin/login` cannot sneak past.
  const collapsed = path.replace(/\/+/g, '/');
  const decoded = decodePathnameForMatching(path);
  const decodedCollapsed = decoded.replace(/\/+/g, '/');
  const variants = [path, collapsed, decoded, decodedCollapsed];
  // Install, the admin shells, and the authentication endpoints stay reserved
  // even when a plugin registers an exact admin path with the same spelling.
  if (variants.some(variant => isReservedPluginAdminPath(variant))) return true;
  // Allow plugins to claim specific admin paths (registered via registerAdminPath)
  if (isPluginAdminPath(path, pluginCtx?.activatedPlugins)) return false;
  return variants.some(variant => (
    variant === '/install'
    || variant === '/api/install'
    || variant === '/admin'
    || variant.startsWith('/admin/')
    || variant === '/api/admin'
    || variant.startsWith('/api/admin/')
    || variant === '/api/users/login'
    || variant === '/api/users/logout'
    || variant === '/api/users/register'
    || variant === '/api/users/reset-password'
  ));
}

// Retire stale public responses after changes to visibility or pagination.
const PUBLIC_RESPONSE_CACHE_REVISION = '3';

function withCacheVersion(requestUrl: string, cacheVersion?: number, bundleName?: string): string {
  const url = normalizeCacheKeyUrl(requestUrl);
  url.searchParams.set('__typecho_cache', String(cacheVersion || 0));
  url.searchParams.set('__typecho_render', PUBLIC_RESPONSE_CACHE_REVISION);
  if (bundleName) url.searchParams.set('__typecho_i18n', bundleName);
  return url.toString();
}

function isFrontendDocumentRequest(request: Request, path: string): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (
    path === '/install' ||
    path === '/sitemap.xml' ||
    /^\/sitemap\/[1-9]\d*\.xml$/.test(path) ||
    path === '/robots.txt' ||
    path.endsWith('/feed.xml') ||
    path.startsWith('/admin') ||
    path.startsWith('/api/') ||
    (path === '/feed' || path.startsWith('/feed/')) ||
    path.startsWith('/usr/')
  ) return false;
  const accept = request.headers.get('accept');
  return !accept || accept.includes('text/html') || accept.includes('*/*');
}
