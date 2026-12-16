import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';
import { applyFilter, applyFilterSafely, type HookContext } from '@/lib/plugin';
import { escapeHtml as escapeHtmlShared } from '@/lib/escape';

// ─── HTML escape helper ─────────────────────────────────────────────────────

/** @deprecated Import from '@/lib/escape' directly. */
export function escapeHtml(str: string): string {
  return escapeHtmlShared(str);
}

// ─── Shared sanitize config ──────────────────────────────────────────────────

const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: sanitizeHtml.defaults.allowedTags.concat([
    'img', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'del', 'ins', 'details', 'summary', 'figure', 'figcaption',
    'video', 'audio', 'source', 'iframe', 'sup',
  ]),
  allowedAttributes: {
    ...sanitizeHtml.defaults.allowedAttributes,
    img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
    a: ['href', 'title', 'target', 'rel', 'id', 'class'],
    sup: ['id', 'class'],
    div: ['class'],
    li: ['id', 'class'],
    code: ['class'],
    pre: ['class'],
    td: ['align', 'valign'],
    th: ['align', 'valign'],
    iframe: ['src', 'width', 'height', 'frameborder', 'allowfullscreen'],
    video: ['src', 'controls', 'width', 'height'],
    audio: ['src', 'controls'],
    source: ['src', 'type'],
  },
  allowedIframeHostnames: ['www.youtube.com', 'player.bilibili.com', 'player.vimeo.com'],
};

const COMMENT_MARKDOWN_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'pre', 'code']),
  allowedAttributes: {
    ...sanitizeHtml.defaults.allowedAttributes,
    a: ['href', 'title', 'target', 'rel'],
    img: ['src', 'alt', 'title'],
    code: ['class'],
    pre: ['class'],
  },
};

export interface CommentRenderOptions {
  markdown?: boolean;
  htmlTagAllowed?: string | null;
}

/**
 * Unique placeholder used to survive markdown rendering + sanitization.
 * Marked wraps a standalone line of plain text in <p>…</p>, so after
 * rendering the placeholder appears as <p>TYPECHO_MORE_0</p> which we
 * can reliably split on.
 */
const MORE_PLACEHOLDER = 'TYPECHO_MORE_0';
const MORE_PLACEHOLDER_RE = /<p>\s*TYPECHO_MORE_0\s*<\/p>/;
const MORE_COMMENT_RE = /<!--more-->/g;
const HTML_TAG_RE = /<[^>]+>/g;
const WHITESPACE_RE = /\s+/g;

// ─── Strip <!--markdown--> prefix ────────────────────────────────────────────

const MARKDOWN_PREFIX = '<!--markdown-->';
const RENDER_CACHE_MAX_ENTRIES = 64;
const RENDER_CACHE_MAX_SOURCE_LENGTH = 100_000;

export interface RenderedContent {
  html: string;
  plainExcerpt: string;
}

const renderedContentCache = new Map<string, RenderedContent>();
const commentSanitizeOptionsCache = new Map<string, sanitizeHtml.IOptions>();
const COMMENT_SANITIZE_CACHE_MAX_ENTRIES = 32;

export function isMarkdownContent(text: string): boolean {
  return text.startsWith(MARKDOWN_PREFIX);
}

function stripMarkdownPrefix(text: string): string {
  return text.startsWith(MARKDOWN_PREFIX) ? text.slice(MARKDOWN_PREFIX.length) : text;
}

const REFERENCE_DEFINITION_RE =
  /^ {0,3}\[[^\]\n]+\]:[ \t]*(?:<[^>\n]*>|\S+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/;

/**
 * CommonMark reference definitions cannot interrupt a paragraph, but the
 * editor writes them directly below the body text to keep reference-style
 * attachment links compact. Insert a blank line before each definition block
 * so `marked` resolves it; fenced code blocks are left untouched.
 */
export function normalizeReferenceDefinitions(text: string): string {
  if (!text.includes(']:')) return text;

  const lines = text.split('\n');
  const output: string[] = [];
  let fence: { char: '`' | '~'; length: number } | null = null;

  for (const line of lines) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      output.push(line);
      continue;
    }

    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0] as '`' | '~', length: open[1].length };
      output.push(line);
      continue;
    }

    if (REFERENCE_DEFINITION_RE.test(line)) {
      const previous = output.length > 0 ? output[output.length - 1] : '';
      if (previous.trim() !== '' && !REFERENCE_DEFINITION_RE.test(previous)) output.push('');
    }
    output.push(line);
  }

  return output.join('\n');
}

/**
 * Protect `$$...$$` display math blocks outside fenced code blocks so Marked
 * does not mangle LaTeX underscores, backslashes, or angle brackets.
 */
function protectDisplayMath(text: string): { text: string; blocks: string[] } {
  if (!text.includes('$$')) return { text, blocks: [] };
  const lines = text.split('\n');
  const output: string[] = [];
  const blocks: string[] = [];
  let fence: { char: '`' | '~'; length: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      output.push(line);
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0] as '`' | '~', length: open[1].length };
      output.push(line);
      continue;
    }

    const singleLine = /^[ \t]*\$\$(.+?)\$\$[ \t]*$/.exec(line);
    if (singleLine) {
      const idx = blocks.length;
      blocks.push(`$$${singleLine[1]}$$`);
      output.push('', `TYPECHO_MATH_BLOCK_${idx}`, '');
      continue;
    }

    if (/^[ \t]*\$\$[ \t]*$/.test(line)) {
      let endIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (/^[ \t]*\$\$[ \t]*$/.test(lines[j])) {
          endIdx = j;
          break;
        }
      }
      if (endIdx !== -1) {
        const idx = blocks.length;
        const body = lines.slice(i + 1, endIdx).join('\n');
        blocks.push(`$$\n${body}\n$$`);
        output.push('', `TYPECHO_MATH_BLOCK_${idx}`, '');
        i = endIdx;
        continue;
      }
    }

    output.push(line);
  }

  return { text: output.join('\n'), blocks };
}

function restoreDisplayMath(html: string, blocks: string[]): string {
  if (blocks.length === 0) return html;
  return html.replace(/<p>\s*TYPECHO_MATH_BLOCK_(\d+)\s*<\/p>|TYPECHO_MATH_BLOCK_(\d+)/g, (full, p1, p2) => {
    const idx = Number(p1 ?? p2);
    const expr = blocks[idx];
    if (expr === undefined) return full;
    return `<p>${escapeHtmlShared(expr)}</p>`;
  });
}

const FOOTNOTE_DEF_RE = /^ {0,3}\[\^([^\s\]]+)\]:[ \t]*(.*)$/;

/**
 * Convert Markdown footnotes (`[^id]` + `[^id]: ...`) outside fenced code blocks
 * and inline code spans, matching Typecho HyperDown's footnote semantics.
 */
function processFootnotes(text: string): { text: string; footnotesHtml: string } {
  if (!text.includes('[^')) return { text, footnotesHtml: '' };

  const lines = text.split('\n');
  const definitions = new Map<string, string>();
  const keptLines: string[] = [];
  let fence: { char: '`' | '~'; length: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      keptLines.push(line);
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0] as '`' | '~', length: open[1].length };
      keptLines.push(line);
      continue;
    }

    const match = FOOTNOTE_DEF_RE.exec(line);
    if (match) {
      const id = match[1];
      const defParts = [match[2]];
      while (i + 1 < lines.length && /^(?: {2,4}|\t)(.*)$/.test(lines[i + 1])) {
        i += 1;
        defParts.push(lines[i].replace(/^(?: {2,4}|\t)/, ''));
      }
      definitions.set(id, defParts.join('\n').trim());
      continue;
    }
    keptLines.push(line);
  }

  if (definitions.size === 0) return { text, footnotesHtml: '' };

  const assigned = new Map<string, number>();
  const order: Array<{ id: string; num: number }> = [];
  const replaceInlineRefs = (segment: string): string =>
    segment.replace(/\[\^([^\s\]]+)\]/g, (full, id: string) => {
      if (!definitions.has(id)) return full;
      let num = assigned.get(id);
      if (num === undefined) {
        num = order.length + 1;
        assigned.set(id, num);
        order.push({ id, num });
      }
      return `<sup id="fnref-${num}"><a href="#fn-${num}" class="footnote-ref">${num}</a></sup>`;
    });

  fence = null;
  const processedLines = keptLines.map((line) => {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      return line;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0] as '`' | '~', length: open[1].length };
      return line;
    }
    if (!line.includes('[^')) return line;
    // Skip inline code spans (`...`) while replacing footnote references.
    return line.split(/(`+[^`]*`+)/g).map((part, idx) => (idx % 2 === 1 ? part : replaceInlineRefs(part))).join('');
  });

  if (order.length === 0) return { text, footnotesHtml: '' };

  const items = order.map(({ id, num }) => {
    const body = definitions.get(id) || '';
    const renderedBody = marked.parseInline(body, { async: false }) as string;
    return `<li id="fn-${num}">${renderedBody} <a href="#fnref-${num}" class="footnote-backref">&#8617;</a></li>`;
  }).join('');

  return {
    text: processedLines.join('\n'),
    footnotesHtml: `<div class="footnotes"><hr /><ol>${items}</ol></div>`,
  };
}

function parseMarkdownToHtml(source: string): string {
  const mathProtected = protectDisplayMath(source);
  const { text: withoutFootnotes, footnotesHtml } = processFootnotes(mathProtected.text);
  const normalized = normalizeReferenceDefinitions(withoutFootnotes);
  const parsed = marked.parse(normalized, { async: false }) as string;
  const combined = footnotesHtml ? `${parsed}\n${footnotesHtml}` : parsed;
  const sanitized = sanitizeHtml(combined, SANITIZE_OPTIONS);
  return restoreDisplayMath(sanitized, mathProtected.blocks);
}

function parsePlainHtmlToHtml(source: string): string {
  return sanitizeHtml(autop(source), SANITIZE_OPTIONS);
}

/**
 * Remove Typecho-specific markers from content: <!--markdown--> prefix and all <!--more--> tags.
 */
export function stripTypechoMarkers(text: string): string {
  return stripMarkdownPrefix(text).replace(MORE_COMMENT_RE, '');
}

/**
 * Strip all HTML tags and collapse whitespace to single spaces.
 */
export function stripHtmlTags(html: string): string {
  return html.replace(HTML_TAG_RE, ' ').replace(WHITESPACE_RE, ' ').trim();
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Render markdown to HTML (synchronous, no plugin hooks).
 * Always parses as Markdown regardless of `<!--markdown-->` prefix (used by SDK/plugins).
 */
export function renderMarkdown(text: string): string {
  if (!text) return '';
  return parseMarkdownToHtml(stripMarkdownPrefix(text).replace(MORE_COMMENT_RE, ''));
}

/**
 * Parse and sanitize stored Typecho content once, deriving both the full HTML
 * and its plain excerpt. Content prefixed with `<!--markdown-->` is rendered
 * as Markdown; unprefixed content uses `autop()` + sanitization, matching
 * upstream Typecho.
 */
export function renderContent(text: string, maxExcerptLength = 200): RenderedContent {
  if (!text) return { html: '', plainExcerpt: '' };

  const cacheable = maxExcerptLength === 200 && text.length <= RENDER_CACHE_MAX_SOURCE_LENGTH;
  const cached = cacheable ? renderedContentCache.get(text) : undefined;
  if (cached) {
    // Refresh insertion order for LRU eviction.
    renderedContentCache.delete(text);
    renderedContentCache.set(text, cached);
    return cached;
  }

  const isMd = isMarkdownContent(text);
  const stripped = stripMarkdownPrefix(text).replace(MORE_COMMENT_RE, '');
  const html = isMd ? parseMarkdownToHtml(stripped) : parsePlainHtmlToHtml(stripped);
  const plain = stripHtmlTags(html);
  const plainExcerpt = plain.length <= maxExcerptLength
    ? plain
    : `${plain.substring(0, maxExcerptLength)}...`;
  const rendered = { html, plainExcerpt };

  if (cacheable) {
    renderedContentCache.set(text, rendered);
    if (renderedContentCache.size > RENDER_CACHE_MAX_ENTRIES) {
      const oldest = renderedContentCache.keys().next().value;
      if (oldest !== undefined) renderedContentCache.delete(oldest);
    }
  }
  return rendered;
}

export function renderCommentText(text: string, options: CommentRenderOptions = {}): string {
  if (!text) return '';

  const sanitizeOptions = buildCommentSanitizeOptions(options.htmlTagAllowed, !!options.markdown);
  if (options.markdown) {
    const html = marked.parse(normalizeReferenceDefinitions(stripMarkdownPrefix(text)), { async: false }) as string;
    return sanitizeHtml(html, sanitizeOptions);
  }

  const sanitized = sanitizeHtml(text, sanitizeOptions);
  return autop(sanitized);
}

/** Render a comment while allowing presentation-only plugin filters. */
export async function renderCommentTextFiltered(
  ctx: HookContext,
  text: string,
  options: CommentRenderOptions = {},
): Promise<string> {
  if (!text) return '';

  let source = stripMarkdownPrefix(text);
  const sanitizeOptions = buildCommentSanitizeOptions(options.htmlTagAllowed, !!options.markdown);
  let rendered: string;
  if (options.markdown) {
    const filteredSource = await applyFilterSafely(ctx, 'comment:markdown', source, {
      capabilityRuntime: ctx.capabilityRuntime,
    });
    if (typeof filteredSource === 'string') source = filteredSource;
    rendered = sanitizeHtml(marked.parse(normalizeReferenceDefinitions(source), { async: false }) as string, sanitizeOptions);
  } else {
    rendered = autop(sanitizeHtml(source, sanitizeOptions));
  }
  const filteredRendered = await applyFilterSafely(ctx, 'comment:rendered', rendered, {
    capabilityRuntime: ctx.capabilityRuntime,
  });
  return typeof filteredRendered === 'string' ? filteredRendered : rendered;
}

/**
 * Render stored Typecho content to HTML with plugin filter hooks (async).
 * Content starting with `<!--markdown-->` runs the Markdown pipeline +
 * `content:markdown` hook; non-Markdown content uses `autop()`.
 */
export async function renderMarkdownFiltered(ctx: HookContext, text: string): Promise<string> {
  if (!text) return '';

  const isMd = isMarkdownContent(text);
  let content = stripMarkdownPrefix(text).replace(MORE_COMMENT_RE, '');

  let sanitized: string;
  if (isMd) {
    const filteredContent = await applyFilter(ctx, 'content:markdown', content, {
      capabilityRuntime: ctx.capabilityRuntime,
    });
    if (typeof filteredContent === 'string') content = filteredContent;
    sanitized = parseMarkdownToHtml(content);
  } else {
    sanitized = parsePlainHtmlToHtml(content);
  }

  // Apply content:rendered filter — plugins can modify the rendered HTML
  const filteredRendered = await applyFilter(ctx, 'content:rendered', sanitized, {
    capabilityRuntime: ctx.capabilityRuntime,
  });
  if (typeof filteredRendered === 'string') sanitized = filteredRendered;

  return sanitized;
}

/**
 * Render content with <!--more--> support.
 *
 * For Markdown content, the full source is rendered first so reference-style
 * links and footnotes that span the <!--more--> boundary resolve before splitting.
 * For non-Markdown content, text before <!--more--> is rendered via `autop()`.
 */
export function renderContentExcerpt(
  text: string,
  moreText = '- Read more -',
  permalink = '#'
): string {
  if (!text) return '';

  const isMd = isMarkdownContent(text);
  const content = stripMarkdownPrefix(text);

  if (!content.includes('<!--more-->')) {
    return renderContent(text).html;
  }

  let excerptHtml: string;
  if (isMd) {
    const withPlaceholder = content.replace(MORE_COMMENT_RE, '\n\n' + MORE_PLACEHOLDER + '\n\n');
    const rendered = parseMarkdownToHtml(withPlaceholder);
    excerptHtml = rendered.split(MORE_PLACEHOLDER_RE)[0];
  } else {
    const beforeMore = content.split('<!--more-->')[0];
    excerptHtml = parsePlainHtmlToHtml(beforeMore);
  }
  return `${excerptHtml}<p class="more"><a href="${escapeHtml(permalink)}" title="${escapeHtml(moreText)}">${escapeHtml(moreText)}</a></p>`;
}

/**
 * Generate plain text excerpt from content
 */
export function generateExcerpt(text: string, maxLength = 200): string {
  return renderContent(text, maxLength).plainExcerpt;
}

/**
 * Auto-paragraph helper. Splits on blank lines and wraps each paragraph
 * in `<p>...</p>` unless it already starts with a recognised block-level
 * element. Single newlines inside a paragraph become `<br />`.
 *
 * Wrapping a chunk that already contains `<p>` / `<div>` / `<h1>` etc
 * produces invalid HTML (`<p><div>...</div></p>`); browsers tolerate it
 * but the output then breaks downstream sanitizers and CSS selectors.
 */
const BLOCK_OPEN_RE = /^\s*<(p|div|section|article|aside|header|footer|nav|figure|figcaption|blockquote|pre|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|th|td|h[1-6]|hr|details|summary|form|fieldset)\b/i;

export function autop(text: string): string {
  if (!text) return '';
  text = text.replace(/\r\n|\r/g, '\n');
  text = text.replace(/\n\n+/g, '\n\n');
  const paragraphs = text.split('\n\n');
  return paragraphs
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => {
      if (BLOCK_OPEN_RE.test(p)) return p;
      return `<p>${p.replace(/\n/g, '<br />')}</p>`;
    })
    .join('\n');
}

function buildCommentSanitizeOptions(htmlTagAllowed?: string | null, markdown = false): sanitizeHtml.IOptions {
  const cacheKey = `${markdown ? '1' : '0'}\0${htmlTagAllowed || ''}`;
  const cached = commentSanitizeOptionsCache.get(cacheKey);
  if (cached) return cached;

  const parsed = parseAllowedHtmlTags(htmlTagAllowed);
  let result: sanitizeHtml.IOptions;
  if (!parsed) {
    result = markdown ? COMMENT_MARKDOWN_OPTIONS : {
      allowedTags: [],
      allowedAttributes: {},
    };
  } else if (!markdown) {
    result = {
      allowedTags: parsed.allowedTags,
      allowedAttributes: parsed.allowedAttributes,
      // Carry the default schemes through so links survive the sanitizer.
      allowedSchemes: sanitizeHtml.defaults.allowedSchemes,
    };
  } else {
    result = {
      ...COMMENT_MARKDOWN_OPTIONS,
      allowedTags: [...new Set([...COMMENT_MARKDOWN_OPTIONS.allowedTags as string[], ...parsed.allowedTags])],
      allowedAttributes: mergeAllowedAttributes(COMMENT_MARKDOWN_OPTIONS.allowedAttributes || {}, parsed.allowedAttributes),
    };
  }

  commentSanitizeOptionsCache.set(cacheKey, result);
  if (commentSanitizeOptionsCache.size > COMMENT_SANITIZE_CACHE_MAX_ENTRIES) {
    const oldest = commentSanitizeOptionsCache.keys().next().value;
    if (oldest !== undefined) commentSanitizeOptionsCache.delete(oldest);
  }
  return result;
}

const DANGEROUS_TAG_DENYLIST = new Set([
  'script', 'style', 'svg', 'math', 'object', 'embed', 'iframe', 'frame',
  'frameset', 'applet', 'form', 'input', 'button', 'textarea', 'select',
  'meta', 'base', 'link', 'template', 'noscript', 'portal', 'title',
]);

function parseAllowedHtmlTags(htmlTagAllowed?: string | null): {
  allowedTags: string[];
  allowedAttributes: Record<string, string[]>;
} | null {
  if (!htmlTagAllowed?.trim()) return null;

  const allowedTags: string[] = [];
  const allowedAttributes: Record<string, string[]> = {};
  const tagRe = /<\s*([a-zA-Z0-9]+)([^>]*)>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(htmlTagAllowed)) !== null) {
    const tag = match[1].toLowerCase();
    if (DANGEROUS_TAG_DENYLIST.has(tag)) continue;
    allowedTags.push(tag);

    // Match either `name=` or a bare attribute name (e.g. `<a href>`).
    const attrs = [...match[2].matchAll(/([a-zA-Z0-9:-]+)(?=\s*=|\s|\/?>|$)/g)]
      .map(attr => attr[1].toLowerCase())
      .filter(attr => isSafeAttributeName(tag, attr));
    if (attrs.length > 0) {
      allowedAttributes[tag] = [...new Set([...(allowedAttributes[tag] || []), ...attrs])];
    }
  }

  return {
    allowedTags: [...new Set(allowedTags)],
    allowedAttributes,
  };
}

/**
 * Reject attribute names that are unsafe regardless of the tag they
 * appear on. Even though sanitize-html itself would normally filter
 * inline event handlers, the comment-form path lets administrators
 * declare a custom HTML allowlist via options.commentsHTMLTagAllowed —
 * a single typo there could otherwise re-enable XSS surface.
 *
 * The set deliberately leans towards over-rejection. Callers can
 * restore broader sets through plugin filters if needed.
 */
const ATTRIBUTE_GLOBAL_DENYLIST = new Set([
  'style', 'srcset', 'sandbox', 'allow', 'allowfullscreen',
  'formaction', 'action', 'background', 'dynsrc', 'lowsrc', 'ping',
  'poster', 'data',
]);

function isSafeAttributeName(tag: string, attr: string): boolean {
  if (attr.startsWith('on')) return false;
  if (attr.startsWith('xlink:') || attr.startsWith('xmlns')) return false;
  if (ATTRIBUTE_GLOBAL_DENYLIST.has(attr)) return false;
  // src is only meaningful on a small set of tags; reject elsewhere.
  if (attr === 'src' && !['img', 'audio', 'video', 'source', 'iframe'].includes(tag)) return false;
  // href is similarly restricted to anchors and (legacy) link tags.
  if (attr === 'href' && !['a', 'link', 'area'].includes(tag)) return false;
  return true;
}

function mergeAllowedAttributes(
  base: sanitizeHtml.IOptions['allowedAttributes'],
  extra: Record<string, string[]>,
): sanitizeHtml.IOptions['allowedAttributes'] {
  const merged: Record<string, string[]> = {};
  for (const [tag, attrs] of Object.entries(base || {})) {
    merged[tag] = Array.isArray(attrs) ? attrs.map(String) : [];
  }
  for (const [tag, attrs] of Object.entries(extra)) {
    merged[tag] = [...new Set([...(merged[tag] || []), ...attrs])];
  }
  return merged;
}
