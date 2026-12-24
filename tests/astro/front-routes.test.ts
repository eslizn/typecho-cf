/**
 * Render tests for frontend dynamic routes: 404 themed responses and search
 * percent-encoded keyword handling.
 *
 * Replaces tests/unit/not-found-pages.test.ts and
 * tests/unit/search-route-params.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { schema } from '@/db';
import { createTestDb, disposeTestDb, type TestDatabase } from '../helpers';

let testDb: TestDatabase;

vi.mock('@/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/db')>();
  return { ...actual, getDb: () => testDb, getPrimaryDb: () => testDb };
});

vi.mock('virtual:theme-templates', async () => {
  const { default: Index } = await import('@/themes/typecho-theme-minimal/components/Index.astro');
  const { default: Post } = await import('@/themes/typecho-theme-minimal/components/Post.astro');
  const { default: Page } = await import('@/themes/typecho-theme-minimal/components/Page.astro');
  const { default: Archive } = await import('@/themes/typecho-theme-minimal/components/Archive.astro');
  const { default: NotFound } = await import('@/themes/typecho-theme-minimal/components/NotFound.astro');
  return {
    themeTemplates: {
      'typecho-theme-minimal': { Index, Post, Page, Archive, NotFound },
    },
  };
});

import ContentRoute from '@/pages/contents/[cid].astro';
import CategoryRoute from '@/pages/category/[slug].astro';
import TagRoute from '@/pages/tag/[slug].astro';
import AuthorRoute from '@/pages/author/[uid].astro';
import SearchRoute from '@/pages/search/[...keywords].astro';

async function renderRoute(component: any, url: string, params: Record<string, string>) {
  const container = await AstroContainer.create();
  return container.renderToResponse(component, {
    request: new Request(url),
    locals: {},
    params,
  });
}

beforeEach(async () => {
  testDb = await createTestDb();
  await testDb.insert(schema.options).values([
    { name: 'siteUrl', user: 0, value: 'https://example.com' },
    { name: 'title', user: 0, value: 'Demo Blog' },
    { name: 'lang', user: 0, value: 'en' },
    { name: 'theme', user: 0, value: 'typecho-theme-minimal' },
    { name: 'installed', user: 0, value: '1' },
  ]);
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

describe('frontend dynamic routes rendering', () => {
  it.each([
    ['contents/[cid]', ContentRoute, 'https://example.com/contents/99999', { cid: '99999' }],
    ['category/[slug]', CategoryRoute, 'https://example.com/category/missing', { slug: 'missing' }],
    ['tag/[slug]', TagRoute, 'https://example.com/tag/missing', { slug: 'missing' }],
    ['author/[uid]', AuthorRoute, 'https://example.com/author/99999', { uid: '99999' }],
  ])('%s renders themed 404 HTML instead of plain text', async (_label, component, url, params) => {
    const res = await renderRoute(component, url, params);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('error-page');
    expect(html).toContain('Demo Blog');
    expect(html).toContain('<html');
  });

  it('renders search keywords containing a literal percent sign without throwing URIError', async () => {
    await testDb.insert(schema.contents).values({
      title: '50% Discount',
      slug: 'discount-50',
      text: 'Save 50% today',
      type: 'post',
      status: 'publish',
      created: 1_700_000_000,
    });

    const res = await renderRoute(
      SearchRoute,
      'https://example.com/search/50%25/',
      { keywords: '50%' },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('50% Discount');
  });
});
