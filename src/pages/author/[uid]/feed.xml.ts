import type { APIRoute } from 'astro';
import { generateAuthorFeedResponse, getFeedRuntime } from '@/lib/feed-helpers';
import { parsePositiveInteger } from '@/lib/input';

export const GET: APIRoute = async ({ request, locals, params }) => {
  const uid = parsePositiveInteger(params.uid);
  const runtime = await getFeedRuntime(locals, request);
  if (!uid) return new Response(runtime.i18n.t('core.error.notFound', {}, 'Not Found'), { status: 404 });
  return generateAuthorFeedResponse(runtime, request, uid, 'rss2');
};
