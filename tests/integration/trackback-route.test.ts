/**
 * Integration tests for /api/trackback/[cid] and /api/pingback method checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '@/db/schema';
import { createTestDb, disposeTestDb, seedAdmin, type TestDatabase } from '../helpers';

let testDb: TestDatabase;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: (_d1: any) => testDb, schema: actual.schema };
});

import { POST as trackbackPost } from '@/pages/api/trackback/[cid]';
import { POST as pingbackPost } from '@/pages/api/pingback';

describe('trackback & pingback route hardening', () => {
  beforeEach(async () => {
    testDb = await createTestDb();
    await testDb.insert(schema.options).values([
      { name: 'siteUrl', user: 0, value: 'https://example.com' },
      { name: 'lang', user: 0, value: 'en' },
      { name: 'commentsRequireModeration', user: 0, value: '0' },
    ]);
    await seedAdmin(testDb, { secret: 'tb-secret', authCode: 'tb-auth' });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await disposeTestDb(testDb);
  });

  it('rejects malformed or non-positive trackback cid values', async () => {
    for (const cid of ['12abc', '0', '-5', '']) {
      const res = await trackbackPost({
        params: { cid },
        locals: {},
        request: new Request(`https://example.com/api/trackback/${cid}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.10' },
          body: new URLSearchParams({ url: 'https://source.test/post', excerpt: 'Hi' }).toString(),
        }),
      } as any);
      expect(res.status, `cid=${cid}`).toBe(400);
    }
  });

  it('uses localized anonymous author fallback instead of hardcoded Chinese', async () => {
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Target',
      slug: 'target',
      type: 'post',
      status: 'publish',
      allowPing: '1',
      created: 1_700_000_000,
      authorId: 1,
    }).returning();
    const fetchSpy = vi.fn().mockResolvedValue(new Response(
      `<a href="https://example.com/archives/${post.cid}/">link</a>`,
      { status: 200, headers: { 'content-type': 'text/html' } },
    ));
    vi.stubGlobal('fetch', fetchSpy);

    const res = await trackbackPost({
      params: { cid: String(post.cid) },
      locals: {},
      request: new Request(`https://example.com/api/trackback/${post.cid}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.11' },
        body: new URLSearchParams({ url: 'https://source.test/ref', excerpt: 'Referenced' }).toString(),
      }),
    } as any);

    expect(res.status).toBe(200);
    const saved = await testDb.query.comments.findFirst();
    expect(saved?.author).toBe('Anonymous');
  });

  it('rejects duplicate trackbacks before making an outbound verification request', async () => {
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Dup Target',
      slug: 'dup-target',
      type: 'post',
      status: 'publish',
      allowPing: '1',
      created: 1_700_000_000,
      authorId: 1,
    }).returning();
    await testDb.insert(schema.comments).values({
      cid: post.cid,
      type: 'trackback',
      url: 'https://source.test/dup',
      author: 'Existing',
      text: 'Already stored',
      status: 'approved',
      created: 1_700_000_010,
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const res = await trackbackPost({
      params: { cid: String(post.cid) },
      locals: {},
      request: new Request(`https://example.com/api/trackback/${post.cid}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.12' },
        body: new URLSearchParams({ url: 'https://source.test/dup', blog_name: 'Dup', excerpt: 'Hi' }).toString(),
      }),
    } as any);

    expect(res.status).toBe(409);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects pingback XML missing <methodName>', async () => {
    const res = await pingbackPost({
      locals: {},
      request: new Request('https://example.com/api/pingback', {
        method: 'POST',
        headers: { 'content-type': 'text/xml', 'cf-connecting-ip': '203.0.113.13' },
        body: '<methodCall><params><param><value><string>https://source.test/a</string></value></param><param><value><string>https://example.com/archives/1/</string></value></param></params></methodCall>',
      }),
    } as any);
    expect(res.status).toBe(400);
  });
});
