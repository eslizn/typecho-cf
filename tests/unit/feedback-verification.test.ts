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
      'http://localhost/x',
      'http://localhost./x',
      'http://127.0.0.1/x',
      'http://127.0.0.1./x',
      'http://0.0.0.0/x',
      'http://10.1.2.3/x',
      'http://100.64.0.1/x',
      'http://172.16.0.1/x',
      'http://192.168.1.1/x',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/x',
      'http://db.internal/x',
      'http://printer.local/x',
    ]) {
      expect(isFetchableFeedbackSource(url), url).toBe(false);
    }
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
