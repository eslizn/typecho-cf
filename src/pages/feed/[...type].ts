import type { APIRoute } from 'astro';
import { schema, type Database } from '@/db';
import { buildPermalink } from '@/lib/content';
import { permalinkCategorySql } from '@/lib/permalink-category';
import { renderCommentText, renderContent, stripHtmlTags } from '@/lib/markdown';
import { type FeedItem } from '@/lib/feed';
import { applyFilterSafely } from '@/lib/plugin';
import {
  clampFeedItems,
  generateAuthorFeedResponse,
  generateCategoryFeedResponse,
  generateTagFeedResponse,
  getFeedRuntime,
  loadPostFeedEnrichment,
  renderFeedDocument,
  renderFeedResponse,
  type FeedFormat,
} from '@/lib/feed-helpers';
import { parsePositiveInteger } from '@/lib/input';
import { eq, and, desc, getTableColumns, lte, or } from 'drizzle-orm';
import { publicFeedCondition, publishedPostCondition } from '@/lib/content-visibility';

function parseFeedFormatPrefix(prefix: string | undefined): FeedFormat {
  if (prefix === 'atom') return 'atom';
  if (prefix === 'rss') return 'rss1';
  return 'rss2';
}

export const GET: APIRoute = async ({ request, locals, params }) => {
  const runtime = await getFeedRuntime(locals, request);
  const { db, options, urls, pluginCtx, i18n, autoLocale } = runtime;

  const rawType = (params.type || '').replace(/^\/+|\/+$/g, '');

  // Typecho sub-channel feed URLs: /feed/(atom|rss|rss2)?/(category|tag|author)/<id>
  const subChannelMatch = rawType.match(/^(?:(atom|rss|rss2)\/)?(category|tag|author)\/([^/]+)$/);
  if (subChannelMatch) {
    const [, formatPrefix, kind, rawValue] = subChannelMatch;
    const format = parseFeedFormatPrefix(formatPrefix);
    const decodedValue = (() => {
      try { return decodeURIComponent(rawValue); } catch { return rawValue; }
    })();
    const feedUrl = `${urls.siteUrl}/feed/${rawType}/`;
    if (kind === 'category') {
      return generateCategoryFeedResponse(runtime, request, decodedValue, format, feedUrl);
    }
    if (kind === 'tag') {
      return generateTagFeedResponse(runtime, request, decodedValue, format, feedUrl);
    }
    const uid = parsePositiveInteger(decodedValue);
    if (!uid) return new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });
    return generateAuthorFeedResponse(runtime, request, uid, format, feedUrl);
  }

  let isComments = false;
  let format: FeedFormat;
  switch (rawType) {
    case '':
    case 'rss2':
      format = 'rss2';
      break;
    case 'rss':
      format = 'rss1';
      break;
    case 'atom':
      format = 'atom';
      break;
    case 'comments':
    case 'comments/rss2':
    case 'rss2/comments':
      isComments = true;
      format = 'rss2';
      break;
    case 'rss/comments':
    case 'comments/rss':
      isComments = true;
      format = 'rss1';
      break;
    case 'atom/comments':
    case 'comments/atom':
      isComments = true;
      format = 'atom';
      break;
    default:
      return new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });
  }

  if (isComments) {
    return generateCommentsFeed(request, db, options, urls, pluginCtx, i18n, autoLocale, format);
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

  const { authorMap, postCats } = await loadPostFeedEnrichment(db, posts);

  const config = {
    title: options.title,
    description: options.description,
    link: urls.siteUrl,
    feedUrl: format === 'atom' ? urls.feedAtomUrl : format === 'rss1' ? urls.feedRssUrl : urls.feedUrl,
    i18n,
    lastBuildDate: posts[0] ? new Date((posts[0].created || 0) * 1000) : new Date(),
  };

  const items: FeedItem[] = await Promise.all(posts.map(async (post) => {
    // G7-6: distinguish description (always the excerpt) from
    // content:encoded (full body, only when feedFullText is on). The
    // legacy code emitted the full body in both fields when feedFullText
    // was enabled, doubling the payload.
    const rendered = renderContent(post.text || '');
    const cats = postCats.get(post.cid) || [];
    const link = buildPermalink(
      post,
      urls.siteUrl,
      options.permalinkPattern as string | undefined,
      undefined,
      options.timezone,
    );
    const item: FeedItem = {
      title: post.title || i18n.t('feed.untitled', {}, 'Untitled'),
      link,
      content: options.feedFullText ? rendered.html : '',
      excerpt: rendered.plainExcerpt,
      date: new Date((post.created || 0) * 1000),
      author: post.authorId ? authorMap.get(post.authorId) : undefined,
      categories: cats,
      commentsNum: post.commentsNum ?? 0,
      commentsUrl: `${link}#comments`,
    };
    // Apply feed:item filter — plugins can modify each feed item
    return applyFilterSafely(pluginCtx, 'feed:item', item, { i18n, capabilityRuntime: pluginCtx.capabilityRuntime });
  }));

  const { xml, contentType } = renderFeedDocument(config, items, format);

  return renderFeedResponse(pluginCtx, xml, contentType, {
    requestUrl: new URL(request?.url || urls.feedUrl || urls.siteUrl || 'http://localhost/'),
    type: rawType,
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
  format: FeedFormat,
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
    .select({
      comment: schema.comments,
      content: {
        cid: schema.contents.cid,
        slug: schema.contents.slug,
        type: schema.contents.type,
        created: schema.contents.created,
      },
      category: permalinkCategorySql(options.permalinkPattern),
    })
    .from(schema.comments)
    .innerJoin(schema.contents, eq(schema.comments.cid, schema.contents.cid))
    .where(and(...whereConditions))
    .orderBy(desc(schema.comments.created))
    .limit(feedLimit);

  const config = {
    title: i18n.t('feed.comments.title', { siteTitle: options.title }, `${options.title} - Recent comments`),
    description: i18n.t('feed.comments.description', { siteTitle: options.title }, `Recent comments on ${options.title}`),
    link: urls.siteUrl,
    feedUrl: format === 'atom' ? urls.commentsFeedAtomUrl : format === 'rss1' ? urls.commentsFeedRssUrl : urls.commentsFeedUrl,
    i18n,
    lastBuildDate: recentRows[0] ? new Date((recentRows[0].comment.created || 0) * 1000) : new Date(),
  };

  const commentRenderOptions = {
    markdown: !!options.commentsMarkdown,
    htmlTagAllowed: options.commentsHTMLTagAllowed,
  };
  const items: FeedItem[] = await Promise.all(recentRows.map(async ({ comment, content, category }) => {
    const renderedComment = renderCommentText(comment.text || '', commentRenderOptions);
    const plainExcerpt = stripHtmlTags(renderedComment).replace(/\s+/g, ' ').trim();
    const item: FeedItem = {
      title: i18n.t('feed.comment.title', { author: comment.author || i18n.t('feed.anonymous', {}, 'Anonymous') }, `${comment.author || 'Anonymous'}'s comment`),
      link: `${buildPermalink(
        { ...content, category },
        urls.siteUrl,
        options.permalinkPattern as string | undefined,
        options.pagePattern as string | undefined,
        options.timezone,
      )}#comment-${comment.coid}`,
      content: renderedComment,
      excerpt: plainExcerpt,
      date: new Date((comment.created || 0) * 1000),
      author: comment.author || i18n.t('feed.anonymous', {}, 'Anonymous'),
    };
    return applyFilterSafely(pluginCtx, 'feed:item', item, { i18n, capabilityRuntime: pluginCtx.capabilityRuntime });
  }));

  const { xml, contentType } = renderFeedDocument(config, items, format);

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
