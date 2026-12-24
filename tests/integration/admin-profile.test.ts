/**
 * Integration tests for POST /api/admin/profile
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as schema from '@/db/schema';
import { createTestDb, seedAdmin, disposeTestDb, makeAuthCookie, type TestDatabase } from '../helpers';
import { validateAuthToken, verifyPassword } from '@/lib/auth';

let testDb: TestDatabase;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: (_d1: any) => testDb, schema: actual.schema };
});
vi.mock('@/lib/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth');
  return { ...actual, requireAdminCSRF: async () => null };
});

import { POST } from '@/pages/api/admin/profile';

const SECRET = 'test-secret-p';
const AUTH_CODE = 'authcodeprof';

beforeEach(async () => {
  testDb = await createTestDb();
  await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
  await testDb.insert(schema.options).values({ name: 'siteUrl', user: 0, value: 'https://example.com' });
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

describe('POST /api/admin/profile', () => {
  it('returns 401 without auth cookie', async () => {
    const formData = new URLSearchParams({ screenName: 'Test', mail: 'test@example.com' });
    const req = new Request('https://example.com/api/admin/profile', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://example.com' },
      body: formData.toString(),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(401);
  });

  it('returns 400 when mail is empty', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const formData = new URLSearchParams({ screenName: 'New Name' });
    const req = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: formData.toString(),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(400);
  });

  it('returns 400 for invalid email format', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const formData = new URLSearchParams({ mail: 'not-an-email' });
    const req = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: formData.toString(),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(400);
  });

  it('updates screenName and mail successfully', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const formData = new URLSearchParams({
      screenName: 'Updated Admin',
      mail: 'newadmin@example.com',
    });
    const req = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: formData.toString(),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(302);

    const user = await testDb.query.users.findFirst();
    expect(user!.screenName).toBe('Updated Admin');
    expect(user!.mail).toBe('newadmin@example.com');
  });

  it('updates password when provided and preserves existing url when omitted', async () => {
    const { eq } = await import('drizzle-orm');
    await testDb.update(schema.users)
      .set({ url: 'https://homepage.example/' })
      .where(eq(schema.users.uid, 1));
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const formData = new URLSearchParams({
      mail: 'admin@example.com',
      currentPassword: 'admin123',
      password: 'newpassword123',
      passwordConfirm: 'newpassword123',
    });
    const req = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: formData.toString(),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/admin/login?password=changed');
    expect(res.headers.getSetCookie()).toHaveLength(2);

    const user = await testDb.query.users.findFirst();
    expect(await verifyPassword('newpassword123', user!.password!)).toBe(true);
    expect(user!.url).toBe('https://homepage.example/');
    expect(user!.authCode).not.toBe(AUTH_CODE);
    const oldToken = cookie
      .split('; ')
      .map(part => part.split('=').slice(1).join('='))
      .join(':');
    expect(await validateAuthToken(oldToken, SECRET, testDb as any)).toBeNull();
  });

  it('rejects password change when confirmation does not match', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const formData = new URLSearchParams({
      mail: 'admin@example.com',
      currentPassword: 'admin123',
      password: 'newpassword123',
      passwordConfirm: 'different',
    });
    const req = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: formData.toString(),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(400);
  });

  it('rejects short password', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const formData = new URLSearchParams({
      mail: 'admin@example.com',
      currentPassword: 'admin123',
      password: '12345',
      passwordConfirm: '12345',
    });
    const req = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: formData.toString(),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(400);
  });

  it('requires the current password before changing credentials', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    for (const currentPassword of ['', 'wrong-password']) {
      const formData = new URLSearchParams({
        mail: 'admin@example.com',
        currentPassword,
        password: 'newpassword123',
        passwordConfirm: 'newpassword123',
      });
      const req = new Request('https://example.com/api/admin/profile', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
        body: formData,
      });
      const res = await POST({ request: req, locals: {} } as any);
      expect([400, 403]).toContain(res.status);
    }
    const user = await testDb.query.users.findFirst();
    expect(user!.authCode).toBe(AUTH_CODE);
    expect(await verifyPassword('admin123', user!.password!)).toBe(true);
  });

  it('updates url field', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const formData = new URLSearchParams({
      mail: 'admin@example.com',
      url: 'https://myblog.example.com',
    });
    const req = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: formData.toString(),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(302);

    const user = await testDb.query.users.findFirst();
    expect(user!.url).toBe('https://myblog.example.com/');
  });

  it('rejects invalid url', async () => {
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const formData = new URLSearchParams({
      mail: 'admin@example.com',
      url: 'javascript:alert(1)',
    });
    const req = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: formData.toString(),
    });
    const res = await POST({ request: req, locals: {} } as any);
    expect(res.status).toBe(400);
  });

  it('rejects case-insensitive duplicate screenName and invalidates site cache on public update', async () => {
    const { eq } = await import('drizzle-orm');
    await testDb.insert(schema.users).values({
      name: 'other', mail: 'other@example.com', screenName: 'TakenNick', group: 'subscriber', authCode: 'other-code',
    });
    const cookie = await makeAuthCookie(testDb, 1, AUTH_CODE, SECRET);
    const conflictReq = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: new URLSearchParams({ mail: 'admin@example.com', screenName: 'takennick' }).toString(),
    });
    expect((await POST({ request: conflictReq, locals: {} } as any)).status).toBe(409);

    const okReq = new Request('https://example.com/api/admin/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: 'https://example.com' },
      body: new URLSearchParams({ mail: 'admin@example.com', screenName: 'FreshNick' }).toString(),
    });
    expect((await POST({ request: okReq, locals: {} } as any)).status).toBe(302);
    const cacheVersion = await testDb.query.options.findFirst({ where: eq(schema.options.name, 'cacheVersion') });
    expect(Number(cacheVersion?.value)).toBeGreaterThanOrEqual(1);
  });
});
