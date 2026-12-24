/**
 * Render tests for the shared admin editor bootstrap (write-post, write-page,
 * and EditorScript.astro).
 *
 * Replaces the .astro source assertions previously in
 * tests/unit/admin-editor-script.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { schema } from '@/db';
import { createTestDb, disposeTestDb, makeAuthCookie, seedAdmin, type TestDatabase } from '../helpers';
import EditorScript from '@/components/admin/EditorScript.astro';
import { renderComponent } from './helpers';

let testDb: TestDatabase;

vi.mock('@/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/db')>();
  return { ...actual, getDb: () => testDb, getPrimaryDb: () => testDb };
});

import WritePostPage from '@/pages/admin/write-post.astro';
import WritePagePage from '@/pages/admin/write-page.astro';

const SECRET = 'editor-test-secret';
const AUTH_CODE = 'editor-test-auth';

async function renderPage(component: any, request: Request) {
  const container = await AstroContainer.create();
  return container.renderToResponse(component, { request, locals: {} });
}

beforeEach(async () => {
  testDb = await createTestDb();
  await testDb.insert(schema.options).values([
    { name: 'siteUrl', user: 0, value: 'https://example.com' },
    { name: 'lang', user: 0, value: 'en' },
    { name: 'installed', user: 0, value: '1' },
  ]);
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

describe('admin editor bootstrap rendering', () => {
  it.each([
    ['write-post', WritePostPage, '/admin/write-post'],
    ['write-page', WritePagePage, '/admin/write-page'],
  ])('%s renders shared EditorScript, preview button, draft/publish labels, and upload CSRF', async (_name, component, path) => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);
    const res = await renderPage(
      component,
      new Request(`https://example.com${path}`, { headers: { cookie } }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(html).toContain('<script type="application/json" id="editor-client-messages">');
    for (const vendor of ['hyperdown.js', 'pagedown.js', 'paste.js', 'purify.js', 'typecho-tags.js']) {
      expect(html).toContain(`/vendor/${vendor}`);
    }
    expect(html).toContain('formaction="/admin/content-preview"');
    expect(html).toContain('formmethod="post"');
    expect(html).toContain('formtarget="_blank"');
    expect(html).toMatch(/id="upload-panel"[^>]*data-csrf="[^"]+"/);
    expect(html).toContain('Save draft');
    expect(html).toMatch(/id="btn-submit"[^>]*>\s*Publish (?:post|page)\s*</);
  });

  it('emits EditorScript with JSON message bundle, CSRF upload/delete headers, and reference-style links', async () => {
    const html = await renderComponent(EditorScript, {
      props: { messagesJson: '{"bold":"Bold","attachments":"Files"}' },
    });

    expect(html).toContain('<script type="application/json" id="editor-client-messages">{"bold":"Bold","attachments":"Files"}</script>');
    expect(html).toContain("JSON.parse(document.getElementById('editor-client-messages')");
    expect(html).not.toContain('editorMessagesJson');
    expect(html).not.toContain("$('#btn-preview').click");
    expect(html).not.toContain("$('#btn-cancel-preview').click");
    expect(html).toContain("url: '/api/admin/upload'");
    expect(html).toContain("url: '/api/admin/upload?cid=' + attachCid");
    expect(html.match(/'X-CSRF-Token': csrf/g)).toHaveLength(2);
    expect(html).toContain("'  [' + label + ']: ' + target");
    expect(html).not.toMatch(/const\s+\w+\s*=\s*\{[A-Za-z_$][\w$]*\};/);
  });
});
