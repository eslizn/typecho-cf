import type { APIRoute } from 'astro';
import { eq, sql } from 'drizzle-orm';
import { schema } from '@/db';
import { isAdminActionResponse, requireAdminAction, safeAdminRedirectUrl } from '@/lib/admin-auth';
import { createAdminSuccessRedirect } from '@/lib/admin-flash';
import {
  applyCommentAction,
  getModeratableComment,
  normalizeCommentAction,
  purgeCommentModerationCache,
} from '@/lib/comment-moderation';
import { getClientIp } from '@/lib/client-ip';
import { doHook } from '@/lib/plugin';
import { readAdminFormOrError } from '@/lib/input';
import { createCoreRequestI18n } from '@/lib/i18n-runtime';
import { i18nMessage } from '@/lib/i18n';
import { jsonError, jsonOk, textError } from '@/lib/http';

function isAjaxJsonRequest(request: Request): boolean {
  const accept = request.headers.get('accept')?.toLowerCase() || '';
  return accept.includes('application/json')
    || request.headers.get('x-requested-with')?.toLowerCase() === 'xmlhttprequest';
}

export const GET: APIRoute = async ({ request }) =>
  textError(405, i18nMessage('core.error.methodNotAllowed', 'Method Not Allowed'), undefined, createCoreRequestI18n(request).i18n);

export const POST: APIRoute = async ({ request, url }) => {
  const auth = await requireAdminAction(request, 'contributor');
  if (isAdminActionResponse(auth)) return auth;
  const isAjax = isAjaxJsonRequest(request);
  const error = (status: number, key: string, variables: Record<string, string | number> = {}, fallback = key) =>
    isAjax
      ? jsonError(status, i18nMessage(key, fallback, variables), undefined, auth.i18n)
      : textError(status, i18nMessage(key, fallback, variables), undefined, auth.i18n);

  const formData = await readAdminFormOrError(request, undefined, auth.i18n);
  if (formData instanceof Response) return formData;
  const rawAction = (formData.get('action')?.toString() || url.searchParams.get('action') || '').trim();
  const coid = parseInt(
    formData.get('coid')?.toString() || url.searchParams.get('coid') || '0',
    10,
  );
  if (!coid) return error(400, 'core.error.badRequest', {}, 'Bad Request');

  if (rawAction === 'reply') {
    const replyText = formData.get('text')?.toString()?.trim() || '';
    if (!replyText) {
      return error(400, 'admin.comment.replyRequired', {}, 'Reply content cannot be empty.');
    }
    const parentComment = await getModeratableComment(auth.db, coid, auth.user, auth.i18n);
    if (parentComment instanceof Response) return parentComment;
    if (!parentComment.cid) return error(404, 'core.error.notFound', {}, 'Not Found');

    const content = await auth.db.query.contents.findFirst({
      where: eq(schema.contents.cid, parentComment.cid),
    });
    if (!content) return error(404, 'core.error.notFound', {}, 'Not Found');

    const now = Math.floor(Date.now() / 1000);
    const replyValues = {
      cid: parentComment.cid,
      created: now,
      author: auth.user.screenName || auth.user.name || '',
      authorId: auth.uid,
      ownerId: content.authorId ?? auth.uid,
      mail: auth.user.mail || '',
      url: auth.user.url || '',
      ip: getClientIp(request),
      agent: (request.headers.get('user-agent') || '').slice(0, 500),
      text: replyText,
      type: 'comment',
      status: 'approved',
      parent: parentComment.coid,
    };

    const [inserted] = await auth.db.batch([
      auth.db.insert(schema.comments)
        .select(sql`
          SELECT NULL, ${replyValues.cid}, ${replyValues.created}, ${replyValues.author},
            ${replyValues.authorId}, ${replyValues.ownerId}, ${replyValues.mail}, ${replyValues.url},
            ${replyValues.ip}, ${replyValues.agent}, ${replyValues.text}, ${replyValues.type},
            ${replyValues.status}, ${replyValues.parent}
          WHERE EXISTS (
            SELECT 1 FROM ${schema.contents}
            WHERE ${schema.contents.cid} = ${parentComment.cid}
          )
        `)
        .returning({ coid: schema.comments.coid }),
      auth.db.update(schema.contents)
        .set({
          commentsNum: sql`(SELECT COUNT(*) FROM ${schema.comments} WHERE ${schema.comments.cid} = ${parentComment.cid} AND ${schema.comments.status} = 'approved')`,
        })
        .where(eq(schema.contents.cid, parentComment.cid)),
    ]);
    const newCoid = inserted[0]?.coid ?? 0;
    if (!newCoid) return error(404, 'core.error.notFound', {}, 'Not Found');
    const createdReply = { ...replyValues, coid: newCoid };
    const hookExtra = {
      content,
      parent: parentComment,
      options: auth.options,
      user: auth.user,
      capabilityRuntime: auth.pluginCtx.capabilityRuntime,
    };
    await doHook(auth.pluginCtx, 'comment:reply', createdReply, hookExtra);
    await doHook(auth.pluginCtx, 'comment:afterCreate', createdReply, hookExtra);
    await purgeCommentModerationCache(auth.db);

    if (isAjax) {
      return jsonOk({ coid: newCoid, parent: parentComment.coid, author: replyValues.author, text: replyText });
    }
    const referer = safeAdminRedirectUrl(
      request.headers.get('referer'),
      auth.options.siteUrl || '',
      '/admin/manage-comments',
    );
    return createAdminSuccessRedirect(
      request,
      auth.options,
      auth.uid,
      i18nMessage('admin.notice.replied', 'Reply posted.'),
      referer,
    );
  }

  const action = normalizeCommentAction(rawAction);
  if (!action) return error(400, 'core.error.badRequest', {}, 'Bad Request');

  const comment = await getModeratableComment(auth.db, coid, auth.user, auth.i18n);
  if (comment instanceof Response) return comment;

  await applyCommentAction(auth.pluginCtx, auth.db, comment, action, auth.options);
  await purgeCommentModerationCache(auth.db);

  const referer = safeAdminRedirectUrl(
    request.headers.get('referer'),
    auth.options.siteUrl || '',
    '/admin/manage-comments',
  );
  const flashMsg = action === 'delete'
    ? i18nMessage('admin.notice.deleted', 'Deleted successfully.')
    : i18nMessage('admin.notice.updated', 'Updated successfully.');
  return createAdminSuccessRedirect(request, auth.options, auth.uid, flashMsg, referer);
};
