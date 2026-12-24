/**
 * Content utility functions
 * Corresponds to Typecho's Widget/Base/Contents.php
 */
import { renderPermalinkPattern } from '@/lib/permalink-pattern';
import { escapeHtml } from '@/lib/escape';
import { DEFAULT_TIMEZONE, getTimezoneDateParts, getTimezoneOffsetSeconds, type TimezoneSetting } from '@/lib/timezone';

/**
 * Generate a URL-safe slug from a string
 */
export function generateSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fff\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 150);
}

/**
 * Build a permalink for a content item
 * Supports dynamic permalink patterns from options.permalinkPattern
 *
 * Pattern variables:
 *   {cid}      - Content ID
 *   {slug}     - URL slug
 *   {category} - Primary category slug
 *   {year}     - 4-digit year
 *   {month}    - 2-digit month
 *   {day}      - 2-digit day
 */
export function buildPermalink(
  content: {
    cid: number;
    slug: string | null;
    type: string | null;
    created: number | null;
    category?: string | null;
    directory?: string | null;
  },
  siteUrl: string,
  pattern?: string | null,
  pagePattern?: string | null,
  timezone: TimezoneSetting = 'UTC',
): string {
  const base = siteUrl.replace(/\/$/, '');

  // Pages use pagePattern (default: /{slug})
  if (content.type === 'page' || content.type === 'page_draft') {
    const pgPattern = pagePattern || '/{slug}';
    const url = renderPermalinkPattern(pgPattern, 'page', {
      cid: content.cid,
      slug: content.slug || String(content.cid),
    }) ?? `/${content.slug || content.cid}`;
    return `${base}${url}`;
  }

  // Attachments always use fixed pattern
  if (content.type === 'attachment') {
    return `${base}/attachment/${content.cid}/`;
  }

  // For posts, use the configured pattern (default: /archives/{cid}/)
  const postPattern = pattern || '/archives/{cid}/';

  // Build date parts in the configured site timezone so date-based permalink
  // patterns match the local publication date shown throughout the admin.
  // Patterns without date tokens (including the default one) skip the
  // timezone conversion entirely.
  let year: string | undefined;
  let month: string | undefined;
  let day: string | undefined;
  if (/\{(?:year|month|day)\}/.test(postPattern)) {
    const { parts } = getTimezoneDateParts(
      content.created || Math.floor(Date.now() / 1000),
      timezone,
    );
    year = String(parts.year);
    month = String(parts.month).padStart(2, '0');
    day = String(parts.day).padStart(2, '0');
  }

  const rawCategory = content.category || '';
  const leafCategory = rawCategory.includes('/') ? (rawCategory.split('/').pop() || 'uncategorized') : (rawCategory || 'uncategorized');
  const directory = content.directory || rawCategory || 'uncategorized';

  const url = renderPermalinkPattern(postPattern, 'post', {
    cid: content.cid,
    slug: content.slug || String(content.cid),
    category: leafCategory,
    directory,
    year,
    month,
    day,
  }) ?? `/archives/${content.cid}/`;

  return `${base}${url}`;
}

function normalizePathForRedirect(pathname: string): string {
  if (pathname === '/') return pathname;
  return pathname.replace(/\/+$/, '');
}

/**
 * Return a safe redirect target only when it differs from the current URL.
 * This prevents route handlers from issuing a 302 to the same canonical path.
 */
export function getRedirectPathIfDifferent(currentUrl: string, targetUrl: string): string | null {
  const current = new URL(currentUrl, 'http://typecho-cf.local');
  const target = new URL(targetUrl, current.origin);

  const currentPath = normalizePathForRedirect(current.pathname);
  const targetPath = normalizePathForRedirect(target.pathname);

  if (currentPath === targetPath && current.search === target.search) {
    return null;
  }

  return `${target.pathname}${target.search}${target.hash}`;
}

/**
 * Build category permalink
 * Supports custom category path patterns.
 * Pattern variables:
 *   {slug}      - Category slug
 *   {mid}       - Category ID
 *   {directory} - Hierarchical category slug path (parent/child)
 */
export function buildCategoryLink(
  slug: string,
  siteUrl: string,
  categoryPattern?: string | null,
  mid?: number | null,
  directory?: string | null,
): string {
  const base = siteUrl.replace(/\/$/, '');
  const pattern = categoryPattern || '/category/{slug}/';
  const url = renderPermalinkPattern(pattern, 'category', {
    slug,
    mid,
    directory: directory || slug,
  }) ?? `/category/${slug}/`;
  return `${base}${url}`;
}

/**
 * Build tag permalink
 */
export function buildTagLink(slug: string, siteUrl: string): string {
  return `${siteUrl.replace(/\/$/, '')}/tag/${slug}/`;
}

/**
 * Build author permalink
 */
export function buildAuthorLink(uid: number, siteUrl: string): string {
  return `${siteUrl.replace(/\/$/, '')}/author/${uid}/`;
}

/**
 * Build date archive permalink
 */
export function buildDateLink(
  year: number,
  month?: number,
  day?: number,
  siteUrl = ''
): string {
  const base = siteUrl.replace(/\/$/, '');
  const yearPart = String(year).padStart(4, '0');
  if (day && month) {
    return `${base}/${yearPart}/${String(month).padStart(2, '0')}/${String(day).padStart(2, '0')}/`;
  }
  if (month) {
    return `${base}/${yearPart}/${String(month).padStart(2, '0')}/`;
  }
  return `${base}/${yearPart}/`;
}

/**
 * Build search permalink
 */
export function buildSearchLink(keywords: string, siteUrl: string): string {
  return `${siteUrl.replace(/\/$/, '')}/search/${encodeURIComponent(keywords)}/`;
}

/** Month-name formatters are reused across list rows; keep the cache bounded. */
const MONTH_FORMATTER_CACHE_LIMIT = 32;
const monthFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getMonthFormatter(
  locale: string,
  timezone: string,
  month: 'long' | 'short',
): Intl.DateTimeFormat {
  const key = `${locale}\u0000${timezone}\u0000${month}`;
  const cached = monthFormatterCache.get(key);
  if (cached) return cached;

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat(locale, { month, timeZone: timezone, calendar: 'gregory' });
  } catch {
    formatter = new Intl.DateTimeFormat('en', { month, timeZone: timezone, calendar: 'gregory' });
  }
  if (monthFormatterCache.size >= MONTH_FORMATTER_CACHE_LIMIT) {
    const oldest = monthFormatterCache.keys().next().value;
    if (oldest !== undefined) monthFormatterCache.delete(oldest);
  }
  monthFormatterCache.set(key, formatter);
  return formatter;
}

const WEEKDAY_FORMATTER_CACHE_LIMIT = 32;
const weekdayFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getWeekdayFormatter(
  locale: string,
  timezone: string,
  weekday: 'long' | 'short',
): Intl.DateTimeFormat {
  const key = `${locale}\u0000${timezone}\u0000${weekday}`;
  const cached = weekdayFormatterCache.get(key);
  if (cached) return cached;

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat(locale, { weekday, timeZone: timezone, calendar: 'gregory' });
  } catch {
    formatter = new Intl.DateTimeFormat('en', { weekday, timeZone: timezone, calendar: 'gregory' });
  }
  if (weekdayFormatterCache.size >= WEEKDAY_FORMATTER_CACHE_LIMIT) {
    const oldest = weekdayFormatterCache.keys().next().value;
    if (oldest !== undefined) weekdayFormatterCache.delete(oldest);
  }
  weekdayFormatterCache.set(key, formatter);
  return formatter;
}

function formatOffsetToken(offsetSeconds: number, withColon: boolean): string {
  const sign = offsetSeconds >= 0 ? '+' : '-';
  const absMinutes = Math.round(Math.abs(offsetSeconds) / 60);
  const hours = String(Math.floor(absMinutes / 60)).padStart(2, '0');
  const minutes = String(absMinutes % 60).padStart(2, '0');
  return withColon ? `${sign}${hours}:${minutes}` : `${sign}${hours}${minutes}`;
}

/**
 * Format a Unix timestamp using PHP-style date formatting
 * Supports common PHP date format characters. The timezone uses an IANA
 * identifier with regional DST rules.
 */
export function formatDate(
  timestamp: number,
  format: string,
  timezone: TimezoneSetting = DEFAULT_TIMEZONE,
  locale = 'en',
): string {
  const unixSeconds = Math.trunc(timestamp);
  const date = new Date(unixSeconds * 1000);
  const { parts, formatTimezone } = getTimezoneDateParts(timestamp, timezone);

  const hour12 = parts.hour % 12 || 12;
  const Y = String(parts.year);
  const y = Y.slice(-2);
  const m = String(parts.month).padStart(2, '0');
  const d = String(parts.day).padStart(2, '0');
  const H = String(parts.hour).padStart(2, '0');
  const G = String(parts.hour);
  const h = String(hour12).padStart(2, '0');
  const g = String(hour12);
  const a = parts.hour < 12 ? 'am' : 'pm';
  const A = parts.hour < 12 ? 'AM' : 'PM';
  const i = String(parts.minute).padStart(2, '0');
  const s = String(parts.second).padStart(2, '0');
  const n = String(parts.month);
  const j = String(parts.day);
  const U = String(unixSeconds);
  const mod100 = parts.day % 100;
  const S = mod100 >= 11 && mod100 <= 13
    ? 'th'
    : parts.day % 10 === 1
      ? 'st'
      : parts.day % 10 === 2
        ? 'nd'
        : parts.day % 10 === 3
          ? 'rd'
          : 'th';
  const c = new Date(timestamp * 1000).toISOString();

  // For UTC, use a synthetic UTC date matching the local calendar fields. For
  // an IANA zone, format the original instant in that zone so month/weekday
  // names follow DST-aware local date boundaries.
  const monthDate = formatTimezone === 'UTC'
    ? new Date(Date.UTC(parts.year, parts.month - 1, 1))
    : date;
  const weekdayDate = formatTimezone === 'UTC'
    ? new Date(Date.UTC(parts.year, parts.month - 1, parts.day))
    : date;
  let F: string | undefined;
  let M: string | undefined;
  let D: string | undefined;
  let l: string | undefined;
  let offsetSeconds: number | undefined;

  const replacements: Record<string, string> = { Y, y, m, d, H, G, h, g, a, A, i, s, n, j, S, c, U };

  // Single-pass replacement: match either an escaped char (\X) or a format letter (X).
  // This prevents substituted values from being re-processed by subsequent replacements.
  // Month/weekday formatters are only created when F/M/D/l actually appears.
  return format.replace(/\\(.)|(Y|y|m|d|H|G|h|g|a|A|i|s|n|j|S|F|M|D|l|c|U|O|P)/g, (match, escaped, token) => {
    if (escaped !== undefined) {
      // \X — output the literal character X (strips the backslash)
      return escaped;
    }
    if (token === 'F') {
      F ??= getMonthFormatter(locale, formatTimezone, 'long').format(monthDate);
      return F;
    }
    if (token === 'M') {
      M ??= getMonthFormatter(locale, formatTimezone, 'short').format(monthDate);
      return M;
    }
    if (token === 'D') {
      D ??= getWeekdayFormatter(locale, formatTimezone, 'short').format(weekdayDate);
      return D;
    }
    if (token === 'l') {
      l ??= getWeekdayFormatter(locale, formatTimezone, 'long').format(weekdayDate);
      return l;
    }
    if (token === 'O' || token === 'P') {
      offsetSeconds ??= getTimezoneOffsetSeconds(formatTimezone, unixSeconds);
      return formatOffsetToken(offsetSeconds, token === 'P');
    }
    return replacements[token] ?? match;
  });
}

/**
 * Calculate reading time in minutes
 */
export function calculateReadingTime(text: string): number {
  const wordCount = text.replace(/<[^>]+>/g, '').length;
  // Assume ~500 chars/min for Chinese, ~200 words/min for English
  return Math.max(1, Math.ceil(wordCount / 500));
}

/**
 * Parse content type from the `type` field
 */
export function getContentType(type: string | null): 'post' | 'page' | 'attachment' | 'draft' {
  if (!type) return 'post';
  if (type.endsWith('_draft')) return 'draft';
  if (type === 'page') return 'page';
  if (type === 'attachment') return 'attachment';
  return 'post';
}

/** Build the localized JSON payload consumed by EditorScript.astro. */
export function buildEditorMessages(
  t: (key: string, variables?: Record<string, string | number>, fallback?: string) => string,
  canAutoSave: boolean,
): Record<string, string | boolean> {
  return {
    bold: `${t('editor.bold', {}, 'Bold')} <strong> Ctrl+B`,
    boldexample: t('editor.boldExample', {}, 'bold text'),
    italic: `${t('editor.italic', {}, 'Italic')} <em> Ctrl+I`,
    italicexample: t('editor.italicExample', {}, 'italic text'),
    link: `${t('editor.link', {}, 'Link')} <a> Ctrl+L`,
    linkdescription: t('editor.linkDescription', {}, 'Enter link description'),
    quote: `${t('editor.quote', {}, 'Quote')} <blockquote> Ctrl+Q`,
    quoteexample: t('editor.quoteExample', {}, 'quoted text'),
    code: `${t('editor.code', {}, 'Code')} <pre><code> Ctrl+K`,
    codeexample: t('editor.codeExample', {}, 'Enter code'),
    image: `${t('editor.image', {}, 'Image')} <img> Ctrl+G`,
    imagedescription: t('editor.imageDescription', {}, 'Enter image description'),
    olist: `${t('editor.orderedList', {}, 'Numbered list')} <ol> Ctrl+O`,
    ulist: `${t('editor.unorderedList', {}, 'Bulleted list')} <ul> Ctrl+U`,
    litem: t('editor.listItem', {}, 'List item'),
    heading: `${t('editor.heading', {}, 'Heading')} <h1>/<h2> Ctrl+H`,
    headingexample: t('editor.headingExample', {}, 'heading text'),
    hr: `${t('editor.horizontalRule', {}, 'Horizontal rule')} <hr> Ctrl+R`,
    more: `${t('editor.more', {}, 'More separator')} <!--more--> Ctrl+M`,
    undo: `${t('editor.undo', {}, 'Undo')} - Ctrl+Z`,
    redo: `${t('editor.redo', {}, 'Redo')} - Ctrl+Y`,
    redomac: `${t('editor.redoMac', {}, 'Redo')} - Ctrl+Shift+Z`,
    fullscreen: `${t('editor.fullscreen', {}, 'Fullscreen')} - Ctrl+J`,
    exitFullscreen: `${t('editor.exitFullscreen', {}, 'Exit fullscreen')} - Ctrl+E`,
    fullscreenUnsupport: t('editor.fullscreenUnsupported', {}, 'This browser does not support fullscreen mode'),
    imagedialog: `<p><b>${escapeHtml(t('editor.imageDialogTitle', {}, 'Insert image'))}</b></p><p>${escapeHtml(t('editor.imageDialogPrompt', {}, 'Enter the remote image URL below'))}</p>`,
    linkdialog: `<p><b>${escapeHtml(t('editor.linkDialogTitle', {}, 'Insert link'))}</b></p><p>${escapeHtml(t('editor.linkDialogPrompt', {}, 'Enter the link URL below'))}</p>`,
    ok: t('editor.ok', {}, 'OK'),
    cancel: t('admin.action.cancel', {}, 'Cancel'),
    help: t('editor.markdownHelp', {}, 'Markdown syntax help'),
    compose: t('editor.compose', {}, 'Compose'),
    preview: t('editor.preview', {}, 'Preview'),
    fieldName: t('editor.fieldName', {}, 'Field name'),
    stringType: t('admin.option.character', {}, 'String'),
    integerType: t('admin.option.integer', {}, 'Integer'),
    decimalType: t('admin.option.decimal', {}, 'Decimal'),
    jsonType: t('admin.option.json', {}, 'JSON'),
    attachments: t('admin.field.attachments', {}, 'Attachments'),
    edit: t('admin.action.edit', {}, 'Edit'),
    delete: t('admin.action.delete', {}, 'Delete'),
    deleteDraftConfirm: t('editor.deleteDraftConfirm', {}, 'Are you sure you want to delete this draft?'),
    unsavedChanges: t('editor.unsavedChanges', {}, 'Your changes have not been saved. Are you sure you want to leave?'),
    autoSave: canAutoSave,
    autoSavedAt: t('editor.autoSavedAt', { time: '{time}' }, 'Saved at {time}'),
    insertFile: t('editor.insertFile', {}, 'Click to insert file'),
    uploadDrop: t('editor.uploadDrop', {}, 'Drop files here'),
    chooseFileUpload: t('editor.chooseFileUpload', {}, 'or choose a file to upload'),
    deleteFileConfirm: t('editor.deleteFileConfirm', { name: '{name}' }, 'Are you sure you want to delete the file {name}?'),
    deleteFailed: t('admin.error.operationFailed', {}, 'Operation failed'),
    uploadFailed: t('editor.uploadFailed', {}, 'Upload failed'),
    uploadFailedWithReason: t('editor.uploadFailedWithReason', { name: '{name}', reason: '{reason}' }, '{name} upload failed: {reason}'),
  };
}
