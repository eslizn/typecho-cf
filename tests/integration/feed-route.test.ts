/**
 * Integration tests for feed route filtering.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as schema from '@/db/schema';
import { createTestDb, type TestDatabase } from '../helpers';
import { eq } from 'drizzle-orm';

let testDb: TestDatabase;

const { mockApplyFilterSafely } = vi.hoisted(() => ({
  mockApplyFilterSafely: vi.fn(async (_ctx: unknown, _hook: string, value: unknown) => value),
}));

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: (_d1: any) => testDb, schema: actual.schema };
});

vi.mock('@/lib/plugin', () => ({
  parseActivatedPlugins: () => [],
  setActivatedPlugins: () => {},
  applyFilter: async (_ctx: any, _hook: string, data: any) => data,
  applyFilterSafely: mockApplyFilterSafely,
}));

import { GET } from '@/pages/feed/[...type]';
import { GET as categoryFeed } from '@/pages/category/[slug]/feed.xml';
import { GET as tagFeed } from '@/pages/tag/[slug]/feed.xml';
import { GET as authorFeed } from '@/pages/author/[uid]/feed.xml';

describe('public archive feeds', () => {
  it('uses the canonical category on main, comment and archive item links', async () => {
    testDb = await createTestDb();
    await seedOptions({ permalinkPattern: '/{category}/{slug}.html' });
    const [author] = await testDb.insert(schema.users).values({ name: 'writer' }).returning();
    const [primary, secondary, tag] = await testDb.insert(schema.metas).values([
      { name: 'Primary', slug: 'primary', type: 'category' },
      { name: 'Secondary', slug: 'secondary', type: 'category' },
      { name: 'Tagged', slug: 'tagged', type: 'tag' },
    ]).returning();
    const post = await seedContent('open-post', { authorId: author.uid });
    await testDb.insert(schema.relationships).values([tag, secondary, primary].map(term => ({ cid: post.cid, mid: term.mid })));
    await seedComment(post.cid, 'Comment');

    const endpoints = [
      [GET, { type: '' }],
      [GET, { type: 'comments' }],
      [categoryFeed, { slug: 'secondary' }],
      [tagFeed, { slug: 'tagged' }],
      [authorFeed, { uid: String(author.uid) }],
    ] as const;
    for (const [endpoint, params] of endpoints) {
      const request = new Request('https://example.com/feed/');
      const response = await endpoint({ request, params, locals: {} } as any);
      const xml = await response.text();
      expect(response.status).toBe(200);
      expect(xml).toContain('https://example.com/primary/open-post.html');
      expect(xml).not.toContain('/uncategorized/open-post.html');
      expect(xml).not.toContain('/secondary/open-post.html');
    }
  });

  it.each([['category', categoryFeed, '0'], ['tag', tagFeed, '1'], ['author', authorFeed, '0']] as const)(
    'excludes password-protected content from the %s feed',
    async (type, endpoint, feedFullText) => {
      testDb = await createTestDb();
      await seedOptions({ feedFullText });
      const [author] = await testDb.insert(schema.users).values({ name: 'writer' }).returning();
      const [category, tag] = await testDb.insert(schema.metas).values([
        { name: 'News', slug: 'news', type: 'category' },
        { name: 'Tagged', slug: 'tagged', type: 'tag' },
      ]).returning();
      const publicPost = await seedContent('open-post', { authorId: author.uid });
      const protectedPost = await seedContent('locked-post', {
        authorId: author.uid, password: 'locked', text: 'private-body-marker',
      });
      await testDb.insert(schema.relationships).values([publicPost, protectedPost].flatMap(post =>
        [category, tag].map(term => ({ cid: post.cid, mid: term.mid })),
      ));
      const params = { uid: String(author.uid), slug: type === 'tag' ? 'tagged' : 'news' };
      const response = await endpoint({
        request: new Request(`https://example.com/${type}/feed.xml`),
        locals: {},
        params,
      } as any);
      const xml = await response.text();
      expect(response.status).toBe(200);
      expect(xml).toContain('open-post');
      expect(xml).not.toContain('locked-post');
      expect(xml).not.toContain('private-body-marker');
    },
  );
});

afterEach(() => {
  mockApplyFilterSafely.mockReset();
  mockApplyFilterSafely.mockImplementation(async (_ctx: unknown, _hook: string, value: unknown) => value);
});

async function seedOptions(overrides: Record<string, string> = {}) {
  const options: Record<string, string> = {
    title: 'Feed Blog',
    description: 'Feed tests',
    siteUrl: 'https://example.com',
    commentsFeedUrl: 'https://example.com/feed/comments',
    permalinkPattern: '/posts/{slug}/',
    pagePattern: '/{slug}.html',
    ...overrides,
  };
  for (const [name, value] of Object.entries(options)) {
    await testDb.insert(schema.options).values({ name, user: 0, value });
  }
}

async function seedContent(slug: string, overrides: Partial<typeof schema.contents.$inferInsert> = {}) {
  await testDb.insert(schema.contents).values({
    title: slug,
    slug,
    created: 100,
    modified: 100,
    text: 'Body',
    type: 'post',
    status: 'publish',
    allowFeed: '1',
    allowComment: '1',
    ...overrides,
  });
  return (await testDb.query.contents.findFirst({
    where: eq(schema.contents.slug, slug),
  }))!;
}

async function seedComment(cid: number, text: string, status = 'approved') {
  await testDb.insert(schema.comments).values({
    cid,
    author: 'Alice',
    mail: 'alice@example.com',
    text,
    status,
    type: 'comment',
    created: 200,
  });
}

describe('GET /feed/comments', () => {
  beforeEach(async () => {
    testDb = await createTestDb();
    await seedOptions();
  });

  it('excludes comments on scheduled future content', async () => {
    const futurePost = await seedContent('future-post', {
      created: Math.floor(Date.now() / 1000) + 3600,
    });
    await seedComment(futurePost.cid, 'future comment');

    const res = await GET({ locals: {}, params: { type: 'comments' } } as any);
    const xml = await res.text();

    expect(res.status).toBe(200);
    expect(xml).not.toContain('future comment');
  });

  it('only includes comments for public feed-enabled posts and pages', async () => {
    const publicPost = await seedContent('public-post');
    const privatePost = await seedContent('private-post', { status: 'private' });
    const passwordPost = await seedContent('password-post', { password: 'secret' });
    const noFeedPost = await seedContent('no-feed-post', { allowFeed: '0' });
    const attachment = await seedContent('attachment-file', { type: 'attachment' });

    await seedComment(publicPost.cid, 'public comment');
    await seedComment(privatePost.cid, 'private comment');
    await seedComment(passwordPost.cid, 'password comment');
    await seedComment(noFeedPost.cid, 'no feed comment');
    await seedComment(attachment.cid, 'attachment comment');
    await seedComment(publicPost.cid, 'waiting comment', 'waiting');

    const res = await GET({ locals: {}, params: { type: 'comments' } } as any);
    const xml = await res.text();

    expect(res.status).toBe(200);
    expect(xml).toContain('public comment');
    expect(xml).toContain('https://example.com/posts/public-post/#comment-');
    expect(xml).not.toContain('private comment');
    expect(xml).not.toContain('password comment');
    expect(xml).not.toContain('no feed comment');
    expect(xml).not.toContain('attachment comment');
    expect(xml).not.toContain('waiting comment');
  });
});

describe('GET /feed feedItems clamp (G7-7)', () => {
  beforeEach(async () => {
    testDb = await createTestDb();
    await seedOptions();
  });

  async function seedManyPosts(n: number) {
    for (let i = 0; i < n; i++) {
      await seedContent(`post-${i}`, { created: 100 + i, modified: 100 + i });
    }
  }

  it('honours options.feedItems within bounds', async () => {
    await testDb.insert(schema.options).values({ name: 'feedItems', user: 0, value: '7' });
    await seedManyPosts(15);
    // Empty type = RSS 2.0 default. Per the route's startsWith('rss') check,
    // 'rss' or 'rss2' would land on RSS 1.0 (RDF), which we don't want here.
    const res = await GET({ locals: {}, params: { type: '' } } as any);
    const xml = await res.text();
    const items = (xml.match(/<item>/g) || []).length;
    expect(items).toBe(7);
  });

  it('clamps oversized feedItems to 50', async () => {
    await testDb.insert(schema.options).values({ name: 'feedItems', user: 0, value: '500' });
    await seedManyPosts(60);
    const res = await GET({ locals: {}, params: { type: '' } } as any);
    const xml = await res.text();
    const items = (xml.match(/<item>/g) || []).length;
    expect(items).toBe(50);
  });

  it('clamps undersized feedItems to 5', async () => {
    await testDb.insert(schema.options).values({ name: 'feedItems', user: 0, value: '1' });
    await seedManyPosts(20);
    const res = await GET({ locals: {}, params: { type: '' } } as any);
    const xml = await res.text();
    const items = (xml.match(/<item>/g) || []).length;
    expect(items).toBe(5);
  });

  it('falls back to default 10 when feedItems is unset', async () => {
    await seedManyPosts(20);
    const res = await GET({ locals: {}, params: { type: '' } } as any);
    const xml = await res.text();
    const items = (xml.match(/<item>/g) || []).length;
    expect(items).toBe(10);
  });
});

describe('GET /feed complete document filter', () => {
  beforeEach(async () => {
    testDb = await createTestDb();
    await seedOptions();
  });

  it('runs feed:render after XML generation and preserves feed headers', async () => {
    await seedContent('render-hook-post');
    mockApplyFilterSafely.mockImplementation(async (_ctx, hook, value) => {
      if (hook === 'feed:render') return `${String(value)}\n<!-- filtered-feed -->`;
      return value;
    });

    const response = await GET({
      request: new Request('https://example.com/feed/'),
      locals: {},
      params: { type: '' },
    } as any);
    const xml = await response.text();

    expect(xml).toContain('<!-- filtered-feed -->');
    expect(response.headers.get('content-type')).toContain('application/rss+xml');
    expect(response.headers.get('cache-control')).toBe('public, s-maxage=1800');
    expect(mockApplyFilterSafely.mock.calls.some(call => call[1] === 'feed:render')).toBe(true);
  });
});

describe('GET /feed description vs content (G7-6)', () => {
  beforeEach(async () => {
    testDb = await createTestDb();
    await seedOptions();
  });

  it('emits content:encoded only when feedFullText is on', async () => {
    await testDb.insert(schema.options).values({ name: 'feedFullText', user: 0, value: '1' });
    await seedContent('full-text-post', { text: 'A long body that becomes the full content.' });
    const res = await GET({ locals: {}, params: { type: '' } } as any);
    const xml = await res.text();
    expect(xml).toContain('<content:encoded>');
    expect(xml).toContain('<description>');
  });

  it('omits content:encoded when feedFullText is off', async () => {
    await testDb.insert(schema.options).values({ name: 'feedFullText', user: 0, value: '0' });
    await seedContent('excerpt-only-post', { text: 'A long body that should only show as excerpt.' });
    const res = await GET({ locals: {}, params: { type: '' } } as any);
    const xml = await res.text();
    expect(xml).not.toContain('<content:encoded>');
    expect(xml).toContain('<description>');
  });

  it('uses the site timezone for category feed permalinks', async () => {
    for (const [name, value] of Object.entries({
      permalinkPattern: '/{year}/{month}/{day}/{slug}/',
      timezone: 'Asia/Shanghai',
    })) {
      await testDb.insert(schema.options).values({ name, user: 0, value })
        .onConflictDoUpdate({
          target: [schema.options.user, schema.options.name],
          set: { value },
        });
    }
    const [category] = await testDb.insert(schema.metas).values({
      name: 'News', slug: 'news', type: 'category',
    }).returning();
    // 2026-01-14 16:30 UTC is 2026-01-15 00:30 in Asia/Shanghai.
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Midnight post',
      slug: 'midnight',
      created: Math.floor(Date.UTC(2026, 0, 14, 16, 30) / 1000),
      modified: 100,
      text: 'Body',
      type: 'post',
      status: 'publish',
      allowFeed: '1',
    }).returning();
    await testDb.insert(schema.relationships).values({ cid: post.cid, mid: category.mid });

    const request = new Request('https://example.com/category/news/feed.xml');
    const response = await categoryFeed({
      request,
      params: { slug: 'news' },
      locals: {},
    } as any);
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(xml).toContain('https://example.com/2026/01/15/midnight/');
  });

  it('resolves automatic feed language from Accept-Language and varies the response', async () => {
    await testDb.insert(schema.options).values({ name: 'lang', user: 0, value: '' });
    await seedContent('automatic-locale-post');
    const res = await GET({
      request: new Request('https://example.com/feed/', { headers: { 'accept-language': 'en-US,en;q=0.9' } }),
      locals: {},
      params: { type: '' },
    } as any);
    const xml = await res.text();

    expect(xml).toContain('<language>en</language>');
    expect(res.headers.get('vary')).toContain('Accept-Language');
  });
});
