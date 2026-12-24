/**
 * Integration test for /api/users/register (G1-5).
 *
 * - allowRegister=0 → 403
 * - cross-origin POST → 403
 * - same-origin success → 302 to /admin/login WITHOUT auth cookies
 *   (no auto-login closes the session-fixation surface)
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createTestDb, type TestDatabase } from '../helpers';
import { schema } from '@/db';
import { eq } from 'drizzle-orm';

let testDb: TestDatabase;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: (_d1: any) => testDb, schema: actual.schema };
});

import { POST } from '@/pages/api/users/register';
import { addHook, registerPlugin, removePluginHooks } from '@/lib/plugin';

const SITE_URL = 'https://example.com';

async function seedRegistrationOpen() {
  await testDb.insert(schema.options).values({ name: 'siteUrl', user: 0, value: SITE_URL });
  await testDb.insert(schema.options).values({ name: 'allowRegister', user: 0, value: '1' });
  await testDb.insert(schema.options).values({ name: 'secret', user: 0, value: 's' });
}

function buildRequest(opts: { origin?: string; body: Record<string, string> }) {
  const body = new URLSearchParams(opts.body).toString();
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
  };
  if (opts.origin !== undefined) headers['origin'] = opts.origin;
  return new Request(`${SITE_URL}/api/users/register`, {
    method: 'POST',
    headers,
    body,
  });
}

describe('users/register endpoint (G1-5)', () => {
  beforeEach(async () => {
    testDb = await createTestDb();
  });

  it('rejects when registration is closed', async () => {
    await testDb.insert(schema.options).values({ name: 'siteUrl', user: 0, value: SITE_URL });
    await testDb.insert(schema.options).values({ name: 'allowRegister', user: 0, value: '0' });
    const response = await POST({
      request: buildRequest({ origin: SITE_URL, body: { name: 'bob', mail: 'b@b.com', password: 'strong-secret-123' } }),
      locals: {},
    } as any);
    expect(response.status).toBe(403);
  });

  it('rejects cross-origin POSTs', async () => {
    await seedRegistrationOpen();
    const response = await POST({
      request: buildRequest({ origin: 'https://evil.com', body: { name: 'bob', mail: 'b@b.com', password: 'strong-secret-123' } }),
      locals: {},
    } as any);
    expect(response.status).toBe(403);
  });

  it('redirects to /admin/login without auto-login on success', async () => {
    await seedRegistrationOpen();
    const response = await POST({
      request: buildRequest({ origin: SITE_URL, body: { name: 'bob', mail: 'b@b.com', password: 'strong-secret-123' } }),
      locals: {},
    } as any);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/admin/login');
    const setCookie = response.headers.get('Set-Cookie') || '';
    expect(setCookie).not.toContain('__typecho_uid=');
    expect(setCookie).toContain('__typecho_register_notice=');

    const created = await testDb.query.users.findFirst({ where: eq(schema.users.name, 'bob') });
    expect(created).toBeTruthy();
    expect(created!.group).toBe('subscriber');
  });

  it('rejects duplicate username', async () => {
    await seedRegistrationOpen();
    await POST({
      request: buildRequest({ origin: SITE_URL, body: { name: 'bob', mail: 'b1@b.com', password: 'strong-secret-123' } }),
      locals: {},
    } as any);
    const dup = await POST({
      request: buildRequest({ origin: SITE_URL, body: { name: 'bob', mail: 'b2@b.com', password: 'strong-secret-123' } }),
      locals: {},
    } as any);
    expect(dup.status).toBe(409);
  });

  it('rejects malformed email', async () => {
    await seedRegistrationOpen();
    const response = await POST({
      request: buildRequest({ origin: SITE_URL, body: { name: 'cara', mail: 'not-an-email', password: 'strong-secret-123' } }),
      locals: {},
    } as any);
    expect(response.status).toBe(400);
  });

  it('runs register before/after hooks without exposing the password', async () => {
    const pluginId = 'register-hooks-test';
    registerPlugin(pluginId, { id: pluginId, name: pluginId });
    const events: string[] = [];
    let beforeData: Record<string, unknown> | undefined;
    let beforeFormData: FormData | undefined;
    let beforeI18n: unknown;
    let afterUser: Record<string, unknown> | undefined;
    addHook('user:register:before', pluginId, (data: Record<string, unknown>, extra: any) => {
      beforeData = data;
      beforeFormData = extra.formData;
      beforeI18n = extra.i18n;
      events.push(`before:${extra.passwordLength}`);
      return { ...data, screenName: 'Bob Display' };
    });
    addHook('user:register:after', pluginId, (payload: any) => {
      afterUser = payload.user;
      events.push('after');
    });

    try {
      await seedRegistrationOpen();
      await testDb.insert(schema.options).values({
        name: 'activatedPlugins', user: 0, value: JSON.stringify([pluginId]),
      });
      const response = await POST({
        request: buildRequest({ origin: SITE_URL, body: { name: 'bob', mail: 'b@b.com', password: 'strong-secret-123' } }),
        locals: {},
      } as any);

      expect(response.status).toBe(302);
      expect(beforeData).toEqual({ name: 'bob', mail: 'b@b.com', screenName: 'bob' });
      expect(beforeData).not.toHaveProperty('password');
      expect(beforeFormData?.get('name')).toBe('bob');
      expect(beforeFormData?.get('password')).toBeNull();
      expect(beforeI18n).toBeTruthy();
      expect(afterUser).toMatchObject({ name: 'bob', mail: 'b@b.com', screenName: 'Bob Display' });
      expect(afterUser).not.toHaveProperty('password');
      expect(afterUser).not.toHaveProperty('authCode');
      expect(events).toEqual(['before:17', 'after']);
    } finally {
      removePluginHooks(pluginId);
    }
  });

  it('rejects case-insensitive duplicate screenName with 409', async () => {
    await seedRegistrationOpen();
    await testDb.insert(schema.users).values({
      name: 'alice', mail: 'alice@example.com', password: 'hash', screenName: 'AliceDisplay', group: 'subscriber', authCode: 'a',
    });
    const pluginId = 'register-screenname-test';
    registerPlugin(pluginId, { id: pluginId, name: pluginId });
    addHook('user:register:before', pluginId, (data: Record<string, unknown>) => ({
      ...data,
      screenName: 'alicedisplay',
    }));
    try {
      await testDb.insert(schema.options).values({
        name: 'activatedPlugins', user: 0, value: JSON.stringify([pluginId]),
      });
      const res = await POST({
        request: buildRequest({ origin: SITE_URL, body: { name: 'bob', mail: 'bob@example.com', password: 'strong-secret-123' } }),
        locals: {},
      } as any);
      expect(res.status).toBe(409);
    } finally {
      removePluginHooks(pluginId);
    }
  });

  it('rate limits repeated registration attempts from the same IP with 429', async () => {
    await seedRegistrationOpen();
    for (let i = 0; i < 10; i += 1) {
      const req = new Request(`${SITE_URL}/api/users/register`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: SITE_URL,
          'cf-connecting-ip': '203.0.113.55',
        },
        body: new URLSearchParams({ name: 'x', mail: 'bad', password: 'short' }).toString(),
      });
      const res = await POST({ request: req, locals: {} } as any);
      expect(res.status).toBe(400);
    }

    const blockedReq = new Request(`${SITE_URL}/api/users/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: SITE_URL,
        'cf-connecting-ip': '203.0.113.55',
      },
      body: new URLSearchParams({ name: 'alice', mail: 'alice@example.com', password: 'strong-secret-123' }).toString(),
    });
    const blockedRes = await POST({ request: blockedReq, locals: {} } as any);
    expect(blockedRes.status).toBe(429);
    expect(Number(blockedRes.headers.get('Retry-After'))).toBeGreaterThan(0);
  });
});
