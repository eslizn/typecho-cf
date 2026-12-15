import type { APIRoute } from 'astro';
import { schema } from '@/db';
import { isAdminActionResponse, jsonAdminActionError, requireAdminAction } from '@/lib/admin-auth';
import { writeWithUniqueMetaSlug } from '@/lib/slug';
import { invalidateSiteCache } from '@/lib/cache';
import { readAdminFormOrError } from '@/lib/input';
import { i18nMessage } from '@/lib/i18n';
import { jsonError, textError } from '@/lib/http';
import { chunkArray, D1_SAFE_IN_LIST_SIZE } from '@/lib/d1-limits';
import { eq, and, inArray, sql } from 'drizzle-orm';

type MetaType = 'category' | 'tag';

function parseMetaType(raw: string | null | undefined): MetaType | null {
  if (raw === 'category' || raw === 'tag') return raw;
  return null;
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
  })
    .from(schema.metas)
    .where(eq(schema.metas.type, type))
    .orderBy(schema.metas.name);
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
  const mids = formData.getAll('mid[]').map((v) => parseInt(v.toString(), 10)).filter(Boolean);

  const redirectTo = type === 'tag' ? '/admin/manage-tags' : '/admin/manage-categories';

  if (action === 'create') {
    if (!name) return error(400, 'admin.meta.nameRequired', {}, 'Name is required.');
    await writeWithUniqueMetaSlug(db, slug, type, 0, (finalSlug) =>
      db.insert(schema.metas).values({
        name,
        slug: finalSlug,
        type,
        description: description || null,
        count: 0,
        order: 0,
      }),
    name);

    await invalidateSiteCache(db);
    return new Response(null, { status: 302, headers: { Location: redirectTo } });
  }

  if (action === 'update' && mid) {
    if (!name) return error(400, 'admin.meta.nameRequired', {}, 'Name is required.');
    const existing = await db.query.metas.findFirst({
      where: and(eq(schema.metas.mid, mid), eq(schema.metas.type, type)),
    });
    if (!existing) {
      return error(404, 'admin.meta.notFound', {}, 'The metadata does not exist or has a different type.');
    }
    await writeWithUniqueMetaSlug(db, slug, type, mid, (finalSlug) =>
      db.update(schema.metas).set({
        name,
        slug: finalSlug,
        description: description || null,
      }).where(and(eq(schema.metas.mid, mid), eq(schema.metas.type, type))),
    name);

    await invalidateSiteCache(db);
    return new Response(null, { status: 302, headers: { Location: redirectTo } });
  }

  if (action === 'delete') {
    const requestedIds = mids.length > 0 ? mids : (mid ? [mid] : []);
    // A bulk selection can exceed D1's 100-bound-parameter cap; the type
    // predicate also consumes one slot per statement.
    const targets: Array<{ mid: number }> = [];
    for (const chunk of chunkArray(requestedIds, D1_SAFE_IN_LIST_SIZE)) {
      targets.push(...await db.select({ mid: schema.metas.mid }).from(schema.metas)
        .where(and(eq(schema.metas.type, type), inArray(schema.metas.mid, chunk))));
    }
    const deleteIds = targets.map(target => target.mid);
    if (deleteIds.length === 0) {
      return new Response(null, { status: 302, headers: { Location: redirectTo } });
    }

    if (type === 'category') {
      const defaultMid = parseInt(String(options.defaultCategory ?? '0'), 10);
      for (const id of deleteIds) {
        if (id === defaultMid) {
          return error(400, 'admin.meta.defaultCategoryProtected', {}, 'The default category cannot be deleted. Choose another default category first.');
        }
      }
      const used: Array<{ mid: number | null }> = [];
      for (const chunk of chunkArray(deleteIds, D1_SAFE_IN_LIST_SIZE)) {
        used.push(...await db.selectDistinct({ mid: schema.relationships.mid })
          .from(schema.relationships)
          .where(inArray(schema.relationships.mid, chunk)));
      }
      if (used.length > 0) {
        const inUseSet = new Set(used.map(r => r.mid));
        const targets = deleteIds.filter(id => inUseSet.has(id));
        return error(400, 'admin.meta.categoryHasPosts', { ids: targets.join(', #') }, 'Category #{ids} still contains posts. Move the content first.');
      }
    }

    // One batched round trip for the whole selection instead of 2N deletes.
    const deleteStatements: any[] = [];
    for (const chunk of chunkArray(deleteIds, D1_SAFE_IN_LIST_SIZE)) {
      deleteStatements.push(
        db.delete(schema.relationships).where(inArray(schema.relationships.mid, chunk)),
        db.delete(schema.metas).where(and(eq(schema.metas.type, type), inArray(schema.metas.mid, chunk))),
      );
    }
    await db.batch(deleteStatements as [any, ...any[]]);

    await invalidateSiteCache(db);
    return new Response(null, { status: 302, headers: { Location: redirectTo } });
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
    return new Response(null, { status: 302, headers: { Location: redirectTo } });
  }

  if (action === 'refresh') {
    // Recalculate from live rows inside each update and commit as one batch.
    const chunks = mids.length ? chunkArray([...new Set(mids)], D1_SAFE_IN_LIST_SIZE) : [[]];
    const statements = chunks.map(chunk => db.update(schema.metas)
      .set({
        count: sql`(
          SELECT COUNT(*)
          FROM ${schema.relationships}
          INNER JOIN ${schema.contents} ON ${schema.relationships.cid} = ${schema.contents.cid}
          WHERE ${schema.relationships.mid} = ${schema.metas.mid}
            AND ${schema.contents.type} <> 'revision'
        )`,
      })
      .where(and(
        eq(schema.metas.type, type),
        chunk.length ? inArray(schema.metas.mid, chunk) : undefined,
      )));
    await db.batch(statements as [typeof statements[number], ...typeof statements]);

    await invalidateSiteCache(db);
    return new Response(null, { status: 302, headers: { Location: redirectTo } });
  }

  return error(400, 'admin.error.invalidAction', {}, 'Invalid action.');
}
