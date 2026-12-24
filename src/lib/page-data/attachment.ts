import { eq, getTableColumns } from 'drizzle-orm';
import { schema } from '@/db';
import { resolveSafeMediaUrl } from '@/lib/attachment';
import { buildPermalink } from '@/lib/content';
import { canViewContent } from '@/lib/content-visibility';
import { hasPermission } from '@/lib/auth';
import { verifyContentPasswordCookie } from '@/lib/content-password';
import { loadCommentPage } from '@/lib/comment-page';
import { escapeHtml } from '@/lib/escape';
import { permalinkCategorySql } from '@/lib/permalink-category';
import { isImageAttachmentMeta } from '@/lib/upload';
import { doHook } from '@/lib/plugin';
import type { RequestContext } from '@/lib/context';
import type { ThemePageProps } from '@/lib/theme-props';
import { buildCommentOptions, buildCommentTree, buildGravatarMap } from './comments';
import { filterContentRow, filterContentTitle, getRequestI18n, loadCommon, type ContentRow } from './common';
import { mergePendingComments, type SingleContentOptions } from './single-content';

function parseAttachmentMeta(text: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export async function prepareAttachmentData(
  ctx: RequestContext,
  cidNum: number,
  requestUrl: string,
  preloadedRow?: ContentRow | null,
  singleOptions: SingleContentOptions = {},
): Promise<ThemePageProps | Response> {
  const { db, options, urls, user, isLoggedIn } = ctx;
  const i18n = getRequestI18n(ctx);

  const attachmentRow = preloadedRow !== undefined
    ? preloadedRow
    : await db.query.contents.findFirst({
        where: eq(schema.contents.cid, cidNum),
      });

  if (!attachmentRow || attachmentRow.type !== 'attachment') {
    return new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });
  }

  let parentRow: (ContentRow & { category?: string | null }) | null = null;
  if (attachmentRow.parent && attachmentRow.parent > 0) {
    const [foundParent] = await db
      .select({ ...getTableColumns(schema.contents), category: permalinkCategorySql(options.permalinkPattern) })
      .from(schema.contents)
      .where(eq(schema.contents.cid, attachmentRow.parent))
      .limit(1);
    parentRow = foundParent ?? null;
    if (parentRow && !canViewContent(parentRow, { isLoggedIn, uid: user?.uid })) {
      return new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });
    }
  }

  // If the parent content is password-protected, enforce the same unlock check
  // so attachment detail pages do not leak protected post attachments.
  let isParentLocked = false;
  if (parentRow?.password) {
    const canBypass = !!isLoggedIn && !!user && (
      user.uid === parentRow.authorId
      || hasPermission(user.group || 'visitor', 'editor')
    );
    const verifiedByCookie = !canBypass && !!singleOptions.cookieHeader && !!options.secret
      ? await verifyContentPasswordCookie(
          singleOptions.cookieHeader,
          String(options.secret),
          parentRow.cid,
          parentRow.password,
        )
      : false;
    isParentLocked = !canBypass && !verifiedByCookie;
  }
  if (isParentLocked) {
    return new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });
  }

  const singleLifecycle = {
    archiveType: 'single',
    requestUrl,
    path: new URL(requestUrl).pathname,
    params: { cid: attachmentRow.cid, type: 'attachment' },
    options,
    urls,
    user,
    capabilityRuntime: ctx.capabilityRuntime,
  };
  await doHook(ctx, 'archive:init', singleLifecycle);
  await doHook(ctx, 'archive:single', singleLifecycle);

  const displayRow = await filterContentRow(ctx, attachmentRow, 'single');
  const displayTitle = await filterContentTitle(
    ctx,
    displayRow.title || i18n.t('core.content.untitled', {}, 'Untitled'),
    displayRow,
  );

  const meta = parseAttachmentMeta(displayRow.text);
  const fileUrl = resolveSafeMediaUrl(meta);
  const isImage = isImageAttachmentMeta(meta);
  const fileName = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : displayTitle;
  const description = typeof meta.description === 'string' ? meta.description.trim() : '';

  const parts: string[] = [];
  if (isImage && fileUrl) {
    parts.push(
      `<p class="attachment-preview"><a href="${escapeHtml(fileUrl)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(fileUrl)}" alt="${escapeHtml(displayTitle)}" /></a></p>`,
    );
  } else if (fileUrl) {
    parts.push(
      `<p class="attachment-download"><a href="${escapeHtml(fileUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(i18n.t('core.attachment.download', { name: fileName }, `Download ${fileName}`))}</a></p>`,
    );
  }
  if (description) {
    parts.push(`<p class="attachment-description">${escapeHtml(description)}</p>`);
  }
  if (parentRow && (parentRow.type === 'post' || parentRow.type === 'page')) {
    const parentPermalink = buildPermalink(
      {
        cid: parentRow.cid,
        slug: parentRow.slug,
        type: parentRow.type,
        created: parentRow.created,
        category: parentRow.category,
      },
      urls.siteUrl,
      options.permalinkPattern as string | undefined,
      options.pagePattern as string | undefined,
      options.timezone,
    );
    const parentLabel = parentRow.title || i18n.t('core.content.untitled', {}, 'Untitled');
    parts.push(
      `<p class="attachment-parent">${escapeHtml(i18n.t('core.attachment.attachedTo', {}, 'Attached to:'))} <a href="${escapeHtml(parentPermalink)}">${escapeHtml(parentLabel)}</a></p>`,
    );
  }

  const permalink = `${urls.siteUrl.replace(/\/$/, '')}/attachment/${attachmentRow.cid}/`;

  const [commentPage, common] = await Promise.all([
    loadCommentPage(db, attachmentRow.cid, options, requestUrl, attachmentRow.commentsNum ?? null, options.cacheVersion),
    loadCommon(ctx, requestUrl),
  ]);
  const commentOrder = options.commentsOrder === 'DESC' ? 'DESC' : 'ASC';
  const allComments = await mergePendingComments(
    db,
    attachmentRow.cid,
    commentPage.rows,
    singleOptions.cookieHeader,
    typeof options.secret === 'string' ? options.secret : undefined,
    commentOrder,
  );
  const commentTree = await buildCommentTree(ctx, allComments, options, commentPage.replyLinks, attachmentRow.authorId);
  const gravatarMap = options.commentsAvatar
    ? await buildGravatarMap(allComments, options.commentsAvatarRating || 'G')
    : {};
  // Attachment comments are rejected by /api/comment, so keep the form disabled
  // while still displaying any historical comments imported from legacy Typecho.
  const allowComment = false;
  const securityToken = '';

  return {
    ...common,
    page: {
      cid: attachmentRow.cid,
      title: displayTitle,
      slug: attachmentRow.slug || String(attachmentRow.cid),
      permalink,
      content: parts.join('\n'),
      description: description || displayTitle,
      keywords: options.keywords || '',
      created: attachmentRow.created || 0,
      allowComment,
      allowPing: false,
      allowFeed: false,
      hasPassword: false,
      passwordVerified: false,
      passwordError: false,
    },
    comments: commentTree,
    commentPagination: commentPage.pagination,
    commentOptions: { ...buildCommentOptions(options, securityToken), allowComment },
    gravatarMap,
  };
}
