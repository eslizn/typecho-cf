import type { APIRoute } from 'astro';
import { schema } from '@/db';
import { isAdminActionResponse, jsonAdminActionError, requireAdminAction } from '@/lib/admin-auth';
import { createAdminSuccessRedirect } from '@/lib/admin-flash';
import { isInvalidCategoryParent } from '@/lib/category-tree';
import { writeWithUniqueMetaSlug } from '@/lib/slug';
import { invalidateSiteCache } from '@/lib/cache';
import { readAdminFormOrError } from '@/lib/input';
import { i18nMessage } from '@/lib/i18n';
import { jsonError, jsonOk, textError } from '@/lib/http';
import { chunkArray, D1_SAFE_IN_LIST_SIZE } from '@/lib/d1-limits';
import { eq, and, inArray, sql } from 'drizzle-orm';

type MetaType = 'category' | 'tag';

function parseMetaType(raw: string | null | undefined): MetaType | null {
  if (raw === 'category' || raw === 'tag') return raw;
  return null;
}

function isAjaxJsonRequest(request: Request): boolean {
  const accept = request.headers.get('accept')?.toLowerCase() || '';
  return accept.includes('application/json')
    || request.headers.get('x-requested-with')?.toLowerCase() === 'xmlhttprequest';
}

function buildPublishedPostCountSql() {
  return sql`(
    SELECT COUNT(*)
    FROM ${schema.relationships}
    INNER JOIN ${schema.contents} ON ${schema.relationships.cid} = ${schema.contents.cid}
    WHERE ${schema.relationships.mid} = ${schema.metas.mid}
      AND ${schema.contents.type} = 'post'
      AND ${schema.contents.status} = 'publish'
  )`;
}

function resolveSurvivingAncestor(
  startParent: number,
  removedSet: Set<number>,
  byId: Map<number, { mid: number; parent: number | null }>,
): number {
  const seen = new Set<number>();
  let cursor = startParent;
  while (cursor > 0 && removedSet.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    cursor = byId.get(cursor)?.parent ?? 0;
  }
  return cursor > 0 && !removedSet.has(cursor) && byId.has(cursor) ? cursor : 0;
}

export const POST: APIRoute = handler;

// GET only for reading (JSON list for autocomplete), never for state changes
export const GET: APIRoute = async ({ request, url }) => {
  const auth = await requireAdminAction(request, 'editor', { csrf: false });
  if (isAdminActionResponse(auth)) return jsonAdminActionError(request, auth);

  const type = parseMetaType(url.searchParams.get('type') || 'category');
  if (!type) {
    return jsonError(400, i18nMessage('admin.meta.invalidType', 'Invalid metadata type.'), undefined, auth.i18n);
  }

  const metas = await auth.db.select({
    mid: schema.metas.mid,
    name: schema.metas.name,
    slug: schema.metas.slug,
    count: schema.metas.count,
    parent: schema.metas.parent,
    order: schema.metas.order,
  })
    .from(schema.metas)
    .where(eq(schema.metas.type, type))
    .orderBy(schema.metas.order, schema.metas.name);
  return new Response(JSON.stringify(metas), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

async function handler({ request, url }: { request: Request; locals: App.Locals; url: URL }) {
  const auth = await requireAdminAction(request, 'editor');
  if (isAdminActionResponse(auth)) return auth;
  const db = auth.db;
  const options = auth.options;

  const formData = await readAdminFormOrError(request, undefined, auth.i18n);
  if (formData instanceof Response) return formData;

  const action = formData.get('action')?.toString() || url.searchParams.get('action') || '';
  const type = parseMetaType(
    formData.get('type')?.toString() || url.searchParams.get('type') || 'category',
  );
  if (!type) {
    return textError(400, i18nMessage('admin.meta.invalidType', 'Invalid metadata type.'), undefined, auth.i18n);
  }

  const error = (status: number, key: string, variables: Record<string, string | number> = {}, fallback = key) =>
    textError(status, i18nMessage(key, fallback, variables), undefined, auth.i18n);

  const mid = parseInt(formData.get('mid')?.toString() || url.searchParams.get('mid') || '0', 10);
  const name = formData.get('name')?.toString()?.trim() || '';
  const slug = formData.get('slug')?.toString()?.trim() || '';
  const description = formData.get('description')?.toString()?.trim() || '';
  const parentInput = parseInt(formData.get('parent')?.toString() || '0', 10);
  const parentMid = Number.isSafeInteger(parentInput) && parentInput > 0 ? parentInput : 0;
  const mids = formData.getAll('mid[]').map((v) => parseInt(v.toString(), 10)).filter((id) => Number.isSafeInteger(id) && id > 0);

  const redirectTo = type === 'tag' ? '/admin/manage-tags' : '/admin/manage-categories';
  const okRedirect = (key: string, fallback: string) =>
    createAdminSuccessRedirect(request, options, auth.uid, i18nMessage(key, fallback), redirectTo);

  if (action === 'create') {
    if (!name) return error(400, 'admin.meta.nameRequired', {}, 'Name is required.');
    let validatedParent = 0;
    if (type === 'category' && parentMid > 0) {
      const allCats = await db.select({
        mid: schema.metas.mid,
        name: schema.metas.name,
        slug: schema.metas.slug,
        parent: schema.metas.parent,
      }).from(schema.metas).where(eq(schema.metas.type, 'category'));
      if (isInvalidCategoryParent(allCats, 0, parentMid)) {
        return error(400, 'admin.meta.invalidParent', {}, 'The selected parent category is invalid or creates a circular hierarchy.');
      }
      validatedParent = parentMid;
    }

    await writeWithUniqueMetaSlug(db, slug, type, 0, (finalSlug) =>
      db.insert(schema.metas).values({
        name,
        slug: finalSlug,
        type,
        description: description || null,
        count: 0,
        order: 0,
        parent: validatedParent,
      }),
    name);

    await invalidateSiteCache(db);
    return okRedirect('admin.notice.created', 'Created successfully.');
  }

  if (action === 'update' && mid) {
    if (!name) return error(400, 'admin.meta.nameRequired', {}, 'Name is required.');
    const existing = await db.query.metas.findFirst({
      where: and(eq(schema.metas.mid, mid), eq(schema.metas.type, type)),
    });
    if (!existing) {
      return error(404, 'admin.meta.notFound', {}, 'The metadata does not exist or has a different type.');
    }

    let validatedParent = existing.parent ?? 0;
    if (type === 'category' && formData.has('parent')) {
      const allCats = await db.select({
        mid: schema.metas.mid,
        name: schema.metas.name,
        slug: schema.metas.slug,
        parent: schema.metas.parent,
      }).from(schema.metas).where(eq(schema.metas.type, 'category'));
      if (isInvalidCategoryParent(allCats, mid, parentMid)) {
        return error(400, 'admin.meta.invalidParent', {}, 'The selected parent category is invalid or creates a circular hierarchy.');
      }
      validatedParent = parentMid;
    }

    await writeWithUniqueMetaSlug(db, slug, type, mid, (finalSlug) =>
      db.update(schema.metas).set({
        name,
        slug: finalSlug,
        description: description || null,
        parent: type === 'category' ? validatedParent : 0,
      }).where(and(eq(schema.metas.mid, mid), eq(schema.metas.type, type))),
    name);

    await invalidateSiteCache(db);
    return okRedirect('admin.notice.updated', 'Updated successfully.');
  }

  if (action === 'delete') {
    const requestedIds = [...new Set(mids.length > 0 ? mids : (mid ? [mid] : []))];
    const targets: Array<{ mid: number; parent: number | null }> = [];
    for (const chunk of chunkArray(requestedIds, D1_SAFE_IN_LIST_SIZE)) {
      targets.push(...await db.select({ mid: schema.metas.mid, parent: schema.metas.parent }).from(schema.metas)
        .where(and(eq(schema.metas.type, type), inArray(schema.metas.mid, chunk))));
    }
    const deleteIds = targets.map(target => target.mid);
    if (deleteIds.length === 0) {
      return new Response(null, { status: 302, headers: { Location: redirectTo } });
    }

    const deleteStatements: any[] = [];
    if (type === 'category') {
      const defaultMid = parseInt(String(options.defaultCategory ?? '0'), 10);
      const deleteSet = new Set(deleteIds);
      if (defaultMid > 0 && deleteSet.has(defaultMid)) {
        return error(400, 'admin.meta.defaultCategoryProtected', {}, 'The default category cannot be deleted. Choose another default category first.');
      }

      const allCategories = await db.select({
        mid: schema.metas.mid,
        parent: schema.metas.parent,
      }).from(schema.metas).where(eq(schema.metas.type, 'category'));
      const catById = new Map(allCategories.map((c) => [c.mid, c]));
      const fallbackMid = (defaultMid > 0 && catById.has(defaultMid) && !deleteSet.has(defaultMid))
        ? defaultMid
        : (allCategories.find((c) => !deleteSet.has(c.mid))?.mid ?? 0);

      // Find posts linked to any deleted category and migrate those that would
      // otherwise become uncategorized to the default category.
      const affectedCids = new Set<number>();
      for (const chunk of chunkArray(deleteIds, D1_SAFE_IN_LIST_SIZE)) {
        const rows = await db.selectDistinct({ cid: schema.relationships.cid })
          .from(schema.relationships)
          .where(inArray(schema.relationships.mid, chunk));
        for (const row of rows) affectedCids.add(row.cid);
      }

      const orphanCids: number[] = [];
      if (fallbackMid > 0 && affectedCids.size > 0) {
        const survivingCategoryMids = allCategories
          .map((c) => c.mid)
          .filter((id) => !deleteSet.has(id));
        const hasOtherCategory = new Set<number>();
        if (survivingCategoryMids.length > 0) {
          for (const cidChunk of chunkArray([...affectedCids], D1_SAFE_IN_LIST_SIZE)) {
            const rels = await db.select({
              cid: schema.relationships.cid,
              mid: schema.relationships.mid,
            })
              .from(schema.relationships)
              .innerJoin(schema.metas, eq(schema.relationships.mid, schema.metas.mid))
              .where(and(
                inArray(schema.relationships.cid, cidChunk),
                eq(schema.metas.type, 'category'),
              ));
            for (const rel of rels) {
              if (!deleteSet.has(rel.mid)) hasOtherCategory.add(rel.cid);
            }
          }
        }
        for (const cidVal of affectedCids) {
          if (!hasOtherCategory.has(cidVal)) orphanCids.push(cidVal);
        }
      }

      for (const chunk of chunkArray(deleteIds, D1_SAFE_IN_LIST_SIZE)) {
        deleteStatements.push(
          db.delete(schema.relationships).where(inArray(schema.relationships.mid, chunk)),
        );
      }
      if (fallbackMid > 0 && orphanCids.length > 0) {
        for (const chunk of chunkArray(orphanCids, D1_SAFE_IN_LIST_SIZE - 3)) {
          deleteStatements.push(
            db.insert(schema.relationships)
              .select((qb) => qb.select({
                cid: schema.contents.cid,
                mid: sql<number>`${fallbackMid}`.as('mid'),
              }).from(schema.contents).where(and(
                inArray(schema.contents.cid, chunk),
                sql`EXISTS (SELECT 1 FROM ${schema.metas} WHERE ${schema.metas.mid} = ${fallbackMid} AND ${schema.metas.type} = 'category')`,
              )))
              .onConflictDoNothing(),
          );
        }
      }

      // Reparent surviving child categories of deleted categories to their nearest surviving ancestor.
      for (const cat of allCategories) {
        if (deleteSet.has(cat.mid)) continue;
        const currentParent = cat.parent ?? 0;
        if (currentParent > 0 && deleteSet.has(currentParent)) {
          const nextParent = resolveSurvivingAncestor(currentParent, deleteSet, catById);
          deleteStatements.push(
            db.update(schema.metas)
              .set({ parent: nextParent })
              .where(and(eq(schema.metas.mid, cat.mid), eq(schema.metas.type, 'category'))),
          );
        }
      }

      for (const chunk of chunkArray(deleteIds, D1_SAFE_IN_LIST_SIZE)) {
        deleteStatements.push(
          db.delete(schema.metas).where(and(eq(schema.metas.type, 'category'), inArray(schema.metas.mid, chunk))),
        );
      }

      if (fallbackMid > 0 && orphanCids.length > 0) {
        deleteStatements.push(
          db.update(schema.metas)
            .set({ count: buildPublishedPostCountSql() })
            .where(and(eq(schema.metas.mid, fallbackMid), eq(schema.metas.type, 'category'))),
        );
      }
    } else {
      for (const chunk of chunkArray(deleteIds, D1_SAFE_IN_LIST_SIZE)) {
        deleteStatements.push(
          db.delete(schema.relationships).where(inArray(schema.relationships.mid, chunk)),
          db.delete(schema.metas).where(and(eq(schema.metas.type, type), inArray(schema.metas.mid, chunk))),
        );
      }
    }

    await db.batch(deleteStatements as [any, ...any[]]);

    await invalidateSiteCache(db);
    return okRedirect('admin.notice.deleted', 'Deleted successfully.');
  }

  if (action === 'merge') {
    const mergeMid = parseInt(formData.get('merge')?.toString() || url.searchParams.get('merge') || '0', 10);
    if (!Number.isSafeInteger(mergeMid) || mergeMid <= 0) {
      return error(400, 'admin.meta.mergeTargetRequired', {}, 'Please choose a valid target to merge into.');
    }
    const targetRow = await db.query.metas.findFirst({
      where: and(eq(schema.metas.mid, mergeMid), eq(schema.metas.type, type)),
    });
    if (!targetRow) {
      return error(400, 'admin.meta.mergeTargetRequired', {}, 'Please choose a valid target to merge into.');
    }

    const requestedSources = [...new Set(mids)].filter((id) => id !== mergeMid);
    const validSources: Array<{ mid: number; parent: number | null }> = [];
    for (const chunk of chunkArray(requestedSources, D1_SAFE_IN_LIST_SIZE)) {
      validSources.push(...await db.select({ mid: schema.metas.mid, parent: schema.metas.parent })
        .from(schema.metas)
        .where(and(eq(schema.metas.type, type), inArray(schema.metas.mid, chunk))));
    }
    const sourceIds = validSources.map((row) => row.mid);
    if (sourceIds.length === 0) {
      return new Response(null, { status: 302, headers: { Location: redirectTo } });
    }

    const sourceSet = new Set(sourceIds);
    if (type === 'category') {
      const defaultMid = parseInt(String(options.defaultCategory ?? '0'), 10);
      if (defaultMid > 0 && sourceSet.has(defaultMid)) {
        return error(400, 'admin.meta.defaultCategoryProtected', {}, 'The default category cannot be deleted. Choose another default category first.');
      }
    }

    const affectedCids = new Set<number>();
    for (const chunk of chunkArray(sourceIds, D1_SAFE_IN_LIST_SIZE)) {
      const rows = await db.selectDistinct({ cid: schema.relationships.cid })
        .from(schema.relationships)
        .where(inArray(schema.relationships.mid, chunk));
      for (const row of rows) affectedCids.add(row.cid);
    }

    const mergeStatements: any[] = [];
    for (const chunk of chunkArray([...affectedCids], D1_SAFE_IN_LIST_SIZE - 3)) {
      mergeStatements.push(
        db.insert(schema.relationships)
          .select((qb) => qb.select({
            cid: schema.contents.cid,
            mid: sql<number>`${mergeMid}`.as('mid'),
          }).from(schema.contents).where(and(
            inArray(schema.contents.cid, chunk),
            sql`EXISTS (SELECT 1 FROM ${schema.metas} WHERE ${schema.metas.mid} = ${mergeMid} AND ${schema.metas.type} = ${type})`,
          )))
          .onConflictDoNothing(),
      );
    }
    for (const chunk of chunkArray(sourceIds, D1_SAFE_IN_LIST_SIZE)) {
      mergeStatements.push(
        db.delete(schema.relationships).where(inArray(schema.relationships.mid, chunk)),
      );
    }

    if (type === 'category') {
      const allCategories = await db.select({
        mid: schema.metas.mid,
        parent: schema.metas.parent,
      }).from(schema.metas).where(eq(schema.metas.type, 'category'));
      const catById = new Map(allCategories.map((c) => [c.mid, c]));
      // If the merge target itself was a child of one of the merged-away
      // categories, re-home it first to avoid creating a cycle.
      if ((targetRow.parent ?? 0) > 0 && sourceSet.has(targetRow.parent!)) {
        const safeParent = resolveSurvivingAncestor(targetRow.parent!, sourceSet, catById);
        mergeStatements.push(
          db.update(schema.metas)
            .set({ parent: safeParent })
            .where(and(eq(schema.metas.mid, mergeMid), eq(schema.metas.type, 'category'))),
        );
      }
      for (const cat of allCategories) {
        if (cat.mid === mergeMid || sourceSet.has(cat.mid)) continue;
        if ((cat.parent ?? 0) > 0 && sourceSet.has(cat.parent!)) {
          mergeStatements.push(
            db.update(schema.metas)
              .set({ parent: mergeMid })
              .where(and(eq(schema.metas.mid, cat.mid), eq(schema.metas.type, 'category'))),
          );
        }
      }
    }

    for (const chunk of chunkArray(sourceIds, D1_SAFE_IN_LIST_SIZE)) {
      mergeStatements.push(
        db.delete(schema.metas).where(and(eq(schema.metas.type, type), inArray(schema.metas.mid, chunk))),
      );
    }
    mergeStatements.push(
      db.update(schema.metas)
        .set({ count: buildPublishedPostCountSql() })
        .where(and(eq(schema.metas.mid, mergeMid), eq(schema.metas.type, type))),
    );

    await db.batch(mergeStatements as [any, ...any[]]);
    await invalidateSiteCache(db);
    return okRedirect('admin.notice.merged', 'Selected items have been merged.');
  }

  if (action === 'sort') {
    const orderedIds = [...new Set(mids)];
    if (orderedIds.length === 0) {
      return isAjaxJsonRequest(request)
        ? jsonOk({ sorted: true })
        : new Response(null, { status: 302, headers: { Location: redirectTo } });
    }
    const existingSet = new Set<number>();
    for (const chunk of chunkArray(orderedIds, D1_SAFE_IN_LIST_SIZE)) {
      const rows = await db.select({ mid: schema.metas.mid })
        .from(schema.metas)
        .where(and(eq(schema.metas.type, type), inArray(schema.metas.mid, chunk)));
      for (const row of rows) existingSet.add(row.mid);
    }
    const validOrdered = orderedIds.filter((id) => existingSet.has(id));
    if (validOrdered.length > 0) {
      const sortStatements = validOrdered.map((id, idx) =>
        db.update(schema.metas)
          .set({ order: idx + 1 })
          .where(and(eq(schema.metas.mid, id), eq(schema.metas.type, type))),
      );
      await db.batch(sortStatements as [any, ...any[]]);
      await invalidateSiteCache(db);
    }
    if (isAjaxJsonRequest(request)) {
      return jsonOk({ sorted: true });
    }
    return okRedirect('admin.notice.sorted', 'Order has been updated.');
  }

  if (action === 'default' && mid && type === 'category') {
    const existing = await db.query.metas.findFirst({
      where: and(eq(schema.metas.mid, mid), eq(schema.metas.type, 'category')),
    });
    if (!existing) {
      return error(404, 'admin.meta.categoryNotFound', {}, 'The category does not exist.');
    }
    const { setOption } = await import('@/lib/options');
    await setOption(db, 'defaultCategory', String(mid));
    return okRedirect('admin.notice.updated', 'Updated successfully.');
  }

  if (action === 'refresh') {
    // Recalculate from live published posts inside each update and commit as one batch.
    const chunks = mids.length ? chunkArray([...new Set(mids)], D1_SAFE_IN_LIST_SIZE) : [[]];
    const statements = chunks.map(chunk => db.update(schema.metas)
      .set({ count: buildPublishedPostCountSql() })
      .where(and(
        eq(schema.metas.type, type),
        chunk.length ? inArray(schema.metas.mid, chunk) : undefined,
      )));
    await db.batch(statements as [typeof statements[number], ...typeof statements]);

    await invalidateSiteCache(db);
    return okRedirect('admin.notice.refreshed', 'Counts have been refreshed.');
  }

  return error(400, 'admin.error.invalidAction', {}, 'Invalid action.');
}
