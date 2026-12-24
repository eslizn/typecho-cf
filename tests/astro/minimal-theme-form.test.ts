/**
 * Render tests for the bundled minimal theme templates and comment form.
 *
 * Replaces the template source assertions previously in
 * tests/unit/theme-post-form.test.ts.
 */
import { describe, expect, it } from 'vitest';
import MinimalIndex from '@/themes/typecho-theme-minimal/components/Index.astro';
import MinimalPost from '@/themes/typecho-theme-minimal/components/Post.astro';
import MinimalPage from '@/themes/typecho-theme-minimal/components/Page.astro';
import MinimalArchive from '@/themes/typecho-theme-minimal/components/Archive.astro';
import MinimalNotFound from '@/themes/typecho-theme-minimal/components/NotFound.astro';
import { createThemeI18n, registerTheme } from '@/lib/theme';
import minimalManifest from '@/themes/typecho-theme-minimal/theme.json';
import minimalZh from '@/themes/typecho-theme-minimal/locales/zh-CN.json';
import { computeUrls } from '@/lib/options';
import { renderComponent, testI18n } from './helpers';

registerTheme(
  'typecho-theme-minimal',
  minimalManifest as any,
  '/themes/typecho-theme-minimal/style.css',
  { 'zh-CN': minimalZh },
);

const OPTIONS = {
  title: 'Minimal Blog',
  description: 'A minimal blog',
  charset: 'UTF-8',
  lang: 'zh_CN',
  theme: 'typecho-theme-minimal',
  timezone: 'UTC',
  postDateFormat: 'Y-m-d',
} as any;

const URLS = computeUrls({ ...OPTIONS, siteUrl: 'https://example.com' });

const COMMENT_OPTIONS = {
  allowComment: true,
  requireMail: true,
  requireUrl: false,
  showUrl: true,
  showAvatar: false,
  avatarRating: 'G',
  order: 'ASC',
  dateFormat: 'Y-m-d',
  timezone: 'UTC',
  securityToken: 'dynamic-anti-spam-token',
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
  pageUrls: { 1: 'https://example.com/post/1/' },
  prevUrl: null,
  nextUrl: null,
};

function baseProps() {
  return {
    options: OPTIONS,
    urls: URLS,
    user: null,
    isLoggedIn: false,
    pages: [],
    sidebarData: { recentPosts: [], recentComments: [], categories: [], archives: [] },
    currentPath: '/',
    pluginCtx: { activatedPlugins: new Set<string>() },
    themeConfig: {},
    i18n: createThemeI18n('typecho-theme-minimal', testI18n('zh-CN'), new Set()),
  };
}

const POST_ITEM = {
  cid: 1,
  title: 'Hello Minimal',
  permalink: 'https://example.com/post/1/',
  excerpt: '<p>Excerpt</p>',
  created: 1_700_000_000,
  commentsNum: 0,
  author: { uid: 1, name: 'admin', screenName: 'Admin' },
  categories: [],
};

const PAGINATION = {
  currentPage: 1,
  totalPages: 2,
  hasPrev: false,
  hasNext: true,
  prevUrl: null,
  nextUrl: 'https://example.com/page/2/',
  pageUrls: { 1: 'https://example.com/', 2: 'https://example.com/page/2/' },
};

describe('minimal theme comment form and localization', () => {
  it('injects the anti-spam token dynamically via CommentFormEnhancements rather than a static input', async () => {
    const html = await renderComponent(MinimalPost, {
      props: {
        ...baseProps(),
        post: {
          cid: 1,
          title: 'Hello Minimal',
          permalink: 'https://example.com/post/1/',
          content: '<p>Body</p>',
          created: 1_700_000_000,
          modified: null,
          commentsNum: 0,
          allowComment: true,
          hasPassword: false,
          passwordVerified: false,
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
      },
    });

    expect(html).not.toContain('value="dynamic-anti-spam-token"');
    expect(html).toContain('邮箱');
  });

  it('uses the localized comment email label on Page', async () => {
    const html = await renderComponent(MinimalPage, {
      props: {
        ...baseProps(),
        page: {
          cid: 2,
          title: 'About',
          slug: 'about',
          permalink: 'https://example.com/about/',
          content: '<p>About body</p>',
          created: 1_700_000_000,
          allowComment: true,
          hasPassword: false,
          passwordVerified: false,
        },
        comments: [],
        commentPagination: COMMENT_PAGINATION,
        commentOptions: COMMENT_OPTIONS,
        gravatarMap: {},
      },
    });

    expect(html).toContain('邮箱');
  });

  it('renders the localized footer suffix across all 5 components', async () => {
    const views = await Promise.all([
      renderComponent(MinimalIndex, { props: { ...baseProps(), posts: [POST_ITEM], pagination: PAGINATION } }),
      renderComponent(MinimalPost, {
        props: {
          ...baseProps(),
          post: {
            cid: 1, title: 'T', permalink: 'https://example.com/post/1/', content: '<p>B</p>',
            created: 1_700_000_000, modified: null, commentsNum: 0, allowComment: false,
            hasPassword: false, passwordVerified: false,
          },
          author: null, categories: [], tags: [], comments: [],
          commentPagination: COMMENT_PAGINATION, commentOptions: { ...COMMENT_OPTIONS, allowComment: false },
          prevPost: null, nextPost: null, gravatarMap: {},
        },
      }),
      renderComponent(MinimalPage, {
        props: {
          ...baseProps(),
          page: {
            cid: 2, title: 'P', slug: 'p', permalink: 'https://example.com/p/', content: '<p>B</p>',
            created: 1_700_000_000, allowComment: false, hasPassword: false, passwordVerified: false,
          },
          comments: [], commentPagination: COMMENT_PAGINATION,
          commentOptions: { ...COMMENT_OPTIONS, allowComment: false }, gravatarMap: {},
        },
      }),
      renderComponent(MinimalArchive, {
        props: { ...baseProps(), archiveTitle: 'Archive', archiveType: 'category', posts: [POST_ITEM], pagination: PAGINATION },
      }),
      renderComponent(MinimalNotFound, {
        props: { ...baseProps(), statusCode: 404, errorTitle: '404' },
      }),
    ]);

    for (const html of views) {
      expect(html).toContain('Typecho CF</a> 驱动.');
    }
  });
});
