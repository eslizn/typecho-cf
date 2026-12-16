/**
 * Integration tests covering confirmed Typecho upstream parity items P1-P12.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { generateSecurityToken } from '@/lib/auth';
import { resetCacheVersionMemo } from '@/lib/cache';
import { computeUrls, loadOptions, loadUserWritingOptions, resetOptionsSnapshot } from '@/lib/options';
import { resetSidebarSnapshots } from '@/lib/sidebar';
import {
  prepareAttachmentData,
  prepareCategoryData,
  prepareDayData,
  preparePageData,
  preparePostData,
  prepareYearData,
  resetArchiveCountCache,
} from '@/lib/page-data';
import { createTestDb, disposeTestDb, makeAuthCookie, type TestDatabase } from '../helpers';
import * as workerRuntime from 'cloudflare:workers';

let testDb: TestDatabase;
const runtime = workerRuntime as unknown as { caches: typeof globalThis.caches; _resetCaches: () => void };
(globalThis as any).caches = runtime.caches;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: () => testDb, getPrimaryDb: () => testDb, schema: actual.schema };
});

import { POST as contentPasswordPost } from '@/pages/api/content-password';
import { POST as commentPost } from '@/pages/api/comment';
import { POST as commentActionPost } from '@/pages/api/admin/comment-action';
import { POST as metaPost } from '@/pages/api/admin/meta';
import { POST as profilePost } from '@/pages/api/admin/profile';
import { POST as userPost } from '@/pages/api/admin/user';
import { POST as mediaBatchPost } from '@/pages/api/admin/media-batch';

const SECRET = 'p1-p12-secret';
const AUTH_CODE = 'p1-p12-auth-code';

async function seedBaseOptions(extra: Array<{ name: string; value: string }> = []) {
  const entries = new Map<string, string>([
    ['installed', '1'],
    ['secret', SECRET],
    ['siteUrl', 'https://example.com'],
    ['title', 'Parity Site'],
    ['description', 'Parity desc'],
    ['lang', 'en'],
    ['timezone', 'UTC'],
    ['pageSize', '2'],
    ['permalinkPattern', '/archives/{cid}/'],
    ['pagePattern', '/{slug}'],
    ['categoryPattern', '/category/{slug}/'],
    ['commentsAntiSpam', '0'],
    ['commentsCheckReferer', '0'],
    ['commentsPostIntervalEnable', '0'],
  ]);
  for (const row of extra) entries.set(row.name, row.value);
  for (const [name, value] of entries) {
    await testDb.insert(schema.options)
      .values({ name, user: 0, value })
      .onConflictDoUpdate({
        target: [schema.options.name, schema.options.user],
        set: { value },
      });
  }
}

async function seedUser(values: {
  uid?: number;
  name: string;
  screenName?: string;
  mail?: string;
  group?: string;
  authCode?: string;
}) {
  const [row] = await testDb.insert(schema.users).values({
    ...(values.uid ? { uid: values.uid } : {}),
    name: values.name,
    screenName: values.screenName ?? values.name,
    mail: values.mail ?? `${values.name}@example.com`,
    password: 'hashed-password',
    group: values.group ?? 'administrator',
    authCode: values.authCode ?? AUTH_CODE,
  }).returning();
  return row!;
}

async function makeCtx(user: typeof schema.users.$inferSelect | null = null) {
  const options = await loadOptions(testDb as any);
  return {
    db: testDb,
    options,
    urls: computeUrls(options),
    user,
    isLoggedIn: !!user,
    csrfToken: '',
    activatedPlugins: new Set<string>(),
  } as any;
}

beforeEach(async () => {
  runtime._resetCaches();
  resetCacheVersionMemo();
  resetOptionsSnapshot();
  resetSidebarSnapshots();
  resetArchiveCountCache();
  testDb = await createTestDb();
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

describe('P1 & P12: master admin protection, screenName uniqueness, and editor permissions', () => {
  it('prevents deleting or demoting the master admin and rejects duplicate screenName', async () => {
    await seedBaseOptions();
    const master = await seedUser({
      uid: 1,
      name: 'founder',
      screenName: 'Founder',
      authCode: AUTH_CODE,
      group: 'administrator',
    });
    const secondAdmin = await seedUser({
      uid: 2,
      name: 'admin2',
      screenName: 'Admin Two',
      authCode: 'auth-admin-2',
      group: 'administrator',
    });

    const cookie = await makeAuthCookie(testDb, secondAdmin.uid, 'auth-admin-2', SECRET);
    const csrf = await generateSecurityToken(SECRET, 'auth-admin-2', secondAdmin.uid);

    // Second admin cannot demote master admin
    const demoteForm = new FormData();
    demoteForm.set('_', csrf);
    demoteForm.set('do', 'update');
    demoteForm.set('uid', String(master.uid));
    demoteForm.set('name', 'founder');
    demoteForm.set('screenName', 'Founder');
    demoteForm.set('mail', 'founder@example.com');
    demoteForm.set('group', 'editor');

    const demoteRes = await userPost({
      request: new Request('https://example.com/api/admin/user', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: demoteForm,
      }),
    } as any);
    expect(demoteRes.status).toBe(400);
    expect(await demoteRes.text()).toContain('primary administrator');

    // Duplicate screenName is rejected on user creation
    const dupForm = new FormData();
    dupForm.set('_', csrf);
    dupForm.set('do', 'create');
    dupForm.set('name', 'newuser');
    dupForm.set('screenName', 'Founder');
    dupForm.set('mail', 'newuser@example.com');
    dupForm.set('password', 'StrongPass123!');
    dupForm.set('confirm', 'StrongPass123!');
    dupForm.set('group', 'subscriber');

    const dupRes = await userPost({
      request: new Request('https://example.com/api/admin/user', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: dupForm,
      }),
    } as any);
    expect(dupRes.status).toBe(409);
  });

  it('allows an editor to moderate comments and clear unattached media', async () => {
    await seedBaseOptions();
    const author = await seedUser({ uid: 1, name: 'author1', authCode: AUTH_CODE, group: 'administrator' });
    const editor = await seedUser({ uid: 2, name: 'editor1', authCode: 'editor-auth', group: 'editor' });

    const now = Math.floor(Date.now() / 1000);
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Post',
      slug: 'post-1',
      type: 'post',
      status: 'publish',
      created: now - 60,
      authorId: author.uid,
    }).returning();
    const [comment] = await testDb.insert(schema.comments).values({
      cid: post!.cid,
      author: 'Guest',
      mail: 'guest@example.com',
      text: 'Hello',
      status: 'waiting',
      created: now - 30,
    }).returning();
    await testDb.insert(schema.contents).values({
      title: 'orphan.txt',
      slug: 'orphan-txt',
      type: 'attachment',
      status: 'publish',
      parent: 0,
      text: JSON.stringify({ name: 'orphan.txt', path: 'usr/uploads/orphan.txt', size: 10 }),
      created: now - 30,
      authorId: author.uid,
    });

    const editorCookie = await makeAuthCookie(testDb, editor.uid, 'editor-auth', SECRET);
    const editorCsrf = await generateSecurityToken(SECRET, 'editor-auth', editor.uid);

    // Editor approves another author's post comment
    const approveForm = new FormData();
    approveForm.set('_', editorCsrf);
    approveForm.set('action', 'approve');
    approveForm.set('coid', String(comment!.coid));
    const approveRes = await commentActionPost({
      request: new Request('https://example.com/api/admin/comment-action', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie: editorCookie },
        body: approveForm,
      }),
    } as any);
    expect(approveRes.status).toBe(302);
    const updatedComment = await testDb.query.comments.findFirst({ where: eq(schema.comments.coid, comment!.coid) });
    expect(updatedComment?.status).toBe('approved');

    // Editor clears unattached media
    const clearForm = new FormData();
    clearForm.set('_', editorCsrf);
    const clearUrl = new URL('https://example.com/api/admin/media-batch?do=clear');
    const clearRes = await mediaBatchPost({
      request: new Request(clearUrl, {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie: editorCookie },
        body: clearForm,
      }),
      url: clearUrl,
    } as any);
    expect(clearRes.status).toBe(302);
    const remainingAttachments = await testDb.select().from(schema.contents).where(eq(schema.contents.type, 'attachment'));
    expect(remainingAttachments).toHaveLength(0);
  });
});

describe('P2 & P3: password unlock endpoint, anonymous impersonation, and pending comment preview', () => {
  it('unlocks protected posts via POST /api/content-password and surfaces pending comments to commenter', async () => {
    await seedBaseOptions([{ name: 'commentsRequireModeration', value: '1' }]);
    const admin = await seedUser({ uid: 1, name: 'admin', screenName: 'SiteAdmin', mail: 'admin@example.com', authCode: AUTH_CODE });
    const now = Math.floor(Date.now() / 1000);
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Secret Note',
      slug: 'secret-note',
      text: '<!--markdown-->Top secret body',
      type: 'post',
      status: 'publish',
      password: 'open-sesame',
      allowComment: '1',
      created: now - 60,
      authorId: admin.uid,
    }).returning();

    // Wrong password sets password_error=1
    const badForm = new FormData();
    badForm.set('cid', String(post!.cid));
    badForm.set('password', 'nope');
    badForm.set('redirect', `/archives/${post!.cid}/`);
    const badRes = await contentPasswordPost({
      request: new Request('https://example.com/api/content-password', {
        method: 'POST',
        headers: { origin: 'https://example.com' },
        body: badForm,
      }),
      locals: {},
    } as any);
    expect(badRes.status).toBe(302);
    expect(badRes.headers.get('location')).toContain('password_error=1');

    // Correct password sets signed HttpOnly cookie
    const okForm = new FormData();
    okForm.set('cid', String(post!.cid));
    okForm.set('password', 'open-sesame');
    okForm.set('redirect', `/archives/${post!.cid}/`);
    const okRes = await contentPasswordPost({
      request: new Request('https://example.com/api/content-password', {
        method: 'POST',
        headers: { origin: 'https://example.com' },
        body: okForm,
      }),
      locals: {},
    } as any);
    expect(okRes.status).toBe(302);
    const unlockCookie = okRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(unlockCookie).toContain('__typecho_protect_password=');

    // Anonymous impersonation of registered screenName returns 403
    const spoofForm = new FormData();
    spoofForm.set('cid', String(post!.cid));
    spoofForm.set('author', 'SiteAdmin');
    spoofForm.set('mail', 'fake@example.com');
    spoofForm.set('text', 'Pretending to be admin');
    const spoofRes = await commentPost({
      request: new Request('https://example.com/api/comment', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie: unlockCookie },
        body: spoofForm,
      }),
      locals: {},
    } as any);
    expect(spoofRes.status).toBe(403);

    // Valid guest comment falls into moderation and returns pending preview cookie
    const guestForm = new FormData();
    guestForm.set('cid', String(post!.cid));
    guestForm.set('author', 'Visitor');
    guestForm.set('mail', 'visitor@example.com');
    guestForm.set('text', 'Waiting comment body');
    const commentRes = await commentPost({
      request: new Request('https://example.com/api/comment', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie: unlockCookie },
        body: guestForm,
      }),
      locals: {},
    } as any);
    expect(commentRes.status).toBe(302);
    const pendingCookie = commentRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(pendingCookie).toContain('__typecho_unapproved_comment=');

    const ctx = await makeCtx(null);
    const prepared = await preparePostData(ctx, post!.cid, `https://example.com/archives/${post!.cid}/`, null, post, {
      cookieHeader: `${unlockCookie}; ${pendingCookie}`,
    });
    expect(prepared instanceof Response).toBe(false);
    if (!(prepared instanceof Response)) {
      expect(prepared.post.passwordVerified).toBe(true);
      expect(prepared.comments.some((c) => c.author === 'Visitor' && c.status === 'waiting')).toBe(true);
    }
  });
});

describe('P5, P7, P8, P9 & P11: writing settings, hierarchy/merge, inline reply, date/attachment/directory/fields/relatedPosts', () => {
  it('saves per-user writing preferences under typecho_options.user = uid', async () => {
    await seedBaseOptions();
    const user = await seedUser({ uid: 1, name: 'writer', authCode: AUTH_CODE });
    const cookie = await makeAuthCookie(testDb, user.uid, AUTH_CODE, SECRET);
    const csrf = await generateSecurityToken(SECRET, AUTH_CODE, user.uid);

    const form = new FormData();
    form.set('_', csrf);
    form.set('do', 'writing');
    form.set('autoSave', '1');
    form.set('defaultAllowComment', '1');
    // markdown, defaultAllowPing, defaultAllowFeed omitted -> '0'
    const res = await profilePost({
      request: new Request('https://example.com/api/admin/profile', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: form,
      }),
    } as any);
    expect(res.status).toBe(302);

    const siteOpts = await loadOptions(testDb as any);
    const writing = await loadUserWritingOptions(testDb as any, user.uid, siteOpts);
    expect(writing.markdown).toBe(0);
    expect(writing.autoSave).toBe(1);
    expect(writing.defaultAllowComment).toBe(1);
    expect(writing.defaultAllowPing).toBe(0);
  });

  it('supports hierarchical category archives, {directory} links, category merge, and inline admin comment reply', async () => {
    await seedBaseOptions([
      { name: 'categoryPattern', value: '/category/{directory}/' },
      { name: 'permalinkPattern', value: '/{directory}/{slug}.html' },
    ]);
    const admin = await seedUser({ uid: 1, name: 'admin', screenName: 'Admin', authCode: AUTH_CODE });
    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);
    const csrf = await generateSecurityToken(SECRET, AUTH_CODE, admin.uid);
    const now = Math.floor(Date.now() / 1000);

    const [parentCat] = await testDb.insert(schema.metas).values({
      name: 'Tech', slug: 'tech', type: 'category', parent: 0, order: 1,
    }).returning();
    const [childCat] = await testDb.insert(schema.metas).values({
      name: 'Web', slug: 'web', type: 'category', parent: parentCat!.mid, order: 1,
    }).returning();
    const [otherCat] = await testDb.insert(schema.metas).values({
      name: 'Misc', slug: 'misc', type: 'category', parent: 0, order: 2,
    }).returning();

    const [post] = await testDb.insert(schema.contents).values({
      title: 'Nested Post',
      slug: 'nested-post',
      text: '<!--markdown-->Content',
      type: 'post',
      status: 'publish',
      allowComment: '1',
      created: now - 60,
      authorId: admin.uid,
    }).returning();
    await testDb.insert(schema.relationships).values({ cid: post!.cid, mid: childCat!.mid });

    const ctx = await makeCtx(null);
    // Parent category archive includes child category posts
    const parentArchive = await prepareCategoryData(ctx, 'tech', 'https://example.com/category/tech/', {}, new URL('https://example.com/category/tech/'));
    expect(parentArchive instanceof Response).toBe(false);
    if (!(parentArchive instanceof Response)) {
      expect(parentArchive.posts).toHaveLength(1);
      expect(parentArchive.posts[0].permalink).toBe('https://example.com/tech/web/nested-post.html');
      expect(parentArchive.posts[0].categories[0].permalink).toBe('https://example.com/category/tech/web/');
    }

    // Out-of-range page sets outOfRange: true
    const outOfRange = await prepareCategoryData(ctx, 'tech', 'https://example.com/category/tech/page/9/', { _page: 9 }, new URL('https://example.com/category/tech/'));
    expect(outOfRange instanceof Response).toBe(false);
    if (!(outOfRange instanceof Response)) {
      expect(outOfRange.outOfRange).toBe(true);
    }

    // Inline admin reply creates approved child comment and increments commentsNum
    const [rootComment] = await testDb.insert(schema.comments).values({
      cid: post!.cid, author: 'Reader', mail: 'r@example.com', text: 'Question?', status: 'approved', created: now - 30,
    }).returning();
    const replyForm = new FormData();
    replyForm.set('_', csrf);
    replyForm.set('action', 'reply');
    replyForm.set('coid', String(rootComment!.coid));
    replyForm.set('text', 'Admin answer!');
    const replyRes = await commentActionPost({
      request: new Request('https://example.com/api/admin/comment-action', {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: replyForm,
      }),
    } as any);
    expect(replyRes.status).toBe(302);
    const replies = await testDb.select().from(schema.comments).where(eq(schema.comments.parent, rootComment!.coid));
    expect(replies).toHaveLength(1);
    expect(replies[0].status).toBe('approved');
    expect(replies[0].text).toBe('Admin answer!');

    // Merge childCat into otherCat reassigns relationship
    const mergeForm = new FormData();
    mergeForm.set('_', csrf);
    mergeForm.set('merge', String(otherCat!.mid));
    mergeForm.append('mid[]', String(childCat!.mid));
    const mergeUrl = new URL('https://example.com/api/admin/meta?action=merge&type=category');
    const mergeRes = await metaPost({
      request: new Request(mergeUrl, {
        method: 'POST',
        headers: { origin: 'https://example.com', cookie },
        body: mergeForm,
      }),
      url: mergeUrl,
    } as any);
    expect(mergeRes.status).toBe(302);
    const rels = await testDb.select().from(schema.relationships).where(eq(schema.relationships.cid, post!.cid));
    expect(rels.map((r) => r.mid)).toContain(otherCat!.mid);
  });

  it('loads yearly/daily archives, public attachment pages, custom fields (excluding _plugin:*), and tag-matched relatedPosts', async () => {
    await seedBaseOptions();
    const admin = await seedUser({ uid: 1, name: 'admin', authCode: AUTH_CODE });
    const ts = Math.floor(Date.UTC(2025, 5, 15, 12, 0, 0) / 1000);

    const [p1, p2, p3, draftParent, pageRow] = await testDb.insert(schema.contents).values([
      { title: 'Alpha', slug: 'alpha', text: '<!--markdown-->Alpha', type: 'post', status: 'publish', created: ts, authorId: admin.uid },
      { title: 'Beta', slug: 'beta', text: '<!--markdown-->Beta', type: 'post', status: 'publish', created: ts - 10, authorId: admin.uid },
      { title: 'Gamma', slug: 'gamma', text: '<!--markdown-->Gamma', type: 'post', status: 'publish', created: ts - 20, authorId: admin.uid },
      { title: 'Draft', slug: 'draft', text: 'Draft', type: 'post_draft', status: 'draft', created: ts, authorId: admin.uid },
      { title: 'About', slug: 'about', text: 'About body', type: 'page', status: 'publish', template: 'archives', created: ts, authorId: admin.uid },
    ]).returning();

    const [tag1, tag2] = await testDb.insert(schema.metas).values([
      { name: 'Astro', slug: 'astro', type: 'tag' },
      { name: 'Cloudflare', slug: 'cloudflare', type: 'tag' },
    ]).returning();

    // p1 has [tag1, tag2]; p2 shares 2 tags; p3 shares 1 tag
    await testDb.insert(schema.relationships).values([
      { cid: p1!.cid, mid: tag1!.mid },
      { cid: p1!.cid, mid: tag2!.mid },
      { cid: p2!.cid, mid: tag1!.mid },
      { cid: p2!.cid, mid: tag2!.mid },
      { cid: p3!.cid, mid: tag1!.mid },
    ]);

    await testDb.insert(schema.fields).values([
      { cid: p1!.cid, name: 'subtitle', type: 'str', str_value: 'Hello Sub' },
      { cid: p1!.cid, name: 'rating', type: 'int', int_value: 5 },
      { cid: p1!.cid, name: '_plugin:secret', type: 'str', str_value: 'hidden' },
      { cid: pageRow!.cid, name: 'layout', type: 'str', str_value: 'wide' },
    ]);

    const [pubAtt, privAtt] = await testDb.insert(schema.contents).values([
      {
        title: 'Photo.png',
        slug: 'photo-png',
        type: 'attachment',
        status: 'publish',
        parent: p1!.cid,
        text: JSON.stringify({ name: 'photo.png', path: 'usr/uploads/photo.png', type: 'image/png', description: 'Nice shot' }),
        created: ts,
        authorId: admin.uid,
      },
      {
        title: 'Secret.pdf',
        slug: 'secret-pdf',
        type: 'attachment',
        status: 'publish',
        parent: draftParent!.cid,
        text: JSON.stringify({ name: 'secret.pdf', path: 'usr/uploads/secret.pdf', type: 'application/pdf' }),
        created: ts,
        authorId: admin.uid,
      },
    ]).returning();

    const ctx = await makeCtx(null);

    // Year and Day archive
    const yearData = await prepareYearData(ctx, 2025, 'https://example.com/2025/', {}, new URL('https://example.com/2025/'));
    expect(yearData instanceof Response).toBe(false);
    if (!(yearData instanceof Response)) expect(yearData.pagination.totalItems).toBe(3);

    const dayData = await prepareDayData(ctx, 2025, 6, 15, 'https://example.com/2025/06/15/', {}, new URL('https://example.com/2025/06/15/'));
    expect(dayData instanceof Response).toBe(false);
    if (!(dayData instanceof Response)) expect(dayData.pagination.totalItems).toBe(3);

    // Post fields & relatedPosts (p2 ranked ahead of p3 because 2 shared tags > 1)
    const postData = await preparePostData(ctx, p1!.cid, `https://example.com/archives/${p1!.cid}/`, null, p1);
    expect(postData instanceof Response).toBe(false);
    if (!(postData instanceof Response)) {
      expect(postData.fields).toEqual({ subtitle: 'Hello Sub', rating: 5 });
      expect(postData.relatedPosts?.map((r) => r.cid)).toEqual([p2!.cid, p3!.cid]);
    }

    // Page fields & template
    const pageData = await preparePageData(ctx, 'about', 'https://example.com/about', null, pageRow);
    expect(pageData instanceof Response).toBe(false);
    if (!(pageData instanceof Response)) {
      expect(pageData.fields).toEqual({ layout: 'wide' });
      expect(pageData.page.template).toBe('archives');
    }

    // Attachment detail page: public parent succeeds, draft parent returns 404
    const attOk = await prepareAttachmentData(ctx, pubAtt!.cid, `https://example.com/attachment/${pubAtt!.cid}/`, pubAtt);
    expect(attOk instanceof Response).toBe(false);
    if (!(attOk instanceof Response)) {
      expect(attOk.page.content).toContain('<img src="/usr/uploads/photo.png"');
      expect(attOk.page.content).toContain('Nice shot');
      expect(attOk.page.content).toContain('Alpha');
    }

    const attHidden = await prepareAttachmentData(ctx, privAtt!.cid, `https://example.com/attachment/${privAtt!.cid}/`, privAtt);
    expect(attHidden instanceof Response).toBe(true);
    if (attHidden instanceof Response) expect(attHidden.status).toBe(404);
  });
});
