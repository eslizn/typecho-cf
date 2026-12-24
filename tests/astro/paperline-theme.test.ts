/**
 * Render tests for the bundled Paperline theme templates.
 *
 * Replaces the template source greps from paperline-code-highlight.test.ts,
 * paperline-search-style.test.ts, and the Paperline assertions of
 * theme-post-form.test.ts by rendering the real components through Astro's
 * Container API.
 */
import { describe, expect, it } from 'vitest';
import PaperlineIndex from '@/themes/typecho-theme-paperline/components/Index.astro';
import PaperlinePost from '@/themes/typecho-theme-paperline/components/Post.astro';
import PaperlinePage from '@/themes/typecho-theme-paperline/components/Page.astro';
import PaperlineArchive from '@/themes/typecho-theme-paperline/components/Archive.astro';
import PaperlineNotFound from '@/themes/typecho-theme-paperline/components/NotFound.astro';
import PaperlineCommentList from '@/themes/typecho-theme-paperline/components/CommentList.astro';
import PaperlineCodeHighlight from '@/themes/typecho-theme-paperline/components/CodeHighlight.astro';
import { createThemeI18n, registerTheme } from '@/lib/theme';
import paperlineManifest from '@/themes/typecho-theme-paperline/theme.json';
import paperlineZh from '@/themes/typecho-theme-paperline/locales/zh-CN.json';
import { computeUrls } from '@/lib/options';
import { renderComponent, testI18n } from './helpers';

registerTheme(
  'typecho-theme-paperline',
  paperlineManifest as any,
  '/themes/typecho-theme-paperline/style.css',
  { 'zh-CN': paperlineZh },
);

const OPTIONS = {
  title: 'Paperline Blog',
  description: 'A paperline blog',
  charset: 'UTF-8',
  lang: 'zh_CN',
  theme: 'typecho-theme-paperline',
  timezone: 'UTC',
  postDateFormat: 'Y-m-d',
} as any;

const URLS = computeUrls({ ...OPTIONS, siteUrl: 'https://example.com' });

const COMMENT_OPTIONS = {
  allowComment: true,
  requireMail: true,
  requireUrl: false,
  showUrl: true,
  showAvatar: true,
  avatarRating: 'G',
  order: 'ASC',
  dateFormat: 'Y-m-d',
  timezone: 'UTC',
  securityToken: 'tok-123',
  showCommentOnly: false,
  markdown: false,
  urlNofollow: true,
  threaded: true,
  maxNestingLevels: 5,
  pageBreak: false,
  pageSize: 20,
  pageDisplay: 'first',
  htmlTagAllowed: '',
} as any;

const COMMENT_PAGINATION = {
  enabled: false,
  currentPage: 1,
  totalPages: 1,
  totalComments: 0,
  pageSize: 20,
  pages: [1],
  pageUrls: { 1: 'https://example.com/post/' },
  prevUrl: null,
  nextUrl: null,
};

const POST_ITEM = {
  cid: 1,
  title: 'Hello Paperline',
  permalink: 'https://example.com/post/1/',
  excerpt: '<p>Sample excerpt</p>',
  created: 1_700_000_000,
  commentsNum: 0,
  author: { uid: 1, name: 'admin', screenName: 'Admin' },
  categories: [{ name: 'Tech', slug: 'tech', permalink: 'https://example.com/category/tech/' }],
};

function baseProps(locale = 'zh-CN') {
  return {
    options: OPTIONS,
    urls: URLS,
    user: null,
    isLoggedIn: false,
    pages: [{ title: 'About', slug: 'about', permalink: 'https://example.com/about/' }],
    sidebarData: {
      recentPosts: [],
      recentComments: [],
      categories: [],
      archives: [],
    },
    currentPath: '/',
    pluginCtx: { activatedPlugins: new Set<string>() },
    themeConfig: {},
    i18n: createThemeI18n('typecho-theme-paperline', testI18n(locale), new Set()),
  };
}

function pagination(totalPages = 2) {
  return {
    currentPage: 1,
    totalPages,
    hasPrev: false,
    hasNext: totalPages > 1,
    prevUrl: null,
    nextUrl: totalPages > 1 ? 'https://example.com/page/2/' : null,
    pageUrls: { 1: 'https://example.com/', 2: 'https://example.com/page/2/' },
  };
}

const POST_PROPS = (overrides: Record<string, unknown> = {}) => ({
  ...baseProps('zh-CN'),
  post: {
    cid: 1,
    title: 'Hello Paperline',
    permalink: 'https://example.com/post/1/',
    content: '<p>Post body</p>',
    created: 1_700_000_000,
    modified: null,
    commentsNum: 0,
    allowComment: true,
    allowPing: true,
    allowFeed: true,
    hasPassword: false,
    passwordVerified: false,
    ...(overrides.post as Record<string, unknown> | undefined),
  },
  author: { uid: 1, name: 'admin', screenName: 'Admin' },
  categories: [],
  tags: [],
  comments: [],
  commentPagination: COMMENT_PAGINATION,
  commentOptions: COMMENT_OPTIONS,
  prevPost: null,
  nextPost: null,
  gravatarMap: {},
});

const PAGE_PROPS = (overrides: Record<string, unknown> = {}) => ({
  ...baseProps('zh-CN'),
  page: {
    cid: 2,
    title: 'About',
    slug: 'about',
    permalink: 'https://example.com/about/',
    content: '<p>Page body</p>',
    created: 1_700_000_000,
    allowComment: true,
    allowPing: true,
    allowFeed: true,
    hasPassword: false,
    passwordVerified: false,
    ...(overrides.page as Record<string, unknown> | undefined),
  },
  comments: [],
  commentPagination: COMMENT_PAGINATION,
  commentOptions: COMMENT_OPTIONS,
  gravatarMap: {},
});

describe('Paperline theme rendering', () => {
  it('renders an accessible inline vector search button and localized footer across all 5 templates', async () => {
    const cases: Array<[string, () => Promise<string>]> = [
      ['Index', () => renderComponent(PaperlineIndex, { props: { ...baseProps('zh-CN'), posts: [POST_ITEM], pagination: pagination() } })],
      ['Post', () => renderComponent(PaperlinePost, { props: POST_PROPS() })],
      ['Page', () => renderComponent(PaperlinePage, { props: PAGE_PROPS() })],
      ['Archive', () => renderComponent(PaperlineArchive, { props: { ...baseProps('zh-CN'), archiveTitle: 'Tech', archiveType: 'category', posts: [POST_ITEM], pagination: pagination() } })],
      ['NotFound', () => renderComponent(PaperlineNotFound, { props: { ...baseProps('zh-CN'), statusCode: 404, errorTitle: '404' } })],
    ];

    for (const [name, render] of cases) {
      const html = await render();
      expect(html, `${name} should render inline SVG search icon`).toContain('<svg class="search-icon"');
      expect(html, `${name} should localize search button aria-label`).toContain('aria-label="搜索"');
      expect(html, `${name} should render localized footer suffix`).toContain('Typecho CF</a> 驱动.');
      if (name === 'Index' || name === 'Archive') {
        expect(html, `${name} should mark current page`).toContain('aria-current="page"');
      }
    }
  });

  it('renders localized comment email labels and dynamic anti-spam tokens on Post and Page', async () => {
    const postHtml = await renderComponent(PaperlinePost, { props: POST_PROPS() });
    const pageHtml = await renderComponent(PaperlinePage, { props: PAGE_PROPS() });

    expect(postHtml).toContain('邮箱');
    expect(postHtml).not.toContain('value="tok-123"');
    expect(postHtml).not.toContain('javascript:void(0)');
    expect(pageHtml).toContain('邮箱');
    expect(pageHtml).not.toContain('value="tok-123"');
  });

  it('renders password protection and error message for protected posts and pages', async () => {
    const postHtml = await renderComponent(PaperlinePost, {
      props: POST_PROPS({ post: { hasPassword: true, passwordVerified: false, passwordError: true } }),
    });
    const pageHtml = await renderComponent(PaperlinePage, {
      props: PAGE_PROPS({ page: { hasPassword: true, passwordVerified: false, passwordError: true } }),
    });

    for (const html of [postHtml, pageHtml]) {
      expect(html).toContain('action="/api/content-password"');
      expect(html).toContain('class="message error"');
      expect(html).not.toContain('<p>Post body</p>');
      expect(html).not.toContain('<p>Page body</p>');
    }
  });

  it('renders comment list items cleanly via CommentList.astro', async () => {
    const html = await renderComponent(PaperlineCommentList, {
      props: {
        comments: [
          {
            coid: 10,
            author: 'Alice',
            mail: 'alice@example.com',
            url: 'https://alice.example/',
            text: '<p>Nice post</p>',
            created: 1_700_000_000,
            type: 'comment',
            status: 'approved',
            children: [],
          },
          {
            coid: 11,
            author: 'PingSource',
            mail: '',
            url: 'https://source.example/',
            text: '<p>Pingback</p>',
            created: 1_700_000_100,
            type: 'pingback',
            status: 'approved',
            children: [],
          },
        ],
        commentOptions: COMMENT_OPTIONS,
        gravatarMap: { 10: 'https://gravatar.com/avatar/abc?s=40' },
        permalink: 'https://example.com/post/1/',
        i18n: testI18n('en'),
      },
    });

    expect(html).toContain('id="comment-10"');
    expect(html).toContain('Alice');
    expect(html).toContain('id="comment-11"');
    expect(html).toContain('PingSource');
    const pingbackChunk = html.slice(html.indexOf('id="comment-11"'));
    expect(pingbackChunk).not.toContain('class="avatar"');
    expect(html.slice(html.indexOf('id="comment-10"'), html.indexOf('id="comment-11"'))).toContain('loading="lazy"');
  });

  it('emits CodeHighlight script tag without rendering errors', async () => {
    const html = await renderComponent(PaperlineCodeHighlight);
    expect(html).toContain('<script');
  });
});
