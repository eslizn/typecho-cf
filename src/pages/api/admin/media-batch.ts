import type { APIRoute } from 'astro';
import { and, eq, isNull, or } from 'drizzle-orm';
import { schema } from '@/db';
import { isAdminActionResponse, requireAdminAction, safeAdminRedirectUrl } from '@/lib/admin-auth';
import { createAdminSuccessRedirect } from '@/lib/admin-flash';
import { deleteAttachments } from '@/lib/attachment-lifecycle';
import { parsePositiveInteger, readAdminFormOrError } from '@/lib/input';
import { env } from 'cloudflare:workers';
import { i18nMessage } from '@/lib/i18n';
import { textError } from '@/lib/http';

export const POST: APIRoute = handler;

async function handler({ request, url }: { request: Request; url: URL }) {
  const auth = await requireAdminAction(request, 'editor');
  if (isAdminActionResponse(auth)) return auth;

  const action = url.searchParams.get('do') || '';
  if (action !== 'delete' && action !== 'clear') {
    return textError(400, i18nMessage('admin.batch.invalidAction', 'Invalid action.'), undefined, auth.i18n);
  }

  const referer = safeAdminRedirectUrl(
    request.headers.get('referer'),
    auth.options.siteUrl || '',
    '/admin/manage-medias',
  );

  if (action === 'clear') {
    const unattached = await auth.db
      .select({ cid: schema.contents.cid })
      .from(schema.contents)
      .where(and(
        eq(schema.contents.type, 'attachment'),
        or(eq(schema.contents.parent, 0), isNull(schema.contents.parent)),
      ));
    const unattachedCids = unattached.map((row) => row.cid);
    if (unattachedCids.length > 0) {
      await deleteAttachments({
        db: auth.db,
        bucket: env.BUCKET,
        pluginCtx: auth.pluginCtx,
        actor: { uid: auth.uid, group: auth.user.group, user: auth.user },
        request,
        options: auth.options,
      }, unattachedCids);
    }
    return createAdminSuccessRedirect(
      request,
      auth.options,
      auth.uid,
      i18nMessage('admin.notice.cleared', 'Unattached files have been cleared.'),
      referer,
    );
  }

  // Get selected cids from form body
  let cids: number[] = [];
  if (request.method === 'POST') {
    const formData = await readAdminFormOrError(request, undefined, auth.i18n);
    if (formData instanceof Response) return formData;
    cids = formData.getAll('cid[]')
      .map(v => parsePositiveInteger(v.toString()))
      .filter((v): v is number => v !== null);
  }

  if (cids.length === 0) {
    return new Response(null, { status: 302, headers: { Location: referer } });
  }

  await deleteAttachments({
    db: auth.db,
    bucket: env.BUCKET,
    pluginCtx: auth.pluginCtx,
    actor: { uid: auth.uid, group: auth.user.group, user: auth.user },
    request,
    options: auth.options,
  }, cids);

  return createAdminSuccessRedirect(
    request,
    auth.options,
    auth.uid,
    i18nMessage('admin.notice.deleted', 'Deleted successfully.'),
    referer,
  );
}
