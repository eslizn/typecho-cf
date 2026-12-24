import type { APIRoute } from 'astro';
import { getDb, schema } from '@/db';
import { loadOptions } from '@/lib/options';
import { getAuthCookies, hasPermission, validateAuthToken, validateCommentToken, timeSafeEqual } from '@/lib/auth';
import { setActivatedPlugins, parseActivatedPlugins, applyFilter, doHook, type HookContext } from '@/lib/plugin';
import { invalidateSiteCache } from '@/lib/cache';
import { getClientIp, getRequestCoreContextFromLocals, getRequestI18n } from '@/lib/context';
import { buildPermalink } from '@/lib/content';
import { isCommentAutoClosed } from '@/lib/content-visibility';
import { verifyContentPasswordCookie } from '@/lib/content-password';
import { buildUnapprovedCommentCookieHeader } from '@/lib/pending-comment';
import { decodePathnameForMatching } from '@/lib/permalink-pattern';
import { normalizeHttpUrl } from '@/lib/url';
import { isSameOriginRequest } from '@/lib/admin-auth';
import { eq, and, getTableColumns, sql } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { REQUEST_BODY_LIMITS } from '@/lib/constants';
import { InputError, inputErrorMessage, readBoundedFormData } from '@/lib/input';
import { trackSlidingWindow } from '@/lib/login-rate-limit';
import { validateFilteredComment, WriteFilterError } from '@/lib/write-filter';
import { textError } from '@/lib/http';
import { i18nMessage } from '@/lib/i18n';
import { permalinkCategorySql } from '@/lib/permalink-category';

const COMMENT_IP_RATE_LIMIT = { windowSeconds: 60, maxRequests: 10 } as const;
const CONTENT_PASSWORD_RATE_LIMIT = { windowSeconds: 60, maxRequests: 10 } as const;

export const POST: APIRoute = async ({ request, locals }) => {
  const core = getRequestCoreContextFromLocals(locals);
  const db = core?.db ?? getDb(env.DB);
  const options = core?.options ?? await loadOptions(db);
  let i18n = core?.i18n ?? getRequestI18n(request, options);
  const error = (status: number, key: string, variables: Record<string, string | number> = {}, fallback = key) =>
    textError(status, i18nMessage(key, fallback, variables), undefined, i18n);

  if (!isSameOriginRequest(request, options.siteUrl || '')) {
    return error(403, 'core.error.forbidden', {}, 'Forbidden');
  }
  const requestReferer = request.headers.get('referer');
  if (requestReferer && !isTrustedCommentReferer(requestReferer, options.siteUrl || '')) {
    return error(403, 'comment.refererInvalid', {}, 'The comment source URL is invalid.');
  }

  // Load activated plugins
  const pluginCtx: HookContext = core?.pluginCtx ?? { activatedPlugins: new Set<string>() };
  if (!core) {
    const activatedIds = parseActivatedPlugins(options.activatedPlugins as string | undefined);
    await setActivatedPlugins(pluginCtx, activatedIds);
  }
  i18n = core?.i18n ?? getRequestI18n(request, options, pluginCtx.activatedPlugins);
  pluginCtx.i18n = i18n;

  let formData: FormData;
  try {
    formData = await readBoundedFormData(request, REQUEST_BODY_LIMITS.publicForm);
  } catch (error) {
    if (error instanceof InputError) return textError(error.status, inputErrorMessage(error), undefined, i18n);
    throw error;
  }
  const rawCid = formData.get('cid')?.toString()?.trim() || '';
  const rawParent = formData.get('parent')?.toString()?.trim() || '';
  const cid = /^\d+$/.test(rawCid) ? Number.parseInt(rawCid, 10) : 0;
  let parent = 0;
  if (rawParent && rawParent !== '0') {
    if (!/^\d+$/.test(rawParent)) {
      return error(400, 'comment.parentNotFound', {}, 'The parent comment does not exist.');
    }
    parent = Number.parseInt(rawParent, 10);
  }
  if (parent > 0 && !options.commentsThreaded) {
    return error(400, 'comment.parentNotFound', {}, 'The parent comment does not exist.');
  }
  const text = formData.get('text')?.toString()?.trim() || '';
  let author = formData.get('author')?.toString()?.trim() || '';
  let mail = formData.get('mail')?.toString()?.trim() || '';
  let url = formData.get('url')?.toString()?.trim() || '';

  if (!cid || !text) {
    return error(400, 'comment.textRequired', {}, 'Comment text is required.');
  }

  // Limit comment text length
  if (text.length > 10000) {
    return error(400, 'comment.textTooLong', {}, 'Comment text is too long.');
  }

  // Content lookup and optional session validation are independent.
  const cookieHeader = request.headers.get('cookie');
  const { token } = getAuthCookies(cookieHeader);
  const [[content], authResult] = await Promise.all([
    db.select({ ...getTableColumns(schema.contents), category: permalinkCategorySql(options.permalinkPattern) })
      .from(schema.contents).where(eq(schema.contents.cid, cid)).limit(1),
    token && options.secret
      ? validateAuthToken(token, options.secret, getDb(env.DB, 'first-primary'))
      : Promise.resolve(null),
  ]);

  if (!content) {
    return error(404, 'comment.contentNotFound', {}, 'The post does not exist.');
  }

  let userId = 0;
  const ownerId = content.authorId || 0;
  let isPrivilegedCommenter = false;

  if (authResult) {
    userId = authResult.uid;
    // Logged-in users always comment under their account identity without
    // falling back to unvalidated form fields.
    author = authResult.user.screenName || authResult.user.name || '';
    mail = authResult.user.mail || '';
    url = authResult.user.url || '';
    isPrivilegedCommenter = hasPermission(authResult.user.group || 'visitor', 'editor')
      || (userId > 0 && userId === ownerId);
  }

  const isOwnPrivatePost =
    content.type === 'post' &&
    content.status === 'private' &&
    userId > 0 &&
    userId === ownerId;
  const isPublicContent =
    (content.type === 'post' || content.type === 'page') &&
    (content.status === 'publish' || content.status === 'hidden');
  if (!isPublicContent && !isOwnPrivatePost) {
    return error(403, 'comment.targetUnavailable', {}, 'Comments are not available for this content.');
  }

  // Scheduled posts are not public yet; do not accept comments before they
  // become visible to anonymous visitors.
  if ((content.created ?? 0) > Math.floor(Date.now() / 1000)) {
    return error(403, 'comment.targetUnavailable', {}, 'Comments are not available for this content.');
  }

  if (content.allowComment !== '1') {
    return error(403, 'comment.closed', {}, 'Comments are closed.');
  }

  const ip = getClientIp(request);

  // CSRF: token must be present, cid-bound, and valid for the target
  // post — for both anonymous and logged-in commenters. Run this before
  // password/impersonation/moderation queries so forged requests fail fast
  // without leaking parentComment existence or paying extra D1 reads.
  if (options.commentsAntiSpam) {
    const submittedToken = formData.get('_')?.toString() || '';
    const valid = submittedToken
      ? await validateCommentToken(submittedToken, options.secret as string, cid)
      : false;
    if (!valid) {
      return error(403, 'comment.csrfFailed', {}, 'Comment verification failed.');
    }
  }

  // Encrypted-post gate: allow commenting for the post author/editors, or when
  // the visitor unlocked the content via the signed HttpOnly cookie (or supplied
  // the matching password directly for API compatibility).
  if (content.password && !isPrivilegedCommenter) {
    const unlockedByCookie = !!options.secret
      ? await verifyContentPasswordCookie(cookieHeader, String(options.secret), cid, content.password)
      : false;
    if (!unlockedByCookie) {
      if (ip && !trackSlidingWindow(`content-pwd:${ip}:${cid}`, CONTENT_PASSWORD_RATE_LIMIT)) {
        return error(429, 'core.error.rateLimited', {}, 'Too many requests. Please try again later.');
      }
      const suppliedPassword = formData.get('password')?.toString() || '';
      const unlockedByForm = !!suppliedPassword && timeSafeEqual(suppliedPassword, content.password);
      if (!unlockedByForm) {
        return error(403, 'comment.passwordRequired', {}, 'The correct post password is required to comment.');
      }
    }
  }

  // Check if comments are auto-closed due to age
  if (isCommentAutoClosed(content.created, options)) {
    return error(403, 'comment.autoClosed', {}, 'Comments are closed because this post is too old.');
  }

  // Cross-post in-isolate IP burst limit (distinct from the per-article D1 cooldown).
  if (!isPrivilegedCommenter && ip && !trackSlidingWindow(`comment:${ip}`, COMMENT_IP_RATE_LIMIT)) {
    return textError(
      429,
      i18nMessage('core.error.rateLimited', 'Too many requests. Please try again later.'),
      { 'Retry-After': String(COMMENT_IP_RATE_LIMIT.windowSeconds) },
      i18n,
    );
  }

  const contentUrl = buildPermalink(
    content,
    options.siteUrl || '',
    options.permalinkPattern as string | undefined,
    options.pagePattern as string | undefined,
    options.timezone,
  );
  const contentPath = contentUrl.startsWith('http')
    ? new URL(contentUrl).pathname
    : contentUrl;

  // Validate for anonymous users
  if (!userId) {
    if (!author) {
      return error(400, 'comment.authorRequired', {}, 'Please enter your name.');
    }
    if (options.commentsRequireMail && !mail) {
      return error(400, 'comment.emailRequired', {}, 'Please enter your email address.');
    }
    if (options.commentsRequireURL && !url) {
      return error(400, 'comment.websiteRequired', {}, 'Please enter your website URL.');
    }
    // Basic email format validation
    if (mail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
      return error(400, 'comment.emailInvalid', {}, 'The email address is invalid.');
    }
    // Reject anonymous impersonation of any registered user's username or nickname.
    const [impersonated] = await db
      .select({ uid: schema.users.uid })
      .from(schema.users)
      .where(sql`LOWER(${schema.users.name}) = LOWER(${author}) OR LOWER(${schema.users.screenName}) = LOWER(${author})`)
      .limit(1);
    if (impersonated) {
      return error(403, 'comment.authorReserved', {}, 'This name is reserved by a registered user. Please sign in or use a different name.');
    }
  }

  if (url) {
    const normalizedUrl = normalizeHttpUrl(url);
    if (normalizedUrl === null) {
      return error(400, 'comment.websiteInvalid', {}, 'The website URL is invalid.');
    }
    url = normalizedUrl;
  }

  const isStaticFrontPage = content.type === 'page' && options.frontPage === `page:${cid}`;
  // Check referer URL matches the content's URL (anti-spam: ensure comment came from a real page view)
  if (options.commentsCheckReferer) {
    const referer = request.headers.get('referer');
    const matchesContent = isMatchingCommentReferer(referer, options.siteUrl || '', contentPath);
    const matchesFrontPage = isStaticFrontPage && isMatchingCommentReferer(referer, options.siteUrl || '', '/');
    if (!matchesContent && !matchesFrontPage) {
      return error(403, 'comment.refererInvalid', {}, 'The comment source URL is invalid.');
    }
  }

  // These moderation checks depend on normalized identity, but not on each
  // other. Execute only the enabled checks and share one latency wave.
  const [recentComment, approved, parentComment] = await Promise.all([
    options.commentsPostIntervalEnable && !isPrivilegedCommenter
      ? db
      .select({ created: schema.comments.created })
      .from(schema.comments)
      .where(and(
        eq(schema.comments.cid, cid),
        eq(schema.comments.ip, ip)
      ))
      .orderBy(sql`${schema.comments.created} DESC`)
      .limit(1)
      : Promise.resolve([]),
    options.commentsWhitelist && !isPrivilegedCommenter && author.length > 0 && mail.length > 0
      ? db.query.comments.findFirst({
          where: and(
            eq(schema.comments.author, author),
            eq(schema.comments.mail, mail),
            eq(schema.comments.status, 'approved')
          ),
        })
      : Promise.resolve(null),
    parent > 0
      ? db.query.comments.findFirst({
          where: and(
            eq(schema.comments.coid, parent),
            eq(schema.comments.cid, cid),
            eq(schema.comments.status, 'approved')
          ),
        })
      : Promise.resolve(null),
  ]);

  const minIntervalSeconds = options.commentsPostInterval ?? 60;
  if (options.commentsPostIntervalEnable && !isPrivilegedCommenter && recentComment[0]) {
    const elapsed = Math.floor(Date.now() / 1000) - (recentComment[0].created || 0);
    if (elapsed < minIntervalSeconds) {
      return error(429, 'comment.rateLimited', { seconds: minIntervalSeconds - elapsed }, 'Comments are being posted too quickly. Try again in {seconds} seconds.');
    }
  }

  // Determine comment status — editors/admins and the content author bypass
  // moderation and whitelist gates, matching upstream Typecho.
  let status = 'approved';
  if (!isPrivilegedCommenter) {
    if (options.commentsRequireModeration) {
      status = 'waiting';
    } else if (options.commentsWhitelist && !approved) {
      status = 'waiting';
    }
  }

  if (parent > 0 && !parentComment) {
    return error(400, 'comment.parentNotFound', {}, 'The parent comment does not exist.');
  }

  const now = Math.floor(Date.now() / 1000);
  const agent = request.headers.get('user-agent') || '';

  // Insert comment
  let commentData: Record<string, unknown> = {
    cid,
    created: now,
    author,
    authorId: userId,
    ownerId,
    mail,
    url,
    ip,
    agent,
    text,
    type: 'comment',
    status,
    parent,
  };
  const protectedCommentData = { ...commentData };

  // Apply comment:beforeSave filter — plugins can modify/reject comment data before save.
  // G6-5: catch plugin failures and convert to a 403 reject reason
  // rather than letting them surface as a 500 to the commenter.
  try {
    const filtered = await applyFilter(pluginCtx, 'comment:beforeSave', commentData, {
      request, formData, db, options, isLoggedIn: !!userId, i18n,
      capabilityRuntime: pluginCtx.capabilityRuntime,
    });
    commentData = validateFilteredComment(protectedCommentData, filtered, i18n);
  } catch (err) {
    if (err instanceof WriteFilterError) {
      return new Response(err.message, { status: 400 });
    }
    console.error({
      event: 'comment_filter_failed',
      errorType: err instanceof Error ? err.name : 'UnknownError',
    });
    return error(503, 'comment.pluginFailed', {}, 'A plugin failed while processing the comment. Please try again later.');
  }

  // Check if any plugin rejected the comment (e.g. captcha verification failed)
  if (commentData._rejected) {
    const reason = String(commentData._rejected);
    delete commentData._rejected;
    return new Response(reason, { status: 403 });
  }

  const rawFilteredUrl = typeof commentData.url === 'string' ? commentData.url.trim() : '';
  commentData.url = rawFilteredUrl ? (normalizeHttpUrl(rawFilteredUrl) || '') : '';
  const finalStatus = commentData.status;

  const writeStatements: any[] = [
    db.insert(schema.comments)
      .select(sql`
        SELECT NULL, ${cid}, ${now}, ${String(commentData.author)}, ${userId}, ${ownerId},
          ${String(commentData.mail)}, ${String(commentData.url)}, ${ip}, ${agent},
          ${String(commentData.text)}, 'comment', ${String(finalStatus)}, ${parent}
        WHERE EXISTS (
          SELECT 1 FROM ${schema.contents}
          WHERE ${schema.contents.cid} = ${cid}
        )
      `)
      .returning({ coid: schema.comments.coid }),
  ];
  if (finalStatus === 'approved') {
    writeStatements.push(
      db.update(schema.contents)
        .set({ commentsNum: sql`COALESCE(${schema.contents.commentsNum}, 0) + 1` })
        .where(eq(schema.contents.cid, cid)),
    );
  }
  const [inserted] = await db.batch(writeStatements as [any, ...any[]]);
  if (!inserted.length) return error(404, 'comment.contentNotFound', {}, 'The post does not exist.');
  const newCoid = inserted[0].coid;
  commentData.coid = newCoid;

  // Trigger comment:afterCreate hook — plugins can act after comment saved
  await doHook(pluginCtx, 'comment:afterCreate', commentData, {
    capabilityRuntime: pluginCtx.capabilityRuntime,
  });
  if (parent > 0) {
    await doHook(pluginCtx, 'comment:reply', commentData, {
      parent,
      capabilityRuntime: pluginCtx.capabilityRuntime,
    });
  }

  if (finalStatus === 'approved') {
    await invalidateSiteCache(db);
  }

  // Redirect back to the newly posted comment. Waiting comments also receive a
  // signed HttpOnly cookie so the submitter sees their own pending comment
  // immediately without polluting public edge cache.
  const canShowPending = finalStatus === 'waiting' && !!options.secret;
  const anchor = (finalStatus === 'approved' || canShowPending) ? `comment-${newCoid}` : 'comments';
  let targetCommentPage: number | null | undefined;
  if (finalStatus === 'approved' && options.commentsPageBreak && (!options.commentsThreaded || parent === 0)) {
    const pageSize = Math.min(100, Math.max(1, Math.trunc(Number(options.commentsPageSize)) || 20));
    const order = options.commentsOrder === 'DESC' ? 'DESC' : 'ASC';
    const display = options.commentsPageDisplay === 'first' ? 'first' : 'last';
    const showCommentOnly = !!options.commentsShowCommentOnly;
    const baseConditions = [
      eq(schema.comments.cid, cid),
      eq(schema.comments.status, 'approved'),
      ...(showCommentOnly ? [eq(schema.comments.type, 'comment')] : []),
    ];
    if (options.commentsThreaded) {
      baseConditions.push(eq(schema.comments.parent, 0));
    }
    const [countRow] = await db
      .select({ count: sql<number>`count(*)` })
      .from(schema.comments)
      .where(and(...baseConditions));
    const totalPages = Math.max(1, Math.ceil(Number(countRow?.count ?? 1) / pageSize));
    const defaultPage = display === 'last' ? totalPages : 1;
    const landedPage = order === 'DESC' ? 1 : totalPages;
    targetCommentPage = landedPage === defaultPage ? null : landedPage;
  }

  const basePath = `${contentPath}#${anchor}`;
  const redirectUrl = buildCommentRedirectUrl(
    requestReferer,
    options.siteUrl || '',
    request.url,
    basePath,
    anchor,
    targetCommentPage,
  );
  const headers = new Headers({ Location: redirectUrl });
  if (canShowPending) {
    const pendingCookie = await buildUnapprovedCommentCookieHeader(
      cookieHeader,
      String(options.secret),
      cid,
      newCoid,
      request,
    );
    headers.append('Set-Cookie', pendingCookie);
  }
  return new Response(null, {
    status: 302,
    headers,
  });
};

function normalizePathWithoutTrailingSlash(pathname: string): string {
  const decoded = decodePathnameForMatching(pathname);
  if (decoded === '/') return decoded;
  return decoded.replace(/\/+$/, '');
}

function isTrustedCommentReferer(referer: string | null, siteUrl: string): boolean {
  if (!referer || !siteUrl) return false;
  try {
    return new URL(referer).origin === new URL(siteUrl).origin;
  } catch {
    return false;
  }
}

function isMatchingCommentReferer(referer: string | null, siteUrl: string, contentPath: string): boolean {
  if (!isTrustedCommentReferer(referer, siteUrl)) return false;
  try {
    const refPath = normalizePathWithoutTrailingSlash(new URL(referer!).pathname);
    const expectedPath = normalizePathWithoutTrailingSlash(contentPath);
    if (refPath === expectedPath) return true;
    const prefix = expectedPath === '/' ? '/comment-page-' : `${expectedPath}/comment-page-`;
    return refPath.startsWith(prefix);
  } catch {
    return false;
  }
}

function buildCommentRedirectUrl(
  referer: string | null,
  siteUrl: string,
  requestUrl: string,
  fallback: string,
  anchor: string,
  targetCommentPage?: number | null,
): string {
  let targetUrl: URL;
  try {
    const trustedOrigins = new Set([new URL(requestUrl).origin]);
    if (siteUrl) trustedOrigins.add(new URL(siteUrl).origin);
    if (referer) {
      const refUrl = new URL(referer);
      targetUrl = trustedOrigins.has(refUrl.origin)
        ? refUrl
        : new URL(fallback, requestUrl);
    } else {
      targetUrl = new URL(fallback, requestUrl);
    }
  } catch {
    return fallback;
  }

  if (targetCommentPage === null) {
    targetUrl.searchParams.delete('commentPage');
  } else if (typeof targetCommentPage === 'number' && targetCommentPage > 0) {
    targetUrl.searchParams.set('commentPage', String(targetCommentPage));
  }
  return `${targetUrl.pathname}${targetUrl.search}#${anchor}`;
}
