import { eq, getTableColumns, sql } from 'drizzle-orm';
import { schema, type Database } from '@/db';
import { applyFilter, doHook, type HookContext } from '@/lib/plugin';
import type { SiteOptions } from '@/lib/options';
import { normalizeHttpUrl } from '@/lib/url';
import { buildPermalink } from '@/lib/content';
import { permalinkCategorySql } from '@/lib/permalink-category';
import { invalidateSiteCache } from '@/lib/cache';
import { verifyFeedbackSource } from '@/lib/feedback-verification';
import { isCommentAutoClosed } from '@/lib/content-visibility';

/**
 * Clamp a (possibly plugin-filtered) feedback status to the values the comment
 * moderation queue uses. `approved` is only ever set explicitly — by the
 * moderation switch being off, or by a plugin filter.
 */
function normalizeFeedbackStatus(value: unknown): 'approved' | 'waiting' {
  if (value === 'approved') return 'approved';
  return 'waiting';
}

/**
 * Per-IP cap for the public trackback / pingback endpoints. The counter is
 * in-isolate (see trackSlidingWindow), so it is best-effort abuse friction
 * rather than a global quota — the endpoints are unauthenticated and have no
 * other cost control.
 */
export const INCOMING_FEEDBACK_RATE_LIMIT = { windowSeconds: 60, maxRequests: 5 };

export async function saveIncomingFeedback(
  db: Database, pluginCtx: HookContext, options: SiteOptions,
  input: { cid: number; author: string; mail?: string; url: string; text: string; type: 'trackback' | 'pingback'; ip: string; agent: string },
): Promise<number | Response> {
  const [content] = await db
    .select({ ...getTableColumns(schema.contents), category: permalinkCategorySql(options.permalinkPattern) })
    .from(schema.contents).where(eq(schema.contents.cid, input.cid)).limit(1);
  if (!content || !['post', 'page'].includes(content.type || '') || content.status !== 'publish') {
    return new Response('not-found', { status: 404 });
  }
  // A scheduled row is not public yet and must not accept feedback early.
  if ((content.created ?? 0) > Math.floor(Date.now() / 1000)) {
    return new Response('not-found', { status: 404 });
  }
  if (content.password) return new Response('password-protected', { status: 403 });
  if (content.allowPing !== '1' || isCommentAutoClosed(content.created, options)) {
    return new Response('pinging-not-allowed', { status: 403 });
  }
  const sourceUrl = normalizeHttpUrl(input.url);
  if (!sourceUrl || !input.author.trim() || !input.text.trim()) return new Response('invalid-feedback', { status: 400 });
  // Check duplicates before making an outbound verification request to avoid
  // amplifying repeated spam submissions into unnecessary network traffic.
  const duplicate = await db.query.comments.findFirst({
    columns: { coid: true },
    where: (comments, { and, eq }) => and(
      eq(comments.cid, input.cid), eq(comments.type, input.type), eq(comments.url, sourceUrl),
    ),
  });
  if (duplicate) return new Response('duplicate-feedback', { status: 409 });

  // Confirm the source page actually links back to the target. Feedback that
  // cannot be verified is rejected outright (nothing is written): a pingback
  // is supposed to prove the backlink, and storing unverified rows would only
  // turn the comment table into a spam dump.
  //
  // Whether *verified* feedback needs review is decided solely by
  // `commentsRequireModeration` — `waiting` when it is on, `approved` when off.
  const targetUrl = buildPermalink(
    content,
    options.siteUrl || '',
    options.permalinkPattern as string | undefined,
    options.pagePattern as string | undefined,
    options.timezone,
  );
  const verified = await verifyFeedbackSource(sourceUrl, targetUrl);
  if (!verified) return new Response('source-not-verified', { status: 403 });

  const now = Math.floor(Date.now() / 1000);
  const baseline: Record<string, unknown> = {
    cid: input.cid, created: now, author: input.author.slice(0, 150), authorId: 0,
    ownerId: content.authorId || 0, mail: (input.mail || '').slice(0, 150), url: sourceUrl,
    ip: input.ip, agent: input.agent.slice(0, 255), text: input.text.slice(0, 10000), type: input.type,
    status: options.commentsRequireModeration ? 'waiting' : 'approved', parent: 0,
  };
  const filtered = await applyFilter(
    pluginCtx,
    input.type === 'trackback' ? 'feedback:trackback:before' : 'feedback:pingback:before',
    baseline,
    { db, options, content, capabilityRuntime: pluginCtx.capabilityRuntime },
  );
  const value = { ...baseline, ...(filtered as Record<string, unknown>) };
  const status = normalizeFeedbackStatus(value.status);
  // A plugin filter is trusted, but it must not lift the length caps the
  // baseline applies: every field here ultimately comes from an unauthenticated
  // remote peer.
  const text = String(value.text || '').slice(0, 10_000);
  const author = String(value.author || '').slice(0, 150);
  const mail = String(value.mail || '').slice(0, 150);
  const rawFilteredUrl = String(value.url || '').slice(0, 255);
  const url = (rawFilteredUrl ? normalizeHttpUrl(rawFilteredUrl) : null) || sourceUrl;
  const agent = String(value.agent || '').slice(0, 255);
  const ownerId = content.authorId || 0;
  const insertStatement = db.insert(schema.comments)
    .select(sql`
      SELECT NULL, ${input.cid}, ${now}, ${author}, 0, ${ownerId}, ${mail}, ${url},
        ${input.ip}, ${agent}, ${text}, ${input.type}, ${status}, 0
      WHERE EXISTS (
        SELECT 1 FROM ${schema.contents}
        WHERE ${schema.contents.cid} = ${input.cid}
          AND ${schema.contents.type} IN ('post', 'page')
          AND ${schema.contents.status} = 'publish'
      )
    `)
    .returning({ coid: schema.comments.coid });
  // Feedback and its approved counter must commit together, just like a
  // normal comment. A failed counter update must not leave a saved row.
  const [inserted] = status === 'approved'
    ? await db.batch([
      insertStatement,
      db.update(schema.contents).set({ commentsNum: sql`COALESCE(${schema.contents.commentsNum}, 0) + 1` })
        .where(eq(schema.contents.cid, input.cid)),
    ])
    : await db.batch([insertStatement]);
  if (!inserted[0]?.coid) {
    return new Response('not-found', { status: 404 });
  }
  // Approved feedback changes public comment output and commentsNum, exactly
  // like a normal comment write.
  if (status === 'approved') {
    await invalidateSiteCache(db);
  }
  const row = { ...value, author, mail, url, text, cid: input.cid, coid: inserted[0]?.coid };
  await doHook(
    pluginCtx,
    input.type === 'trackback' ? 'feedback:trackback:after' : 'feedback:pingback:after',
    row,
    { capabilityRuntime: pluginCtx.capabilityRuntime },
  );
  return inserted[0].coid;
}
