/**
 * Edge cache utilities using Cloudflare Workers Cache API (caches.default).
 *
 * - No extra bindings or dependencies needed.
 * - Per-PoP cache: cache.delete() only clears the current edge node.
 * - Logged-in users bypass cache entirely (ensured in middleware).
 *
 * Cross-PoP consistency for the options cache: the cache key embeds a
 * version stamp read from D1. bumpCacheVersion() advances the stamp so
 * every PoP naturally misses on its next read, no purge required.
 */

import { eq, and, sql } from 'drizzle-orm';
import { schema, type Database } from '@/db';
import { OPTIONS_CACHE_TTL_SECONDS } from '@/lib/constants';
import { advanceOptionsSnapshotGeneration } from '@/lib/options-snapshot-generation';
import { compilePermalinkPattern, decodePathnameForMatching, DEFAULT_PERMALINK_PATTERNS } from '@/lib/permalink-pattern';
import { ATTACHMENT_PATH, BLOG_ARCHIVE_PATH, isDateArchivePath, isFrontArchiveEnabled } from '@/lib/content-path';

/** Internal namespace used for Cache API keys that are not real URLs */
const INTERNAL_ORIGIN = 'https://typecho-cf-internal';

function optionsCacheKey(version: string | number): Request {
  return new Request(`${INTERNAL_ORIGIN}/__options?v=${encodeURIComponent(String(version))}`);
}

/**
 * Query parameters that must not fragment the public cache key: campaign and
 * click-id noise would otherwise create an unbounded number of Cache API
 * entries for the same page.
 */
const CACHE_KEY_IGNORED_PARAMS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'gclid', 'fbclid', 'msclkid', 'yclid', 'igshid', 'spm',
];

/**
 * Canonicalise a request URL for use as a public cache key: drop campaign
 * noise and sort the remaining parameters so `?a=1&b=2` and `?b=2&a=1` share
 * a single entry.
 */
export function normalizeCacheKeyUrl(requestUrl: string): URL {
  const url = new URL(requestUrl);
  for (const param of CACHE_KEY_IGNORED_PARAMS) url.searchParams.delete(param);
  url.searchParams.sort();
  return url;
}

// In-memory cache-version memo (per isolate). Cross-PoP invalidation of
// the options blob is bounded by CACHE_VERSION_MEMO_TTL_MS: a bump made
// on PoP-A takes at most this long to be seen on PoP-B. In exchange we
// avoid a D1 read on every loadOptions() call — worth the small
// staleness for read-heavy endpoints.
const CACHE_VERSION_MEMO_TTL_MS = 60_000;
let cachedVersion: string | null = null;
let cachedVersionAt = 0;
let versionMemoGeneration = 0;
let pendingVersionRead: { generation: number; promise: Promise<string> } | null = null;
const cacheWarningsLogged = new Set<'match' | 'put'>();

function warnCacheFailure(operation: 'match' | 'put', error: unknown): void {
  if (cacheWarningsLogged.has(operation)) return;
  cacheWarningsLogged.add(operation);
  console.warn({
    event: 'cache_operation_failed',
    operation,
    errorType: error instanceof Error ? error.name : typeof error,
  });
}

/** A failed cache lookup behaves as a miss; D1 remains the source of truth. */
export async function matchCacheSafely(request: Request): Promise<Response | undefined> {
  try {
    return await caches.default.match(request);
  } catch (error) {
    warnCacheFailure('match', error);
    return undefined;
  }
}

/** A failed write must not turn a successful request into a failure. */
export async function putCacheSafely(request: Request, response: Response): Promise<void> {
  try {
    await caches.default.put(request, response);
  } catch (error) {
    warnCacheFailure('put', error);
  }
}

async function readCacheVersion(db: Database, now = Date.now()): Promise<string> {
  if (cachedVersion !== null && now - cachedVersionAt < CACHE_VERSION_MEMO_TTL_MS) {
    return cachedVersion;
  }
  const generation = versionMemoGeneration;
  if (pendingVersionRead && pendingVersionRead.generation === generation) {
    return pendingVersionRead.promise;
  }
  const load = (async () => {
    const row = await db.query.options.findFirst({
      where: and(eq(schema.options.name, 'cacheVersion'), eq(schema.options.user, 0)),
    });
    // A slow pre-write read must not overwrite the writer's fresh memo (or
    // refill a memo that a completed options batch has just invalidated).
    if (generation !== versionMemoGeneration) return readCacheVersion(db);
    cachedVersion = row?.value ?? '0';
    cachedVersionAt = Date.now();
    return cachedVersion;
  })();
  const record = { generation, promise: load };
  pendingVersionRead = record;
  try {
    return await load;
  } finally {
    if (pendingVersionRead === record) pendingVersionRead = null;
  }
}

/**
 * Cheap cacheVersion probe used by loadOptions to invalidate the isolate
 * options snapshot after a cross-PoP bump (bounded by the memo TTL).
 */
export async function peekCacheVersion(db: Database): Promise<string> {
  return readCacheVersion(db);
}

/** Update the local version memo directly after a committed option write. */
export function recordCacheVersion(version: string | number): void {
  const stamp = String(version);
  versionMemoGeneration += 1;
  pendingVersionRead = null;
  if (cachedVersion !== null) {
    const prevNum = Number(cachedVersion);
    const nextNum = Number(stamp);
    if (Number.isFinite(prevNum) && Number.isFinite(nextNum) && nextNum < prevNum) {
      cachedVersionAt = Date.now();
      return;
    }
  }
  cachedVersion = stamp;
  cachedVersionAt = Date.now();
}

/** Test-only: reset the in-memory version memo so unit tests start fresh. */
export function resetCacheVersionMemo(): void {
  versionMemoGeneration += 1;
  pendingVersionRead = null;
  cachedVersion = null;
  cachedVersionAt = 0;
}

/**
 * Decide whether a front-end path is eligible for the public edge cache.
 *
 * The cacheable URL space is derived from the admin permalink settings
 * (post / page / category patterns) plus the fixed public archive surfaces
 * (index, tag, author, search, feeds, sitemap, robots). The caller passes
 * the pagination-normalized effective path (/page/N/ is already stripped).
 * Admin, API and upload paths are never eligible even if a custom pattern
 * would match them (defense in depth against pathological patterns).
 */
function isNeverCacheablePath(candidate: string): boolean {
  return candidate.startsWith('/admin') || candidate.startsWith('/api/') || candidate.startsWith('/usr/');
}

export function isCacheablePublicPath(
  path: string,
  options: {
    permalinkPattern?: string | null;
    pagePattern?: string | null;
    categoryPattern?: string | null;
    frontPage?: string | null;
    frontArchive?: number | string | null;
  },
): boolean {
  // URL pathnames are percent-encoded; patterns retain Unicode literals, so
  // test guards against raw, collapsed, and decoded variants.
  const matchPath = decodePathnameForMatching(path);
  const collapsed = path.replace(/\/+/g, '/');
  const collapsedMatch = matchPath.replace(/\/+/g, '/');
  // Hard guard: admin/API/uploads are never cached.
  if (
    isNeverCacheablePath(path)
    || isNeverCacheablePath(collapsed)
    || isNeverCacheablePath(matchPath)
    || isNeverCacheablePath(collapsedMatch)
  ) return false;

  // Index (including /page/N/ which the middleware normalizes to '/').
  if (path === '/') return true;
  if (BLOG_ARCHIVE_PATH.test(path) && isFrontArchiveEnabled(options)) return true;

  // Content URLs derived from the configured permalink patterns. Defaults
  // mirror options-input.ts so a fresh install behaves like the presets.
  const postPattern = compilePermalinkPattern(options.permalinkPattern ?? DEFAULT_PERMALINK_PATTERNS.post, 'post');
  const pagePattern = compilePermalinkPattern(options.pagePattern ?? DEFAULT_PERMALINK_PATTERNS.page, 'page');
  const categoryPattern = compilePermalinkPattern(options.categoryPattern ?? DEFAULT_PERMALINK_PATTERNS.category, 'category');
  if (postPattern?.test(matchPath) || pagePattern?.test(matchPath) || categoryPattern?.test(matchPath)) return true;

  // Fixed public archive surfaces.
  if (isDateArchivePath(path) || ATTACHMENT_PATH.test(path)) return true;
  if (path.startsWith('/tag/') || path.startsWith('/author/') || path.startsWith('/search/')) return true;
  if (path === '/feed' || path.startsWith('/feed/') || path.endsWith('/feed.xml')) return true;
  if (path === '/sitemap.xml' || path === '/robots.txt') return true;
  if (/^\/sitemap\/[1-9]\d*\.xml$/.test(path)) return true;

  return false;
}

export async function bumpCacheVersion(db: Database): Promise<void> {
  const [updated] = await db.insert(schema.options)
    .values({ name: 'cacheVersion', user: 0, value: '1' })
    .onConflictDoUpdate({
      target: [schema.options.user, schema.options.name],
      set: {
        value: sql`cast(coalesce(${schema.options.value}, '0') as integer) + 1`,
      },
    })
    .returning({ value: schema.options.value });
  const stamp = updated?.value ?? '1';
  // Reuse recordCacheVersion so out-of-order concurrent bumps cannot regress
  // the local memo and invalidate pending pre-write reads.
  recordCacheVersion(stamp);
  advanceOptionsSnapshotGeneration();
}

/**
 * Try to read cached options JSON, keyed by the current cacheVersion.
 * The version is memoized in-isolate for a short TTL so we don't hit D1
 * on every loadOptions() call. Cross-PoP writes become visible within
 * CACHE_VERSION_MEMO_TTL_MS.
 */
export async function getCachedOptions(db: Database): Promise<Record<string, unknown> | null> {
  const version = await readCacheVersion(db);
  const res = await matchCacheSafely(optionsCacheKey(version));
  if (!res) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Write options JSON to cache under the current version stamp.
 * Callers must pass the version they read so a subsequent bump in
 * another PoP doesn't leave a stale entry under a fresh key.
 */
export async function setCachedOptions(data: Record<string, unknown>, version: string | number): Promise<void> {
  const res = new Response(JSON.stringify(data), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=${OPTIONS_CACHE_TTL_SECONDS}`,
    },
  });
  await putCacheSafely(optionsCacheKey(version), res);
}

/**
 * Invalidate every cached public artifact (pages, feeds, options blob).
 *
 * Public cache keys embed `cacheVersion`, so advancing that stamp is the only
 * invalidation primitive this project needs — it works across PoPs without a
 * purge API. The previous URL-by-URL `purgeCache` / `purgeContentCache` /
 * `purgeSiteCache` helpers had degraded into no-ops and were removed so that
 * write paths have exactly one call to make.
 */
export async function invalidateSiteCache(db: Database): Promise<void> {
  await bumpCacheVersion(db);
}
