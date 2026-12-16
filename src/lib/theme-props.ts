/**
 * Theme template Props interfaces
 *
 * These interfaces define the data contract between page routes and theme components.
 * Theme authors implement Astro components that receive these Props.
 * Only frontend (blog) pages are covered — admin pages are not part of the theme system.
 */
import type { SiteOptions, computeUrls } from '@/lib/options';
import type { SidebarData } from '@/lib/sidebar';
import type { PaginationInfo } from '@/lib/pagination';
import type { UserRow } from '@/lib/context';
import type { HookContext } from '@/lib/plugin';
import type { CommentPagination } from '@/lib/comment-page';
import type { I18n } from '@/lib/i18n';

// ─── Base Props (shared by all theme components) ────────────────────────

export interface ThemeBaseProps {
  /** Site configuration */
  options: SiteOptions;
  /** Computed URL set (siteUrl, adminUrl, feedUrl, etc.) */
  urls: ReturnType<typeof computeUrls>;
  /** Currently logged-in user (null = anonymous) */
  user: UserRow | null;
  /** Whether a user is logged in */
  isLoggedIn: boolean;
  /** Navigation pages (published pages shown in header nav) */
  pages: Array<{ title: string; slug: string; permalink: string }>;
  /** Sidebar widget data */
  sidebarData: SidebarData;
  /** Current request path */
  currentPath: string;
  /** Plugin context for hook execution in theme layouts */
  pluginCtx: HookContext;
  /**
   * Active theme's custom configuration (fields declared in the theme
   * manifest `config`). Empty object when the theme declares no config.
   */
  themeConfig: Record<string, unknown>;
  /** Theme-scoped translator; theme messages fall back to global messages. */
  i18n: I18n;
}

// ─── Post list item (used by Index & Archive) ───────────────────────────

export interface PostListItem {
  cid: number;
  title: string;
  permalink: string;
  /** Rendered HTML excerpt (with <!--more--> support) */
  excerpt: string;
  created: number;
  commentsNum: number;
  author: { uid: number; name: string; screenName: string } | null;
  categories: Array<{ name: string; slug: string; permalink: string }>;
}

// ─── Index (home page) ──────────────────────────────────────────────────

export interface ThemeIndexProps extends ThemeBaseProps {
  posts: PostListItem[];
  pagination: PaginationInfo;
  archiveTitle?: string;
  archiveType?: string;
  outOfRange?: boolean;
}

// ─── Post detail ────────────────────────────────────────────────────────

export interface ThemePostProps extends ThemeBaseProps {
  post: {
    cid: number;
    title: string;
    permalink: string;
    /** Rendered HTML content */
    content: string;
    /** Plain-text description excerpt for <meta name="description"> */
    description?: string;
    /** Comma-separated keywords for <meta name="keywords"> */
    keywords?: string;
    created: number;
    modified: number | null;
    commentsNum: number;
    allowComment: boolean;
    allowPing?: boolean;
    allowFeed?: boolean;
    /** Whether the post is password-protected */
    hasPassword: boolean;
    /** Whether the user has supplied the correct password */
    passwordVerified: boolean;
    /** Whether a password unlock attempt just failed */
    passwordError?: boolean;
  };
  author: { uid: number; name: string; screenName: string } | null;
  categories: Array<{ name: string; slug: string; permalink: string }>;
  tags: Array<{ name: string; slug: string; permalink: string }>;
  /** Public custom fields attached to this post (internal `_plugin:*` fields excluded). */
  fields?: Record<string, string | number>;
  /** Up to 5 related published posts sharing tags with this post. */
  relatedPosts?: Array<{ cid: number; title: string; permalink: string; created: number }>;
  comments: CommentNode[];
  commentPagination: CommentPagination;
  commentOptions: CommentOptions;
  prevPost: { title: string; permalink: string } | null;
  nextPost: { title: string; permalink: string } | null;
  gravatarMap: Record<number, string>;
}

// ─── Independent page ───────────────────────────────────────────────────

export interface ThemePageProps extends ThemeBaseProps {
  page: {
    cid: number;
    title: string;
    slug: string;
    permalink: string;
    /** Optional custom page template name selected in the page editor */
    template?: string | null;
    /** Rendered HTML content */
    content: string;
    /** Plain-text description excerpt for <meta name="description"> */
    description?: string;
    /** Comma-separated keywords for <meta name="keywords"> */
    keywords?: string;
    created: number;
    allowComment: boolean;
    allowPing?: boolean;
    allowFeed?: boolean;
    hasPassword: boolean;
    passwordVerified: boolean;
    passwordError?: boolean;
  };
  /** Public custom fields attached to this page (internal `_plugin:*` fields excluded). */
  fields?: Record<string, string | number>;
  comments: CommentNode[];
  commentPagination: CommentPagination;
  commentOptions: CommentOptions;
  gravatarMap: Record<number, string>;
}

// ─── Archive (category / tag / author / search) ─────────────────────────

export interface ThemeArchiveProps extends ThemeBaseProps {
  /** Display title, e.g. "分类 技术 下的文章" */
  archiveTitle: string;
  archiveType: 'category' | 'tag' | 'author' | 'search' | 'index' | 'date';
  archiveDescription?: string;
  archiveKeywords?: string;
  archiveFeedUrl?: string;
  archiveFeedRssUrl?: string;
  archiveFeedAtomUrl?: string;
  posts: PostListItem[];
  pagination: PaginationInfo;
  outOfRange?: boolean;
}

// ─── Shared sub-types ───────────────────────────────────────────────────

export interface CommentNode {
  coid: number;
  author: string;
  mail: string;
  url: string;
  /** Rendered HTML */
  text: string;
  created: number;
  children: CommentNode[];
  repliesUrl?: string;
  type?: string;
  status?: string;
  isPostAuthor?: boolean;
  isRegisteredUser?: boolean;
}

export interface CommentOptions {
  allowComment: boolean;
  requireMail: boolean;
  requireUrl?: boolean;
  showUrl: boolean;
  showAvatar: boolean;
  avatarRating: string;
  order: 'ASC' | 'DESC';
  /** Date format string for comments */
  dateFormat: string;
  /** IANA time zone identifier. */
  timezone: SiteOptions['timezone'];
  /**
   * CSRF token for the comment form `<input name="_">`.
   * Empty string when anti-spam is disabled (commentsAntiSpam = 0).
   */
  securityToken: string;

  // ─── Display Settings ────────────────────────
  /** Only show comments, not pingback/trackback */
  showCommentOnly: boolean;
  /** Support Markdown syntax in comments */
  markdown: boolean;
  /** Add nofollow attribute to comment author URLs */
  urlNofollow: boolean;

  // ─── Threading & Pagination ─────────────────
  /** Enable nested comments (replies) */
  threaded: boolean;
  /** Maximum nesting level for comment replies */
  maxNestingLevels: number;
  /** Enable comment pagination */
  pageBreak: boolean;
  /** Comments per page when pagination enabled */
  pageSize: number;
  /** Default page to show: 'first' or 'last' */
  pageDisplay: 'first' | 'last';

  // ─── HTML Filtering ─────────────────────────
  /** Allowed HTML tags/attributes in comments (semicolon-separated) */
  htmlTagAllowed: string;
}

// ─── 404 Not Found ──────────────────────────────────────────────────────

export interface ThemeNotFoundProps extends ThemeBaseProps {
  /** HTTP status code (404) */
  statusCode: number;
  /** Error title for display */
  errorTitle: string;
}

// ─── Theme template component map ───────────────────────────────────────

export interface ThemeTemplateMap {
  Index?: (_props: ThemeIndexProps) => any;
  Post?: (_props: ThemePostProps) => any;
  Page?: (_props: ThemePageProps) => any;
  pageTemplates?: Record<string, (_props: ThemePageProps) => any>;
  Archive?: (_props: ThemeArchiveProps) => any;
  NotFound?: (_props: ThemeNotFoundProps) => any;
}
