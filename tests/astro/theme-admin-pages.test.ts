/**
 * Render tests for theme admin pages: themes.astro, theme-config.astro, and
 * theme-preview.astro.
 *
 * Replaces the .astro source greps from tests/unit/theme-config-page.test.ts
 * and tests/unit/theme-preview-page.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { eq } from 'drizzle-orm';
import { schema } from '@/db';
import { registerTheme } from '@/lib/theme';
import minimalManifest from '@/themes/typecho-theme-minimal/theme.json';
import paperlineManifest from '@/themes/typecho-theme-paperline/theme.json';
import { createTestDb, disposeTestDb, makeAuthCookie, seedAdmin, type TestDatabase } from '../helpers';

let testDb: TestDatabase;

vi.mock('@/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/db')>();
  return { ...actual, getDb: () => testDb, getPrimaryDb: () => testDb };
});

vi.mock('virtual:theme-templates', async () => {
  const { default: MinimalIndex } = await import('@/themes/typecho-theme-minimal/components/Index.astro');
  const { default: MinimalPost } = await import('@/themes/typecho-theme-minimal/components/Post.astro');
  const { default: MinimalPage } = await import('@/themes/typecho-theme-minimal/components/Page.astro');
  const { default: MinimalArchive } = await import('@/themes/typecho-theme-minimal/components/Archive.astro');
  const { default: MinimalNotFound } = await import('@/themes/typecho-theme-minimal/components/NotFound.astro');
  const { default: PaperlineIndex } = await import('@/themes/typecho-theme-paperline/components/Index.astro');
  const { default: PaperlinePost } = await import('@/themes/typecho-theme-paperline/components/Post.astro');
  const { default: PaperlinePage } = await import('@/themes/typecho-theme-paperline/components/Page.astro');
  const { default: PaperlineArchive } = await import('@/themes/typecho-theme-paperline/components/Archive.astro');
  const { default: PaperlineNotFound } = await import('@/themes/typecho-theme-paperline/components/NotFound.astro');
  return {
    themeTemplates: {
      'typecho-theme-minimal': {
        Index: MinimalIndex, Post: MinimalPost, Page: MinimalPage, Archive: MinimalArchive, NotFound: MinimalNotFound,
      },
      'typecho-theme-paperline': {
        Index: PaperlineIndex, Post: PaperlinePost, Page: PaperlinePage, Archive: PaperlineArchive, NotFound: PaperlineNotFound,
      },
    },
  };
});

import ThemesPage from '@/pages/admin/themes.astro';
import ThemeConfigPage from '@/pages/admin/theme-config.astro';
import ThemePreviewPage from '@/pages/admin/theme-preview.astro';

const SECRET = 'theme-admin-secret';
const AUTH_CODE = 'theme-admin-auth';

async function renderPage(component: any, request: Request) {
  const container = await AstroContainer.create();
  return container.renderToResponse(component, { request, locals: {} });
}

beforeEach(async () => {
  registerTheme(
    'typecho-theme-minimal',
    minimalManifest as any,
    '/themes/typecho-theme-minimal/style.css',
  );
  registerTheme(
    'typecho-theme-paperline',
    paperlineManifest as any,
    '/themes/typecho-theme-paperline/style.css',
  );
  testDb = await createTestDb();
  await testDb.insert(schema.options).values([
    { name: 'siteUrl', user: 0, value: 'https://example.com' },
    { name: 'lang', user: 0, value: 'en' },
    { name: 'theme', user: 0, value: 'typecho-theme-minimal' },
    { name: 'installed', user: 0, value: '1' },
  ]);
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

describe('theme admin pages rendering', () => {
  it('links to theme settings only for themes with config and exposes preview links', async () => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);
    const res = await renderPage(
      ThemesPage,
      new Request('https://example.com/admin/themes', { headers: { cookie } }),
    );

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="/admin/theme-config?id=typecho-theme-minimal"');
    expect(html).not.toContain('href="/admin/theme-config?id=typecho-theme-paperline"');
    expect(html).toContain('href="https://example.com/admin/theme-preview?theme=typecho-theme-minimal"');
    expect(html).toContain('href="https://example.com/admin/theme-preview?theme=typecho-theme-paperline"');
  });

  it('renders theme-config targeting /api/admin/theme-config and redirects when theme has no config', async () => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);

    const okRes = await renderPage(
      ThemeConfigPage,
      new Request('https://example.com/admin/theme-config?id=typecho-theme-minimal', { headers: { cookie } }),
    );
    expect(okRes.status).toBe(200);
    const okHtml = await okRes.text();
    expect(okHtml).toContain('action="/api/admin/theme-config"');
    expect(okHtml).toContain('name="theme" value="typecho-theme-minimal"');
    expect(okHtml).toContain('href="/admin/themes"');
    expect(okHtml).toContain('logoUrl');

    const redirectRes = await renderPage(
      ThemeConfigPage,
      new Request('https://example.com/admin/theme-config?id=typecho-theme-paperline', { headers: { cookie } }),
    );
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe('/admin/themes');
  });

  it('renders live theme preview with request-local theme options without mutating DB', async () => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);

    const res = await renderPage(
      ThemePreviewPage,
      new Request('https://example.com/admin/theme-preview?theme=typecho-theme-paperline', { headers: { cookie } }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('/themes/typecho-theme-paperline/');
    expect(html).toContain('data-preview-theme="typecho-theme-paperline"');

    const themeOption = await testDb.query.options.findFirst({
      where: eq(schema.options.name, 'theme'),
    });
    expect(themeOption?.value).toBe('typecho-theme-minimal');
  });

  it('requires an authenticated administrator for live theme preview', async () => {
    // Seed user and secret before the first render so the options snapshot
    // cached by the unauthenticated request already contains `secret`.
    const editor = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE, group: 'editor' });
    const editorCookie = await makeAuthCookie(testDb, editor.uid, AUTH_CODE, SECRET);

    const unauthRes = await renderPage(
      ThemePreviewPage,
      new Request('https://example.com/admin/theme-preview?theme=typecho-theme-paperline'),
    );
    expect(unauthRes.status).toBe(302);

    const forbiddenRes = await renderPage(
      ThemePreviewPage,
      new Request('https://example.com/admin/theme-preview?theme=typecho-theme-paperline', {
        headers: { cookie: editorCookie },
      }),
    );
    expect(forbiddenRes.status).toBe(403);
  });
});
