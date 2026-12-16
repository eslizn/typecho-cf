/**
 * Integration regression tests for Typecho upstream parity fixes (Batches 1-3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { generateSecurityToken, hashPassword } from '@/lib/auth';
import { resetCacheVersionMemo } from '@/lib/cache';
import { resetOptionsSnapshot } from '@/lib/options';
import { isCommentAutoClosed } from '@/lib/content-visibility';
import { deleteSpamCommentsForUser } from '@/lib/comment-moderation';
import { loadSidebarData } from '@/lib/sidebar';
import { createTestDb, disposeTestDb, makeAuthCookie, seedAdmin, type TestDatabase } from '../helpers';
import * as workerRuntime from 'cloudflare:workers';

let testDb: TestDatabase;
const runtime = workerRuntime as unknown as { caches: typeof globalThis.caches; _resetCaches: () => void };
(globalThis as any).caches = runtime.caches;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: () => testDb, getPrimaryDb: () => testDb, schema: actual.schema };
});

import { POST as loginPost } from '@/pages/api/users/login';
import { POST as commentPost } from '@/pages/api/comment';
import { POST as contentPost } from '@/pages/api/admin/content';
import { POST as contentBatchPost } from '@/pages/api/admin/content-batch';
import { GET as feedGet } from '@/pages/feed/[...type]';
import { GET as authorFeedGet } from '@/pages/author/[uid]/feed.xml';

const SECRET = 'parity-test-secret';
const AUTH_CODE = 'parity-test-auth-code';

async function seedBaseOptions(extra: Array<{ name: string; value: string }> = []) {
  const merged = new Map<string, string>([
    ['installed', '1'],
    ['secret', SECRET],
    ['siteUrl', 'https://example.com'],
    ['title', 'Parity Blog'],
    ['description', 'Parity description'],
    ['lang', 'en'],
    ['timezone', 'UTC'],
    ['permalinkPattern', '/archives/{cid}/'],
    ['pagePattern', '/{slug}'],
    ['categoryPattern', '/category/{slug}/'],
    ['commentsAntiSpam', '0'],
    ['commentsCheckReferer', '0'],
    ['commentsPostIntervalEnable', '0'],
  ]);
  for (const row of extra) {
    merged.set(row.name, row.value);
  }
  for (const [name, value] of merged) {
    await testDb.insert(schema.options)
      .values({ name, user: 0, value })
      .onConflictDoUpdate({
        target: [schema.options.name, schema.options.user],
        set: { value },
      });
  }
}

beforeEach(async () => {
  runtime._resetCaches();
  resetCacheVersionMemo();
  resetOptionsSnapshot();
  testDb = await createTestDb();
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

describe('Batch 1 parity: auth & login', () => {
  it('allows logging in with email and redirects subscribers to /admin/profile', async () => {
    await seedBaseOptions();
    const passwordHash = await hashPassword('subscriber-pass-123');
    await testDb.insert(schema.users).values({
      name: 'reader1',
      mail: 'reader1@example.com',
      password: passwordHash,
      screenName: 'Reader One',
      group: 'subscriber',
    });

    const form = new FormData();
    form.set('name', '  reader1@example.com  ');
    form.set('password', 'subscriber-pass-123');

    const res = await loginPost({
      request: new Request('https://example.com/api/users/login', {
        method: 'POST',
        headers: { origin: 'https://example.com' },
        body: form,
      }),
      locals: {},
    } as any);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/admin/profile');
  });
});

describe('Batch 2 parity: comments & moderation', () => {
  it('computes isCommentAutoClosed and enforces auto-close on POST /api/comment', async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(isCommentAutoClosed(now - 86400 * 40, { commentsAutoClose: 1, commentsPostTimeout: 86400 * 30 }, now)).toBe(true);
    expect(isCommentAutoClosed(now - 86400 * 5, { commentsAutoClose: 1, commentsPostTimeout: 86400 * 30 }, now)).toBe(false);
    expect(isCommentAutoClosed(now - 86400 * 40, { commentsAutoClose: 0, commentsPostTimeout: 86400 * 30 }, now)).toBe(false);

    await seedBaseOptions([
      { name: 'commentsAutoClose', value: '1' },
      { name: 'commentsPostTimeout', value: String(86400 * 7) },
    ]);
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Old Post',
      slug: 'old-post',
      type: 'post',
      status: 'publish',
      allowComment: '1',
      created: now - 86400 * 10,
      authorId: 1,
    }).returning();

    const form = new FormData();
    form.set('cid', String(post!.cid));
    form.set('author', 'Guest');
    form.set('mail', 'guest@example.com');
    form.set('text', 'Too late!');

    const res = await commentPost({
      request: new Request('https://example.com/api/comment', {
        method: 'POST',
        headers: { origin: 'https://example.com' },
        body: form,
      }),
      locals: {},
    } as any);

    expect(res.status).toBe(403);
  });

  it('requires BOTH author and mail to match for commentsWhitelist', async () => {
    await seedBaseOptions([
      { name: 'commentsRequireModeration', value: '0' },
      { name: 'commentsWhitelist', value: '1' },
    ]);
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Moderated Post',
      slug: 'moderated-post',
      type: 'post',
      status: 'publish',
      allowComment: '1',
      created: Math.floor(Date.now() / 1000) - 60,
      authorId: 1,
    }).returning();
    await testDb.insert(schema.comments).values({
      cid: post!.cid,
      author: 'Alice',
      mail: 'alice@example.com',
      text: 'Previously approved',
      status: 'approved',
      created: Math.floor(Date.now() / 1000) - 30,
    });

    // Different author with Alice's email must NOT bypass moderation
    const mismatchForm = new FormData();
    mismatchForm.set('cid', String(post!.cid));
    mismatchForm.set('author', 'Impersonator');
    mismatchForm.set('mail', 'alice@example.com');
    mismatchForm.set('text', 'Sneaky comment');
    const mismatchRes = await commentPost({
      request: new Request('https://example.com/api/comment', {
        method: 'POST',
        headers: { origin: 'https://example.com' },
        body: mismatchForm,
      }),
      locals: {},
    } as any);
    expect(mismatchRes.status).toBe(302);
    expect(mismatchRes.headers.get('location')).toMatch(/#comment-\d+$/);
    expect(mismatchRes.headers.get('set-cookie')).toContain('__typecho_unapproved_comment=');
    const [pendingRow] = await testDb.select().from(schema.comments)
      .where(eq(schema.comments.author, 'Impersonator'));
    expect(pendingRow?.status).toBe('waiting');

    // Matching both author AND email approves immediately and jumps to #comment-{coid}
    const matchForm = new FormData();
    matchForm.set('cid', String(post!.cid));
    matchForm.set('author', 'Alice');
    matchForm.set('mail', 'alice@example.com');
    matchForm.set('text', 'Legit follow-up');
    const matchRes = await commentPost({
      request: new Request('https://example.com/api/comment', {
        method: 'POST',
        headers: { origin: 'https://example.com' },
        body: matchForm,
      }),
      locals: {},
    } as any);
    expect(matchRes.status).toBe(302);
    expect(matchRes.headers.get('location')).toMatch(/#comment-\d+$/);
  });

  it('rejects threaded replies when commentsThreaded is disabled and validates referer path', async () => {
    await seedBaseOptions([
      { name: 'commentsThreaded', value: '0' },
      { name: 'commentsCheckReferer', value: '1' },
    ]);
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Strict Post',
      slug: 'strict-post',
      type: 'post',
      status: 'publish',
      allowComment: '1',
      created: Math.floor(Date.now() / 1000) - 60,
      authorId: 1,
    }).returning();
    const [root] = await testDb.insert(schema.comments).values({
      cid: post!.cid,
      author: 'Root',
      mail: 'root@example.com',
      text: 'Root comment',
      status: 'approved',
      created: Math.floor(Date.now() / 1000) - 30,
    }).returning();

    // Wrong referer path on same origin is rejected
    const badRefererForm = new FormData();
    badRefererForm.set('cid', String(post!.cid));
    badRefererForm.set('author', 'Guest');
    badRefererForm.set('mail', 'guest@example.com');
    badRefererForm.set('text', 'Wrong referer');
    const badRefererRes = await commentPost({
      request: new Request('https://example.com/api/comment', {
        method: 'POST',
        headers: { origin: 'https://example.com', referer: 'https://example.com/archives/999/' },
        body: badRefererForm,
      }),
      locals: {},
    } as any);
    expect(badRefererRes.status).toBe(403);

    // Correct referer path but parent > 0 when threading is disabled is rejected
    const replyForm = new FormData();
    replyForm.set('cid', String(post!.cid));
    replyForm.set('parent', String(root!.coid));
    replyForm.set('author', 'Guest');
    replyForm.set('mail', 'guest@example.com');
    replyForm.set('text', 'Blocked reply');
    const replyRes = await commentPost({
      request: new Request('https://example.com/api/comment', {
        method: 'POST',
        headers: { origin: 'https://example.com', referer: `https://example.com/archives/${post!.cid}/` },
        body: replyForm,
      }),
      locals: {},
    } as any);
    expect(replyRes.status).toBe(400);
  });

  it('scopes deleteSpamCommentsForUser by cid when provided', async () => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const [postA, postB] = await testDb.insert(schema.contents).values([
      { title: 'Post A', slug: 'post-a', type: 'post', status: 'publish', authorId: admin.uid },
      { title: 'Post B', slug: 'post-b', type: 'post', status: 'publish', authorId: admin.uid },
    ]).returning();
    await testDb.insert(schema.comments).values([
      { cid: postA!.cid, author: 'Spam1', text: 'spam a', status: 'spam' },
      { cid: postB!.cid, author: 'Spam2', text: 'spam b', status: 'spam' },
    ]);

    const deleted = await deleteSpamCommentsForUser(testDb as any, admin as any, postA!.cid);
    expect(deleted).toBe(1);
    const remaining = await testDb.select().from(schema.comments);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.cid).toBe(postB!.cid);
  });
});

describe('Batch 3 parity: content, feeds, sidebar, and middleware search', () => {
  it('supports defaultCategory fallback, Chinese comma tags, json custom fields, and do=deleteDraft', async () => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const [defaultCat] = await testDb.insert(schema.metas).values({
      name: 'Default',
      slug: 'default',
      type: 'category',
    }).returning();
    await seedBaseOptions([{ name: 'defaultCategory', value: String(defaultCat!.mid) }]);

    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);
    const csrf = await generateSecurityToken(SECRET, AUTH_CODE, admin.uid);

    // Create published post without selecting category, with full-width comma tags & json field
    const createForm = new FormData();
    createForm.set('_', csrf);
    createForm.set('do', 'create');
    createForm.set('status', 'publish');
    createForm.set('type', 'post');
    createForm.set('title', 'Parity Post');
    createForm.set('slug', 'parity-post');
    createForm.set('text', 'Hello world');
    createForm.set('tags', '标签一，标签二,tag3');
    createForm.append('fieldNames[]', 'metaJson');
    createForm.set('fieldTypes[metaJson]', 'json');
    createForm.set('fieldValues[metaJson]', '{"ok":true}');

    const createRes = await contentPost({
      request: new Request('https://example.com/api/admin/content', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: createForm,
      }),
      locals: {},
    } as any);
    expect(createRes.status).toBe(302);

    const [createdPost] = await testDb.select().from(schema.contents).where(eq(schema.contents.slug, 'parity-post'));
    expect(createdPost).toBeDefined();

    // Default category attached
    const rels = await testDb.select().from(schema.relationships).where(eq(schema.relationships.cid, createdPost!.cid));
    expect(rels.map(r => r.mid)).toContain(defaultCat!.mid);

    // Full-width comma split created 3 distinct tags
    const tags = await testDb.select().from(schema.metas).where(eq(schema.metas.type, 'tag'));
    expect(tags.map(t => t.name).sort()).toEqual(['tag3', '标签一', '标签二']);

    // json custom field stored with type 'json'
    const fields = await testDb.select().from(schema.fields).where(eq(schema.fields.cid, createdPost!.cid));
    expect(fields).toContainEqual(expect.objectContaining({ name: 'metaJson', type: 'json', str_value: '{"ok":true}' }));

    // Save draft revision on published post, then discard it via do=deleteDraft
    const draftForm = new FormData();
    draftForm.set('_', csrf);
    draftForm.set('do', 'update');
    draftForm.set('status', 'draft');
    draftForm.set('type', 'post');
    draftForm.set('cid', String(createdPost!.cid));
    draftForm.set('title', 'Parity Post Draft');
    draftForm.set('text', 'Draft body');
    const draftRes = await contentPost({
      request: new Request('https://example.com/api/admin/content', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: draftForm,
      }),
      locals: {},
    } as any);
    expect(draftRes.status).toBe(302);

    const revisionsBefore = await testDb.select().from(schema.contents).where(eq(schema.contents.parent, createdPost!.cid));
    expect(revisionsBefore).toHaveLength(1);

    const discardForm = new FormData();
    discardForm.set('_', csrf);
    discardForm.set('type', 'post');
    discardForm.set('cid', String(createdPost!.cid));
    const discardRes = await contentPost({
      request: new Request('https://example.com/api/admin/content?do=deleteDraft', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: discardForm,
      }),
      locals: {},
    } as any);
    expect(discardRes.status).toBe(302);
    expect(discardRes.headers.get('location')).toBe(`/admin/write-post?cid=${createdPost!.cid}`);

    // Revision deleted while published parent remains intact
    const revisionsAfter = await testDb.select().from(schema.contents).where(eq(schema.contents.parent, createdPost!.cid));
    expect(revisionsAfter).toHaveLength(0);
    const [parentStillThere] = await testDb.select().from(schema.contents).where(eq(schema.contents.cid, createdPost!.cid));
    expect(parentStillThere?.title).toBe('Parity Post');
  });

  it('resets options.frontPage to recent when deleting configured front page and restricts page batch statuses', async () => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const [frontPage] = await testDb.insert(schema.contents).values({
      title: 'Home Page',
      slug: 'home-page',
      type: 'page',
      status: 'publish',
      authorId: admin.uid,
    }).returning();
    await seedBaseOptions([{ name: 'frontPage', value: `page:${frontPage!.cid}` }]);

    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);
    const csrf = await generateSecurityToken(SECRET, AUTH_CODE, admin.uid);

    // Reject waiting status for page batch mark
    const invalidMarkForm = new FormData();
    invalidMarkForm.set('_', csrf);
    invalidMarkForm.append('cid[]', String(frontPage!.cid));
    const invalidMarkUrl = new URL('https://example.com/api/admin/content-batch?do=mark&status=waiting&type=page');
    const invalidMarkRes = await contentBatchPost({
      request: new Request(invalidMarkUrl, {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: invalidMarkForm,
      }),
      url: invalidMarkUrl,
      locals: {},
    } as any);
    expect(invalidMarkRes.status).toBe(400);

    // Deleting the front page via batch resets options.frontPage to 'recent'
    const deleteForm = new FormData();
    deleteForm.set('_', csrf);
    deleteForm.append('cid[]', String(frontPage!.cid));
    const deleteUrl = new URL('https://example.com/api/admin/content-batch?do=delete&type=page');
    const deleteRes = await contentBatchPost({
      request: new Request(deleteUrl, {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: deleteForm,
      }),
      url: deleteUrl,
      locals: {},
    } as any);
    expect(deleteRes.status).toBe(302);

    const [frontPageOption] = await testDb.select().from(schema.options).where(eq(schema.options.name, 'frontPage'));
    expect(frontPageOption?.value).toBe('recent');
  });

  it('returns 404 on unknown /feed/* subpaths, serves /feed/atom/category/{slug}, and validates author feed uid', async () => {
    await seedBaseOptions();
    const [author] = await testDb.insert(schema.users).values({ name: 'writer', screenName: 'Writer' }).returning();
    const [cat] = await testDb.insert(schema.metas).values({
      name: 'Tech',
      slug: 'tech',
      description: 'Tech posts',
      type: 'category',
    }).returning();
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Subchannel Post',
      slug: 'subchannel-post',
      text: 'Body text',
      type: 'post',
      status: 'publish',
      allowFeed: '1',
      authorId: author!.uid,
      created: Math.floor(Date.now() / 1000) - 60,
    }).returning();
    await testDb.insert(schema.relationships).values({ cid: post!.cid, mid: cat!.mid });

    const unknownRes = await feedGet({
      request: new Request('https://example.com/feed/does-not-exist'),
      params: { type: 'does-not-exist' },
      locals: {},
    } as any);
    expect(unknownRes.status).toBe(404);

    const subChannelRes = await feedGet({
      request: new Request('https://example.com/feed/atom/category/tech'),
      params: { type: 'atom/category/tech' },
      locals: {},
    } as any);
    expect(subChannelRes.status).toBe(200);
    const subXml = await subChannelRes.text();
    expect(subXml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(subXml).toContain('Subchannel Post');
    expect(subXml).toContain('<subtitle>Tech posts</subtitle>');

    const badAuthorRes = await authorFeedGet({
      request: new Request('https://example.com/author/1abc/feed.xml'),
      params: { uid: '1abc' },
      locals: {},
    } as any);
    expect(badAuthorRes.status).toBe(404);
  });

  it('strips Markdown syntax from sidebar recent comments', async () => {
    await seedBaseOptions();
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Post',
      slug: 'post',
      type: 'post',
      status: 'publish',
      created: Math.floor(Date.now() / 1000) - 60,
      authorId: 1,
    }).returning();
    await testDb.insert(schema.comments).values({
      cid: post!.cid,
      author: 'Reader',
      text: '**Bold** [link](https://example.com) `code`',
      status: 'approved',
      created: Math.floor(Date.now() / 1000) - 30,
    });

    const sidebar = await loadSidebarData(
      { activatedPlugins: new Set() },
      testDb as any,
      'https://example.com',
      '/archives/{cid}/',
      '/category/{slug}/',
      '/{slug}',
      0,
      '',
      'UTC',
      { postsListSize: 5, commentsListSize: 5 },
    );
    expect(sidebar.recentComments[0]?.excerpt).toBe('Bold link code');
  });
});
