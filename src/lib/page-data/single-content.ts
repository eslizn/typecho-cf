import { eq, and, desc, asc, lt, gt, ne, or, isNull, inArray, sql } from 'drizzle-orm';
import { schema, type Database } from '@/db';
import { buildPermalink, buildCategoryLink, buildTagLink } from '@/lib/content';
import { permalinkCategorySql } from '@/lib/permalink-category';
import { renderMarkdownFiltered, stripHtmlTags } from '@/lib/markdown';
import { generateCommentToken, hasPermission, timeSafeEqual } from '@/lib/auth';
import { verifyContentPasswordCookie } from '@/lib/content-password';
import { getUnapprovedCommentIds } from '@/lib/pending-comment';
import { loadCommentPage, type CommentRow } from '@/lib/comment-page';
import { INTERNAL_PLUGIN_FIELD_PREFIX } from '@/lib/constants';
import { D1_SAFE_IN_LIST_SIZE } from '@/lib/d1-limits';
import type { RequestContext } from '@/lib/context';
import { doHook } from '@/lib/plugin';
import { canViewContent, isCommentAutoClosed, publishedPostCondition } from '@/lib/content-visibility';
import { escapeHtml } from '@/lib/escape';
import type { ThemePostProps, ThemePageProps } from '@/lib/theme-props';
import { buildCommentOptions, buildCommentTree, buildGravatarMap } from './comments';
import {
  filterContentRow,
  filterContentTitle,
  getRequestI18n,
  loadCachedCategoryDirectoryMap,
  loadCommon,
  type ContentRow,
  type ContentTermEntry,
} from './common';

function mapPublicCustomFields(
  rows: Array<typeof schema.fields.$inferSelect>,
): Record<string, string | number> {
  const fields: Record<string, string | number> = {};
  for (const row of rows) {
    if (!row.name || row.name.startsWith(INTERNAL_PLUGIN_FIELD_PREFIX)) continue;
    if (row.type === 'int') {
      fields[row.name] = row.int_value ?? 0;
    } else if (row.type === 'float') {
      fields[row.name] = row.float_value ?? 0;
    } else {
      fields[row.name] = row.str_value ?? '';
    }
  }
  return fields;
}

function buildMetaDescription(html: string, maxLength = 200): string {
  const plain = stripHtmlTags(html).replace(/\s+/g, ' ').trim();
  return plain.length > maxLength ? `${plain.slice(0, maxLength)}...` : plain;
}

// ─── Post detail ────────────────────────────────────────────────────────

export interface PreparePostResult {
  props: ThemePostProps;
  /** If set, the page route should return this Response instead */
  redirect?: never;
}

/**
 * Optional overrides for authenticated single-content previews.
 *
 * `allowPreview` is intentionally an explicit opt-in: the normal public
 * content routes must continue enforcing draft/private visibility. Preview
 * callers are responsible for authenticating and authorizing the request
 * before using this flag.
 */
export interface SingleContentOptions {
  allowPreview?: boolean;
  permalink?: string;
  categories?: ContentTermEntry[];
  tags?: ContentTermEntry[];
  cookieHeader?: string | null;
  passwordError?: boolean;
}

async function resolvePasswordAccess(
  ctx: RequestContext,
  contentRow: ContentRow,
  suppliedPassword: string | null,
  singleOptions: SingleContentOptions,
): Promise<{ hasPassword: boolean; passwordVerified: boolean; isPasswordLocked: boolean; passwordError: boolean }> {
  const hasPassword = !!contentRow.password;
  if (!hasPassword) {
    return { hasPassword: false, passwordVerified: false, isPasswordLocked: false, passwordError: false };
  }
  const canBypass = !!ctx.isLoggedIn && !!ctx.user && (
    ctx.user.uid === contentRow.authorId
    || hasPermission(ctx.user.group || 'visitor', 'editor')
  );
  const verifiedByQuery = !!suppliedPassword && timeSafeEqual(suppliedPassword, contentRow.password as string);
  const verifiedByCookie = !canBypass && !verifiedByQuery && !!singleOptions.cookieHeader && !!ctx.options.secret
    ? await verifyContentPasswordCookie(
        singleOptions.cookieHeader,
        String(ctx.options.secret),
        contentRow.cid,
        contentRow.password as string,
      )
    : false;
  const passwordVerified = canBypass || verifiedByQuery || verifiedByCookie;
  const isPasswordLocked = !passwordVerified;
  const passwordError = isPasswordLocked && (!!singleOptions.passwordError || (!!suppliedPassword && !verifiedByQuery));
  return { hasPassword, passwordVerified, isPasswordLocked, passwordError };
}

export async function mergePendingComments(
  db: Database,
  cid: number,
  rows: CommentRow[],
  cookieHeader: string | null | undefined,
  secret: string | undefined,
  order: 'ASC' | 'DESC',
): Promise<CommentRow[]> {
  if (!cookieHeader || !secret) return rows;
  const pendingCoids = await getUnapprovedCommentIds(cookieHeader, secret, cid);
  if (pendingCoids.length === 0) return rows;
  const existingIds = new Set(rows.map(row => row.coid));
  const missingIds = pendingCoids.filter(id => !existingIds.has(id));
  if (missingIds.length === 0) return rows;

  const pendingRows = await db.select().from(schema.comments)
    .where(and(
      eq(schema.comments.cid, cid),
      eq(schema.comments.status, 'waiting'),
      inArray(schema.comments.coid, missingIds),
    ));
  if (pendingRows.length === 0) return rows;

  const merged = [...rows, ...pendingRows];
  merged.sort((a, b) => {
    const timeDiff = (a.created || 0) - (b.created || 0);
    if (timeDiff !== 0) return order === 'DESC' ? -timeDiff : timeDiff;
    return order === 'DESC' ? b.coid - a.coid : a.coid - b.coid;
  });
  return merged;
}

export async function preparePostData(
  ctx: RequestContext,
  cidNum: number,
  requestUrl: string,
  suppliedPassword: string | null,
  preloadedRow?: ContentRow | null,
  singleOptions: SingleContentOptions = {},
): Promise<ThemePostProps | Response> {
  const { db, options, urls, user, isLoggedIn } = ctx;

  const contentRow = preloadedRow !== undefined
    ? preloadedRow
    : await db.query.contents.findFirst({
        where: eq(schema.contents.cid, cidNum),
      });

  if (!contentRow) return new Response(getRequestI18n(ctx).t('core.error.notFound', {}, 'Not Found'), { status: 404 });

  // Only posts and their draft rows render through the post template.
  // Attachments keep metadata JSON in `text`; revisions are editor-only
  // children. Neither may be exposed as a public article.
  if (contentRow.type !== 'post' && contentRow.type !== 'post_draft') {
    return new Response(getRequestI18n(ctx).t('core.error.notFound', {}, 'Not Found'), { status: 404 });
  }

  if (!singleOptions.allowPreview && !canViewContent(contentRow, { isLoggedIn, uid: user?.uid })) {
    return new Response(getRequestI18n(ctx).t('core.error.notFound', {}, 'Not Found'), { status: 404 });
  }

  const singleLifecycle = {
    archiveType: 'single',
    requestUrl,
    path: new URL(requestUrl).pathname,
    params: { cid: contentRow.cid, type: contentRow.type || 'post' },
    options,
    urls,
    user,
    capabilityRuntime: ctx.capabilityRuntime,
  };
  await doHook(ctx, 'archive:init', singleLifecycle);
  await doHook(ctx, 'archive:single', singleLifecycle);

  const displayContentRow = await filterContentRow(ctx, contentRow, 'single');
  const { hasPassword, passwordVerified, isPasswordLocked, passwordError } = await resolvePasswordAccess(
    ctx,
    contentRow,
    suppliedPassword,
    singleOptions,
  );
  const displayTitle = isPasswordLocked
    ? getRequestI18n(ctx).t('core.content.passwordProtectedTitle', {}, 'This content is password protected')
    : await filterContentTitle(
        ctx,
        displayContentRow.title || getRequestI18n(ctx).t('core.content.untitled', {}, 'Untitled'),
        displayContentRow,
      );

  const emptyCommentPage = {
    rows: [],
    pagination: {
      enabled: false,
      currentPage: 1,
      totalPages: 1,
      totalComments: 0,
      pageSize: Number(options.commentsPageSize) || 20,
      pages: [1],
      pageUrls: {},
      prevUrl: null,
      nextUrl: null,
    },
    replyLinks: undefined,
  };
  const unprotectedPostCondition = or(isNull(schema.contents.password), eq(schema.contents.password, ''));

  // Keep all content-specific reads in one D1 round trip while the common
  // chrome data loads independently.
  const [
    common,
    [
      authorRows,
      relatedMetas,
      prevPostRows,
      nextPostRows,
      fieldRows,
    ],
    commentPage,
  ] = await Promise.all([
    loadCommon(ctx, requestUrl),
    db.batch([
      db
        .select({
          uid: schema.users.uid,
          name: schema.users.name,
          screenName: schema.users.screenName,
        })
        .from(schema.users)
        .where(eq(schema.users.uid, contentRow.authorId || 0))
        .limit(1),
      db
        .select({ mid: schema.metas.mid, name: schema.metas.name, slug: schema.metas.slug, type: schema.metas.type })
        .from(schema.relationships)
        .innerJoin(schema.metas, eq(schema.relationships.mid, schema.metas.mid))
        .where(eq(schema.relationships.cid, cidNum))
        .orderBy(schema.metas.mid),
      db
        .select({ cid: schema.contents.cid, title: schema.contents.title, slug: schema.contents.slug, type: schema.contents.type, created: schema.contents.created, category: permalinkCategorySql(options.permalinkPattern) })
        .from(schema.contents)
        .where(and(
          publishedPostCondition(),
          unprotectedPostCondition,
          or(
            lt(schema.contents.created, contentRow.created || 0),
            and(eq(schema.contents.created, contentRow.created || 0), lt(schema.contents.cid, cidNum)),
          ),
        ))
        .orderBy(desc(schema.contents.created), desc(schema.contents.cid))
        .limit(1),
      db
        .select({ cid: schema.contents.cid, title: schema.contents.title, slug: schema.contents.slug, type: schema.contents.type, created: schema.contents.created, category: permalinkCategorySql(options.permalinkPattern) })
        .from(schema.contents)
        .where(and(
          publishedPostCondition(),
          unprotectedPostCondition,
          or(
            gt(schema.contents.created, contentRow.created || 0),
            and(eq(schema.contents.created, contentRow.created || 0), gt(schema.contents.cid, cidNum)),
          ),
        ))
        .orderBy(asc(schema.contents.created), asc(schema.contents.cid))
        .limit(1),
      db
        .select()
        .from(schema.fields)
        .where(eq(schema.fields.cid, cidNum)),
    ]),
    isPasswordLocked
      ? Promise.resolve(emptyCommentPage)
      : loadCommentPage(db, cidNum, options, requestUrl, contentRow.commentsNum ?? null, options.cacheVersion),
  ]);
  const author = authorRows[0] ?? null;
  const commentOrder = options.commentsOrder === 'DESC' ? 'DESC' : 'ASC';
  const allComments = isPasswordLocked
    ? []
    : await mergePendingComments(
        db,
        cidNum,
        commentPage.rows,
        singleOptions.cookieHeader,
        typeof options.secret === 'string' ? options.secret : undefined,
        commentOrder,
      );

  type MetaEntry = { mid: number; name: string | null; slug: string | null; type: string | null };
  const postCategoryMetas = (relatedMetas as MetaEntry[]).filter(m => m.type === 'category');
  const postTagMetas = (relatedMetas as MetaEntry[]).filter(m => m.type === 'tag');
  const postPatternStr = typeof options.permalinkPattern === 'string' ? options.permalinkPattern : '';
  const catPatternStr = typeof options.categoryPattern === 'string' ? options.categoryPattern : '';
  let directoryMap: Map<number, string> | undefined;
  if (
    postCategoryMetas.length > 0
    && (postPatternStr.includes('{directory}') || catPatternStr.includes('{directory}'))
  ) {
    directoryMap = await loadCachedCategoryDirectoryMap(db, options.cacheVersion);
  }
  const categories = singleOptions.categories ?? postCategoryMetas.map(m => ({
    name: m.name || '',
    slug: m.slug || '',
    permalink: buildCategoryLink(m.slug || '', urls.siteUrl, options.categoryPattern as string | undefined, m.mid, directoryMap?.get(m.mid)),
  }));
  const tags = singleOptions.tags ?? postTagMetas.map(m => ({
    name: m.name || '',
    slug: m.slug || '',
    permalink: buildTagLink(m.slug || '', urls.siteUrl),
  }));

  const fields = isPasswordLocked ? {} : mapPublicCustomFields(fieldRows);
  let relatedPosts: Array<{ cid: number; title: string; permalink: string; created: number }> = [];
  const tagMids = postTagMetas.map(m => m.mid).slice(0, D1_SAFE_IN_LIST_SIZE);
  if (!isPasswordLocked && tagMids.length > 0 && contentRow.cid > 0) {
    const relatedRows = await db
      .select({
        cid: schema.contents.cid,
        title: schema.contents.title,
        slug: schema.contents.slug,
        type: schema.contents.type,
        created: schema.contents.created,
        category: permalinkCategorySql(options.permalinkPattern),
      })
      .from(schema.contents)
      .innerJoin(schema.relationships, eq(schema.contents.cid, schema.relationships.cid))
      .where(and(
        inArray(schema.relationships.mid, tagMids),
        ne(schema.contents.cid, contentRow.cid),
        publishedPostCondition(),
        unprotectedPostCondition,
      ))
      .groupBy(schema.contents.cid)
      .orderBy(desc(sql`count(distinct ${schema.relationships.mid})`), desc(schema.contents.created))
      .limit(5);
    const untitled = getRequestI18n(ctx).t('core.content.untitled', {}, 'Untitled');
    relatedPosts = relatedRows.map((row) => ({
      cid: row.cid,
      title: row.title || untitled,
      permalink: buildPermalink(row, urls.siteUrl, options.permalinkPattern as string | undefined, undefined, options.timezone),
      created: row.created || 0,
    }));
  }

  const commentTree = isPasswordLocked
    ? []
    : await buildCommentTree(ctx, allComments, options, commentPage.replyLinks, contentRow.authorId);
  const gravatarMap = !isPasswordLocked && options.commentsAvatar
    ? await buildGravatarMap(allComments, options.commentsAvatarRating || 'G')
    : {};

  const primaryCategoryMeta = postCategoryMetas.find(m => m.slug);
  const permalink = singleOptions.permalink ?? buildPermalink(
    {
      cid: contentRow.cid,
      slug: contentRow.slug,
      type: contentRow.type,
      created: contentRow.created,
      category: categories.find(category => category.slug)?.slug,
      directory: primaryCategoryMeta ? directoryMap?.get(primaryCategoryMeta.mid) : undefined,
    },
    urls.siteUrl,
    options.permalinkPattern as string | undefined,
    undefined,
    options.timezone,
  );

  const allowComment = contentRow.allowComment === '1' && !isCommentAutoClosed(contentRow.created, options);
  const allowPing = contentRow.allowPing === '1' && !isPasswordLocked && !isCommentAutoClosed(contentRow.created, options);
  const allowFeed = contentRow.allowFeed === '1';
  const renderedContent = isPasswordLocked
    ? `<p>${escapeHtml(getRequestI18n(ctx).t('core.content.passwordProtected', {}, 'This content is password protected. Enter the password to view it.'))}</p>`
    : await renderMarkdownFiltered(ctx, displayContentRow.text || '');
  const metaDescription = isPasswordLocked ? '' : buildMetaDescription(renderedContent);
  const metaKeywords = tags.map(tag => tag.name).filter(Boolean).join(',') || (options.keywords || '');

  // Generate CSRF token for comment form, bound to cid so that pages
  // visited via email/RSS without a referer still validate.
  const securityToken = options.commentsAntiSpam
    ? await generateCommentToken(options.secret as string, contentRow.cid)
    : '';

  return {
    ...common,
    post: {
      cid: contentRow.cid,
      title: displayTitle,
      permalink,
      content: renderedContent,
      description: metaDescription,
      keywords: metaKeywords,
      created: contentRow.created || 0,
      modified: contentRow.modified,
      commentsNum: contentRow.commentsNum || 0,
      allowComment,
      allowPing,
      allowFeed,
      hasPassword,
      passwordVerified,
      passwordError,
    },
    author: author ? { uid: author.uid, name: author.name || '', screenName: author.screenName || author.name || '' } : null,
    categories,
    tags,
    fields,
    relatedPosts,
    comments: commentTree,
    commentPagination: commentPage.pagination,
    commentOptions: { ...buildCommentOptions(options, securityToken), allowComment },
    prevPost: prevPostRows[0] ? {
      title: prevPostRows[0].title || getRequestI18n(ctx).t('core.content.untitled', {}, 'Untitled'),
      permalink: buildPermalink(prevPostRows[0], urls.siteUrl, options.permalinkPattern as string | undefined, undefined, options.timezone),
    } : null,
    nextPost: nextPostRows[0] ? {
      title: nextPostRows[0].title || getRequestI18n(ctx).t('core.content.untitled', {}, 'Untitled'),
      permalink: buildPermalink(nextPostRows[0], urls.siteUrl, options.permalinkPattern as string | undefined, undefined, options.timezone),
    } : null,
    gravatarMap,
  };
}

// ─── Independent page ───────────────────────────────────────────────────

export async function preparePageData(
  ctx: RequestContext,
  cleanSlug: string,
  requestUrl: string,
  suppliedPassword: string | null,
  preloadedRow?: ContentRow | null,
  singleOptions: SingleContentOptions = {},
): Promise<ThemePageProps | Response> {
  const { db, options, urls, user, isLoggedIn } = ctx;

  const pageRow = preloadedRow !== undefined
    ? preloadedRow
    : await db.query.contents.findFirst({
        where: and(eq(schema.contents.slug, cleanSlug), eq(schema.contents.type, 'page')),
      });

  if (!pageRow) return new Response(getRequestI18n(ctx).t('core.error.notFound', {}, 'Not Found'), { status: 404 });

  if (!singleOptions.allowPreview && !canViewContent(pageRow, { isLoggedIn, uid: user?.uid })) {
    return new Response(getRequestI18n(ctx).t('core.error.notFound', {}, 'Not Found'), { status: 404 });
  }

  const singleLifecycle = {
    archiveType: 'single',
    requestUrl,
    path: new URL(requestUrl).pathname,
    params: { cid: pageRow.cid, slug: cleanSlug, type: 'page' },
    options,
    urls,
    user,
    capabilityRuntime: ctx.capabilityRuntime,
  };
  await doHook(ctx, 'archive:init', singleLifecycle);
  await doHook(ctx, 'archive:single', singleLifecycle);

  const displayPageRow = await filterContentRow(ctx, pageRow, 'single');
  const { hasPassword, passwordVerified, isPasswordLocked, passwordError } = await resolvePasswordAccess(
    ctx,
    pageRow,
    suppliedPassword,
    singleOptions,
  );
  const displayTitle = isPasswordLocked
    ? getRequestI18n(ctx).t('core.content.passwordProtectedTitle', {}, 'This content is password protected')
    : await filterContentTitle(
        ctx,
        displayPageRow.title || getRequestI18n(ctx).t('core.content.untitled', {}, 'Untitled'),
        displayPageRow,
      );

  const permalink = singleOptions.permalink ?? buildPermalink(
    { cid: pageRow.cid, slug: pageRow.slug, type: pageRow.type, created: pageRow.created },
    urls.siteUrl,
    undefined,
    options.pagePattern as string | undefined,
    options.timezone,
  );

  const emptyCommentPage = {
    rows: [],
    pagination: {
      enabled: false,
      currentPage: 1,
      totalPages: 1,
      totalComments: 0,
      pageSize: Number(options.commentsPageSize) || 20,
      pages: [1],
      pageUrls: {},
      prevUrl: null,
      nextUrl: null,
    },
    replyLinks: undefined,
  };

  const [commentPage, common, fieldRows] = await Promise.all([
    isPasswordLocked
      ? Promise.resolve(emptyCommentPage)
      : loadCommentPage(db, pageRow.cid, options, requestUrl, pageRow.commentsNum ?? null, options.cacheVersion),
    loadCommon(ctx, requestUrl),
    !isPasswordLocked && pageRow.cid > 0
      ? db.select().from(schema.fields).where(eq(schema.fields.cid, pageRow.cid))
      : Promise.resolve([]),
  ]);
  const fields = isPasswordLocked ? {} : mapPublicCustomFields(fieldRows);
  const commentOrder = options.commentsOrder === 'DESC' ? 'DESC' : 'ASC';
  const allComments = isPasswordLocked
    ? []
    : await mergePendingComments(
        db,
        pageRow.cid,
        commentPage.rows,
        singleOptions.cookieHeader,
        typeof options.secret === 'string' ? options.secret : undefined,
        commentOrder,
      );

  const commentTree = isPasswordLocked
    ? []
    : await buildCommentTree(ctx, allComments, options, commentPage.replyLinks, pageRow.authorId);
  const gravatarMap = !isPasswordLocked && options.commentsAvatar
    ? await buildGravatarMap(allComments, options.commentsAvatarRating || 'G')
    : {};
  const allowComment = pageRow.allowComment === '1' && !isCommentAutoClosed(pageRow.created, options);
  const allowPing = pageRow.allowPing === '1' && !isPasswordLocked && !isCommentAutoClosed(pageRow.created, options);
  const allowFeed = pageRow.allowFeed === '1';

  const renderedContent = isPasswordLocked
    ? `<p>${escapeHtml(getRequestI18n(ctx).t('core.content.passwordProtected', {}, 'This content is password protected. Enter the password to view it.'))}</p>`
    : await renderMarkdownFiltered(ctx, displayPageRow.text || '');
  const metaDescription = isPasswordLocked ? '' : buildMetaDescription(renderedContent);
  const metaKeywords = options.keywords || '';

  // Generate CSRF token for comment form, bound to cid so that pages
  // visited via email/RSS without a referer still validate.
  const securityToken = options.commentsAntiSpam
    ? await generateCommentToken(options.secret as string, pageRow.cid)
    : '';

  return {
    ...common,
    page: {
      cid: pageRow.cid,
      title: displayTitle,
      slug: cleanSlug,
      permalink,
      template: pageRow.template ?? null,
      content: renderedContent,
      description: metaDescription,
      keywords: metaKeywords,
      created: pageRow.created || 0,
      allowComment,
      allowPing,
      allowFeed,
      hasPassword,
      passwordVerified,
      passwordError,
    },
    fields,
    comments: commentTree,
    commentPagination: commentPage.pagination,
    commentOptions: { ...buildCommentOptions(options, securityToken), allowComment },
    gravatarMap,
  };
}
