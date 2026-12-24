import { sql } from 'drizzle-orm';
import { schema, type Database } from '@/db';
import { hasPermission } from '@/lib/auth';
import { isSafeUploadObjectPath, parseAttachmentMeta, type AttachmentMeta } from '@/lib/attachment';
import { invalidateSiteCache } from '@/lib/cache';
import { doHook, type HookContext } from '@/lib/plugin';
import type { SiteOptions } from '@/lib/options';

export interface AttachmentLifecycleContext {
  db: Database;
  bucket: Pick<R2Bucket, 'delete'> | null | undefined;
  pluginCtx: HookContext;
  actor: {
    uid: number;
    group: string | null;
    user: typeof schema.users.$inferSelect;
  };
  request: Request;
  options: SiteOptions;
}

export interface AttachmentDeletionResult {
  deleted: number[];
  forbidden: number[];
  missing: number[];
  orphanRisk: number[];
}

interface ParsedTarget {
  cid: number;
  meta: AttachmentMeta;
  path: string | null;
}

const D1_IN_CHUNK_SIZE = 80;

export async function deleteAttachments(
  context: AttachmentLifecycleContext,
  cids: readonly number[],
): Promise<AttachmentDeletionResult> {
  const requested = [...new Set(cids.filter(id => Number.isSafeInteger(id) && id > 0))];
  const result: AttachmentDeletionResult = { deleted: [], forbidden: [], missing: [], orphanRisk: [] };
  if (requested.length === 0) return result;

  const rows: Array<typeof schema.contents.$inferSelect> = [];
  for (let offset = 0; offset < requested.length; offset += D1_IN_CHUNK_SIZE) {
    const chunk = requested.slice(offset, offset + D1_IN_CHUNK_SIZE);
    const idList = sql.join(chunk.map(id => sql`${id}`), sql`, `);
    const chunkRows = await context.db.select().from(schema.contents)
      .where(sql`${schema.contents.cid} IN (${idList})`);
    rows.push(...chunkRows);
  }
  const byId = new Map(rows.map(row => [row.cid, row]));
  const isEditor = hasPermission(context.actor.group || 'visitor', 'editor');
  const targets: ParsedTarget[] = [];

  for (const cid of requested) {
    const row = byId.get(cid);
    if (!row || row.type !== 'attachment') {
      result.missing.push(cid);
      continue;
    }
    if (!isEditor && row.authorId !== context.actor.uid) {
      result.forbidden.push(cid);
      continue;
    }
    const meta = parseAttachmentMeta(row.text);
    const rawPath = typeof meta.path === 'string' && meta.path.trim() ? meta.path : null;
    let path: string | null = rawPath;
    if (!rawPath) {
      recordOrphanRisk(result, cid, 'metadata_path_missing');
    } else if (!isSafeUploadObjectPath(rawPath)) {
      recordOrphanRisk(result, cid, 'metadata_path_invalid');
      path = null;
    }
    targets.push({ cid, meta, path });
  }

  if (targets.length > 0) {
    const targetIds = targets.map(target => target.cid);
    const deleteStatements = [];
    for (let offset = 0; offset < targetIds.length; offset += D1_IN_CHUNK_SIZE) {
      const chunk = targetIds.slice(offset, offset + D1_IN_CHUNK_SIZE);
      const deleteList = sql.join(chunk.map(id => sql`${id}`), sql`, `);
      deleteStatements.push(
        context.db.delete(schema.comments)
          .where(sql`${schema.comments.cid} IN (${deleteList})`),
        context.db.delete(schema.fields)
          .where(sql`${schema.fields.cid} IN (${deleteList})`),
        context.db.delete(schema.relationships)
          .where(sql`${schema.relationships.cid} IN (${deleteList})`),
        context.db.delete(schema.contents)
          .where(sql`${schema.contents.cid} IN (${deleteList}) AND ${schema.contents.type} = 'attachment'`),
      );
    }
    await context.db.batch(deleteStatements as [any, ...any[]]);
    result.deleted.push(...targetIds);
    await invalidateSiteCache(context.db);
  }

  // External side effects (R2 object removal and plugin hooks) run only after
  // the D1 delete commits, so a failed DB write never leaves dangling pointers.
  const storageResults = await Promise.allSettled(targets.map(async target => {
    if (!target.path) return;
    if (!context.bucket) throw new Error('R2 binding unavailable');
    await context.bucket.delete(target.path);
  }));
  storageResults.forEach((storageResult, index) => {
    if (storageResult.status === 'rejected') {
      recordOrphanRisk(result, targets[index].cid, 'r2_delete_failed', storageResult.reason);
    }
  });

  for (const target of targets) {
    await doHook(context.pluginCtx, 'upload:delete', {
      cid: target.cid,
      ...target.meta,
    }, {
      request: context.request,
      options: context.options,
      user: context.actor.user,
      capabilityRuntime: context.pluginCtx.capabilityRuntime,
    });
  }

  return result;
}

function recordOrphanRisk(
  result: AttachmentDeletionResult,
  cid: number,
  reason: 'metadata_path_missing' | 'metadata_path_invalid' | 'r2_delete_failed',
  error?: unknown,
): void {
  if (!result.orphanRisk.includes(cid)) result.orphanRisk.push(cid);
  console.warn({
    event: 'attachment_orphan_risk',
    cid,
    reason,
    error: error instanceof Error ? error.message : error === undefined ? undefined : String(error),
  });
}
