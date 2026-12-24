/**
 * Guards for the pingback/trackback backlink check.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isFetchableFeedbackSource, urlCandidates, verifyFeedbackSource } from '@/lib/feedback-verification';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isFetchableFeedbackSource', () => {
  it('accepts public http(s) hosts', () => {
    expect(isFetchableFeedbackSource('https://example.com/post')).toBe(true);
    expect(isFetchableFeedbackSource('http://example.com/post')).toBe(true);
  });

  it('refuses non-http schemes, loopback, private/CGNAT ranges, trailing dots, IPv6, and internal names', () => {
    for (const url of [
      'ftp://example.com/x',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@example.com/post',
      'https://example.com:8080/post',
      'http://intranet/x',
      'http://service.home.arpa/x',
      'http://localhost/x',
      'http://localhost./x',
      'http://127.0.0.1/x',
      'http://127.0.0.1./x',
      'http://0.0.0.0/x',
      'http://10.1.2.3/x',
      'http://100.64.0.1/x',
      'http://172.16.0.1/x',
      'http://192.0.0.1/x',
      'http://192.0.2.1/x',
      'http://192.168.1.1/x',
      'http://198.18.0.1/x',
      'http://198.51.100.1/x',
      'http://203.0.113.1/x',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/x',
      'http://db.internal/x',
      'http://printer.local/x',
    ]) {
      expect(isFetchableFeedbackSource(url), url).toBe(false);
    }
  });
});

describe('verifyFeedbackSource boundaries and caps', () => {
  it('does not treat /post/10 as a backlink to /post/1', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('<a href="https://example.com/post/10">other</a>', { status: 200 }),
    ));
    expect(await verifyFeedbackSource('https://source.test/a', 'https://example.com/post/1')).toBe(false);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('<a href="https://example.com/post/1#top">exact</a>', { status: 200 }),
    ));
    expect(await verifyFeedbackSource('https://source.test/a', 'https://example.com/post/1')).toBe(true);
  });

  it('slices oversized response chunks at MAX_SOURCE_BYTES', async () => {
    const padding = 'x'.repeat(256 * 1024);
    const payload = `${padding}<a href="https://example.com/post/1">late</a>`;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      },
    }), { status: 200 })));
    expect(await verifyFeedbackSource('https://source.test/large', 'https://example.com/post/1')).toBe(false);
  });
});

describe('urlCandidates', () => {
  it('excludes site-relative paths when source and target origins differ', () => {
    const candidates = urlCandidates('https://example.com/a?x=1&y=2', 'https://source.test/post');

    expect(candidates).toContain('https://example.com/a?x=1&y=2');
    expect(candidates).toContain('https://example.com/a?x=1&amp;y=2');
    expect(candidates).not.toContain('/a?x=1&y=2');
    expect(candidates).not.toContain('/a');
  });

  it('includes site-relative paths when source and target share the same origin', () => {
    const candidates = urlCandidates('https://example.com/a?x=1&y=2', 'https://example.com/post');

    expect(candidates).toContain('https://example.com/a?x=1&y=2');
    expect(candidates).toContain('https://example.com/a?x=1&amp;y=2');
    expect(candidates).toContain('/a?x=1&y=2');
    expect(candidates).toContain('/a');
  });
});

describe('verifyFeedbackSource', () => {
  it('blocks redirects to private or loopback addresses', async () => {
    const fetchMock = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1/internal' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const verified = await verifyFeedbackSource('https://source.example/post', 'https://blog.example/archives/1/');
    expect(verified).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('follows public redirects and verifies the backlink at the final destination', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, {
        status: 302,
        headers: { location: 'https://source.example/final' },
      }))
      .mockResolvedValueOnce(new Response('<a href="https://blog.example/archives/1/">link</a>', {
        status: 200,
      }));
    vi.stubGlobal('fetch', fetchMock);

    const verified = await verifyFeedbackSource('https://source.example/start', 'https://blog.example/archives/1/');
    expect(verified).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
