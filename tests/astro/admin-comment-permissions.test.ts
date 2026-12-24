import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import type { Client, InStatement, InValue } from '@libsql/client';
import * as schema from '@/db/schema';
import * as workerRuntime from 'cloudflare:workers';
import EditComment from '@/pages/admin/comment.astro';
import ManageComments from '@/pages/admin/manage-comments.astro';
import ManagePages from '@/pages/admin/manage-pages.astro';
import { createTestDb, disposeTestDb, makeAuthCookie, seedAdmin, type TestDatabase } from '../helpers';

const runtime = workerRuntime as unknown as { caches: typeof globalThis.caches; _resetCaches: () => void };
(globalThis as any).caches = runtime.caches;

let testDb: TestDatabase;
let editorCookie: string;
let contributorCookie: string;
let adminPostCid: number;
let adminCommentCoid: number;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: () => actual.getDb(createReadBinding(testDb.$client)) };
});

function createReadBinding(client: Client): D1Database {
  return {
    prepare(sql: string) {
      const bind = (...args: InValue[]) => {
        const statement = { sql, args };
        return {
          statement,
          bind,
          async raw() {
            const { columns, rows } = await client.execute(statement);
            return rows.map(row => columns.map((_, index) => row[index]));
          },
        };
      };
      return bind();
    },
    async batch(prepared: { statement: InStatement }[]) {
      const results = await client.batch(prepared.map(({ statement }) => statement), 'read');
      return results.map(({ columns, rows }) => ({
        results: rows.map(row => Object.fromEntries(columns.map((column, index) => [column, row[index]]))),
      }));
    },
  } as unknown as D1Database;
}

beforeEach(async () => {
  runtime._resetCaches();
  testDb = await createTestDb();
  const secret = 'comment-perm-secret';
  const admin = await seedAdmin(testDb, { secret, authCode: 'admin-auth', group: 'administrator' });
  const [editor] = await testDb.insert(schema.users).values({
    name: 'editor',
    mail: 'editor@example.com',
    password: 'unused',
    group: 'editor',
    authCode: 'editor-auth',
  }).returning();
  const [contributor] = await testDb.insert(schema.users).values({
    name: 'contrib',
    mail: 'contrib@example.com',
    password: 'unused',
    group: 'contributor',
    authCode: 'contrib-auth',
  }).returning();
  editorCookie = await makeAuthCookie(testDb, editor.uid, 'editor-auth', secret);
  contributorCookie = await makeAuthCookie(testDb, contributor.uid, 'contrib-auth', secret);
  await testDb.insert(schema.options).values([
    { name: 'siteUrl', user: 0, value: 'https://example.com' },
    { name: 'lang', user: 0, value: 'en' },
  ]);
  const [post] = await testDb.insert(schema.contents).values({
    title: 'Secret Draft Title',
    slug: 'secret-draft-title',
    type: 'post_draft',
    status: 'draft',
    authorId: admin.uid,
    created: 1_700_000_000,
  }).returning();
  adminPostCid = post!.cid;
  const [comment] = await testDb.insert(schema.comments).values({
    cid: post!.cid,
    author: 'Reader',
    text: 'Comment text',
    status: 'approved',
    created: 1_700_000_010,
  }).returning();
  adminCommentCoid = comment!.coid;
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

it('allows an editor to open the edit page for another author comment and denies contributors', async () => {
  const container = await AstroContainer.create();
  const editorRes = await container.renderToResponse(EditComment, {
    request: new Request(`https://example.com/admin/comment?coid=${adminCommentCoid}`, {
      headers: { cookie: editorCookie },
    }),
  });
  expect(editorRes.status).toBe(200);
  expect(await editorRes.text()).toContain('Comment text');

  const contribRes = await container.renderToResponse(EditComment, {
    request: new Request(`https://example.com/admin/comment?coid=${adminCommentCoid}`, {
      headers: { cookie: contributorCookie },
    }),
  });
  expect(contribRes.status).toBe(403);
});

it('does not disclose another author post title to contributors filtering manage-comments by cid', async () => {
  const container = await AstroContainer.create();
  const res = await container.renderToResponse(ManageComments, {
    request: new Request(`https://example.com/admin/manage-comments?cid=${adminPostCid}`, {
      headers: { cookie: contributorCookie },
    }),
  });
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).not.toContain('Secret Draft Title');
});

it('renders manage-pages cleanly with more than 100 standalone pages', async () => {
  const pages = Array.from({ length: 110 }, (_, idx) => ({
    title: `Page ${idx + 1}`,
    slug: `page-${idx + 1}`,
    type: 'page',
    status: 'publish',
    authorId: 1,
    created: 1_700_000_000 + idx,
  }));
  await testDb.insert(schema.contents).values(pages);

  const container = await AstroContainer.create();
  const res = await container.renderToResponse(ManagePages, {
    request: new Request('https://example.com/admin/manage-pages', {
      headers: { cookie: editorCookie },
    }),
  });
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('Page 110');
});
