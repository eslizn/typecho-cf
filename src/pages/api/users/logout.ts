import type { APIRoute } from 'astro';
import {
  clearAuthCookieHeaders,
  generateRandomString,
  getAuthCookies,
  validateAuthToken,
} from '@/lib/auth';
import { getDb, schema } from '@/db';
import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { loadOptions } from '@/lib/options';
import { doHook, parseActivatedPlugins, setActivatedPlugins, type HookContext } from '@/lib/plugin';
import { getRequestCoreContextFromLocals } from '@/lib/context';
import { createCoreRequestI18n } from '@/lib/i18n-runtime';
import { createRequestCapabilityRuntime } from '@/lib/request-capability';

/**
 * Logout — POST only to actually clear cookies. The CSRF risk of clearing
 * cookies on GET (image-tag forced logout) is real, so the GET handler
 * is preserved as a no-op redirect for backwards compatible link targets
 * but never modifies session state.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  const core = getRequestCoreContextFromLocals(locals);
  const i18n = core?.i18n ?? createCoreRequestI18n(request).i18n;
  let options = core?.options;
  const db = core?.db ?? (env.DB ? getDb(env.DB) : null);
  if (!options && db) {
    options = await loadOptions(db);
  }

  const allowedOrigins = new Set<string>([new URL(request.url).origin]);
  if (options?.siteUrl) {
    try { allowedOrigins.add(new URL(options.siteUrl).origin); } catch { /* ignore invalid siteUrl */ }
  }
  const source = request.headers.get('origin') || request.headers.get('referer');
  if (source) {
    try {
      if (!allowedOrigins.has(new URL(source).origin)) {
        return new Response(i18n.t('core.error.forbidden', {}, 'Forbidden'), { status: 403 });
      }
    } catch {
      return new Response(i18n.t('core.error.forbidden', {}, 'Forbidden'), { status: 403 });
    }
  }

  // Rotate authCode server-side so any stolen/copied session cookie is revoked
  // immediately instead of remaining valid after logout.
  const { token } = getAuthCookies(request.headers.get('cookie'));
  if (token && options?.secret && env.DB) {
    try {
      const primaryDb = getDb(env.DB, 'first-primary');
      const auth = await validateAuthToken(token, options.secret, primaryDb);
      if (auth) {
        await primaryDb
          .update(schema.users)
          .set({ authCode: generateRandomString(32) })
          .where(eq(schema.users.uid, auth.uid));
      }
    } catch {
      // Cookie clearing must still succeed even if server-side rotation fails.
    }
  }

  const cookieHeaders = clearAuthCookieHeaders(request);
  const pluginCtx: HookContext = core?.pluginCtx ?? { activatedPlugins: new Set<string>() };
  if (!core && db && options) {
    await setActivatedPlugins(pluginCtx, parseActivatedPlugins(options.activatedPlugins as string | undefined));
    pluginCtx.capabilityRuntime = createRequestCapabilityRuntime({
      request,
      db,
      options,
      activatedPlugins: pluginCtx.activatedPlugins,
      activationGeneration: pluginCtx.activationGeneration,
    });
  }
  await doHook(pluginCtx, 'user:logout', { request }, {
    capabilityRuntime: pluginCtx.capabilityRuntime,
  });
  const headers = new Headers();
  headers.set('Location', '/');
  for (const cookie of cookieHeaders) {
    headers.append('Set-Cookie', cookie);
  }
  return new Response(null, { status: 302, headers });
};

export const GET: APIRoute = async () => {
  // GET logout kept for backward compat — DOES NOT clear cookies to prevent
  // CSRF logout via <img src=...>. Use POST /api/users/logout for actual logout.
  return new Response(null, {
    status: 302,
    headers: { Location: '/' },
  });
};
