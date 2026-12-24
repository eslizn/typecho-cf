import type { APIRoute } from 'astro';
import { eq, getTableColumns } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { getDb, schema } from '@/db';
import { loadOptions } from '@/lib/options';
import { getAuthCookies, timeSafeEqual, validateAuthToken } from '@/lib/auth';
import { isSameOriginRequest } from '@/lib/admin-auth';
import { buildPermalink } from '@/lib/content';
import { canViewContent } from '@/lib/content-visibility';
import { buildContentPasswordCookieHeader } from '@/lib/content-password';
import { getClientIp, getRequestCoreContextFromLocals, getRequestI18n } from '@/lib/context';
import { REQUEST_BODY_LIMITS } from '@/lib/constants';
import { InputError, inputErrorMessage, parsePositiveInteger, readBoundedFormData } from '@/lib/input';
import { trackSlidingWindow } from '@/lib/login-rate-limit';
import { permalinkCategorySql } from '@/lib/permalink-category';
import { textError } from '@/lib/http';
import { i18nMessage } from '@/lib/i18n';

const CONTENT_PASSWORD_RATE_LIMIT = { windowSeconds: 60, maxRequests: 10 } as const;

function resolveSafeRedirect(
  requested: string | null,
  fallbackPath: string,
  siteOrigin: string,
): URL {
  const base = new URL(fallbackPath, siteOrigin || 'https://localhost');
  if (!requested) return base;
  try {
    const candidate = new URL(requested, base.origin);
    if (candidate.origin === base.origin && candidate.pathname.startsWith('/') && !candidate.pathname.startsWith('//')) {
      return candidate;
    }
  } catch {
    // Fall back to canonical content permalink
  }
  return base;
}

export const POST: APIRoute = async ({ request, locals }) => {
  const core = getRequestCoreContextFromLocals(locals);
  const db = core?.db ?? getDb(env.DB);
  const options = core?.options ?? await loadOptions(db);
  const i18n = core?.i18n ?? getRequestI18n(request, options);

  if (!isSameOriginRequest(request, options.siteUrl || '')) {
    return textError(403, i18nMessage('core.error.forbidden', 'Forbidden'), undefined, i18n);
  }

  let formData: FormData;
  try {
    formData = await readBoundedFormData(request, REQUEST_BODY_LIMITS.publicForm);
  } catch (err) {
    if (err instanceof InputError) return textError(err.status, inputErrorMessage(err), undefined, i18n);
    throw err;
  }

  const cid = parsePositiveInteger(formData.get('cid')?.toString() || '');
  const password = formData.get('password')?.toString() || '';
  const requestedRedirect = formData.get('redirect')?.toString()?.trim() || null;

  if (!cid) {
    return textError(400, i18nMessage('core.error.badRequest', 'Bad Request'), undefined, i18n);
  }

  const ip = getClientIp(request);
  if (ip && !trackSlidingWindow(`content-pwd:${ip}:${cid}`, CONTENT_PASSWORD_RATE_LIMIT)) {
    return textError(
      429,
      i18nMessage('core.error.rateLimited', 'Too many requests. Please try again later.'),
      { 'Retry-After': String(CONTENT_PASSWORD_RATE_LIMIT.windowSeconds) },
      i18n,
    );
  }

  const cookieHeader = request.headers.get('cookie');
  const { token } = getAuthCookies(cookieHeader);
  const [[content], authResult] = await Promise.all([
    db.select({ ...getTableColumns(schema.contents), category: permalinkCategorySql(options.permalinkPattern) })
      .from(schema.contents)
      .where(eq(schema.contents.cid, cid))
      .limit(1),
    token && options.secret
      ? validateAuthToken(token, String(options.secret), getDb(env.DB, 'first-primary'))
      : Promise.resolve(null),
  ]);

  if (
    !content
    || (content.type !== 'post' && content.type !== 'page' && content.type !== 'post_draft' && content.type !== 'page_draft')
    || !canViewContent(content, { isLoggedIn: !!authResult, uid: authResult?.uid })
  ) {
    return textError(404, i18nMessage('core.error.notFound', 'Not Found'), undefined, i18n);
  }

  const canonicalUrl = buildPermalink(
    content,
    options.siteUrl || '',
    options.permalinkPattern as string | undefined,
    options.pagePattern as string | undefined,
    options.timezone,
  );
  const origin = (() => {
    try {
      return new URL(options.siteUrl || request.url).origin;
    } catch {
      return 'https://localhost';
    }
  })();
  const targetUrl = resolveSafeRedirect(requestedRedirect, canonicalUrl, origin);
  targetUrl.searchParams.delete('password');

  if (!content.password) {
    targetUrl.searchParams.delete('password_error');
    return new Response(null, {
      status: 302,
      headers: { Location: `${targetUrl.pathname}${targetUrl.search}` },
    });
  }

  if (timeSafeEqual(password, content.password)) {
    targetUrl.searchParams.delete('password_error');
    const headers = new Headers({ Location: `${targetUrl.pathname}${targetUrl.search}` });
    if (options.secret) {
      const setCookie = await buildContentPasswordCookieHeader(
        cookieHeader,
        String(options.secret),
        content.cid,
        content.password,
        request,
      );
      headers.append('Set-Cookie', setCookie);
    }
    return new Response(null, { status: 302, headers });
  }

  targetUrl.searchParams.set('password_error', '1');
  return new Response(null, {
    status: 302,
    headers: { Location: `${targetUrl.pathname}${targetUrl.search}` },
  });
};
