/**
 * Integration tests for POST /api/admin/theme
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as schema from '@/db/schema';
import { createTestDb, seedAdmin, disposeTestDb, makeAuthCookie, type TestDatabase } from '../helpers';
import { generateSecurityToken } from '@/lib/auth';

let testDb: TestDatabase;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: (_d1: any) => testDb, schema: actual.schema };
});

import { POST } from '@/pages/api/admin/theme';

const SECRET = 'test-secret-th';
const AUTH_CODE = 'authcodetheme';

beforeEach(async () => {
  testDb = await createTestDb();
  await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
  await testDb.insert(schema.options).values({ name: 'siteUrl', user: 0, value: 'https://example.com' });
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

async function csrfHeader(): Promise<string> {
  return await generateSecurityToken(SECRET, AUTH_CODE, 1);
}

describe('POST /api/admin/theme', () => {
  it('returns 401 without auth', async () => {
    const req = new Request('https://example.com/api/admin/theme', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ theme: 'typecho-theme-minimal' }),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(401);
  });

  it('returns 403 for non-admin users and missing CSRF tokens', async () => {
    await testDb.insert(schema.users).values({
      uid: 2,
      name: 'sub',
      password: 'hash',
      mail: 'sub@example.com',
      screenName: 'Sub',
      created: 1_700_000_000,
      activated: 0,
      logged: 0,
      group: 'subscriber',
      authCode: 'sub-auth',
    });
    const subCookie = await makeAuthCookie(testDb, 2, 'sub-auth', SECRET);
    const subRes = await POST({
      request: new Request('https://example.com/api/admin/theme', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: subCookie,
          origin: 'https://example.com',
          'x-csrf-token': await generateSecurityToken(SECRET, 'sub-auth', 2),
        },
        body: JSON.stringify({ theme: 'typecho-theme-minimal' }),
      }),
      locals: {},
    } as any);
    expect(subRes.status).toBe(403);

    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const noCsrfRes = await POST({
      request: new Request('https://example.com/api/admin/theme', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com' },
        body: JSON.stringify({ theme: 'typecho-theme-minimal' }),
      }),
      locals: {},
    } as any);
    expect(noCsrfRes.status).toBe(403);
  });

  it('returns 400 when no theme specified', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const req = new Request('https://example.com/api/admin/theme', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com', 'x-csrf-token': await csrfHeader() },
      body: JSON.stringify({}),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(400);
  });

  it('returns 404 for non-existent theme', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const req = new Request('https://example.com/api/admin/theme', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com', 'x-csrf-token': await csrfHeader() },
      body: JSON.stringify({ theme: 'nonexistent-theme' }),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(404);
  });

  it('returns 400 for malformed JSON', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const req = new Request('https://example.com/api/admin/theme', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'https://example.com', 'x-csrf-token': await csrfHeader() },
      body: 'not json',
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(400);
  });
});
