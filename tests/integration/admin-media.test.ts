/**
 * Integration tests for POST /api/admin/media using the real requireAdminAction() path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { generateSecurityToken } from '@/lib/auth';
import { invalidateSiteCache } from '@/lib/cache';
import { addHook, registerPlugin, removePluginHooks } from '@/lib/plugin';
import { createTestDb, disposeTestDb, makeAuthCookie, seedAdmin, type TestDatabase } from '../helpers';

const { mockBucketHead, mockBucketPut, mockBucketDelete } = vi.hoisted(() => ({
  mockBucketHead: vi.fn(),
  mockBucketPut: vi.fn(),
  mockBucketDelete: vi.fn(),
}));

let testDb: TestDatabase;
let deleteDuringNextPut: (() => Promise<void>) | null = null;
let testCacheSeq = 10;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: (_d1: any) => testDb, schema: actual.schema };
});

vi.mock('cloudflare:workers', () => ({
  env: {
    DB: {},
    BUCKET: {
      head: mockBucketHead,
      put: async (...args: unknown[]) => {
        if (deleteDuringNextPut) {
          const fn = deleteDuringNextPut;
          deleteDuringNextPut = null;
          await fn();
        }
        return mockBucketPut(...args);
      },
      delete: mockBucketDelete,
    },
  },
}));

import { POST } from '@/pages/api/admin/media';

const SITE = 'https://example.com';
const SECRET = 'media-secret';
const AUTH = 'media-auth';
const PLUGIN_ID = 'admin-media-test-plugin';

async function getCacheVersion(): Promise<string> {
  const row = await testDb.query.options.findFirst({
    where: (t, { and, eq: eqFn }) => and(eqFn(t.name, 'cacheVersion'), eqFn(t.user, 0)),
  });
  return row?.value || '0';
}

describe('POST /api/admin/media', () => {
  beforeEach(async () => {
    registerPlugin(PLUGIN_ID, { id: PLUGIN_ID, name: 'Media Test Plugin', version: '1.0.0' });
    testDb = await createTestDb();
    deleteDuringNextPut = null;
    mockBucketHead.mockReset().mockResolvedValue(null);
    mockBucketPut.mockReset().mockResolvedValue(undefined);
    mockBucketDelete.mockReset().mockResolvedValue(undefined);
    testCacheSeq += 10;
    await testDb.insert(schema.options).values([
      { name: 'siteUrl', user: 0, value: SITE },
      { name: 'installed', user: 0, value: '1' },
      { name: 'cacheVersion', user: 0, value: String(testCacheSeq) },
    ]);
    await invalidateSiteCache(testDb as any);
  });

  afterEach(async () => {
    removePluginHooks(PLUGIN_ID);
    await disposeTestDb(testDb);
  });

  it('enforces real auth, editor role, and CSRF checks', async () => {
    // Seed secret before the first POST so options memoization sees the signing secret.
    await seedAdmin(testDb, { secret: SECRET, authCode: AUTH, group: 'administrator' });
    const unauth = await POST({
      request: new Request(`${SITE}/api/admin/media`, {
        method: 'POST',
        headers: { origin: SITE },
        body: new URLSearchParams({ do: 'update', cid: '1' }),
      }),
    } as any);
    expect(unauth.status).toBe(401);

    const [contrib] = await testDb.insert(schema.users).values({
      name: 'contrib',
      mail: 'contrib@example.com',
      password: 'unused',
      group: 'contributor',
      authCode: 'contrib-auth',
    }).returning();
    const contribCookie = await makeAuthCookie(testDb, contrib.uid, 'contrib-auth', SECRET);
    const contribToken = await generateSecurityToken(SECRET, 'contrib-auth', contrib.uid);
    const forbidden = await POST({
      request: new Request(`${SITE}/api/admin/media`, {
        method: 'POST',
        headers: { origin: SITE, cookie: contribCookie },
        body: new URLSearchParams({ _: contribToken, do: 'update', cid: '1' }),
      }),
    } as any);
    expect(forbidden.status).toBe(403);

    const [editor] = await testDb.insert(schema.users).values({
      name: 'editor',
      mail: 'editor@example.com',
      password: 'unused',
      group: 'editor',
      authCode: 'editor-auth',
    }).returning();
    const editorCookie = await makeAuthCookie(testDb, editor.uid, 'editor-auth', SECRET);
    const missingCsrf = await POST({
      request: new Request(`${SITE}/api/admin/media`, {
        method: 'POST',
        headers: { origin: SITE, cookie: editorCookie },
        body: new URLSearchParams({ do: 'update', cid: '1' }),
      }),
    } as any);
    expect(missingCsrf.status).toBe(403);
  });

  it('preserves unknown metadata fields when updating description and invalidates cache', async () => {
    const editor = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH, group: 'editor' });
    const cookie = await makeAuthCookie(testDb, editor.uid, AUTH, SECRET);
    const token = await generateSecurityToken(SECRET, AUTH, editor.uid);
    const [att] = await testDb.insert(schema.contents).values({
      title: 'photo.png',
      slug: 'photo-png',
      type: 'attachment',
      status: 'publish',
      authorId: editor.uid,
      text: JSON.stringify({
        name: 'photo.png',
        path: 'usr/uploads/2026/05/photo.png',
        url: '/usr/uploads/2026/05/photo.png',
        type: 'image/png',
        size: 100,
        customPluginKey: 'keep-me',
      }),
    }).returning();

    const beforeVersion = await getCacheVersion();
    const res = await POST({
      request: new Request(`${SITE}/api/admin/media`, {
        method: 'POST',
        headers: { origin: SITE, cookie },
        body: new URLSearchParams({
          _: token,
          do: 'update',
          cid: String(att.cid),
          name: 'Renamed photo',
          description: 'Sunset over harbour',
        }),
      }),
    } as any);

    expect(res.status).toBe(302);
    const saved = await testDb.query.contents.findFirst({ where: eq(schema.contents.cid, att.cid) });
    const meta = JSON.parse(saved!.text!);
    expect(meta.description).toBe('Sunset over harbour');
    expect(meta.customPluginKey).toBe('keep-me');
    expect(await getCacheVersion()).not.toBe(beforeVersion);
  });

  it('preserves description and extension metadata on replace and guards unsafe old paths', async () => {
    const editor = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH, group: 'editor' });
    const cookie = await makeAuthCookie(testDb, editor.uid, AUTH, SECRET);
    const token = await generateSecurityToken(SECRET, AUTH, editor.uid);
    const [att] = await testDb.insert(schema.contents).values({
      title: 'old.png',
      slug: 'old-png',
      type: 'attachment',
      status: 'publish',
      authorId: editor.uid,
      text: JSON.stringify({
        name: 'old.png',
        path: '../outside/secret.png',
        url: '/usr/uploads/2026/05/old.png',
        type: 'image/png',
        size: 50,
        description: 'Original caption',
        extraField: 42,
      }),
    }).returning();

    const afterHook = vi.fn();
    addHook('upload:after', PLUGIN_ID, afterHook);
    await testDb.insert(schema.options).values({
      name: 'activatedPlugins',
      user: 0,
      value: JSON.stringify([PLUGIN_ID]),
    });

    const beforeVersion = await getCacheVersion();
    const form = new FormData();
    form.set('_', token);
    form.set('do', 'replace');
    form.set('cid', String(att.cid));
    form.set('file', new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'new.png', { type: 'image/png' }));

    const res = await POST({
      request: new Request(`${SITE}/api/admin/media`, {
        method: 'POST',
        headers: { origin: SITE, cookie },
        body: form,
      }),
    } as any);

    expect(res.status).toBe(302);
    const updated = await testDb.query.contents.findFirst({ where: eq(schema.contents.cid, att.cid) });
    const meta = JSON.parse(updated!.text!);
    expect(meta.name).toBe('new.png');
    expect(meta.description).toBe('Original caption');
    expect(meta.extraField).toBe(42);
    expect(mockBucketDelete).not.toHaveBeenCalledWith('../outside/secret.png');
    expect(afterHook).toHaveBeenCalledOnce();
    expect(await getCacheVersion()).not.toBe(beforeVersion);
  });

  it('cleans up the newly uploaded R2 object and returns 404 if attachment was deleted concurrently during replace', async () => {
    const editor = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH, group: 'editor' });
    const cookie = await makeAuthCookie(testDb, editor.uid, AUTH, SECRET);
    const token = await generateSecurityToken(SECRET, AUTH, editor.uid);
    const [att] = await testDb.insert(schema.contents).values({
      title: 'race.png',
      slug: 'race-png',
      type: 'attachment',
      status: 'publish',
      authorId: editor.uid,
      text: JSON.stringify({
        name: 'race.png',
        path: 'usr/uploads/2026/05/race.png',
        url: '/usr/uploads/2026/05/race.png',
        type: 'image/png',
        size: 12,
      }),
    }).returning();

    const afterHook = vi.fn();
    addHook('upload:after', PLUGIN_ID, afterHook);
    await testDb.insert(schema.options).values({
      name: 'activatedPlugins',
      user: 0,
      value: JSON.stringify([PLUGIN_ID]),
    });

    deleteDuringNextPut = async () => {
      await testDb.delete(schema.contents).where(eq(schema.contents.cid, att.cid));
    };

    const form = new FormData();
    form.set('_', token);
    form.set('do', 'replace');
    form.set('cid', String(att.cid));
    form.set('file', new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'next.png', { type: 'image/png' }));

    const res = await POST({
      request: new Request(`${SITE}/api/admin/media`, {
        method: 'POST',
        headers: { origin: SITE, cookie },
        body: form,
      }),
    } as any);

    expect(res.status).toBe(404);
    expect(mockBucketDelete).toHaveBeenCalledOnce();
    const uploadedKey = mockBucketPut.mock.calls[0][0];
    expect(mockBucketDelete).toHaveBeenCalledWith(uploadedKey);
    expect(afterHook).not.toHaveBeenCalled();
  });
});
