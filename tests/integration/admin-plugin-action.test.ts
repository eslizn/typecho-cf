/**
 * Integration tests for POST /api/admin/plugin-action
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as schema from '@/db/schema';
import { createTestDb, seedAdmin, disposeTestDb, makeAuthCookie, type TestDatabase } from '../helpers';
import { registerPlugin, addHook } from '@/lib/plugin';

let testDb: TestDatabase;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: (_d1: any) => testDb, schema: actual.schema };
});
vi.mock('@/lib/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth');
  return { ...actual, requireAdminCSRF: async () => null };
});

import { POST } from '@/pages/api/admin/plugin-action';

const SECRET = 'test-secret-pa';
const AUTH_CODE = 'authcodepluga';

beforeEach(async () => {
  testDb = await createTestDb();
  await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
  await testDb.insert(schema.options).values({ name: 'siteUrl', user: 0, value: 'https://example.com' });
  await testDb.insert(schema.options).values({
    name: 'activatedPlugins', user: 0, value: JSON.stringify(['typecho-plugin-test']),
  });

  // Register plugin
  registerPlugin('typecho-plugin-test', {
    id: 'typecho-plugin-test',
    name: 'Test Plugin',
  });
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

describe('POST /api/admin/plugin-action', () => {
  it('returns 401 without auth', async () => {
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plugin: 'test', action: 'test' }),
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(401);
  });

  it('returns 400 for missing plugin or action', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
      body: JSON.stringify({}),
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(400);
  });

  it('returns 400 for invalid plugin ID format', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
      body: JSON.stringify({ plugin: 'invalid plugin name!', action: 'test' }),
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(400);
  });

  it('returns 403 for inactive plugin', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
      body: JSON.stringify({ plugin: 'typecho-plugin-inactive', action: 'test' }),
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(403);
  });

  it('dispatches action to plugin hook and returns result', async () => {
    addHook('plugin:typecho-plugin-test:action', 'typecho-plugin-test', async (result: any, extra: any) => {
      if (extra?.action === 'sync') {
        return { handled: true, success: true, message: 'Sync completed' };
      }
      return result;
    });

    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
      body: JSON.stringify({ plugin: 'typecho-plugin-test', action: 'sync', payload: {} }),
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(200);

    const body = await res.json<{ success: boolean; message: string }>();
    expect(body.success).toBe(true);
    expect(body.message).toBe('Sync completed');
  });

  it('returns 404 when plugin does not handle the action', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
      body: JSON.stringify({ plugin: 'typecho-plugin-test', action: 'unknown', payload: {} }),
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(404);
  });

  it('returns 400 for malformed JSON', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
      body: 'not json',
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(400);
  });

  it('rejects contributor by default even if plugin is activated', async () => {
    // Seed a contributor user (uid 2) alongside the seeded admin (uid 1).
    // The plugin declares no auth filter → default requires administrator.
    await testDb.insert(schema.users).values({
      uid: 2, name: 'contrib', password: 'x', mail: 'c@example.com',
      url: '', screenName: 'Contrib', created: 0, activated: 0, logged: 0,
      group: 'contributor', authCode: 'authcodecontrib',
    });
    addHook('plugin:typecho-plugin-test:action', 'typecho-plugin-test', async () => ({
      handled: true, success: true,
    }));

    const cookie = await makeAuthCookie(testDb, 2, 'authcodecontrib', SECRET);
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
      body: JSON.stringify({ plugin: 'typecho-plugin-test', action: 'sync', payload: {} }),
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(403);
  });

  it('allows contributor when plugin auth filter declares contributor role', async () => {
    await testDb.insert(schema.users).values({
      uid: 3, name: 'contrib2', password: 'x', mail: 'c2@example.com',
      url: '', screenName: 'Contrib2', created: 0, activated: 0, logged: 0,
      group: 'contributor', authCode: 'authcodecontrib2',
    });
    addHook(
      'plugin:typecho-plugin-test:action:auth',
      'typecho-plugin-test',
      (_defaultRole: string, extra: any) => (extra?.action === 'draft' ? 'contributor' : _defaultRole),
    );
    addHook('plugin:typecho-plugin-test:action', 'typecho-plugin-test', async () => ({
      handled: true, success: true, message: 'ok',
    }));

    const cookie = await makeAuthCookie(testDb, 3, 'authcodecontrib2', SECRET);
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
      body: JSON.stringify({ plugin: 'typecho-plugin-test', action: 'draft', payload: {} }),
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(200);
    const body = await res.json<{ success: boolean }>();
    expect(body.success).toBe(true);
  });

  it('fails closed (403) when plugin auth filter returns an unrecognized role', async () => {
    await testDb.insert(schema.users).values({
      uid: 4, name: 'contrib3', password: 'x', mail: 'c3@example.com',
      url: '', screenName: 'Contrib3', created: 0, activated: 0, logged: 0,
      group: 'contributor', authCode: 'authcodecontrib3',
    });
    addHook(
      'plugin:typecho-plugin-test:action:authorize',
      'typecho-plugin-test',
      () => 'bogus-role',
    );
    addHook('plugin:typecho-plugin-test:action', 'typecho-plugin-test', async () => ({
      handled: true, success: true,
    }));

    const cookie = await makeAuthCookie(testDb, 4, 'authcodecontrib3', SECRET);
    const req = new Request('https://example.com/api/admin/plugin-action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
      body: JSON.stringify({ plugin: 'typecho-plugin-test', action: 'bogus', payload: {} }),
    });
    const res = await POST({ request: req } as any);
    expect(res.status).toBe(403);
  });
});
