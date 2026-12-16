/**
 * Shared utilities for feed generation — used by the main feed route and
 * sub-channel feeds (category / tag / author).
 */

import { generateAtom, generateRss1, generateRss2, type FeedConfig, type FeedItem } from '@/lib/feed';
import type { I18n } from '@/lib/i18n';
import type { TimezoneSetting } from '@/lib/timezone';
import { createRequestI18n } from '@/lib/i18n-runtime';
import { buildCategoryLink, buildPermalink } from '@/lib/content';
import { renderContent } from '@/lib/markdown';
import {
  applyFilterSafely,
  parseActivatedPlugins,
  setActivatedPlugins,
  type HookContext,
} from '@/lib/plugin';
import { getDb, schema, type Database } from '@/db';
import { computeUrls, loadOptions, type SiteOptions } from '@/lib/options';
import { getRequestCoreContextFromLocals } from '@/lib/context';
import { publicFeedCondition, publishedPostCondition } from '@/lib/content-visibility';
import { buildCategoryDirectoryMap, getCategoryDescendantMids } from '@/lib/category-tree';
import { chunkArray, D1_SAFE_IN_LIST_SIZE } from '@/lib/d1-limits';
import { permalinkCategorySql } from '@/lib/permalink-category';
import { and, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { createRequestCapabilityRuntime } from '@/lib/request-capability';

export const FEED_ITEMS_DEFAULT = 10;
export const FEED_ITEMS_MIN = 5;
export const FEED_ITEMS_MAX = 50;

export type FeedFormat = 'rss2' | 'rss1' | 'atom';

export function clampFeedItems(rawValue: unknown): number {
  const n = parseInt(String(rawValue ?? FEED_ITEMS_DEFAULT), 10) || FEED_ITEMS_DEFAULT;
  return Math.min(FEED_ITEMS_MAX, Math.max(FEED_ITEMS_MIN, n));
}

export function renderFeedDocument(config: FeedConfig, items: FeedItem[], format: FeedFormat): {
  xml: string;
  contentType: string;
} {
  if (format === 'atom') {
    return { xml: generateAtom(config, items), contentType: 'application/atom+xml; charset=utf-8' };
  }
  if (format === 'rss1') {
    return { xml: generateRss1(config, items), contentType: 'application/rdf+xml; charset=utf-8' };
  }
  return { xml: generateRss2(config, items), contentType: 'application/rss+xml; charset=utf-8' };
}

export async function getFeedRuntime(locals: App.Locals, request?: Request) {
  const core = getRequestCoreContextFromLocals(locals);
  const db = core?.db ?? getDb(env.DB);
  const options = core?.options ?? await loadOptions(db);
  const pluginCtx: HookContext = core?.pluginCtx ?? { activatedPlugins: new Set<string>() };
  const urls = computeUrls(options);
  if (!core) {
    await setActivatedPlugins(
      pluginCtx,
      parseActivatedPlugins(options.activatedPlugins as string | undefined),
    );
    pluginCtx.capabilityRuntime = createRequestCapabilityRuntime({
      request: request || new Request(urls.feedUrl || 'http://localhost/feed'),
      db,
      options,
      activatedPlugins: pluginCtx.activatedPlugins,
      activationGeneration: pluginCtx.activationGeneration,
    });
  }
  const runtime = core?.i18n && core.resolvedLocale
    ? { i18n: core.i18n, resolvedLocale: core.resolvedLocale, autoLocale: core.autoLocale }
    : createRequestI18n(
        typeof options.lang === 'string' ? options.lang : 'zh_CN',
        request || new Request(urls.feedUrl || 'http://localhost/feed'),
        pluginCtx.activatedPlugins,
      );
  return { db, options, urls, pluginCtx, ...runtime };
}

export interface PostFeedEnrichment {
  authorMap: Map<number, string>;
  postCats: Map<number, string[]>;
}

export async function loadPostFeedEnrichment(
  db: Database,
  posts: Array<{ cid: number; authorId?: number | null }>,
): Promise<PostFeedEnrichment> {
  const authorMap = new Map<number, string>();
  const postCats = new Map<number, string[]>();
  const postIds = posts.map(p => p.cid);
  if (postIds.length === 0) return { authorMap, postCats };

  const authorIds = [...new Set(
    posts.map(p => p.authorId).filter((id): id is number => typeof id === 'number' && id > 0),
  )];
  const catQuery = db
    .select({ cid: schema.relationships.cid, name: schema.metas.name })
    .from(schema.relationships)
    .innerJoin(schema.metas, eq(schema.relationships.mid, schema.metas.mid))
    .where(and(
      sql`${schema.relationships.cid} IN (${sql.join(postIds.map(id => sql`${id}`), sql`, `)})`,
      eq(schema.metas.type, 'category'),
    ));

  let authors: Array<{ uid: number; name: string | null; screenName: string | null }> = [];
  let catData: Array<{ cid: number; name: string | null }> = [];
  if (authorIds.length > 0) {
    [authors, catData] = await db.batch([
      db.select({
        uid: schema.users.uid,
        name: schema.users.name,
        screenName: schema.users.screenName,
      })
        .from(schema.users)
        .where(sql`${schema.users.uid} IN (${sql.join(authorIds.map(id => sql`${id}`), sql`, `)})`),
      catQuery,
    ]);
  } else {
    catData = await catQuery;
  }

  for (const author of authors) {
    const label = author.screenName || author.name || '';
    if (label) authorMap.set(author.uid, label);
  }
  for (const row of catData) {
    if (!row.name) continue;
    if (!postCats.has(row.cid)) postCats.set(row.cid, []);
    postCats.get(row.cid)!.push(row.name);
  }
  return { authorMap, postCats };
}

export interface BuildFeedItemExtra {
  author?: string;
  categories?: string[];
  commentsNum?: number;
}

export async function buildFeedItem(
  post: {
    cid: number;
    slug: string | null;
    type: string | null;
    created: number | null;
    title: string | null;
    text?: string | null;
    category?: string | null;
    commentsNum?: number | null;
  },
  siteUrl: string,
  permalinkPattern: string | undefined,
  pagePattern: string | undefined,
  pluginCtx: HookContext,
  feedFullText?: boolean,
  i18n?: I18n,
  timezone?: TimezoneSetting,
  extra: BuildFeedItemExtra = {},
): Promise<FeedItem> {
  const rendered = renderContent(post.text || '');
  const link = buildPermalink(post, siteUrl, permalinkPattern, pagePattern, timezone);

  let item: FeedItem = {
    title: post.title || i18n?.t('feed.untitled', {}, 'Untitled') || 'Untitled',
    link,
    content: feedFullText ? rendered.html : '',
    excerpt: rendered.plainExcerpt,
    date: new Date((post.created || 0) * 1000),
    author: extra.author,
    categories: extra.categories,
    commentsNum: extra.commentsNum ?? (post.commentsNum ?? 0),
    commentsUrl: `${link}#comments`,
  };

  item = await applyFilterSafely(pluginCtx, 'feed:item', item, { i18n, capabilityRuntime: pluginCtx.capabilityRuntime });
  return item;
}

export interface SubChannelFeedRuntime {
  db: Database;
  options: SiteOptions;
  urls: ReturnType<typeof computeUrls>;
  pluginCtx: HookContext;
  i18n: I18n;
  autoLocale: boolean;
}

export async function generateCategoryFeedResponse(
  runtime: SubChannelFeedRuntime,
  request: Request | undefined,
  slug: string,
  format: FeedFormat = 'rss2',
  feedUrlOverride?: string,
): Promise<Response> {
  const { db, options, urls, pluginCtx, i18n, autoLocale } = runtime;
  const cat = await db.query.metas.findFirst({
    where: and(eq(schema.metas.type, 'category'), eq(schema.metas.slug, slug)),
  });
  if (!cat) return new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });

  const allCategories = await db
    .select({
      mid: schema.metas.mid,
      name: schema.metas.name,
      slug: schema.metas.slug,
      parent: schema.metas.parent,
      order: schema.metas.order,
    })
    .from(schema.metas)
    .where(eq(schema.metas.type, 'category'));
  const descendantMids = getCategoryDescendantMids(allCategories, cat.mid);
  const midExistsClauses = chunkArray(descendantMids, D1_SAFE_IN_LIST_SIZE).map((chunk) =>
    sql`EXISTS (
      SELECT 1 FROM ${schema.relationships}
      WHERE ${schema.relationships.cid} = ${schema.contents.cid}
        AND ${inArray(schema.relationships.mid, chunk)}
    )`,
  );
  const categoryScopeCondition = midExistsClauses.length === 1
    ? midExistsClauses[0]
    : sql`(${sql.join(midExistsClauses, sql` OR `)})`;

  const limit = clampFeedItems(options.feedItems);
  const rows = await db
    .select({ contents: schema.contents, category: permalinkCategorySql(options.permalinkPattern) })
    .from(schema.contents)
    .where(and(
      categoryScopeCondition,
      publishedPostCondition(),
      publicFeedCondition(),
    ))
    .orderBy(desc(schema.contents.created))
    .limit(limit);

  const posts = rows.map(row => ({ ...row.contents, category: row.category }));
  const { authorMap, postCats } = await loadPostFeedEnrichment(db, posts);
  const items: FeedItem[] = [];
  for (const post of posts) {
    items.push(await buildFeedItem(
      post,
      urls.siteUrl,
      options.permalinkPattern as string | undefined,
      undefined,
      pluginCtx,
      !!options.feedFullText,
      i18n,
      options.timezone,
      {
        author: post.authorId ? authorMap.get(post.authorId) : undefined,
        categories: postCats.get(post.cid) || (cat.name ? [cat.name] : []),
        commentsNum: post.commentsNum ?? 0,
      },
    ));
  }

  const directoryMap = buildCategoryDirectoryMap(allCategories);
  const encodedSlug = encodeURIComponent(slug);
  const feedUrl = feedUrlOverride || `${urls.siteUrl}/category/${encodedSlug}/feed.xml`;
  const config: FeedConfig = {
    title: i18n.t('feed.category.title', { siteTitle: options.title, category: cat.name || '' }, `${options.title} - Category: ${cat.name || ''}`),
    link: buildCategoryLink(
      cat.slug || slug,
      urls.siteUrl,
      options.categoryPattern as string | undefined,
      cat.mid,
      directoryMap.get(cat.mid),
    ),
    description: cat.description || options.description || '',
    feedUrl,
    i18n,
    lastBuildDate: items[0]?.date || new Date(),
  };
  const { xml, contentType } = renderFeedDocument(config, items, format);
  return renderFeedResponse(
    pluginCtx,
    xml,
    contentType,
    { requestUrl: new URL(request?.url || feedUrl || 'http://localhost/'), type: slug, options, urls, i18n, autoLocale },
  );
}

export async function generateTagFeedResponse(
  runtime: SubChannelFeedRuntime,
  request: Request | undefined,
  slug: string,
  format: FeedFormat = 'rss2',
  feedUrlOverride?: string,
): Promise<Response> {
  const { db, options, urls, pluginCtx, i18n, autoLocale } = runtime;
  const tag = await db.query.metas.findFirst({
    where: and(eq(schema.metas.type, 'tag'), eq(schema.metas.slug, slug)),
  });
  if (!tag) return new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });

  const limit = clampFeedItems(options.feedItems);
  const rows = await db
    .select({ contents: schema.contents, category: permalinkCategorySql(options.permalinkPattern) })
    .from(schema.contents)
    .innerJoin(schema.relationships, eq(schema.contents.cid, schema.relationships.cid))
    .where(and(
      eq(schema.relationships.mid, tag.mid),
      publishedPostCondition(),
      publicFeedCondition(),
    ))
    .orderBy(desc(schema.contents.created))
    .limit(limit);

  const posts = rows.map(row => ({ ...row.contents, category: row.category }));
  const { authorMap, postCats } = await loadPostFeedEnrichment(db, posts);
  const items: FeedItem[] = [];
  for (const post of posts) {
    items.push(await buildFeedItem(
      post,
      urls.siteUrl,
      options.permalinkPattern as string | undefined,
      undefined,
      pluginCtx,
      !!options.feedFullText,
      i18n,
      options.timezone,
      {
        author: post.authorId ? authorMap.get(post.authorId) : undefined,
        categories: postCats.get(post.cid) || [],
        commentsNum: post.commentsNum ?? 0,
      },
    ));
  }

  const encodedSlug = encodeURIComponent(slug);
  const feedUrl = feedUrlOverride || `${urls.siteUrl}/tag/${encodedSlug}/feed.xml`;
  const config: FeedConfig = {
    title: i18n.t('feed.tag.title', { siteTitle: options.title, tag: tag.name || '' }, `${options.title} - Tag: ${tag.name || ''}`),
    link: `${urls.siteUrl}/tag/${encodedSlug}/`,
    description: tag.description || options.description || '',
    feedUrl,
    i18n,
    lastBuildDate: items[0]?.date || new Date(),
  };
  const { xml, contentType } = renderFeedDocument(config, items, format);
  return renderFeedResponse(
    pluginCtx,
    xml,
    contentType,
    { requestUrl: new URL(request?.url || feedUrl || 'http://localhost/'), type: slug, options, urls, i18n, autoLocale },
  );
}

export async function generateAuthorFeedResponse(
  runtime: SubChannelFeedRuntime,
  request: Request | undefined,
  uid: number,
  format: FeedFormat = 'rss2',
  feedUrlOverride?: string,
): Promise<Response> {
  const { db, options, urls, pluginCtx, i18n, autoLocale } = runtime;
  const author = await db.query.users.findFirst({
    columns: { name: true, screenName: true },
    where: eq(schema.users.uid, uid),
  });
  if (!author) return new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });

  const limit = clampFeedItems(options.feedItems);
  const posts = await db
    .select({ ...getTableColumns(schema.contents), category: permalinkCategorySql(options.permalinkPattern) })
    .from(schema.contents)
    .where(and(
      eq(schema.contents.authorId, uid),
      publishedPostCondition(),
      publicFeedCondition(),
    ))
    .orderBy(desc(schema.contents.created))
    .limit(limit);

  const displayName = author.screenName || author.name || i18n.t('feed.user', { uid }, `User ${uid}`);
  const { postCats } = await loadPostFeedEnrichment(db, posts.map(p => ({ cid: p.cid })));
  const items: FeedItem[] = [];
  for (const post of posts) {
    items.push(await buildFeedItem(
      post,
      urls.siteUrl,
      options.permalinkPattern as string | undefined,
      undefined,
      pluginCtx,
      !!options.feedFullText,
      i18n,
      options.timezone,
      {
        author: displayName,
        categories: postCats.get(post.cid) || [],
        commentsNum: post.commentsNum ?? 0,
      },
    ));
  }

  const feedUrl = feedUrlOverride || `${urls.siteUrl}/author/${uid}/feed.xml`;
  const config: FeedConfig = {
    title: i18n.t('feed.author.title', { siteTitle: options.title, author: displayName }, `${options.title} - Author: ${displayName}`),
    link: `${urls.siteUrl}/author/${uid}/`,
    description: options.description || '',
    feedUrl,
    i18n,
    lastBuildDate: items[0]?.date || new Date(),
  };
  const { xml, contentType } = renderFeedDocument(config, items, format);
  return renderFeedResponse(
    pluginCtx,
    xml,
    contentType,
    { requestUrl: new URL(request?.url || feedUrl || 'http://localhost/'), type: String(uid), options, urls, i18n, autoLocale },
  );
}

/**
 * Apply the complete-feed filter after the XML document has been generated.
 * Keeping this in the shared helper makes category/tag/author feeds follow
 * the same lifecycle as the main feed route.
 */
export async function renderFeedResponse(
  pluginCtx: HookContext,
  xml: string,
  contentType: string,
  extra: Record<string, unknown>,
): Promise<Response> {
  const filteredXml = await applyFilterSafely(pluginCtx, 'feed:render', xml, {
    ...extra,
    capabilityRuntime: extra.capabilityRuntime ?? pluginCtx.capabilityRuntime,
  });
  const response = xmlResponse(typeof filteredXml === 'string' ? filteredXml : xml, contentType);
  if (extra.autoLocale === true) response.headers.set('Vary', 'Accept-Language');
  return response;
}

export function xmlResponse(xml: string, contentType: string): Response {
  return new Response(xml, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, s-maxage=1800',
    },
  });
}
