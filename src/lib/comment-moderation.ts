import { and, eq, sql } from 'drizzle-orm';
import { schema, type Database } from '@/db';
import { hasPermission } from '@/lib/auth';
import { invalidateSiteCache } from '@/lib/cache';
import { doHook, type HookContext } from '@/lib/plugin';
import type { I18n } from '@/lib/i18n';

export const COMMENT_ACTIONS = ['approve', 'approved', 'waiting', 'spam', 'delete'] as const;
export type CommentAction = typeof COMMENT_ACTIONS[number];

export interface CommentModerationFilters {
  /** Comment status to list; omit to scope by author only (status totals). */
  status?: string;
  keywords?: string;
  cid?: number | null;
  /** When true, scope even editors/admins to comments on their own authored content. */
  mineOnly?: boolean;
}

/**
 * WHERE scope for the admin comment list and its per-status totals.
 *
 * Moderation rights follow `contents.authorId` — the *current* author of the
 * content — and never `comments.ownerId`, which is only a historical snapshot
 * (AGENTS.md §4.1). Editors and administrators see everything unless `mineOnly`
 * is enabled; everyone else sees only comments on content they authored.
 */
export function commentModerationScope(
  viewer: { uid: number; group?: string | null },
  filters: CommentModerationFilters = {},
) {
  const conditions = [];
  if (filters.status) conditions.push(eq(schema.comments.status, filters.status));
  if (filters.mineOnly || !hasPermission(viewer.group || 'visitor', 'editor')) {
    conditions.push(eq(schema.contents.authorId, viewer.uid));
  }
  if (filters.keywords) {
    const escaped = filters.keywords.replace(/[\\%_]/g, '\\$&');
    conditions.push(sql`${schema.comments.text} LIKE ${`%${escaped}%`} ESCAPE '\\'`);
  }
  if (filters.cid) conditions.push(eq(schema.comments.cid, filters.cid));
  return and(...conditions);
}

type CommentRow = typeof schema.comments.$inferSelect;
type UserRow = typeof schema.users.$inferSelect;

export function normalizeCommentAction(action: string): CommentAction | null {
  if (action === 'approve') return 'approved';
  return COMMENT_ACTIONS.includes(action as CommentAction) ? action as CommentAction : null;
}

/**
 * Check whether `user` may moderate `comment`.
 *
 * G7-4: the legacy implementation checked `comment.ownerId === user.uid`,
 * but ownerId is set at comment creation and never re-synced when a
 * post's author changes. We now ask the live `contents.authorId` so
 * permission tracks whoever currently owns the post.
 */
export async function canModerateComment(
  db: Database,
  user: UserRow,
  comment: CommentRow,
): Promise<boolean> {
  if (hasPermission(user.group || 'visitor', 'editor')) return true;
  if (!comment.cid) return false;
  const owner = await db.query.contents.findFirst({
    columns: { authorId: true },
    where: eq(schema.contents.cid, comment.cid),
  });
  return !!owner && owner.authorId === user.uid;
}

export async function getModeratableComment(
  db: Database,
  coid: number,
  user: UserRow,
  i18n?: I18n,
): Promise<CommentRow | Response> {
  const comment = await db.query.comments.findFirst({
    where: eq(schema.comments.coid, coid),
  });
  if (!comment) return new Response(i18n ? i18n.t('core.error.notFound', {}, 'Not Found') : 'Not Found', { status: 404 });
  if (!(await canModerateComment(db, user, comment))) {
    return new Response(i18n ? i18n.t('core.error.forbidden', {}, 'Forbidden') : 'Forbidden', { status: 403 });
  }
  return comment;
}

/**
 * Resolve and authorize a complete moderation selection in one query.
 * Missing comments retain the legacy "skip" behaviour, while any forbidden
 * row rejects the whole selection before writes begin.
 */
const D1_IN_CHUNK_SIZE = 80;

export async function getModeratableComments(
  db: Database,
  coids: number[],
  user: UserRow,
  i18n?: I18n,
): Promise<CommentRow[] | Response> {
  if (coids.length === 0) return [];
  const rows: Array<{ comment: CommentRow; contentAuthorId: number | null }> = [];
  for (let offset = 0; offset < coids.length; offset += D1_IN_CHUNK_SIZE) {
    const chunk = coids.slice(offset, offset + D1_IN_CHUNK_SIZE);
    const idList = sql.join(chunk.map(coid => sql`${coid}`), sql`, `);
    const chunkRows = await db
      .select({ comment: schema.comments, contentAuthorId: schema.contents.authorId })
      .from(schema.comments)
      .leftJoin(schema.contents, eq(schema.comments.cid, schema.contents.cid))
      .where(sql`${schema.comments.coid} IN (${idList})`);
    rows.push(...chunkRows);
  }
  const byId = new Map(rows.map(row => [row.comment.coid, row]));
  const isEditor = hasPermission(user.group || 'visitor', 'editor');
  const comments: CommentRow[] = [];
  for (const coid of coids) {
    const row = byId.get(coid);
    if (!row) continue;
    if (!isEditor && row.contentAuthorId !== user.uid) {
      return new Response(i18n ? i18n.t('core.error.forbidden', {}, 'Forbidden') : 'Forbidden', { status: 403 });
    }
    comments.push(row.comment);
  }
  return comments;
}

export async function applyCommentAction(
  ctx: HookContext,
  db: Database,
  comment: CommentRow,
  action: CommentAction,
  options?: Record<string, unknown>,
): Promise<void> {
  await applyCommentActions(ctx, db, [comment], action, options);
}

/** Apply a validated selection in one D1 batch and fire hooks in input order. */
export async function applyCommentActions(
  ctx: HookContext,
  db: Database,
  comments: CommentRow[],
  action: CommentAction,
  options?: Record<string, unknown>,
): Promise<void> {
  if (comments.length === 0) return;
  const statements: any[] = [];
  const affectedCids = new Set<number>();

  for (const comment of comments) {
    if (comment.cid) affectedCids.add(comment.cid);
    if (action === 'delete') {
      statements.push(db.delete(schema.comments).where(eq(schema.comments.coid, comment.coid)));
      continue;
    }

    const nextStatus = action === 'approved' ? 'approved' : action;
    statements.push(
      db.update(schema.comments)
        .set({ status: nextStatus })
        .where(eq(schema.comments.coid, comment.coid)),
    );
  }

  // Recount from live rows after all mutations in the same atomic D1 batch.
  // Snapshot deltas double-count concurrent/retried approvals and deletions.
  for (const cid of affectedCids) {
    statements.push(
      db.update(schema.contents)
        .set({ commentsNum: sql`(SELECT COUNT(*) FROM ${schema.comments} WHERE ${schema.comments.cid} = ${cid} AND ${schema.comments.status} = 'approved')` })
        .where(eq(schema.contents.cid, cid)),
    );
  }
  await db.batch(statements as [any, ...any[]]);

  for (const comment of comments) {
    const oldStatus = comment.status;
    const newStatus = action === 'delete' ? 'deleted' : action === 'approved' ? 'approved' : action;
    await doHook(ctx, 'comment:action', comment, {
      action, oldStatus, newStatus, options,
      capabilityRuntime: ctx.capabilityRuntime,
    });
  }
}

export async function deleteSpamCommentsForUser(
  db: Database,
  user: UserRow,
  cid?: number | null,
): Promise<number> {
  const isEditor = hasPermission(user.group || 'visitor', 'editor');
  if (isEditor) {
    const whereClause = cid
      ? and(eq(schema.comments.status, 'spam'), eq(schema.comments.cid, cid))
      : eq(schema.comments.status, 'spam');
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(schema.comments)
      .where(whereClause);
    const count = Number(row?.count ?? 0);
    if (count === 0) return 0;
    await db.delete(schema.comments).where(whereClause);
    return count;
  }

  // Non-editor: clear spam attached to posts the user currently owns.
  // G7-4: use the live contents.authorId rather than the historical
  // comment.ownerId. A correlated subquery keeps the statement under D1's
  // 100-bound-parameter cap regardless of how many posts the user owns.
  const ownedContent = sql`SELECT ${schema.contents.cid} FROM ${schema.contents} WHERE ${schema.contents.authorId} = ${user.uid}`;
  const whereClause = cid
    ? and(
      eq(schema.comments.status, 'spam'),
      eq(schema.comments.cid, cid),
      sql`${schema.comments.cid} IN (${ownedContent})`,
    )
    : and(
      eq(schema.comments.status, 'spam'),
      sql`${schema.comments.cid} IN (${ownedContent})`,
    );
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(schema.comments)
    .where(whereClause);
  const count = Number(row?.count ?? 0);
  if (count === 0) return 0;
  await db.delete(schema.comments).where(whereClause);
  return count;
}

export async function purgeCommentModerationCache(
  db: Database,
): Promise<void> {
  await invalidateSiteCache(db);
}
