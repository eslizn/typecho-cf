import type { APIRoute } from 'astro';
import { schema } from '@/db';
import { canManageResource, hasPermission } from '@/lib/auth';
import { isAdminActionResponse, requireAdminAction, safeAdminRedirectUrl } from '@/lib/admin-auth';
import { createAdminSuccessRedirect } from '@/lib/admin-flash';
import { doHook } from '@/lib/plugin';
import { invalidateSiteCache } from '@/lib/cache';
import { readAdminFormOrError } from '@/lib/input';
import { chunkArray, D1_SAFE_IN_LIST_SIZE } from '@/lib/d1-limits';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { i18nMessage } from '@/lib/i18n';
import { jsonOk, textError } from '@/lib/http';

export const POST: APIRoute = handler;

type BatchContentType = 'post' | 'page';
type ContentRow = typeof schema.contents.$inferSelect;

function matchesBatchType(type: string | null | undefined, batchType: BatchContentType): boolean {
  return batchType === 'page'
    ? type === 'page' || type === 'page_draft'
    : type === 'post' || type === 'post_draft';
}

function isPageContentType(type: string | null | undefined): boolean {
  return type === 'page' || type === 'page_draft';
}

function isAjaxJsonRequest(request: Request): boolean {
  const accept = request.headers.get('accept')?.toLowerCase() || '';
  return accept.includes('application/json')
    || request.headers.get('x-requested-with')?.toLowerCase() === 'xmlhttprequest';
}

async function loadContentsChunked(db: any, cids: number[]): Promise<ContentRow[]> {
  const rows: ContentRow[] = [];
  for (const chunk of chunkArray([...new Set(cids)], D1_SAFE_IN_LIST_SIZE)) {
    rows.push(...await db.select().from(schema.contents).where(inArray(schema.contents.cid, chunk)));
  }
  return rows;
}

async function handler({ request, url }: { request: Request; url: URL }) {
  const auth = await requireAdminAction(request, 'contributor');
  if (isAdminActionResponse(auth)) return auth;

  const pluginCtx = auth.pluginCtx;

  const isEditor = hasPermission(auth.user.group || 'visitor', 'editor');

  const action = url.searchParams.get('do') || '';
  const markStatusInput = url.searchParams.get('status') || '';
  const type: BatchContentType = url.searchParams.get('type') === 'page' ? 'page' : 'post';
  const VALID_STATUSES = type === 'page'
    ? ['publish', 'hidden']
    : ['publish', 'draft', 'hidden', 'private', 'waiting'];
  const markStatus = VALID_STATUSES.includes(markStatusInput) ? markStatusInput : '';
  const isValidSort = action === 'sort' && type === 'page';
  if (action !== 'delete' && !(action === 'mark' && markStatus) && !isValidSort) {
    return textError(400, i18nMessage('admin.batch.invalidAction', 'Invalid action.'), undefined, auth.i18n);
  }

  // Typecho exposes page management to editors only.
  if (type === 'page' && !isEditor) {
    return textError(403, i18nMessage('core.error.forbidden', 'Forbidden'), undefined, auth.i18n);
  }

  let cids: number[] = [];
  if (request.method === 'POST') {
    const formData = await readAdminFormOrError(request, undefined, auth.i18n);
    if (formData instanceof Response) return formData;
    cids = formData.getAll('cid[]').map(v => parseInt(v.toString(), 10)).filter((id) => Number.isSafeInteger(id) && id > 0);
  }

  const fallbackRedirect = type === 'page' ? '/admin/manage-pages' : '/admin/manage-posts';

  // Typecho uses JS to collect checkboxes and submit — redirect back if no cids
  if (cids.length === 0) {
    if (isValidSort && isAjaxJsonRequest(request)) return jsonOk({ sorted: true });
    const referer = safeAdminRedirectUrl(
      request.headers.get('referer'),
      auth.options.siteUrl || '',
      fallbackRedirect,
    );
    return new Response(null, { status: 302, headers: { Location: referer } });
  }

  let flashMessage = i18nMessage('admin.notice.updated', 'Updated successfully.');

  if (isValidSort) {
    const orderedIds = [...new Set(cids)];
    const contents = await loadContentsChunked(auth.db, orderedIds);
    const validSet = new Set(
      contents
        .filter((content) => matchesBatchType(content.type, 'page') && canManageResource(auth.user, content))
        .map((content) => content.cid),
    );
    const validOrdered = orderedIds.filter((id) => validSet.has(id));
    if (validOrdered.length > 0) {
      const sortStatements = validOrdered.map((id, idx) =>
        auth.db.update(schema.contents)
          .set({ order: idx + 1 })
          .where(eq(schema.contents.cid, id)),
      );
      const batchFn = (auth.db as any).batch;
      if (typeof batchFn === 'function') {
        await batchFn.call(auth.db, sortStatements as any);
      } else {
        for (const stmt of sortStatements) await stmt;
      }
      await invalidateSiteCache(auth.db);
    }
    if (isAjaxJsonRequest(request)) return jsonOk({ sorted: true });
    const referer = safeAdminRedirectUrl(request.headers.get('referer'), auth.options.siteUrl || '', fallbackRedirect);
    return createAdminSuccessRedirect(
      request,
      auth.options,
      auth.uid,
      i18nMessage('admin.notice.sorted', 'Order has been updated.'),
      referer,
    );
  } else if (action === 'delete') {
    flashMessage = i18nMessage('admin.notice.deleted', 'Deleted successfully.');
    const contents = await loadContentsChunked(auth.db, cids);
    const allowedContents = contents.filter(content =>
      matchesBatchType(content.type, type)
      && canManageResource(auth.user, content));
    if (allowedContents.length === 0) {
      return new Response(null, { status: 302, headers: {
        Location: fallbackRedirect,
      } });
    }

    const allowedCids = allowedContents.map(c => c.cid);
    const revisions: Array<{ cid: number }> = [];
    for (const chunk of chunkArray(allowedCids, D1_SAFE_IN_LIST_SIZE)) {
      revisions.push(...await auth.db.select({ cid: schema.contents.cid }).from(schema.contents)
        .where(and(eq(schema.contents.type, 'revision'), inArray(schema.contents.parent, chunk))));
    }
    const deleteCids = [...new Set([...allowedCids, ...revisions.map(revision => revision.cid)])];
    const countedCids = allowedContents
      .filter((content) => content.type === 'post' && content.status === 'publish')
      .map(content => content.cid);

    // Pre-delete hooks (must run sequentially: plugins may rely on
    // ordering and on the row still being present).
    for (const content of allowedContents) {
      const isPage = isPageContentType(content.type);
      await doHook(pluginCtx, isPage ? 'page:beforeDelete' : 'post:beforeDelete', content, {
        capabilityRuntime: pluginCtx.capabilityRuntime,
      });
    }

    // Derive each counter delta from relationships of published posts still
    // present when this batch executes.
    const decrementStmts: any[] = [];
    for (const chunk of chunkArray(countedCids, 45)) {
      decrementStmts.push(
        auth.db.update(schema.metas)
          .set({
            count: sql`MAX(0, COALESCE(${schema.metas.count}, 0) - (
              SELECT COUNT(*) FROM ${schema.relationships}
              INNER JOIN ${schema.contents} ON ${schema.relationships.cid} = ${schema.contents.cid}
              WHERE ${schema.relationships.mid} = ${schema.metas.mid}
                AND ${schema.relationships.cid} IN (${sql.join(chunk.map(id => sql`${id}`), sql`, `)})
                AND ${schema.contents.type} = 'post'
                AND ${schema.contents.status} = 'publish'
            ))`,
          })
          .where(inArray(schema.metas.mid, auth.db.select({ mid: schema.relationships.mid })
            .from(schema.relationships)
            .where(inArray(schema.relationships.cid, chunk)))),
      );
    }

    // Deletion statements are chunked to stay under D1's parameter cap.
    const deleteStmts: any[] = [];
    for (const chunk of chunkArray(deleteCids, D1_SAFE_IN_LIST_SIZE)) {
      deleteStmts.push(
        auth.db.update(schema.contents)
          .set({ parent: 0 })
          .where(and(eq(schema.contents.type, 'attachment'), inArray(schema.contents.parent, chunk))),
        auth.db.delete(schema.relationships).where(inArray(schema.relationships.cid, chunk)),
        auth.db.delete(schema.comments).where(inArray(schema.comments.cid, chunk)),
        auth.db.delete(schema.fields).where(inArray(schema.fields.cid, chunk)),
        auth.db.delete(schema.contents).where(inArray(schema.contents.cid, chunk)),
      );
    }
    if (
      type === 'page'
      && typeof auth.options.frontPage === 'string'
      && auth.options.frontPage.startsWith('page:')
    ) {
      const frontPageCid = parseInt(auth.options.frontPage.slice(5), 10);
      if (frontPageCid > 0 && allowedCids.includes(frontPageCid)) {
        deleteStmts.push(
          auth.db.update(schema.options)
            .set({ value: 'recent' })
            .where(and(eq(schema.options.name, 'frontPage'), eq(schema.options.user, 0))),
        );
      }
    }

    const all = [...decrementStmts, ...deleteStmts];
    if (all.length > 0) {
      const batchFn = (auth.db as any).batch;
      if (typeof batchFn === 'function') {
        await batchFn.call(auth.db, all as any);
      } else {
        for (const stmt of all) await stmt;
      }
    }

    // Post-delete hooks
    for (const content of allowedContents) {
      const isPage = isPageContentType(content.type);
      await doHook(pluginCtx, isPage ? 'page:afterDelete' : 'post:afterDelete', content, {
        capabilityRuntime: pluginCtx.capabilityRuntime,
      });
    }
  } else if (action === 'mark' && markStatus) {
    if (!isEditor) {
      return textError(403, i18nMessage('core.error.forbidden', 'Forbidden'), undefined, auth.i18n);
    }

    const contents = await loadContentsChunked(auth.db, cids);
    const allowedContents = contents.filter(content =>
      matchesBatchType(content.type, type)
      && canManageResource(auth.user, content));
    const allowedCids = allowedContents.map(content => content.cid);
    if (allowedCids.length > 0) {
      const orphanRevisions: Array<{ cid: number }> = [];
      if (markStatus === 'publish' || markStatus === 'draft') {
        for (const chunk of chunkArray(allowedCids, D1_SAFE_IN_LIST_SIZE)) {
          orphanRevisions.push(...await auth.db.select({ cid: schema.contents.cid }).from(schema.contents)
            .where(and(eq(schema.contents.type, 'revision'), inArray(schema.contents.parent, chunk))));
        }
      }
      const orphanRevisionCids = orphanRevisions.map(row => row.cid);

      const markStatements: any[] = chunkArray(allowedCids, D1_SAFE_IN_LIST_SIZE).map(chunk =>
        auth.db.update(schema.contents)
          .set({
            status: markStatus,
            type: markStatus === 'draft'
              ? sql`CASE ${schema.contents.type}
                WHEN 'post' THEN 'post_draft'
                WHEN 'page' THEN 'page_draft'
                ELSE ${schema.contents.type} END`
              : sql`CASE ${schema.contents.type}
                WHEN 'post_draft' THEN 'post'
                WHEN 'page_draft' THEN 'page'
                ELSE ${schema.contents.type} END`,
          })
          .where(inArray(schema.contents.cid, chunk)));
      for (const chunk of chunkArray(orphanRevisionCids, D1_SAFE_IN_LIST_SIZE)) {
        markStatements.push(
          auth.db.delete(schema.relationships).where(inArray(schema.relationships.cid, chunk)),
          auth.db.delete(schema.fields).where(inArray(schema.fields.cid, chunk)),
          auth.db.delete(schema.contents).where(inArray(schema.contents.cid, chunk)),
        );
      }
      if (type === 'post') {
        for (const chunk of chunkArray(allowedCids, D1_SAFE_IN_LIST_SIZE)) {
          markStatements.push(
            auth.db.update(schema.metas)
              .set({
                count: sql`(
                  SELECT COUNT(*)
                  FROM ${schema.relationships}
                  INNER JOIN ${schema.contents} ON ${schema.relationships.cid} = ${schema.contents.cid}
                  WHERE ${schema.relationships.mid} = ${schema.metas.mid}
                    AND ${schema.contents.type} = 'post'
                    AND ${schema.contents.status} = 'publish'
                )`,
              })
              .where(inArray(
                schema.metas.mid,
                auth.db.select({ mid: schema.relationships.mid })
                  .from(schema.relationships)
                  .where(inArray(schema.relationships.cid, chunk)),
              )),
          );
        }
      }
      const batchFn = (auth.db as any).batch;
      if (typeof batchFn === 'function') {
        await batchFn.call(auth.db, markStatements as any);
      } else {
        for (const statement of markStatements) await statement;
      }
      for (const content of allowedContents) {
        const baseType = isPageContentType(content.type) ? 'page' : 'post';
        const nextType = markStatus === 'draft' ? `${baseType}_draft` : baseType;
        const finishData = {
          ...content,
          status: markStatus,
          type: nextType,
        };
        if (markStatus === 'publish') {
          await doHook(pluginCtx, baseType === 'page' ? 'page:afterPublish' : 'post:afterPublish', finishData, {
            capabilityRuntime: pluginCtx.capabilityRuntime,
          });
        }
        await doHook(pluginCtx, baseType === 'page' ? 'page:afterSave' : 'post:afterSave', finishData, {
          capabilityRuntime: pluginCtx.capabilityRuntime,
        });
      }
    }
  }

  await invalidateSiteCache(auth.db);

  const referer = safeAdminRedirectUrl(
    request.headers.get('referer'),
    auth.options.siteUrl || '',
    fallbackRedirect,
  );
  return createAdminSuccessRedirect(request, auth.options, auth.uid, flashMessage, referer);
}
