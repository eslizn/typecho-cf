# Theme Development Guide

> This document is the complete reference for Typecho-CF theme development. `typecho-theme-minimal/` serves as the working example.

[中文](README.md)

---

## Directory Structure

```
typecho-theme-example/
├── package.json        # npm package manifest (keywords must include typecho + theme)
├── theme.json          # Optional metadata (or use package.json typecho.theme)
├── style.css           # Main stylesheet
├── locales/             # Optional theme-local catalogs (for example en.json and zh-CN.json)
└── components/         # Optional: custom template components
    ├── Index.astro     # Home page (post list)
    ├── Post.astro      # Post detail
    ├── Page.astro      # Independent page
    ├── Archive.astro   # Archive (category/tag/author/search)
    └── NotFound.astro  # 404 page
```

Themes without a `components/` directory are CSS-only themes — the system automatically falls back to the default theme's template components.

---

## Theme-local translations

Themes can provide catalogs in `locales/<locale>.json`, for example `locales/en.json` and `locales/zh-CN.json`. Template components receive an `i18n` prop with the same interface used by the system and plugins:

```astro
---
import Base from '@/layouts/Base.astro';
import type { ThemeIndexProps } from '@/lib/theme-props';

const { options, urls, user, isLoggedIn, pluginCtx, i18n } = Astro.props as ThemeIndexProps;
---
<Base options={options} urls={urls} user={user} isLoggedIn={isLoggedIn} pluginCtx={pluginCtx} i18n={i18n}>
  <button aria-label={i18n.t('theme.search.submit', {}, 'Search')}>
    {i18n.t('theme.search.submit', {}, 'Search')}
  </button>
</Base>
```

Lookup order is theme catalog → global (core and active plugin) catalog → fallback text. Theme catalogs are scoped to the current theme: they do not add global locale choices and do not override the same key in admin pages, other themes, or plugins. Theme preview uses the previewed theme's scope. Articles, pages, categories, tags, usernames, and other user content are not translated automatically.

Catalog values are plain text with simple `{name}` / `{count}` interpolation; ICU is not parsed. A theme that renders a complete HTML document remains responsible for `<html lang>`, escaping, and plugin injection. When using the system `Base.astro`, pass the scoped `i18n` prop so it is used by the document and theme layout.

---

## package.json

```json
{
  "name": "typecho-theme-example",
  "version": "1.0.0",
  "description": "Theme description",
  "author": "Your Name",
  "license": "MIT",
  "keywords": ["typecho", "theme"],
  "files": [
    "theme.json",
    "style.css",
    "locales/",
    "components/"
  ]
}
```

**Key constraints**:
- `keywords` must include both `"typecho"` and `"theme"` — otherwise the build-time scanner won't discover it
- `files` declares what to publish (can be omitted for local development)

---

## theme.json

```json
{
  "id": "typecho-theme-example",
  "name": "Example Theme",
  "description": "Theme description",
  "author": "Your Name",
  "authorUrl": "https://example.com",
  "version": "1.0.0",
  "homepage": "https://github.com/...",
  "license": "MIT",
  "stylesheet": "style.css",
  "stylesheets": ["normalize.css", "grid.css"]
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `id` | No | Unique identifier; defaults to the npm package name |
| `name` | No | Display name; defaults to the npm package name |
| `stylesheet` | No | Main CSS source filename, default `style.css`; emitted as `public/themes/{id}/style.css` |
| `stylesheets` | No | Additional CSS files (loaded in order, before `stylesheet`) |
| `config` | No | Optional custom configuration field declarations. When declared, the admin "Appearance" card shows a "Settings" link; the config is stored as JSON in the `theme:<id>` row of `typecho_options` |

> **Config priority**: `theme.json` > `package.json` `typecho.theme` field > values inferred from `package.json`. The main CSS file must exist in every case.

---

## Custom configuration (optional)

Themes can declare custom parameters in the `config` field of `theme.json`; the admin panel automatically renders a settings form (same field types and storage mechanism as plugin config). **Only themes that declare a non-empty `config` get a "Settings" entry** — themes without one need no extra work.

```json
{
  "id": "typecho-theme-example",
  "name": "Example Theme",
  "config": {
    "footerText": {
      "type": "text",
      "label": "Footer text",
      "description": "Appended to the copyright line in the footer.",
      "default": ""
    },
    "showSearch": {
      "type": "checkbox",
      "label": "Show search box",
      "default": "1"
    },
    "providers": {
      "type": "repeatable",
      "label": "Providers",
      "default": [],
      "itemFields": {
        "provider": { "type": "select", "label": "Type", "options": { "r2": "R2", "s3": "S3" } },
        "endpoint": { "type": "text", "label": "Endpoint", "default": "", "showWhen": { "field": "provider", "value": "s3" } },
        "secret": { "type": "password", "label": "Secret", "default": "" }
      }
    }
  }
}
```

### Field types

Identical to plugin config: `text`, `textarea`, `select`, `radio`, `checkbox`, `password`, `hidden`, `object`, `repeatable`, `tokens`.

**Extended attributes**:
- `showWhen` — conditional visibility, only valid inside `repeatable.itemFields`. Format: `{ field: "provider", value: "s3" }`; `value` can be a single value or an array
- `optionsSource` — dynamic option source, only valid for `select`. Supports `"r2Bindings"` (reads runtime R2 binding names) or `{ capability, ownerPluginId?, minVersion? }` (reads a list published by another plugin's capability, which must implement `listOptions()`; renders empty when unavailable)
- `optionDisabled` — disables specific option values (for `select` / `radio` / option-based `checkbox`) and drops them on save
- `itemFields` — nested field definitions, valid for `object` and `repeatable` (recursive nesting supported)
- `collapsible` / `summaryFields` / `summaryFormat` / `summaryAsTitle` / `statusField` — `repeatable` card view: collapsible rows (`joined` uses ` · `, `parenthesized` renders `first(rest)`), `summaryAsTitle` replaces the `Label #N` title, and `statusField` displays a header status badge
- `tokens` — read-only secret list (`[{ id, token }]`), generated client-side with `crypto.getRandomValues`, max 20 entries (16–128 chars of `A-Za-z0-9_-`); saving more than 20 fails instead of truncating, and values are not masked

**Boolean select / checkbox**: `select` option values are stored as raw strings (themes have no runtime hook, so there is no `plugin:config:beforeSave`-style `parseBoolean` conversion — convert in your template when needed); a `checkbox` without `options` is a boolean toggle stored as `"1"` / `"0"`.

### Reading the config

All template components receive the active theme's config through the shared prop `themeConfig` (merged with manifest defaults):

```astro
---
const { options, themeConfig } = Astro.props;
const footerText = typeof themeConfig.footerText === 'string' ? themeConfig.footerText : '';
---
<footer>
  {footerText && <span> · {footerText}</span>}
</footer>
```

`themeConfig` is `{}` when no fields are declared. `password` / `hidden` values are never returned in plaintext through the API (the admin form uses a placeholder and preserves the stored value on save).

### Storage

Config is saved to the `theme:<themeId>` row of `typecho_options` (JSON string). Only fields declared in the manifest are kept (allowlist), and the site cache is purged on save. Switching themes does not delete the old theme's config.

---

## Template Component Props

All template component Props types are defined in the main project at `src/lib/theme-props.ts`.

### Base Props (ThemeBaseProps — included in all components)

```typescript
interface ThemeBaseProps {
  options: SiteOptions;          // Site config (timezone uses an IANA ID)
  urls: {                        // Computed URL set (return value of computeUrls)
    siteUrl: string;
    adminUrl: string;
    loginUrl: string;
    registerUrl: string;
    logoutUrl: string;
    profileUrl: string;
    feedUrl: string;
    feedRssUrl: string;
    feedAtomUrl: string;
    commentsFeedUrl: string;
    commentsFeedRssUrl: string;
    commentsFeedAtomUrl: string;
    themeUrl: (file: string) => string;
  };
  user: UserRow | null;          // Currently logged-in user (null = anonymous)
  isLoggedIn: boolean;
  pages: Array<{                 // Navigation pages (published independent pages)
    title: string;
    slug: string;
    permalink: string;
  }>;
  sidebarData: SidebarData;      // Sidebar widget data (categories, tags, recent posts, etc.)
  currentPath: string;           // Current request path
  pluginCtx: HookContext;        // Active plugins for display hooks executed by the Base layout
  themeConfig: Record<string, unknown>;  // Active theme's custom config (manifest.config fields, merged with defaults)
  i18n: I18n;                    // Theme-scoped translator: theme catalog first, global catalog fallback
}
```

### Index.astro (ThemeIndexProps)

```typescript
interface ThemeIndexProps extends ThemeBaseProps {
  posts: PostListItem[];         // Post list
  pagination: PaginationInfo;    // Pagination info (currentPage, totalPages, hasPrev, hasNext, pageUrls, prevUrl, nextUrl)
  archiveTitle?: string;
  archiveType?: string;
  outOfRange?: boolean;
}
```

### Post.astro (ThemePostProps)

```typescript
interface ThemePostProps extends ThemeBaseProps {
  post: {
    cid: number;
    title: string;
    permalink: string;
    content: string;             // Rendered HTML (processed through Hook filters)
    description?: string;        // Plain-text excerpt for <meta name="description">
    keywords?: string;           // Comma-separated keywords for <meta name="keywords">
    created: number;             // Unix timestamp (seconds)
    modified: number | null;
    commentsNum: number;
    allowComment: boolean;
    allowPing?: boolean;
    allowFeed?: boolean;
    hasPassword: boolean;        // Whether the post is password-protected
    passwordVerified: boolean;   // Whether the visitor supplied the correct password
    passwordError?: boolean;     // Whether a password unlock attempt just failed
  };
  author: { uid: number; name: string; screenName: string } | null;
  categories: Array<{ name: string; slug: string; permalink: string }>;
  tags: Array<{ name: string; slug: string; permalink: string }>;
  fields?: Record<string, string | number>;  // Public custom fields (excludes internal _plugin:*)
  relatedPosts?: Array<{ cid: number; title: string; permalink: string; created: number }>;
  comments: CommentNode[];
  commentPagination: CommentPagination;
  commentOptions: CommentOptions;
  prevPost: { title: string; permalink: string } | null;
  nextPost: { title: string; permalink: string } | null;
  gravatarMap: Record<number, string>;  // coid → Gravatar URL
}
```

### Page.astro (ThemePageProps)

```typescript
interface ThemePageProps extends ThemeBaseProps {
  page: {
    cid: number;
    title: string;
    slug: string;
    permalink: string;
    template?: string | null;    // Optional custom page template name
    content: string;             // Rendered HTML
    description?: string;
    keywords?: string;
    created: number;
    allowComment: boolean;
    allowPing?: boolean;
    allowFeed?: boolean;
    hasPassword: boolean;
    passwordVerified: boolean;
    passwordError?: boolean;
  };
  fields?: Record<string, string | number>;
  comments: CommentNode[];
  commentPagination: CommentPagination;
  commentOptions: CommentOptions;
  gravatarMap: Record<number, string>;
}
```

### Archive.astro (ThemeArchiveProps)

```typescript
interface ThemeArchiveProps extends ThemeBaseProps {
  archiveTitle: string;          // e.g. "Posts in category: Technology"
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
```

### NotFound.astro (ThemeNotFoundProps)

```typescript
interface ThemeNotFoundProps extends ThemeBaseProps {
  statusCode: number;            // 404
  errorTitle: string;
}
```

### Shared Sub-types

```typescript
interface PostListItem {
  cid: number;
  title: string;
  permalink: string;
  excerpt: string;               // Rendered HTML excerpt (<!--more--> supported)
  created: number;
  commentsNum: number;
  author: { uid: number; name: string; screenName: string } | null;
  categories: Array<{ name: string; slug: string; permalink: string }>;
}

interface CommentNode {
  coid: number;
  author: string;
  mail: string;
  url: string;
  text: string;                  // Rendered HTML
  created: number;
  repliesUrl?: string;
  type?: string;
  status?: string;
  isPostAuthor?: boolean;
  isRegisteredUser?: boolean;
  children: CommentNode[];       // Nested replies
}

interface CommentPagination {
  enabled: boolean;
  currentPage: number;
  totalPages: number;
  totalComments: number;
  pageSize: number;
  pages: number[];
  pageUrls: Record<number, string>;
  prevUrl: string | null;
  nextUrl: string | null;
  replyPage?: {
    currentPage: number;
    backUrl: string;
    prevUrl: string | null;
    nextUrl: string | null;
  };
}
```

Show a “View all replies” link below any comment with a `node.repliesUrl`. When `commentPagination.replyPage` is present, render its page number, previous and next links, and `backUrl` in the reply navigation.

---

## Astro Component Example

```astro
---
// components/Index.astro
import Base from '@/layouts/Base.astro';
import type { ThemeIndexProps } from '@/lib/theme-props';

type Props = ThemeIndexProps;

const { options, posts, pagination, urls, isLoggedIn, user, pluginCtx, i18n } = Astro.props;
---
<Base options={options} urls={urls} user={user} isLoggedIn={isLoggedIn} pluginCtx={pluginCtx} i18n={i18n}>
  <header>
    <a href={urls.siteUrl}>{options.title}</a>
  </header>

  <main>
    {posts.map(post => (
      <article>
        <h2><a href={post.permalink}>{post.title}</a></h2>
        <Fragment set:html={post.excerpt} />
      </article>
    ))}
  </main>

  {pagination.hasNext && (
    <a href={pagination.nextUrl ?? `/page/${pagination.currentPage + 1}/`}>Next Page</a>
  )}
</Base>
```

> Follow the default theme and use the system `Base.astro` with `pluginCtx` unless you intentionally provide your own document shell. `Base` supplies the HTML document, theme stylesheets, feed discovery, and `frontend:head` / `frontend:footer` plugin injection. The runtime selects components through a build-time virtual module but does not automatically wrap them in a layout.

---

## Stylesheet Loading

The system `Base.astro` injects the following `<link>` tags into `<head>` (based on the theme manifest):

```html
<!-- stylesheets list (in order) -->
<link rel="stylesheet" href="/themes/typecho-theme-example/normalize.css">
<link rel="stylesheet" href="/themes/typecho-theme-example/grid.css">
<!-- main stylesheet -->
<link rel="stylesheet" href="/themes/typecho-theme-example/style.css">
```

> Themes using `Base.astro` do not need to link stylesheets themselves. Themes that emit a standalone HTML document must handle them explicitly.

---

## Installing into the Project

### Local development (workspace package)

1. Place the theme directory under `src/themes/`
2. Add `"<packageName>": "workspace:*"` to the root `package.json` `dependencies`
3. Run `pnpm install`
4. Rebuild with `pnpm run build`
5. Switch to the new theme in the admin panel under "Appearance"

### Install from npm

```bash
pnpm add typecho-theme-example
pnpm run build
```

---

## Reference Example

`typecho-theme-minimal/` demonstrates:
- `theme.json` with multiple stylesheets (`normalize.css` + `grid.css` + `style.css`)
- All 5 template components including a nested comment list (`CommentList.astro`)
- Full use of `ThemePostProps` (password protection, nested comment replies, prev/next navigation)
- `sidebarData` rendering (recent posts, recent comments, categories, archives)
- Automatic plugin client-side snippet injection via system `Base.astro` (`getClientSnippets`)
