import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { createTestDb, disposeTestDb, type TestDatabase } from '../helpers';
import { computeUrls, loadOptions, resetOptionsSnapshot } from '@/lib/options';
import type { RequestContext } from '@/lib/context';
import { prepareIndexData, preparePostData } from '@/lib/page-data';
import { permalinkCategorySql } from '@/lib/permalink-category';
import { advanceOptionsSnapshotGeneration } from '@/lib/options-snapshot-generation';
import { resetCacheVersionMemo } from '@/lib/cache';

let testDb: TestDatabase;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: (_d1: any) => testDb, schema: actual.schema };
});

vi.mock('cloudflare:workers', () => ({ env: { DB: {} } }));

import { GET as sitemapIndex } from '@/pages/sitemap.xml';
import { GET as sitemapShard } from '@/pages/sitemap/[part].xml';
import { GET as robots } from '@/pages/robots.txt';

const SITE_URL = 'https://example.com';
const NOW = 1_800_000_000;

beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  testDb = await createTestDb();
  await testDb.insert(schema.options).values([
    { name: 'siteUrl', user: 0, value: SITE_URL },
    { name: 'permalinkPattern', user: 0, value: '/posts/{slug}/' },
    { name: 'pagePattern', user: 0, value: '/{slug}.html' },
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  testDb.$client.close();
  await disposeTestDb(testDb);
});

async function insertManyPosts(count: number) {
  for (let start = 0; start < count; start += 100) {
    const posts = Array.from({ length: Math.min(100, count - start) }, (_, offset) => {
      const id = start + offset;
      return {
        title: `Post ${id}`,
        slug: `post-${id}`,
        type: 'post',
        status: 'publish',
        created: 1_000,
        modified: 1_000, // Equal timestamps exercise the cid tie-breaker.
      };
    });
    await testDb.insert(schema.contents).values(posts);
  }
}

function indexLocations(xml: string): URL[] {
  return [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map(match =>
    new URL(match[1].replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>')),
  );
}

describe('GET /sitemap.xml and sitemap shards', () => {
  it('publishes the same category permalink as the archive and post detail', async () => {
    await testDb.update(schema.options)
      .set({ value: '/{category}/{slug}.html' })
      .where(eq(schema.options.name, 'permalinkPattern'));
    const [post] = await testDb.insert(schema.contents).values({
      slug: 'article', type: 'post', status: 'publish', created: 1_000, modified: 1_000,
    }).returning();
    const terms = await testDb.insert(schema.metas).values([
      { type: 'category', slug: null },
      { type: 'tag', slug: 'not-a-category' },
      { type: 'category', slug: 'primary' },
      { type: 'category', slug: 'secondary' },
    ]).returning();
    await testDb.insert(schema.relationships).values(terms.toReversed().map(term => ({ cid: post.cid, mid: term.mid })));
    const db = testDb as unknown as RequestContext['db'];
    const options = await loadOptions(db);
    const ctx = { db, options, urls: computeUrls(options), activatedPlugins: new Set<string>() } as RequestContext;
    const canonical = `${SITE_URL}/primary/article.html`;
    const archive = await prepareIndexData(ctx, SITE_URL, {}, new URL(SITE_URL));
    const detail = await preparePostData(ctx, post.cid, canonical, null);
    expect(archive.posts[0].permalink).toBe(canonical);
    expect(detail).toMatchObject({ post: { permalink: canonical } });
    // Relation queries alias the outer table, unlike the Sitemap SELECT.
    const relationPost = await db.query.contents.findFirst({
      where: eq(schema.contents.cid, post.cid),
      extras: fields => ({
        category: permalinkCategorySql(options.permalinkPattern, sql`${fields.cid}`).as('permalink_category'),
      }),
    });
    expect(relationPost?.category).toBe('primary');

    const url = new URL(`${SITE_URL}/sitemap/1.xml`);
    const shard = await sitemapShard({ params: { part: '1' }, url, locals: {} } as any);
    expect(indexLocations(await shard.text()).map(location => location.href)).toEqual([canonical]);
  });

  it('covers more than 5000 public URLs without gaps or duplicates across keyset shards', async () => {
    await insertManyPosts(5005);
    await testDb.insert(schema.contents).values([
      { title: 'About', slug: 'about', type: 'page', status: 'publish', created: 1_000, modified: 1_000 },
      { title: 'Future', slug: 'future', type: 'post', status: 'publish', created: NOW + 60, modified: NOW + 60 },
      { title: 'Private', slug: 'private', type: 'post', status: 'private', created: 1_000, modified: 1_000 },
      { title: 'Attachment', slug: 'attachment', type: 'attachment', status: 'publish', created: 1_000, modified: 1_000 },
      { title: 'Revision', slug: 'post-0', type: 'revision', status: 'draft', created: 1_000, modified: 1_000 },
    ]);

    const indexResponse = await sitemapIndex({ locals: {} } as any);
    const indexXml = await indexResponse.text();
    const locations = indexLocations(indexXml);
    expect(indexResponse.status).toBe(200);
    expect(indexXml).toContain('<sitemapindex');
    expect(locations).toHaveLength(6);
    expect(locations.every(location => location.pathname.match(/^\/sitemap\/[1-6]\.xml$/) && location.searchParams.has('cursor'))).toBe(true);

    const allUrls: string[] = [];
    for (const location of locations) {
      const part = location.pathname.match(/\/(\d+)\.xml$/)![1];
      const response = await sitemapShard({
        params: { part },
        url: location,
        locals: {},
      } as any);
      expect(response.status).toBe(200);
      const xml = await response.text();
      expect(xml).toContain('<urlset');
      expect((xml.match(/<url>/g) ?? []).length).toBeLessThanOrEqual(1000);
      allUrls.push(...[...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map(match =>
        match[1].replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>'),
      ));
    }

    const expected = [
      ...Array.from({ length: 5005 }, (_, id) => `${SITE_URL}/posts/post-${id}/`),
      `${SITE_URL}/about.html`,
    ].sort();
    expect(allUrls).toHaveLength(expected.length);
    expect(new Set(allUrls).size).toBe(expected.length);
    expect([...allUrls].sort()).toEqual(expected);
  });

  it('escapes XML content and keeps robots.txt pointed at the index', async () => {
    await testDb.insert(schema.contents).values({
      title: 'Query', slug: 'a&b', type: 'post', status: 'publish', created: 1_000, modified: 1_000,
    });
    const index = await sitemapIndex({ locals: {} } as any);
    const location = indexLocations(await index.text())[0];
    const part = location.pathname.match(/\/(\d+)\.xml$/)![1];
    const shard = await sitemapShard({ params: { part }, url: location, locals: {} } as any);
    expect(await shard.text()).toContain('https://example.com/posts/a&amp;b/');

    const robotsResponse = await robots({ locals: {} } as any);
    expect(await robotsResponse.text()).toContain(`Sitemap: ${SITE_URL}/sitemap.xml`);
  });

  it('appends the sitemap index to custom robots.txt content without duplicating it', async () => {
    await testDb.insert(schema.options).values({
      name: 'robotsTxt',
      user: 0,
      value: 'User-agent: *\nDisallow: /private/',
    });
    advanceOptionsSnapshotGeneration();
    resetOptionsSnapshot();

    const custom = await robots({ locals: {} } as any);
    const customBody = await custom.text();
    expect(customBody).toContain('Disallow: /private/');
    expect(customBody).toContain(`Sitemap: ${SITE_URL}/sitemap.xml`);

    await testDb.update(schema.options)
      .set({ value: 'User-agent: *\nSitemap: https://example.com/custom.xml' })
      .where(eq(schema.options.name, 'robotsTxt'));
    // Options reads are keyed by cacheVersion; bump it so the second call
    // does not reuse the first call's versioned cache entry.
    await testDb.insert(schema.options).values({ name: 'cacheVersion', user: 0, value: '1' });
    resetCacheVersionMemo();
    advanceOptionsSnapshotGeneration();
    resetOptionsSnapshot();

    const explicit = await robots({ locals: {} } as any);
    const explicitBody = await explicit.text();
    expect(explicitBody).toContain('Sitemap: https://example.com/custom.xml');
    expect(explicitBody.match(/Sitemap\s*:/gi)).toHaveLength(1);
  });

  it.each([
    ['0', null],
    ['abc', null],
    ['9007199254740992', null],
    ['2', null],
    ['1', 'broken'],
  ])('rejects invalid part/cursor input %s %s', async (part, cursor) => {
    const url = new URL(`${SITE_URL}/sitemap/${part}.xml`);
    if (cursor !== null) url.searchParams.set('cursor', cursor);
    const response = await sitemapShard({ params: { part }, url, locals: {} } as any);
    expect(response.status).toBe(404);
  });

  it('excludes password-protected posts and pages from both index and shard XML', async () => {
    await testDb.insert(schema.contents).values([
      { title: 'Public Post', slug: 'public-post', type: 'post', status: 'publish', created: 1_000, modified: 1_000, password: '' },
      { title: 'Locked Post', slug: 'locked-post', type: 'post', status: 'publish', created: 1_000, modified: 1_000, password: 'secret' },
      { title: 'Locked Page', slug: 'locked-page', type: 'page', status: 'publish', created: 1_000, modified: 1_000, password: 'secret' },
    ]);

    const index = await sitemapIndex({ locals: {} } as any);
    const locations = indexLocations(await index.text());
    expect(locations).toHaveLength(1);

    const shard = await sitemapShard({ params: { part: '1' }, url: locations[0], locals: {} } as any);
    const xml = await shard.text();
    expect(indexLocations(xml).map(location => location.href)).toEqual([`${SITE_URL}/posts/public-post/`]);
    expect(xml).not.toContain('locked-post');
    expect(xml).not.toContain('locked-page');
  });
});
