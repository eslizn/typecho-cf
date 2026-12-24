/**
 * Render tests for admin pages covering accessibility, selection affordances,
 * dismissible notices, flash errors, and removed mail settings.
 *
 * Replaces the .astro source greps from admin-accessibility.test.ts,
 * admin-list-selection.test.ts, admin-notice-dismissible.test.ts,
 * login-flash-page.test.ts, and mail-removal.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { schema } from '@/db';
import { LOGIN_ERROR_FLASH_COOKIE, createFlashCookieHeader } from '@/lib/flash';
import { createTestDb, disposeTestDb, makeAuthCookie, seedAdmin, type TestDatabase } from '../helpers';

let testDb: TestDatabase;

vi.mock('@/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/db')>();
  return { ...actual, getDb: () => testDb, getPrimaryDb: () => testDb };
});

import LoginPage from '@/pages/admin/login.astro';
import ResetPasswordPage from '@/pages/admin/reset-password.astro';
import OptionsGeneralPage from '@/pages/admin/options-general.astro';
import OptionsDiscussionPage from '@/pages/admin/options-discussion.astro';
import PluginsPage from '@/pages/admin/plugins.astro';
import ThemesPage from '@/pages/admin/themes.astro';
import ManagePostsPage from '@/pages/admin/manage-posts.astro';
import ManageCommentsPage from '@/pages/admin/manage-comments.astro';
import ManageMediasPage from '@/pages/admin/manage-medias.astro';
import ManagePagesPage from '@/pages/admin/manage-pages.astro';
import ManageUsersPage from '@/pages/admin/manage-users.astro';
import ManageCategoriesPage from '@/pages/admin/manage-categories.astro';
import ManageTagsPage from '@/pages/admin/manage-tags.astro';

const SECRET = 'admin-pages-secret';
const AUTH_CODE = 'admin-pages-auth';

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

describe('admin pages rendering', () => {
  it('permits browser zoom on login and reset-password and hides removed forgot-password link', async () => {
    await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    for (const [page, path] of [
      [LoginPage, '/admin/login'],
      [ResetPasswordPage, '/admin/reset-password'],
    ] as const) {
      const res = await renderPage(page, new Request(`https://example.com${path}`));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain('maximum-scale');
      expect(html).not.toContain('user-scalable=no');
      if (path === '/admin/login') {
        expect(html).not.toContain('/admin/forgot-password');
      }
    }
  });

  it('renders login flash errors as dismissible notices and clears the cookie', async () => {
    await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const req = new Request('https://example.com/admin/login');
    const flashHeader = createFlashCookieHeader(LOGIN_ERROR_FLASH_COOKIE, 'Invalid login', {
      path: '/admin/login',
      request: req,
    });
    const cookiePair = flashHeader.split(';', 1)[0];

    const res = await renderPage(
      LoginPage,
      new Request('https://example.com/admin/login?error=ignored-query', {
        headers: { cookie: cookiePair },
      }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Invalid login');
    expect(html).not.toContain('ignored-query');
    expect(html).toContain('message error typecho-dismissible');
    expect(html).toContain('class="typecho-notice-close"');
    expect(html).toContain("target.closest('.typecho-dismissible')");
    expect(html).toContain("document.querySelector('.admin-notice--success.typecho-dismissible')");
    expect(res.headers.get('set-cookie')).toContain(`${LOGIN_ERROR_FLASH_COOKIE}=`);
  });

  it('does not render removed mail settings on general or discussion options pages', async () => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);

    const generalHtml = await (await renderPage(
      OptionsGeneralPage,
      new Request('https://example.com/admin/options-general', { headers: { cookie } }),
    )).text();
    const discussionHtml = await (await renderPage(
      OptionsDiscussionPage,
      new Request('https://example.com/admin/options-discussion', { headers: { cookie } }),
    )).text();

    expect(generalHtml).not.toMatch(/mailEnabled|mailFrom|mailFromName/);
    expect(discussionHtml).not.toMatch(/commentEmailEnabled|commentEmailReplyEnabled/);
  });

  it('renders accessible batch dropdown menus and select columns across all 7 manage pages', async () => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);

    const pages: Array<[string, any]> = [
      ['/admin/manage-posts', ManagePostsPage],
      ['/admin/manage-comments', ManageCommentsPage],
      ['/admin/manage-medias', ManageMediasPage],
      ['/admin/manage-pages', ManagePagesPage],
      ['/admin/manage-users', ManageUsersPage],
      ['/admin/manage-categories', ManageCategoriesPage],
      ['/admin/manage-tags', ManageTagsPage],
    ];

    for (const [path, component] of pages) {
      const res = await renderPage(
        component,
        new Request(`https://example.com${path}`, { headers: { cookie } }),
      );
      expect(res.status, path).toBe(200);
      const html = await res.text();
      expect(html, `${path} aria-haspopup`).toContain('aria-haspopup="menu"');
      expect(html, `${path} aria-controls`).toContain('aria-controls=');
      expect(html, `${path} role=menu`).toContain('role="menu"');
      expect(html, `${path} typecho-select-cell`).toContain('typecho-select-cell');
      if (path === '/admin/manage-users') {
        expect(html).toContain('disabled');
        expect(html).toContain('type="checkbox"');
      }
    }
  });

  it('renders dismissible error notices on plugins and themes pages after invalid POSTs', async () => {
    const admin = await seedAdmin(testDb, { secret: SECRET, authCode: AUTH_CODE });
    const cookie = await makeAuthCookie(testDb, admin.uid, AUTH_CODE, SECRET);
    const { generateSecurityToken } = await import('@/lib/auth');
    const csrf = await generateSecurityToken(SECRET, AUTH_CODE, admin.uid);

    const themesForm = new FormData();
    themesForm.set('_', csrf);
    themesForm.set('action', 'activate');
    themesForm.set('theme', 'nonexistent-theme');
    const themesRes = await renderPage(
      ThemesPage,
      new Request('https://example.com/admin/themes', {
        method: 'POST',
        headers: { cookie, origin: 'https://example.com' },
        body: themesForm,
      }),
    );
    const themesHtml = await themesRes.text();
    expect(themesHtml).toContain('notice typecho-dismissible');
    expect(themesHtml).toContain('class="typecho-notice-close"');

    const pluginsForm = new FormData();
    pluginsForm.set('_', csrf);
    pluginsForm.set('action', 'activate');
    pluginsForm.set('plugin', 'nonexistent-plugin');
    const pluginsRes = await renderPage(
      PluginsPage,
      new Request('https://example.com/admin/plugins', {
        method: 'POST',
        headers: { cookie, origin: 'https://example.com' },
        body: pluginsForm,
      }),
    );
    const pluginsHtml = await pluginsRes.text();
    expect(pluginsHtml).toContain('notice typecho-dismissible');
    expect(pluginsHtml).toContain('class="typecho-notice-close"');
  });
});
