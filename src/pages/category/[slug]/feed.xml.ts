import type { APIRoute } from 'astro';
import { generateCategoryFeedResponse, getFeedRuntime } from '@/lib/feed-helpers';

export const GET: APIRoute = async ({ request, locals, params }) => {
  const slug = params.slug || '';
  const runtime = await getFeedRuntime(locals, request);
  return generateCategoryFeedResponse(runtime, request, slug, 'rss2');
};
