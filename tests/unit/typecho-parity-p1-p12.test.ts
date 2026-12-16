/**
 * Unit tests covering confirmed Typecho upstream parity items P2, P3, P4, P7, P8, P9, P11.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  buildContentPasswordCookieHeader,
  hasContentPasswordCookie,
  verifyContentPasswordCookie,
} from '@/lib/content-password';
import {
  buildUnapprovedCommentCookieHeader,
  getUnapprovedCommentIds,
  hasUnapprovedCommentCookie,
} from '@/lib/pending-comment';
import { buildCommentAntiSpamScript } from '@/lib/comment-antispam';
import { renderContent, renderMarkdown } from '@/lib/markdown';
import {
  buildCategoryDirectoryMap,
  buildCategoryTree,
  flattenCategoryTree,
  getCategoryDescendantMids,
  isInvalidCategoryParent,
} from '@/lib/category-tree';
import {
  buildAdminFlashCookie,
  createAdminSuccessRedirect,
  readAdminFlashNotice,
} from '@/lib/admin-flash';
import { getDayBounds, getYearBounds } from '@/lib/timezone';
import { compilePermalinkPattern, renderPermalinkPattern } from '@/lib/permalink-pattern';
import { buildCategoryLink, buildPermalink } from '@/lib/content';
import { isContentPathAllowed, isDateArchivePath, ATTACHMENT_PATH } from '@/lib/content-path';
import { isCacheablePublicPath } from '@/lib/cache';
import { resolveRequestTarget } from '@/lib/request-bootstrap';
import {
  discoverPingbackEndpoint,
  dispatchOutboundPingbacks,
  extractExternalLinks,
  isSafeOutboundUrl,
  sendPingback,
} from '@/lib/outbound-feedback';

describe('P2: signed content password cookie', () => {
  const secret = 'test-secret-key';

  it('builds and verifies signed HttpOnly cookie across multiple cids and rejects tampering', async () => {
    const httpsReq = new Request('https://example.com/api/content-password', { method: 'POST' });
    const cookie1 = await buildContentPasswordCookieHeader(null, secret, 10, 'alpha-pass', httpsReq);
    expect(cookie1).toContain('HttpOnly');
    expect(cookie1).toContain('SameSite=Lax');
    expect(cookie1).toContain('Secure');

    const header1 = cookie1.split(';')[0];
    expect(hasContentPasswordCookie(header1)).toBe(true);
    expect(await verifyContentPasswordCookie(header1, secret, 10, 'alpha-pass')).toBe(true);
    expect(await verifyContentPasswordCookie(header1, secret, 10, 'wrong-pass')).toBe(false);
    expect(await verifyContentPasswordCookie(header1, 'other-secret', 10, 'alpha-pass')).toBe(false);
    expect(await verifyContentPasswordCookie(header1, secret, 11, 'alpha-pass')).toBe(false);

    // Unlock a second post and preserve the first
    const cookie2 = await buildContentPasswordCookieHeader(header1, secret, 20, 'beta-pass');
    const header2 = cookie2.split(';')[0];
    expect(await verifyContentPasswordCookie(header2, secret, 10, 'alpha-pass')).toBe(true);
    expect(await verifyContentPasswordCookie(header2, secret, 20, 'beta-pass')).toBe(true);
  });
});

describe('P3: signed pending comment cookie and dynamic anti-spam JS', () => {
  const secret = 'comment-secret';

  it('stores, merges, and verifies pending comment IDs per cid', async () => {
    const c1 = await buildUnapprovedCommentCookieHeader(null, secret, 5, 101);
    const h1 = c1.split(';')[0];
    expect(hasUnapprovedCommentCookie(h1)).toBe(true);
    expect(await getUnapprovedCommentIds(h1, secret, 5)).toEqual([101]);
    expect(await getUnapprovedCommentIds(h1, secret, 6)).toEqual([]);
    expect(await getUnapprovedCommentIds(h1, 'wrong-secret', 5)).toEqual([]);

    const c2 = await buildUnapprovedCommentCookieHeader(h1, secret, 5, 102);
    const h2 = c2.split(';')[0];
    expect(await getUnapprovedCommentIds(h2, secret, 5)).toEqual([101, 102]);
  });

  it('generates safe anti-spam injection script without leaking raw HTML tags', () => {
    const script = buildCommentAntiSpamScript('tok</script>123');
    expect(script).toContain('comment-form');
    expect(script).not.toContain('</script>');
  });
});

describe('P4: Markdown vs autop dispatch, footnotes, and display math', () => {
  it('dispatches <!--markdown--> through Markdown and plain text through autop()', () => {
    const md = renderContent('<!--markdown-->**Bold** text\n\nSecond paragraph');
    expect(md.html).toContain('<strong>Bold</strong>');

    const plain = renderContent('**Literal stars**\n\nSecond paragraph<script>alert(1)</script>');
    expect(plain.html).toContain('<p>**Literal stars**</p>');
    expect(plain.html).toContain('<p>Second paragraph</p>');
    expect(plain.html).not.toContain('<script>');
  });

  it('renders footnotes and preserves display math $$...$$ without corrupting underscores', () => {
    const html = renderMarkdown('Hello[^note1] world.\n\n$$\nx_1 + x_2 = y_3\n$$\n\n[^note1]: Footnote body.');
    expect(html).toContain('fnref-1');
    expect(html).toContain('fn-1');
    expect(html).toContain('Footnote body.');
    expect(html).toContain('x_1 + x_2 = y_3');
    expect(html).not.toContain('<em>');
  });
});

describe('P7: cycle-safe category tree helpers', () => {
  const rows = [
    { mid: 1, name: 'Tech', slug: 'tech', parent: 0, order: 1 },
    { mid: 2, name: 'Web', slug: 'web', parent: 1, order: 1 },
    { mid: 3, name: 'Astro', slug: 'astro', parent: 2, order: 1 },
    { mid: 4, name: 'Life', slug: 'life', parent: 0, order: 2 },
  ];

  it('flattens tree with depth, directory paths, and descendant closure', () => {
    const flat = flattenCategoryTree(rows);
    expect(flat.map((n) => [n.item.mid, n.depth, n.directory])).toEqual([
      [1, 0, 'tech'],
      [2, 1, 'tech/web'],
      [3, 2, 'tech/web/astro'],
      [4, 0, 'life'],
    ]);
    expect(getCategoryDescendantMids(rows, 1)).toEqual([1, 2, 3]);
    expect(buildCategoryDirectoryMap(rows).get(3)).toBe('tech/web/astro');
  });

  it('rejects self-parent, nonexistent parent, and cyclic parent assignments without infinite loops', () => {
    expect(isInvalidCategoryParent(rows, 1, 1)).toBe(true);
    expect(isInvalidCategoryParent(rows, 1, 3)).toBe(true);
    expect(isInvalidCategoryParent(rows, 1, 999)).toBe(true);
    expect(isInvalidCategoryParent(rows, 3, 4)).toBe(false);
    expect(isInvalidCategoryParent(rows, 3, 0)).toBe(false);

    const cyclic = [
      { mid: 10, name: 'A', slug: 'a', parent: 11, order: 1 },
      { mid: 11, name: 'B', slug: 'b', parent: 10, order: 2 },
    ];
    expect(buildCategoryTree(cyclic)).toHaveLength(2);
  });
});

describe('P8: admin flash success & error notices', () => {
  it('round-trips success and error flash notices with signed cookies', async () => {
    const secret = 'flash-secret';
    const postReq = new Request('https://example.com/api/admin/content', { method: 'POST' });
    const okCookie = await buildAdminFlashCookie(postReq, { secret }, 1, 'Saved successfully.', 'success');
    const errCookie = await buildAdminFlashCookie(postReq, { secret }, 1, 'Invalid input.', 'error');
    expect(okCookie).not.toBeNull();
    expect(errCookie).not.toBeNull();

    const okGet = new Request('https://example.com/admin/manage-posts', {
      headers: { cookie: okCookie!.split(';')[0] },
    });
    const errGet = new Request('https://example.com/admin/manage-posts', {
      headers: { cookie: errCookie!.split(';')[0] },
    });

    expect(await readAdminFlashNotice(okGet, { secret } as any, 1)).toEqual({
      kind: 'success',
      message: 'Saved successfully.',
    });
    expect(await readAdminFlashNotice(errGet, { secret } as any, 1)).toEqual({
      kind: 'error',
      message: 'Invalid input.',
    });
    expect(await readAdminFlashNotice(okGet, { secret } as any, 2)).toBeNull();

    const redirectRes = await createAdminSuccessRedirect(
      postReq,
      { secret },
      1,
      'Published!',
      '/admin/manage-posts',
    );
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe('/admin/manage-posts');
    expect(redirectRes.headers.get('set-cookie')).toContain('__typecho_admin_flash=');
  });
});

describe('P9: date archives, {directory} permalinks, upstream pagination, attachment paths', () => {
  it('computes accurate year and day bounds in configured timezones', () => {
    const year2026 = getYearBounds(2026, 'UTC');
    expect(year2026.start).toBe(Date.UTC(2026, 0, 1) / 1000);
    expect(year2026.end).toBe(Date.UTC(2027, 0, 1) / 1000);

    const dayBounds = getDayBounds(2026, 2, 29, 'UTC'); // 2026 is not a leap year
    expect(dayBounds.start).toBeNull();

    const validDay = getDayBounds(2024, 2, 29, 'UTC'); // 2024 is a leap year
    expect(validDay.start).toBe(Date.UTC(2024, 1, 29) / 1000);
    expect(validDay.end).toBe(Date.UTC(2024, 2, 1) / 1000);
  });

  it('compiles, renders, and matches {directory} permalink patterns', () => {
    expect(renderPermalinkPattern('/category/{directory}/', 'category', { directory: 'tech/web' }))
      .toBe('/category/tech/web/');
    const catRegex = compilePermalinkPattern('/category/{directory}/', 'category');
    expect(catRegex?.exec('/category/tech/web/')?.groups?.directory).toBe('tech/web');

    expect(buildCategoryLink('web', 'https://example.com', '/category/{directory}/', 2, 'tech/web'))
      .toBe('https://example.com/category/tech/web/');
    expect(buildPermalink(
      { cid: 1, slug: 'hello', type: 'post', created: 1_700_000_000, category: 'web', directory: 'tech/web' },
      'https://example.com',
      '/{directory}/{slug}.html',
    )).toBe('https://example.com/tech/web/hello.html');
  });

  it('resolves comment-page-N and upstream /category|tag|author|search/{param}/{N}/ URLs', () => {
    const locals1: any = {};
    const t1 = resolveRequestTarget(new Request('https://example.com/archives/42/comment-page-3/'), locals1);
    expect(locals1._commentPage).toBe(3);
    expect(t1.effectivePath).toBe('/archives/42');
    expect(t1.effectiveUrl.searchParams.get('commentPage')).toBe('3');

    const locals2: any = {};
    const t2 = resolveRequestTarget(new Request('https://example.com/category/tech/2/'), locals2);
    expect(locals2._page).toBe(2);
    expect(t2.effectivePath).toBe('/category/tech/');

    const locals3: any = {};
    const t3 = resolveRequestTarget(new Request('https://example.com/tag/astro/4'), locals3);
    expect(locals3._page).toBe(4);
    expect(t3.effectivePath).toBe('/tag/astro/');
  });

  it('allows and caches yearly/daily date archives and attachment detail pages', () => {
    expect(isDateArchivePath('/2026/')).toBe(true);
    expect(isDateArchivePath('/2026/03/')).toBe(true);
    expect(isDateArchivePath('/2026/03/15/')).toBe(true);
    expect(ATTACHMENT_PATH.test('/attachment/42/')).toBe(true);

    const opts = { permalinkPattern: '/archives/{slug}.html', pagePattern: '/pages/{slug}/', categoryPattern: '/cat/{slug}/' };
    expect(isContentPathAllowed('/2026/', opts)).toBe(true);
    expect(isContentPathAllowed('/2026/03/15/', opts)).toBe(true);
    expect(isContentPathAllowed('/attachment/42/', opts)).toBe(true);
    expect(isCacheablePublicPath('/2026/', opts)).toBe(true);
    expect(isCacheablePublicPath('/2026/03/15/', opts)).toBe(true);
    expect(isCacheablePublicPath('/attachment/42/', opts)).toBe(true);
  });
});

describe('P11: outbound Pingback SSRF guard and XML-RPC delivery', () => {
  it('blocks private, loopback, metadata, IPv6, non-standard ports, and credentials', () => {
    const blocked = [
      'http://localhost/ping',
      'http://sub.localhost/ping',
      'http://127.0.0.1/ping',
      'http://10.0.0.1/ping',
      'http://172.16.0.1/ping',
      'http://192.168.1.1/ping',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/ping',
      'http://[::1]/ping',
      'http://2130706433/ping',
      'http://0x7f000001/ping',
      'http://0177.0.0.1/ping',
      'http://metadata/computeMetadata',
      'https://user:pass@example.com/ping',
      'https://example.com:8443/ping',
      'ftp://example.com/file',
    ];
    for (const url of blocked) {
      expect(isSafeOutboundUrl(url), `expected ${url} to be blocked`).toBeNull();
    }
    expect(isSafeOutboundUrl('https://remote.example.org/post/1')).not.toBeNull();
    expect(isSafeOutboundUrl('http://remote.example.org:80/post/1')).not.toBeNull();
  });

  it('extracts unique external safe links skipping same-origin URLs', () => {
    const html = `
      <a href="https://mysite.example/local">Local</a>
      <a href="https://remote.example/a#sec">Remote A</a>
      <a href="https://remote.example/a#other">Dup A</a>
      <a href="http://127.0.0.1/internal">Internal</a>
      <a href="https://peer.example/post?x=1&amp;y=2">Peer</a>
    `;
    expect(extractExternalLinks(html, 'https://mysite.example')).toEqual([
      'https://remote.example/a',
      'https://peer.example/post?x=1&y=2',
    ]);
  });

  it('discovers X-Pingback and <link rel="pingback">, blocks unsafe redirects, and sends XML-RPC pingback.ping', async () => {
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://peer.example/header-post') {
        return new Response('<html></html>', {
          status: 200,
          headers: { 'X-Pingback': 'https://peer.example/xmlrpc', 'Content-Type': 'text/html' },
        });
      }
      if (url === 'https://peer.example/link-post') {
        return new Response('<html><head><link rel="pingback" href="/api/pingback" /></head></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url === 'https://peer.example/ssrf-redirect') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      if (url === 'https://peer.example/xmlrpc' || url === 'https://peer.example/api/pingback') {
        expect(init?.method).toBe('POST');
        expect(String(init?.body)).toContain('<methodName>pingback.ping</methodName>');
        return new Response('<methodResponse><params><param><value><string>ok</string></value></param></params></methodResponse>', {
          status: 200,
          headers: { 'Content-Type': 'text/xml' },
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    expect(await discoverPingbackEndpoint('https://peer.example/header-post', mockFetch))
      .toBe('https://peer.example/xmlrpc');
    expect(await discoverPingbackEndpoint('https://peer.example/link-post', mockFetch))
      .toBe('https://peer.example/api/pingback');
    expect(await discoverPingbackEndpoint('https://peer.example/ssrf-redirect', mockFetch))
      .toBeNull();

    expect(await sendPingback('https://blog.example/archives/1/', 'https://peer.example/header-post', mockFetch))
      .toBe(true);

    const sent = await dispatchOutboundPingbacks({
      sourceUrl: 'https://blog.example/archives/1/',
      contentText: '<!--markdown-->See [header](https://peer.example/header-post) and [link](https://peer.example/link-post) and [bad](http://127.0.0.1/x).',
      siteUrl: 'https://blog.example',
      fetchImpl: mockFetch,
    });
    expect(sent).toBe(2);
  });
});
