/**
 * Sidebar data loader
 * Aggregates recent posts, comments, categories, and archives
 * Uses db.batch() to execute all queries in a single D1 round-trip.
 */
import { eq, desc, and, lte, or, isNull, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { schema } from '@/db';
import { buildPermalink, buildCategoryLink, buildDateLink } from '@/lib/content';
import { permalinkCategorySql } from '@/lib/permalink-category';
import { applyFilterSafely, type HookContext } from '@/lib/plugin';
import { publishedPostCondition, nowSeconds } from '@/lib/content-visibility';
import { getTimezoneDateParts, type TimezoneSetting } from '@/lib/timezone';
import { renderCommentText, stripHtmlTags } from '@/lib/markdown';
import { flattenCategoryTree } from '@/lib/category-tree';

type SidebarDatabase = Pick<Database, 'batch' | 'select'>;
// Snapshots are version-keyed, so content/options writes invalidate them by
// changing the key. A longer TTL mainly protects logged-in/cache-bypassed page
// views from repeatedly rebuilding identical global chrome data.
const SIDEBAR_SNAPSHOT_TTL_MS = 300_000;
const SIDEBAR_LIST_SIZE_MAX = 100;

export interface SidebarData {
  recentPosts: Array<{ title: string; permalink: string }>;
  recentComments: Array<{ author: string; excerpt: string; permalink: string }>;
  categories: Array<{
    mid?: number;
    parent?: number;
    depth?: number;
    name: string;
    slug: string;
    count: number;
    permalink: string;
  }>;
  archives: Array<{ date: string; permalink: string }>;
}

export interface SidebarLoadOptions {
  postsListSize?: number;
  commentsListSize?: number;
  commentsShowCommentOnly?: boolean;
}

type SidebarSnapshot = { key: string; expiresAt: number; data: SidebarData };
type NavPage = { title: string; slug: string; permalink: string };
type NavSnapshot = { key: string; expiresAt: number; data: NavPage[] };
// Isolate-level snapshots (not WeakMap-by-db): getDb() yields a fresh handle
// each request, so Database-keyed WeakMaps never reuse across requests.
let sidebarSnapshot: SidebarSnapshot | null = null;
let navSnapshot: NavSnapshot | null = null;

/** Test-only: clear isolate sidebar/nav snapshots. */
export function resetSidebarSnapshots(): void {
  sidebarSnapshot = null;
  navSnapshot = null;
}

function clampSidebarListSize(value: unknown, fallback = 10): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(SIDEBAR_LIST_SIZE_MAX, Math.trunc(parsed));
}

function cloneSidebarData(data: SidebarData): SidebarData {
  return {
    recentPosts: data.recentPosts.map(item => ({ ...item })),
    recentComments: data.recentComments.map(item => ({ ...item })),
    categories: data.categories.map(item => ({ ...item })),
    archives: data.archives.map(item => ({ ...item })),
  };
}

export async function loadSidebarData(
  ctx: HookContext,
  db: SidebarDatabase,
  siteUrl: string,
  permalinkPattern?: string | null,
  categoryPattern?: string | null,
  pagePattern?: string | null,
  cacheVersion: string | number = 0,
  bundleName = '',
  timezone: TimezoneSetting = 'UTC',
  sidebarOptions: SidebarLoadOptions = {},
): Promise<SidebarData> {
  const postsListSize = clampSidebarListSize(sidebarOptions.postsListSize, 10);
  const commentsListSize = clampSidebarListSize(sidebarOptions.commentsListSize, 10);
  const commentsShowCommentOnly = !!sidebarOptions.commentsShowCommentOnly;
  const cacheKey = `${cacheVersion}\0${bundleName}\0${siteUrl}\0${permalinkPattern || ''}\0${categoryPattern || ''}\0${pagePattern || ''}\0${timezone}\0${postsListSize}\0${commentsListSize}\0${commentsShowCommentOnly ? 1 : 0}`;
  const cached = sidebarSnapshot;
  if (cached && cached.key === cacheKey && cached.expiresAt > Date.now()) {
    return await applyFilterSafely(
      ctx,
      'sidebar:data',
      cloneSidebarData(cached.data),
      db,
      siteUrl,
      { capabilityRuntime: ctx.capabilityRuntime },
    );
  }

  const now = nowSeconds();
  const commentConditions = [
    eq(schema.comments.status, 'approved'),
    // Never leak comments from password-protected posts/pages into the global sidebar.
    or(isNull(schema.contents.password), eq(schema.contents.password, '')),
    or(
      publishedPostCondition(now),
      and(
        eq(schema.contents.type, 'page'),
        eq(schema.contents.status, 'publish'),
        lte(schema.contents.created, now),
      ),
    ),
  ];
  if (commentsShowCommentOnly) {
    commentConditions.push(eq(schema.comments.type, 'comment'));
  }

  const [recentPostRows, recentCommentRows, categoryRows, archiveCreatedRows] = await db.batch([
    // Recent posts
    db
      .select({
        cid: schema.contents.cid,
        title: schema.contents.title,
        slug: schema.contents.slug,
        type: schema.contents.type,
        created: schema.contents.created,
        category: permalinkCategorySql(permalinkPattern),
      })
      .from(schema.contents)
      .where(publishedPostCondition(now))
      .orderBy(desc(schema.contents.created))
      .limit(postsListSize),

    // Recent comments — only need a short preview, not the whole body.
    // Join contents so comment permalinks follow the configured patterns.
    db
      .select({
        coid: schema.comments.coid,
        cid: schema.comments.cid,
        author: schema.comments.author,
        text: sql<string>`substr(${schema.comments.text}, 1, 200)`,
        contentSlug: schema.contents.slug,
        contentType: schema.contents.type,
        contentCreated: schema.contents.created,
        category: permalinkCategorySql(permalinkPattern),
      })
      .from(schema.comments)
      .innerJoin(schema.contents, eq(schema.comments.cid, schema.contents.cid))
      // An approved comment must still belong to publicly visible, unlocked content:
      // a post that was unpublished, made private, password-protected, or rescheduled
      // would otherwise keep leaking its comment author/excerpt/permalinks into
      // every page's sidebar.
      .where(and(...commentConditions))
      .orderBy(desc(schema.comments.created))
      .limit(commentsListSize),

    // Categories
    db
      .select({
        mid: schema.metas.mid,
        name: schema.metas.name,
        slug: schema.metas.slug,
        count: schema.metas.count,
        order: schema.metas.order,
        parent: schema.metas.parent,
      })
      .from(schema.metas)
      .where(eq(schema.metas.type, 'category'))
      .orderBy(schema.metas.order),

    // Monthly archives: index-only scan over (type, status, created) folded into
    // unique local year/month buckets so full blog history is available in one query.
    db
      .select({ created: schema.contents.created })
      .from(schema.contents)
      .where(publishedPostCondition(now))
      .orderBy(desc(schema.contents.created)),
  ] as const);

  const recentPosts = recentPostRows.map((p) => ({
    title: p.title || ctx.i18n?.t('core.content.untitled', {}, 'Untitled') || 'Untitled',
    permalink: buildPermalink(
      p,
      siteUrl,
      permalinkPattern,
      undefined,
      timezone,
    ),
  }));

  const recentComments = recentCommentRows.map((c) => {
    const plain = stripHtmlTags(renderCommentText(c.text || '', { markdown: true })).replace(/\s+/g, ' ').trim();
    return {
      author: c.author || ctx.i18n?.t('core.comment.anonymous', {}, 'Anonymous') || 'Anonymous',
      excerpt: plain.length > 35 ? `${plain.substring(0, 35)}...` : plain,
      permalink: `${buildPermalink(
        { cid: c.cid ?? 0, slug: c.contentSlug, type: c.contentType, created: c.contentCreated, category: c.category },
        siteUrl,
        permalinkPattern,
        pagePattern,
        timezone,
      )}#comment-${c.coid}`,
    };
  });

  const categories = flattenCategoryTree(categoryRows).map(({ item: c, depth, directory }) => ({
    mid: c.mid,
    parent: c.parent ?? 0,
    depth,
    name: c.name || '',
    slug: c.slug || '',
    count: c.count || 0,
    permalink: buildCategoryLink(c.slug || '', siteUrl, categoryPattern, c.mid, directory),
  }));

  const seenMonths = new Set<string>();
  const archives: Array<{ date: string; permalink: string }> = [];
  for (const row of archiveCreatedRows) {
    if (typeof row.created !== 'number' || !Number.isFinite(row.created)) continue;
    const { parts } = getTimezoneDateParts(row.created, timezone);
    const key = `${parts.year}-${parts.month}`;
    if (seenMonths.has(key)) continue;
    seenMonths.add(key);
    archives.push({
      date: formatArchiveMonth(parts.year, parts.month, ctx.i18n?.locale || 'en'),
      permalink: buildDateLink(parts.year, parts.month, undefined, siteUrl),
    });
  }

  const sidebarData = { recentPosts, recentComments, categories, archives };
  sidebarSnapshot = {
    key: cacheKey,
    expiresAt: Date.now() + SIDEBAR_SNAPSHOT_TTL_MS,
    data: sidebarData,
  };

  // Apply sidebar:data filter — plugins can add/modify sidebar widgets
  return await applyFilterSafely(
    ctx,
    'sidebar:data',
    cloneSidebarData(sidebarData),
    db,
    siteUrl,
    { capabilityRuntime: ctx.capabilityRuntime },
  );
}

/**
 * Load navigation pages (published pages for header nav)
 */
export async function loadNavPages(
  db: SidebarDatabase,
  siteUrl: string,
  pagePattern?: string | null,
  cacheVersion: string | number = 0,
  i18n?: HookContext['i18n'],
  bundleName = '',
  timezone?: TimezoneSetting,
  frontPage?: string | null,
): Promise<NavPage[]> {
  const frontPageKey = frontPage || 'recent';
  const cacheKey = `${cacheVersion}\0${bundleName}\0${siteUrl}\0${pagePattern || ''}\0${timezone || 'UTC'}\0${frontPageKey}`;
  const cached = navSnapshot;
  if (cached && cached.key === cacheKey && cached.expiresAt > Date.now()) {
    return cached.data.map(item => ({ ...item }));
  }

  const frontPageMatch = /^page:([1-9]\d*)$/.exec(frontPageKey);
  const frontPageCid = frontPageMatch ? Number(frontPageMatch[1]) : 0;

  const rows = await db
    .select({
      cid: schema.contents.cid,
      title: schema.contents.title,
      slug: schema.contents.slug,
      type: schema.contents.type,
      created: schema.contents.created,
      order: schema.contents.order,
    })
    .from(schema.contents)
    .where(
      and(
        eq(schema.contents.type, 'page'),
        eq(schema.contents.status, 'publish'),
        lte(schema.contents.created, nowSeconds())
      )
    )
    .orderBy(schema.contents.order);

  const visibleRows = frontPageCid > 0 ? rows.filter((p) => p.cid !== frontPageCid) : rows;
  const pages = visibleRows.map((p) => ({
    title: p.title || i18n?.t('core.content.untitled', {}, 'Untitled') || 'Untitled',
    slug: p.slug || '',
    permalink: buildPermalink(
      { cid: p.cid, slug: p.slug, type: p.type, created: p.created },
      siteUrl,
      undefined,
      pagePattern,
      timezone,
    ),
  }));
  navSnapshot = {
    key: cacheKey,
    expiresAt: Date.now() + SIDEBAR_SNAPSHOT_TTL_MS,
    data: pages,
  };
  return pages.map(item => ({ ...item }));
}

export function formatArchiveYear(year: number, locale: string): string {
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 1);
  try {
    return new Intl.DateTimeFormat(locale, { year: 'numeric', timeZone: 'UTC' }).format(date);
  } catch {
    return String(year);
  }
}

export function formatArchiveMonth(year: number, month: number, locale: string): string {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, 1);
  try {
    return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', timeZone: 'UTC' })
      .format(date);
  } catch {
    return new Intl.DateTimeFormat('en', { year: 'numeric', month: 'long', timeZone: 'UTC' })
      .format(date);
  }
}

export function formatArchiveDay(year: number, month: number, day: number, locale: string): string {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  try {
    return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
      .format(date);
  } catch {
    return new Intl.DateTimeFormat('en', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
      .format(date);
  }
}
