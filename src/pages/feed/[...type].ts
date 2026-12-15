import type { APIRoute } from 'astro';
import { schema, type Database } from '@/db';
import { buildPermalink } from '@/lib/content';
import { permalinkCategorySql } from '@/lib/permalink-category';
import { renderCommentText, renderContent } from '@/lib/markdown';
import { generateRss2, generateAtom, generateRss1, type FeedItem } from '@/lib/feed';
import { applyFilterSafely } from '@/lib/plugin';
import { clampFeedItems, getFeedRuntime, renderFeedResponse } from '@/lib/feed-helpers';
import { eq, and, desc, getTableColumns, lte, sql, or } from 'drizzle-orm';
import { publicFeedCondition, publishedPostCondition } from '@/lib/content-visibility';

export const GET: APIRoute = async ({ request, locals, params }) => {
  const { db, options, urls, pluginCtx, i18n, autoLocale } = await getFeedRuntime(locals, request);

  const type = params.type || '';
  const isComments = type.includes('comments');
  const isAtom = type.startsWith('atom');
  const isRss1 = type.startsWith('rss');

  if (isComments) {
    return generateCommentsFeed(request, db, options, urls, pluginCtx, i18n, autoLocale, isAtom, isRss1);
  }

  // Posts feed
  // G7-7: feed limit is configurable via options.feedItems with
  // sensible bounds so admins can tune for slow clients without
  // letting a typo blow the response into the megabytes.
  const feedLimit = clampFeedItems(options.feedItems);
  const posts = await db
    .select({ ...getTableColumns(schema.contents), category: permalinkCategorySql(options.permalinkPattern) })
    .from(schema.contents)
    .where(
      and(
        publishedPostCondition(),
        publicFeedCondition(),
      ),
    )
    .orderBy(desc(schema.contents.created))
    .limit(feedLimit);

  // Fetch authors and categories in one D1 round trip (guarding empty authorIds
  // so posts with authorId=0/null never generate invalid `IN ()` SQL).
  const authorIds = [...new Set(posts.map((p) => p.authorId).filter((id): id is number => typeof id === 'number' && id > 0))];
  const postIds = posts.map((p) => p.cid);
  let authors: Array<{ uid: number; name: string | null; screenName: string | null }> = [];
  let catData: Array<{ cid: number; name: string | null }> = [];
  if (postIds.length > 0) {
    const catQuery = db
      .select({ cid: schema.relationships.cid, name: schema.metas.name })
      .from(schema.relationships)
      .innerJoin(schema.metas, eq(schema.relationships.mid, schema.metas.mid))
      .where(
        and(
          sql`${schema.relationships.cid} IN (${sql.join(postIds.map(id => sql`${id}`), sql`, `)})`,
          eq(schema.metas.type, 'category')
        )
      );
    if (authorIds.length > 0) {
      [authors, catData] = await db.batch([
        db
          .select({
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
  }
  const authorMap = new Map(authors.map((a) => [a.uid, a]));
  const postCats = new Map<number, string[]>();
  for (const row of catData) {
    if (!postCats.has(row.cid)) postCats.set(row.cid, []);
    if (row.name) postCats.get(row.cid)!.push(row.name);
  }

  const config = {
    title: options.title,
    description: options.description,
    link: urls.siteUrl,
    feedUrl: isAtom ? urls.feedAtomUrl : isRss1 ? urls.feedRssUrl : urls.feedUrl,
    i18n,
    lastBuildDate: posts[0] ? new Date((posts[0].created || 0) * 1000) : new Date(),
  };

  const items: FeedItem[] = [];
  for (const post of posts) {
    const author = authorMap.get(post.authorId || 0);
    // G7-6: distinguish description (always the excerpt) from
    // content:encoded (full body, only when feedFullText is on). The
    // legacy code emitted the full body in both fields when feedFullText
    // was enabled, doubling the payload.
    const rendered = renderContent(post.text || '');
    const cats = postCats.get(post.cid) || [];
    let item: FeedItem = {
      title: post.title || i18n.t('feed.untitled', {}, 'Untitled'),
      link: buildPermalink(
        post,
        urls.siteUrl,
        options.permalinkPattern as string | undefined,
        undefined,
        options.timezone,
      ),
      content: options.feedFullText ? rendered.html : '',
      excerpt: rendered.plainExcerpt,
      date: new Date((post.created || 0) * 1000),
      author: author?.screenName || author?.name || undefined,
      categories: cats,
    };
    // Apply feed:item filter — plugins can modify each feed item
    item = await applyFilterSafely(pluginCtx, 'feed:item', item, { i18n, capabilityRuntime: pluginCtx.capabilityRuntime });
    items.push(item);
  }

  let xml: string;
  let contentType: string;

  if (isAtom) {
    xml = generateAtom(config, items);
    contentType = 'application/atom+xml; charset=utf-8';
  } else if (isRss1) {
    xml = generateRss1(config, items);
    contentType = 'application/rdf+xml; charset=utf-8';
  } else {
    xml = generateRss2(config, items);
    contentType = 'application/rss+xml; charset=utf-8';
  }

  return renderFeedResponse(pluginCtx, xml, contentType, {
    requestUrl: new URL(request?.url || urls.feedUrl || urls.siteUrl || 'http://localhost/'),
    type,
    options,
    urls,
    i18n,
    autoLocale,
    capabilityRuntime: pluginCtx.capabilityRuntime,
  });
};

async function generateCommentsFeed(
  request: Request,
  db: Database,
  options: import('@/lib/options').SiteOptions,
  urls: any,
  pluginCtx: Parameters<typeof applyFilterSafely>[0],
  i18n: import('@/lib/i18n').I18n,
  autoLocale: boolean,
  isAtom: boolean,
  isRss1: boolean
) {
  const feedLimit = clampFeedItems(options.feedItems);
  const whereConditions = [
    eq(schema.comments.status, 'approved'),
    eq(schema.contents.status, 'publish'),
    publicFeedCondition(),
    or(eq(schema.contents.type, 'post'), eq(schema.contents.type, 'page')),
    lte(schema.contents.created, Math.floor(Date.now() / 1000)),
  ];
  if (options.commentsShowCommentOnly) {
    whereConditions.push(eq(schema.comments.type, 'comment'));
  }
  const recentRows = await db
    .select({ comment: schema.comments, content: schema.contents, category: permalinkCategorySql(options.permalinkPattern) })
    .from(schema.comments)
    .innerJoin(schema.contents, eq(schema.comments.cid, schema.contents.cid))
    .where(and(...whereConditions))
    .orderBy(desc(schema.comments.created))
    .limit(feedLimit);

  const config = {
    title: i18n.t('feed.comments.title', { siteTitle: options.title }, `${options.title} - Recent comments`),
    description: i18n.t('feed.comments.description', { siteTitle: options.title }, `Recent comments on ${options.title}`),
    link: urls.siteUrl,
    feedUrl: isAtom ? urls.commentsFeedAtomUrl : isRss1 ? urls.commentsFeedRssUrl : urls.commentsFeedUrl,
    i18n,
    lastBuildDate: recentRows[0] ? new Date((recentRows[0].comment.created || 0) * 1000) : new Date(),
  };

  const commentRenderOptions = {
    markdown: !!options.commentsMarkdown,
    htmlTagAllowed: options.commentsHTMLTagAllowed,
  };
  const items: FeedItem[] = [];
  for (const { comment, content, category } of recentRows) {
    let item: FeedItem = {
      title: i18n.t('feed.comment.title', { author: comment.author || i18n.t('feed.anonymous', {}, 'Anonymous') }, `${comment.author || 'Anonymous'}'s comment`),
      link: `${buildPermalink(
        { ...content, category },
        urls.siteUrl,
        options.permalinkPattern as string | undefined,
        options.pagePattern as string | undefined,
        options.timezone,
      )}#comment-${comment.coid}`,
      content: renderCommentText(comment.text || '', commentRenderOptions),
      date: new Date((comment.created || 0) * 1000),
      author: comment.author || i18n.t('feed.anonymous', {}, 'Anonymous'),
    };
    item = await applyFilterSafely(pluginCtx, 'feed:item', item, { i18n, capabilityRuntime: pluginCtx.capabilityRuntime });
    items.push(item);
  }

  let xml: string;
  let contentType: string;

  if (isAtom) {
    xml = generateAtom(config, items);
    contentType = 'application/atom+xml; charset=utf-8';
  } else if (isRss1) {
    xml = generateRss1(config, items);
    contentType = 'application/rdf+xml; charset=utf-8';
  } else {
    xml = generateRss2(config, items);
    contentType = 'application/rss+xml; charset=utf-8';
  }

  return renderFeedResponse(pluginCtx, xml, contentType, {
    requestUrl: new URL(request?.url || urls.commentsFeedUrl || urls.siteUrl || 'http://localhost/'),
    type: 'comments',
    options,
    urls,
    i18n,
    autoLocale,
    capabilityRuntime: pluginCtx.capabilityRuntime,
  });
}
