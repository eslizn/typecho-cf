import type { APIRoute } from 'astro';
import { schema } from '@/db';
import { generateRss2 } from '@/lib/feed';
import { clampFeedItems, buildFeedItem, getFeedRuntime, renderFeedResponse } from '@/lib/feed-helpers';
import { eq, and, desc } from 'drizzle-orm';
import { buildCategoryLink } from '@/lib/content';
import { publicFeedCondition, publishedPostCondition } from '@/lib/content-visibility';
import { permalinkCategorySql } from '@/lib/permalink-category';

export const GET: APIRoute = async ({ request, locals, params }) => {
  const slug = params.slug || '';
  const { db, options, urls, pluginCtx, i18n, autoLocale } = await getFeedRuntime(locals, request);

  const cat = await db.query.metas.findFirst({
    where: and(eq(schema.metas.type, 'category'), eq(schema.metas.slug, slug)),
  });
  if (!cat) return new Response(i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });

  const limit = clampFeedItems(options.feedItems);
  const rows = await db
    .select({ contents: schema.contents, category: permalinkCategorySql(options.permalinkPattern) })
    .from(schema.contents)
    .innerJoin(schema.relationships, eq(schema.contents.cid, schema.relationships.cid))
    .where(
      and(
        eq(schema.relationships.mid, cat.mid),
        publishedPostCondition(),
        publicFeedCondition(),
      ),
    )
    .orderBy(desc(schema.contents.created))
    .limit(limit);

  const items = [];
  for (const { contents: p, category } of rows) {
    items.push(
      await buildFeedItem({ ...p, category }, urls.siteUrl, options.permalinkPattern as string | undefined, undefined, pluginCtx, !!(options.feedFullText), i18n, options.timezone),
    );
  }

  const encodedSlug = encodeURIComponent(slug);
  const config = {
    title: i18n.t('feed.category.title', { siteTitle: options.title, category: cat.name || '' }, `${options.title} - Category: ${cat.name || ''}`),
    link: buildCategoryLink(
      cat.slug || slug,
      urls.siteUrl,
      options.categoryPattern as string | undefined,
      cat.mid,
    ),
    description: '',
    // Self-referencing <atom:link rel="self"> must point at this feed, not the site root.
    feedUrl: `${urls.siteUrl}/category/${encodedSlug}/feed.xml`,
    i18n,
    lastBuildDate: items[0]?.date || new Date(),
  };
  return renderFeedResponse(
    pluginCtx,
    generateRss2(config, items),
    'application/rss+xml; charset=utf-8',
    { requestUrl: new URL(request.url), type: params.slug || '', options, urls, i18n, autoLocale },
  );
};
