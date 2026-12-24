import type { APIRoute } from 'astro';
import { schema } from '@/db';
import { isAdminActionResponse, requireAdminAction, safeAdminRedirectUrl } from '@/lib/admin-auth';
import { invalidateSiteCache } from '@/lib/cache';
import { readCachedAdminFormData } from '@/lib/auth';
import { REQUEST_BODY_LIMITS } from '@/lib/constants';
import { InputError, inputErrorResponse } from '@/lib/input';
import { chunkArray, D1_MAX_BOUND_PARAMS } from '@/lib/d1-limits';
import { and, eq, sql } from 'drizzle-orm';
import { i18nMessage } from '@/lib/i18n';
import { textError } from '@/lib/http';

export const POST: APIRoute = handler;

async function handler({ request, url }: { request: Request; url: URL }) {
  const auth = await requireAdminAction(request, 'administrator');
  if (isAdminActionResponse(auth)) return auth;

  const action = url.searchParams.get('do') || '';
  if (action !== 'delete') {
    return textError(400, i18nMessage('admin.batch.invalidAction', 'Invalid action.'), undefined, auth.i18n);
  }

  // Get selected uids from form body
  let uids: number[] = [];
  if (request.method === 'POST') {
    let formData: FormData;
    try {
      formData = await readCachedAdminFormData(request, REQUEST_BODY_LIMITS.adminForm);
    } catch (err) {
      if (err instanceof InputError) return inputErrorResponse(err, auth.i18n);
      throw err;
    }
    uids = formData.getAll('uid[]').map(v => parseInt(v.toString(), 10)).filter(Boolean);
  }

  if (uids.length === 0) {
    const referer = safeAdminRedirectUrl(
      request.headers.get('referer'),
      auth.options.siteUrl || '',
      '/admin/manage-users',
    );
    return new Response(null, { status: 302, headers: { Location: referer } });
  }

  // Keep the acting administrator and primary master user (MIN(uid)) outside
  // the selection. Recheck both at the atomic write boundary so a concurrent
  // demotion or deletion cannot remove the master user or leave the site
  // without an administrator.
  const [masterRow] = await auth.db
    .select({ minUid: sql<number | null>`MIN(${schema.users.uid})` })
    .from(schema.users);
  const masterUid = masterRow?.minUid ?? null;
  const targets = [...new Set(uids)].filter(uid => uid > 0 && uid !== auth.uid && uid !== masterUid);
  if (targets.length > 0) {
    const actorIsAdmin = and(eq(schema.users.uid, auth.uid), eq(schema.users.group, 'administrator'));
    const authorized = sql`EXISTS (SELECT 1 FROM ${schema.users} WHERE ${actorIsAdmin})`;
    const notMaster = sql`${schema.users.uid} != (SELECT MIN(${schema.users.uid}) FROM ${schema.users})`;
    const statements: any[] = [
      auth.db.select({ uid: schema.users.uid }).from(schema.users).where(actorIsAdmin),
    ];
    // Chunk the selection so each `IN (...)` stays under D1's parameter cap.
    // The UPDATE statements bind three extra values (authorId plus the actor
    // subquery's uid/group); use the worst case for the chunk budget.
    for (const chunk of chunkArray(targets, D1_MAX_BOUND_PARAMS - 3)) {
      const idList = sql.join(chunk.map(id => sql`${id}`), sql`, `);
      statements.push(
        auth.db.update(schema.contents).set({ authorId: auth.uid })
          .where(and(sql`${schema.contents.authorId} IN (${idList})`, authorized)),
        auth.db.update(schema.comments).set({ authorId: auth.uid })
          .where(and(sql`${schema.comments.authorId} IN (${idList})`, authorized)),
        auth.db.delete(schema.options)
          .where(and(sql`${schema.options.user} IN (${idList})`, authorized)),
        auth.db.delete(schema.users).where(and(sql`${schema.users.uid} IN (${idList})`, authorized, notMaster)),
      );
    }
    const [actors] = await auth.db.batch(statements as [any, ...any[]]);
    if (actors.length === 0) {
      return textError(403, i18nMessage('core.error.forbidden', 'Forbidden'), undefined, auth.i18n);
    }
    // Reassigning authorId changes public bylines and author archives.
    await invalidateSiteCache(auth.db);
  }

  const referer = safeAdminRedirectUrl(
    request.headers.get('referer'),
    auth.options.siteUrl || '',
    '/admin/manage-users',
  );
  const { createAdminSuccessRedirect } = await import('@/lib/admin-flash');
  return createAdminSuccessRedirect(
    request,
    auth.options,
    auth.uid,
    i18nMessage('admin.notice.deleted', 'Deleted successfully.'),
    referer,
  );
}
