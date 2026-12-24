import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@/db';
import { generateSecurityToken } from '@/lib/auth';
import { createTestDb, disposeTestDb, makeAuthCookie, type TestDatabase } from '../helpers';

let testDb: TestDatabase;
let actorUid: number;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: () => testDb, getPrimaryDb: () => testDb, schema: actual.schema };
});

import { POST } from '@/pages/api/admin/user';

const SITE = 'https://example.com';
const SECRET = 'admin-user-secret';
const AUTH_CODE = 'admin-user-auth-code';

beforeEach(async () => {
  testDb = await createTestDb();
  await testDb.insert(schema.options).values([
    { name: 'siteUrl', user: 0, value: SITE },
    { name: 'secret', user: 0, value: SECRET },
  ]);
  const [actor] = await testDb.insert(schema.users).values({
    name: 'actor', mail: 'actor@example.com', group: 'administrator', authCode: AUTH_CODE,
  }).returning();
  actorUid = actor.uid;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await disposeTestDb(testDb);
});

async function signedRequest(
  fields: Record<string, string>,
  opts: { uid?: number; authCode?: string; csrf?: string | null; cookie?: string | null; origin?: string } = {},
) {
  const uid = opts.uid ?? actorUid;
  const authCode = opts.authCode ?? AUTH_CODE;
  const cookie = opts.cookie === null ? undefined : (opts.cookie ?? await makeAuthCookie(testDb, uid, authCode, SECRET));
  const csrf = opts.csrf === null ? undefined : (opts.csrf ?? await generateSecurityToken(SECRET, authCode, uid));
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    origin: opts.origin ?? SITE,
  };
  if (cookie) headers.cookie = cookie;
  if (csrf) headers['x-csrf-token'] = csrf;
  return new Request(`${SITE}/api/admin/user`, {
    method: 'POST',
    headers,
    body: new URLSearchParams(fields),
  });
}

async function request(uid: number, group: string) {
  return signedRequest({ do: 'update', uid: String(uid), mail: `${uid}@example.com`, group });
}

describe('admin user auth guards', () => {
  it('returns 401 without an auth cookie', async () => {
    const req = await signedRequest({ do: 'create', name: 'bob', mail: 'bob@example.com' }, { cookie: null, csrf: null });
    expect((await POST({ request: req, locals: {} } as any)).status).toBe(401);
  });

  it('returns 403 for non-administrator roles', async () => {
    const [editor] = await testDb.insert(schema.users).values({
      name: 'editor', mail: 'editor@example.com', group: 'editor', authCode: 'editor-code',
    }).returning();
    const req = await signedRequest(
      { do: 'create', name: 'bob', mail: 'bob@example.com' },
      { uid: editor.uid, authCode: 'editor-code' },
    );
    expect((await POST({ request: req, locals: {} } as any)).status).toBe(403);
  });

  it('returns 403 when CSRF token is missing or invalid', async () => {
    const missing = await signedRequest({ do: 'create', name: 'bob', mail: 'bob@example.com' }, { csrf: null });
    expect((await POST({ request: missing, locals: {} } as any)).status).toBe(403);
    const bad = await signedRequest({ do: 'create', name: 'bob', mail: 'bob@example.com' }, { csrf: 'bad-token' });
    expect((await POST({ request: bad, locals: {} } as any)).status).toBe(403);
  });
});

describe('administrator demotion', () => {
  it('rejects demoting the last administrator', async () => {
    const response = await POST({ request: await request(actorUid, 'subscriber'), locals: {} } as any);
    expect(response.status).toBe(400);
    expect((await testDb.query.users.findFirst())?.group).toBe('administrator');
  });

  it('checks administrator count at the update boundary after a concurrent demotion', async () => {
    const [target] = await testDb.insert(schema.users).values({
      name: 'target', mail: 'target@example.com', group: 'administrator',
    }).returning();
    const batch = testDb.batch.bind(testDb);
    vi.spyOn(testDb, 'batch').mockImplementationOnce(async (statements: any) => {
      const snapshot = await batch(statements);
      await testDb.update(schema.users).set({ group: 'editor' }).where(eq(schema.users.uid, actorUid));
      return snapshot as any;
    });
    const response = await POST({ request: await request(target.uid, 'subscriber'), locals: {} } as any);
    expect(response.status).toBe(400);
    expect((await testDb.query.users.findFirst({ where: eq(schema.users.uid, target.uid) }))?.group)
      .toBe('administrator');
  });

  it('returns 404 when a non-administrator target is deleted concurrently before update', async () => {
    const [target] = await testDb.insert(schema.users).values({
      name: 'gone', mail: 'gone@example.com', group: 'contributor',
    }).returning();
    const batch = testDb.batch.bind(testDb);
    vi.spyOn(testDb, 'batch').mockImplementationOnce(async (statements: any) => {
      const snapshot = await batch(statements);
      await testDb.delete(schema.users).where(eq(schema.users.uid, target.uid));
      return snapshot as any;
    });
    const response = await POST({ request: await request(target.uid, 'subscriber'), locals: {} } as any);
    expect(response.status).toBe(404);
  });

  it('rejects case-insensitive duplicate screenName on create', async () => {
    await testDb.insert(schema.users).values({
      name: 'existing', mail: 'existing@example.com', screenName: 'DisplayName', group: 'subscriber',
    });
    const req = await signedRequest({
      do: 'create',
      name: 'newuser',
      mail: 'newuser@example.com',
      screenName: 'displayname',
      password: 'strong-password-123',
      confirm: 'strong-password-123',
    });
    expect((await POST({ request: req, locals: {} } as any)).status).toBe(409);
  });

  it('rejects demoting the primary master administrator even when another administrator exists', async () => {
    await testDb.insert(schema.users).values({ name: 'other', mail: 'other@example.com', group: 'administrator' });
    const response = await POST({ request: await request(actorUid, 'subscriber'), locals: {} } as any);
    expect(response.status).toBe(400);
    expect((await testDb.query.users.findFirst({ where: eq(schema.users.uid, actorUid) }))?.group)
      .toBe('administrator');
  });

  it('allows demoting a non-master administrator when another administrator remains', async () => {
    const [other] = await testDb.insert(schema.users)
      .values({ name: 'other', mail: 'other@example.com', group: 'administrator' })
      .returning();
    const response = await POST({ request: await request(other.uid, 'subscriber'), locals: {} } as any);
    expect(response.status).toBe(302);
    expect((await testDb.query.users.findFirst({ where: eq(schema.users.uid, other.uid) }))?.group)
      .toBe('subscriber');
  });
});
