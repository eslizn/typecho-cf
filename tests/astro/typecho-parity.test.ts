/**
 * Astro Container render tests for Typecho upstream parity fixes (Batches 1, 3, 4, 5).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import * as schema from '@/db/schema';
import { resetCacheVersionMemo } from '@/lib/cache';
import { resetOptionsSnapshot } from '@/lib/options';
import { paginate } from '@/lib/pagination';
import * as workerRuntime from 'cloudflare:workers';
import { createTestDb, disposeTestDb, type TestDatabase } from '../helpers';
import { renderComponent, testI18n } from './helpers';

let testDb: TestDatabase;
const runtime = workerRuntime as unknown as { caches: typeof globalThis.caches; _resetCaches: () => void };
(globalThis as any).caches = runtime.caches;

vi.mock('@/db', async () => {
  const actual = await vi.importActual<typeof import('@/db')>('@/db');
  return { ...actual, getDb: () => testDb, getPrimaryDb: () => testDb, schema: actual.schema };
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

import Base from '@/layouts/Base.astro';
import RegisterPage from '@/pages/admin/register.astro';
import InstallPage from '@/pages/install.astro';
import AuthorPage from '@/pages/author/[uid].astro';
import ContentPage from '@/pages/contents/[cid].astro';
import IndexPage from '@/pages/index.astro';
import BlogPage from '@/pages/blog/index.astro';
import YearPage from '@/pages/[year]/index.astro';
import DayPage from '@/pages/[year]/[month]/[day].astro';
import AttachmentPage from '@/pages/attachment/[cid].astro';
import CommentList from '@/themes/typecho-theme-minimal/components/CommentList.astro';
import MinimalIndex from '@/themes/typecho-theme-minimal/components/Index.astro';
import MinimalPage from '@/themes/typecho-theme-minimal/components/Page.astro';

const BASE_OPTIONS = {
  lang: 'en',
  charset: 'UTF-8',
  title: 'Parity Blog',
  description: 'Blog desc',
  keywords: 'blog,typecho',
  theme: 'typecho-theme-minimal',
  siteUrl: 'https://example.com',
  timezone: 'UTC',
  postDateFormat: 'Y-m-d',
} as any;

const BASE_URLS = {
  siteUrl: 'https://example.com',
  adminUrl: 'https://example.com/admin/',
  loginUrl: 'https://example.com/admin/login',
  registerUrl: 'https://example.com/admin/register',
  logoutUrl: 'https://example.com/api/users/logout',
  profileUrl: 'https://example.com/admin/profile',
  feedUrl: 'https://example.com/feed/',
  feedRssUrl: 'https://example.com/feed/rss/',
  feedAtomUrl: 'https://example.com/feed/atom/',
  commentsFeedUrl: 'https://example.com/feed/comments/',
  commentsFeedRssUrl: 'https://example.com/feed/rss/comments/',
  commentsFeedAtomUrl: 'https://example.com/feed/atom/comments/',
  themeUrl: (file: string) => `https://example.com/themes/typecho-theme-minimal/${file}`,
} as any;

beforeEach(async () => {
  runtime._resetCaches();
  resetCacheVersionMemo();
  resetOptionsSnapshot();
  testDb = await createTestDb();
});

afterEach(async () => {
  await disposeTestDb(testDb);
});

describe('Batch 1 & 4 Astro parity: register & install pages', () => {
  it('renders /admin/register form when open and closed notice when disabled', async () => {
    await testDb.insert(schema.options).values([
      { name: 'installed', user: 0, value: '1' },
      { name: 'secret', user: 0, value: 'sec' },
      { name: 'siteUrl', user: 0, value: 'https://example.com' },
      { name: 'title', user: 0, value: 'Parity Blog' },
      { name: 'lang', user: 0, value: 'en' },
      { name: 'allowRegister', user: 0, value: '1' },
    ]);

    const openHtml = await renderComponent(RegisterPage, {
      request: new Request('https://example.com/admin/register'),
      locals: {},
    });
    expect(openHtml).toContain('action="/api/users/register"');
    expect(openHtml).toContain('name="mail"');

    await testDb.update(schema.options).set({ value: '0' });
    runtime._resetCaches();
    resetCacheVersionMemo();
    resetOptionsSnapshot();

    const closedHtml = await renderComponent(RegisterPage, {
      request: new Request('https://example.com/admin/register'),
      locals: {},
    });
    expect(closedHtml).not.toContain('action="/api/users/register"');
  });

  it('renders /install with standalone admin head and no theme CSS or RSS feeds', async () => {
    const html = await renderComponent(InstallPage, {
      request: new Request('https://example.com/install'),
      locals: {},
    });
    expect(html).toContain('href="/css/admin.css"');
    expect(html).toContain('name="robots" content="noindex, nofollow"');
    expect(html).not.toContain('/themes/typecho-theme-minimal/');
    expect(html).not.toContain('application/rss+xml');
  });
});

describe('Batch 3 Astro parity: Base head tags, canonical 301, X-Pingback, and strict author uid', () => {
  it('emits canonical, pingback, and multi-format feed discovery links in Base.astro', async () => {
    const html = await renderComponent(Base, {
      request: new Request('https://example.com/archives/1/'),
      props: {
        title: 'Hello',
        description: 'Post excerpt',
        keywords: 'alpha,beta',
        canonicalUrl: 'https://example.com/archives/1/',
        allowPing: true,
        allowFeed: true,
        options: BASE_OPTIONS,
        urls: BASE_URLS,
        i18n: testI18n('en'),
      },
      slots: { default: '<p>Body</p>' },
    });

    expect(html).toContain('<meta name="description" content="Post excerpt">');
    expect(html).toContain('<meta name="keywords" content="alpha,beta">');
    expect(html).toContain('<link rel="canonical" href="https://example.com/archives/1/">');
    expect(html).toContain('<link rel="pingback" href="https://example.com/api/pingback">');
    expect(html).toContain('type="application/rss+xml"');
    expect(html).toContain('type="application/rdf+xml"');
    expect(html).toContain('type="application/atom+xml"');
  });

  it('returns 404 on malformed /author/1abc and emits 301 canonical redirect + X-Pingback on /contents/[cid]', async () => {
    await testDb.insert(schema.options).values([
      { name: 'installed', user: 0, value: '1' },
      { name: 'secret', user: 0, value: 'sec' },
      { name: 'siteUrl', user: 0, value: 'https://example.com' },
      { name: 'title', user: 0, value: 'Parity Blog' },
      { name: 'lang', user: 0, value: 'en' },
      { name: 'theme', user: 0, value: 'typecho-theme-minimal' },
      { name: 'permalinkPattern', user: 0, value: '/archives/{slug}.html' },
    ]);
    const [author] = await testDb.insert(schema.users).values({ name: 'admin', screenName: 'Admin' }).returning();
    const [post] = await testDb.insert(schema.contents).values({
      title: 'Canonical Post',
      slug: 'canonical-post',
      text: 'Hello',
      type: 'post',
      status: 'publish',
      allowPing: '1',
      allowComment: '1',
      allowFeed: '1',
      created: Math.floor(Date.now() / 1000) - 60,
      authorId: author!.uid,
    }).returning();

    const container = await AstroContainer.create();

    const badAuthorRes = await container.renderToResponse(AuthorPage, {
      request: new Request('https://example.com/author/1abc'),
      params: { uid: '1abc' },
      locals: {},
    });
    expect(badAuthorRes.status).toBe(404);

    // Accessing by non-canonical /archives/{cid}/ redirects 301 to /archives/canonical-post.html
    const redirectRes = await container.renderToResponse(ContentPage, {
      request: new Request(`https://example.com/archives/${post!.cid}/`),
      params: { cid: String(post!.cid) },
      locals: {},
    });
    expect(redirectRes.status).toBe(301);
    expect(redirectRes.headers.get('location')).toBe('/archives/canonical-post.html');

    // Accessing by canonical path succeeds and includes X-Pingback
    const canonicalRes = await container.renderToResponse(ContentPage, {
      request: new Request('https://example.com/archives/canonical-post.html'),
      params: { cid: String(post!.cid) },
      locals: {},
    });
    expect(canonicalRes.status).toBe(200);
    expect(canonicalRes.headers.get('x-pingback')).toBe('https://example.com/api/pingback');
  });
});

describe('Batch 5 Astro parity: default theme (typecho-theme-minimal)', () => {
  it('renders Typecho comment parity classes, timestamp permalink, lazy avatars, and skips trackback avatars', async () => {
    const html = await renderComponent(CommentList, {
      props: {
        comments: [
          {
            coid: 10,
            author: 'Author',
            mail: '',
            url: '',
            text: '<p>Parent</p>',
            created: 1_700_000_000,
            type: 'comment',
            isPostAuthor: true,
            isRegisteredUser: true,
            children: [
              {
                coid: 11,
                author: 'Member',
                mail: '',
                url: '',
                text: '<p>Child</p>',
                created: 1_700_000_060,
                type: 'comment',
                isPostAuthor: false,
                isRegisteredUser: true,
                children: [],
              },
            ],
          },
          {
            coid: 12,
            author: 'External Blog',
            mail: '',
            url: 'https://other.example',
            text: '<p>Ping</p>',
            created: 1_700_000_120,
            type: 'pingback',
            isPostAuthor: false,
            isRegisteredUser: false,
            children: [],
          },
        ],
        commentOptions: {
          allowComment: true,
          requireMail: false,
          requireUrl: false,
          showUrl: true,
          showAvatar: true,
          avatarRating: 'G',
          order: 'ASC',
          dateFormat: 'Y-m-d',
          timezone: 'UTC',
          securityToken: '',
          showCommentOnly: false,
          markdown: false,
          urlNofollow: true,
          threaded: true,
          maxNestingLevels: 5,
          pageBreak: false,
          pageSize: 20,
          pageDisplay: 'first',
          htmlTagAllowed: '',
        },
        gravatarMap: { 10: 'https://gravatar.com/avatar/10', 11: 'https://gravatar.com/avatar/11' },
        permalink: 'https://example.com/archives/1/',
        i18n: testI18n('en'),
      },
    });

    expect(html).toContain('class="comment-body comment-parent comment-odd comment-by-author" id="comment-10"');
    expect(html).toContain('class="comment-body comment-child comment-level-odd comment-odd comment-by-user" id="comment-11"');
    expect(html).toContain('class="comment-body comment-parent comment-even" id="comment-12"');
    expect(html).toContain('href="https://example.com/archives/1/#comment-10"');
    expect(html).toContain('loading="lazy"');
    // Only 2 avatar images (comment 10 and 11), NOT pingback 12
    expect(html.match(/class="avatar"/g)?.length).toBe(2);
  });

  it('renders numbered <ol class="page-navigator"> on minimal Index and closed-comments + protected form on minimal Page', async () => {
    const indexHtml = await renderComponent(MinimalIndex, {
      props: {
        options: BASE_OPTIONS,
        urls: BASE_URLS,
        user: null,
        isLoggedIn: false,
        pages: [],
        sidebarData: null,
        currentPath: '/',
        i18n: testI18n('en'),
        posts: [],
        pagination: paginate(200, 10, 10, 'https://example.com/'),
      },
    });
    expect(indexHtml).toContain('<ol class="page-navigator">');
    expect(indexHtml).toContain('<li class="current"><a href="https://example.com/page/10/" aria-current="page">10</a></li>');
    expect(indexHtml).toContain('<li><span>...</span></li>');
    expect(indexHtml).toContain('<a href="https://example.com/">Parity Blog</a>');

    const pageHtml = await renderComponent(MinimalPage, {
      props: {
        options: BASE_OPTIONS,
        urls: BASE_URLS,
        user: null,
        isLoggedIn: false,
        pages: [],
        sidebarData: null,
        currentPath: '/about',
        i18n: testI18n('en'),
        page: {
          cid: 2,
          title: 'About',
          slug: 'about',
          content: '<p>About</p>',
          permalink: 'https://example.com/about',
          created: 1_700_000_000,
          modified: 1_700_000_000,
          hasPassword: false,
          passwordVerified: true,
        },
        comments: [],
        commentOptions: {
          allowComment: false,
          requireMail: false,
          requireUrl: false,
          showUrl: true,
          showAvatar: false,
          avatarRating: 'G',
          order: 'ASC',
          dateFormat: 'Y-m-d',
          timezone: 'UTC',
          securityToken: '',
          showCommentOnly: false,
          markdown: false,
          urlNofollow: true,
          threaded: true,
          maxNestingLevels: 5,
          pageBreak: false,
          pageSize: 20,
          pageDisplay: 'first',
          htmlTagAllowed: '',
        },
        commentPagination: {
          enabled: false,
          currentPage: 1,
          totalPages: 1,
          totalComments: 0,
          pageSize: 20,
          pages: [1],
          pageUrls: { 1: 'https://example.com/about#comments' },
          prevUrl: null,
          nextUrl: null,
        },
        gravatarMap: {},
      },
    });
    expect(pageHtml).toContain('<h3>Comments are closed</h3>');

    const lockedPageHtml = await renderComponent(MinimalPage, {
      props: {
        options: BASE_OPTIONS,
        urls: BASE_URLS,
        user: null,
        isLoggedIn: false,
        pages: [],
        sidebarData: null,
        currentPath: '/secret',
        i18n: testI18n('en'),
        page: {
          cid: 3,
          title: 'Secret',
          slug: 'secret',
          content: '',
          permalink: 'https://example.com/secret',
          created: 1_700_000_000,
          modified: 1_700_000_000,
          hasPassword: true,
          passwordVerified: false,
        },
        comments: [],
        commentOptions: {
          allowComment: false,
          requireMail: false,
          requireUrl: false,
          showUrl: true,
          showAvatar: false,
          avatarRating: 'G',
          order: 'ASC',
          dateFormat: 'Y-m-d',
          timezone: 'UTC',
          securityToken: '',
          showCommentOnly: false,
          markdown: false,
          urlNofollow: true,
          threaded: true,
          maxNestingLevels: 5,
          pageBreak: false,
          pageSize: 20,
          pageDisplay: 'first',
          htmlTagAllowed: '',
        },
        commentPagination: {
          enabled: false,
          currentPage: 1,
          totalPages: 1,
          totalComments: 0,
          pageSize: 20,
          pages: [1],
          pageUrls: { 1: 'https://example.com/secret#comments' },
          prevUrl: null,
          nextUrl: null,
        },
        gravatarMap: {},
      },
    });
    expect(lockedPageHtml).toContain('<form class="protected" method="post" action="/api/content-password">');
    expect(lockedPageHtml).toContain('<input type="hidden" name="cid" value="3">');
    expect(lockedPageHtml).toContain('<input type="hidden" name="redirect" value="https://example.com/secret">');
  });
});

describe('P6, P9, P10 & P11 Astro parity: static frontpage, date/attachment/404 routes, minimal config, OG tags', () => {
  it('renders OG/Twitter tags in Base.astro and honors logoUrl, sidebarBlock, and count-free categories in minimal theme', async () => {
    const baseHtml = await renderComponent(Base, {
      request: new Request('https://example.com/archives/1/'),
      props: {
        title: 'OG Post',
        description: 'Summary text',
        canonicalUrl: 'https://example.com/archives/1/',
        options: BASE_OPTIONS,
        urls: BASE_URLS,
        pageContext: { pageType: 'post' },
        i18n: testI18n('en'),
      },
      slots: { default: '<p>Body</p>' },
    });
    expect(baseHtml).toContain('<meta property="og:type" content="article">');
    expect(baseHtml).toContain('<meta property="og:title" content="OG Post - Parity Blog">');
    expect(baseHtml).toContain('<meta property="og:description" content="Summary text">');
    expect(baseHtml).toContain('<meta property="og:url" content="https://example.com/archives/1/">');
    expect(baseHtml).toContain('<meta property="og:site_name" content="Parity Blog">');
    expect(baseHtml).toContain('<meta name="twitter:card" content="summary">');

    const indexHtml = await renderComponent(MinimalIndex, {
      request: new Request('https://example.com/'),
      props: {
        options: BASE_OPTIONS,
        urls: BASE_URLS,
        user: null,
        isLoggedIn: false,
        pages: [],
        sidebarData: {
          recentPosts: [{ title: 'Recent One', permalink: 'https://example.com/archives/1/' }],
          recentComments: [],
          categories: [{ mid: 1, depth: 0, name: 'Tech', slug: 'tech', count: 7, permalink: 'https://example.com/category/tech/' }],
          archives: [{ date: '2026-01', permalink: 'https://example.com/2026/01/' }],
        },
        currentPath: '/',
        pluginCtx: { activatedPlugins: new Set<string>() } as any,
        themeConfig: {
          logoUrl: 'https://cdn.example.com/logo.png',
          sidebarBlock: ['ShowCategory'],
        },
        i18n: testI18n('en'),
        posts: [],
        pagination: paginate(0, 1, 5, 'https://example.com/'),
      },
    });
    expect(indexHtml).toContain('<img src="https://cdn.example.com/logo.png" alt="Parity Blog">');
    expect(indexHtml).toContain('>Tech</a>');
    expect(indexHtml).not.toContain('Tech (7)');
    expect(indexHtml).not.toContain('Recent One');
    expect(indexHtml).not.toContain('2026-01');
  });

  it('renders static frontPage at / (200), /blog/ archive (200), yearly/daily/attachment pages, and 404 on out-of-range paging', async () => {
    const ts = Math.floor(Date.UTC(2025, 5, 15, 12, 0, 0) / 1000);
    const [author] = await testDb.insert(schema.users).values({ name: 'admin', screenName: 'Admin' }).returning();
    const [frontPage, post, attachment] = await testDb.insert(schema.contents).values([
      {
        title: 'Landing Page',
        slug: 'landing',
        text: '<!--markdown-->Welcome home',
        type: 'page',
        status: 'publish',
        allowPing: '1',
        allowComment: '1',
        created: ts,
        authorId: author!.uid,
      },
      {
        title: 'Blog Entry',
        slug: 'blog-entry',
        text: '<!--markdown-->Entry body',
        type: 'post',
        status: 'publish',
        allowComment: '1',
        created: ts,
        authorId: author!.uid,
      },
      {
        title: 'Diagram.png',
        slug: 'diagram-png',
        type: 'attachment',
        status: 'publish',
        parent: 0,
        text: JSON.stringify({ name: 'diagram.png', path: 'usr/uploads/diagram.png', type: 'image/png' }),
        created: ts,
        authorId: author!.uid,
      },
    ]).returning();

    await testDb.insert(schema.options).values([
      { name: 'installed', user: 0, value: '1' },
      { name: 'secret', user: 0, value: 'sec' },
      { name: 'siteUrl', user: 0, value: 'https://example.com' },
      { name: 'title', user: 0, value: 'Parity Blog' },
      { name: 'lang', user: 0, value: 'en' },
      { name: 'timezone', user: 0, value: 'UTC' },
      { name: 'theme', user: 0, value: 'typecho-theme-minimal' },
      { name: 'frontPage', user: 0, value: `page:${frontPage!.cid}` },
      { name: 'frontArchive', user: 0, value: '1' },
    ]);

    const container = await AstroContainer.create();

    // Static front page renders in-place at / with HTTP 200 and X-Pingback
    const frontRes = await container.renderToResponse(IndexPage, {
      request: new Request('https://example.com/'),
      locals: {},
    });
    expect(frontRes.status).toBe(200);
    expect(frontRes.headers.get('x-pingback')).toBe('https://example.com/api/pingback');
    expect(await frontRes.text()).toContain('Welcome home');

    // /blog/ renders post list when frontArchive = 1
    const blogRes = await container.renderToResponse(BlogPage, {
      request: new Request('https://example.com/blog/'),
      locals: {},
    });
    expect(blogRes.status).toBe(200);
    expect(await blogRes.text()).toContain(post!.title);

    // Out-of-range page on /blog/ returns HTTP 404
    const blog404 = await container.renderToResponse(BlogPage, {
      request: new Request('https://example.com/blog/'),
      locals: { _page: 9 },
    });
    expect(blog404.status).toBe(404);

    // Yearly & daily date archive routes
    const yearRes = await container.renderToResponse(YearPage, {
      request: new Request('https://example.com/2025/'),
      params: { year: '2025' },
      locals: {},
    });
    expect(yearRes.status).toBe(200);
    expect(await yearRes.text()).toContain('Blog Entry');

    const dayRes = await container.renderToResponse(DayPage, {
      request: new Request('https://example.com/2025/06/15/'),
      params: { year: '2025', month: '06', day: '15' },
      locals: {},
    });
    expect(dayRes.status).toBe(200);
    expect(await dayRes.text()).toContain('Blog Entry');

    // Public attachment detail page
    const attRes = await container.renderToResponse(AttachmentPage, {
      request: new Request(`https://example.com/attachment/${attachment!.cid}/`),
      params: { cid: String(attachment!.cid) },
      locals: {},
    });
    expect(attRes.status).toBe(200);
    expect(await attRes.text()).toContain('/usr/uploads/diagram.png');
  });
});
