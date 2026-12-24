import type { APIRoute } from 'astro';
import { isAdminActionResponse, requireAdminAction, safeAdminRedirectUrl } from '@/lib/admin-auth';
import { createAdminSuccessRedirect } from '@/lib/admin-flash';
import {
  applyCommentActions,
  deleteSpamCommentsForUser,
  getModeratableComments,
  normalizeCommentAction,
  purgeCommentModerationCache,
} from '@/lib/comment-moderation';
import { parsePositiveInteger, readAdminFormOrError, withQueryParams } from '@/lib/input';
import { createCoreRequestI18n } from '@/lib/i18n-runtime';
import { i18nMessage } from '@/lib/i18n';
import { textError } from '@/lib/http';

export const GET: APIRoute = async ({ request }) =>
  textError(405, i18nMessage('core.error.methodNotAllowed', 'Method Not Allowed'), undefined, createCoreRequestI18n(request).i18n);
export const POST: APIRoute = handler;

async function handler({ request, url }: { request: Request; url: URL }) {
  const auth = await requireAdminAction(request, 'contributor');
  if (isAdminActionResponse(auth)) return auth;

  const action = url.searchParams.get('do') || '';

  // Special action: delete all spam (scoped to cid when filtering a single post)
  if (action === 'delete-spam') {
    const rawCid = url.searchParams.get('cid');
    const cidFilter = parsePositiveInteger(rawCid);
    if (url.searchParams.has('cid') && rawCid?.trim() !== '' && cidFilter === null) {
      return textError(400, i18nMessage('core.error.badRequest', 'Bad Request'), undefined, auth.i18n);
    }
    await deleteSpamCommentsForUser(auth.db, auth.user, cidFilter);
    await purgeCommentModerationCache(auth.db);

    const referer = safeAdminRedirectUrl(
      request.headers.get('referer'),
      auth.options.siteUrl || '',
      withQueryParams('/admin/manage-comments', { status: 'spam', cid: cidFilter }),
    );
    return createAdminSuccessRedirect(
      request,
      auth.options,
      auth.uid,
      i18nMessage('admin.notice.deleted', 'Deleted successfully.'),
      referer,
    );
  }

  const normalizedAction = normalizeCommentAction(action);
  if (!normalizedAction) {
    return textError(400, i18nMessage('admin.batch.invalidAction', 'Invalid action.'), undefined, auth.i18n);
  }

  // Get selected coids from form body
  let coids: number[] = [];
  if (request.method === 'POST') {
    const formData = await readAdminFormOrError(request, undefined, auth.i18n);
    if (formData instanceof Response) return formData;
    coids = [...new Set(
      formData.getAll('coid[]')
        .map(v => parsePositiveInteger(v.toString()))
        .filter((v): v is number => v !== null),
    )];
  }

  if (coids.length === 0) {
    const referer = safeAdminRedirectUrl(
      request.headers.get('referer'),
      auth.options.siteUrl || '',
      '/admin/manage-comments',
    );
    return new Response(null, { status: 302, headers: { Location: referer } });
  }

  const pluginCtx = auth.pluginCtx;

  const comments = await getModeratableComments(auth.db, coids, auth.user, auth.i18n);
  if (comments instanceof Response) return comments;
  await applyCommentActions(pluginCtx, auth.db, comments, normalizedAction, auth.options);

  // Comments affect post pages and feeds
  await purgeCommentModerationCache(auth.db);

  const referer = safeAdminRedirectUrl(
    request.headers.get('referer'),
    auth.options.siteUrl || '',
    '/admin/manage-comments',
  );
  const flashMsg = normalizedAction === 'delete'
    ? i18nMessage('admin.notice.deleted', 'Deleted successfully.')
    : i18nMessage('admin.notice.updated', 'Updated successfully.');
  return createAdminSuccessRedirect(request, auth.options, auth.uid, flashMsg, referer);
}
