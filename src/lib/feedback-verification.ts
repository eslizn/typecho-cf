/**
 * Verify that an inbound trackback/pingback source page really links to the
 * target content before the feedback can be published.
 *
 * The pingback specification expects the consumer to fetch the source URI and
 * confirm it references the target; the previous implementation skipped that
 * step, so any unauthenticated POST could publish a comment row for an
 * arbitrary URL. The result gates storage in incoming-feedback.ts:
 * unverifiable feedback is rejected with a 4xx and no row is written. Verified
 * feedback is then `waiting` or `approved` solely according to
 * `commentsRequireModeration`.
 */
import { isSafeOutboundUrl } from '@/lib/outbound-feedback';

const VERIFY_TIMEOUT_MS = 5_000;
/** Only this much of the source document is scanned for the backlink. */
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;

/**
 * Strict SSRF guard: delegates to `isSafeOutboundUrl` so inbound feedback
 * verification enforces the exact same rules as outbound pingbacks (public
 * http/https, ports 80/443, no credentials, no single-label/internal/reserved hosts).
 */
export function isFetchableFeedbackSource(sourceUrl: string): boolean {
  return isSafeOutboundUrl(sourceUrl) !== null;
}

/** True when the source document links back to `targetUrl`. */
export async function verifyFeedbackSource(sourceUrl: string, targetUrl: string): Promise<boolean> {
  if (!isFetchableFeedbackSource(sourceUrl) || !targetUrl) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
  try {
    let currentUrl = sourceUrl;
    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      response = await fetch(currentUrl, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'user-agent': 'Typecho-CF feedback verifier',
        },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location || hop === MAX_REDIRECTS) return false;
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          return false;
        }
        if (!isFetchableFeedbackSource(nextUrl)) return false;
        currentUrl = nextUrl;
        response = null;
        continue;
      }
      break;
    }
    if (!response || !response.ok) {
      await response?.body?.cancel().catch(() => undefined);
      return false;
    }

    const body = await readCappedText(response, MAX_SOURCE_BYTES, controller.signal);
    return bodyContainsTarget(body, currentUrl, targetUrl);
  } catch {
    // Network failure, timeout, or a body that could not be read: treat the
    // source as unverified so the feedback is rejected cleanly.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function readCappedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const body = response.body;
  if (!body) return '';

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let read = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) {
    onAbort();
    throw new Error('feedback-verify-timeout');
  }
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (read < maxBytes) {
      if (signal.aborted) throw new Error('feedback-verify-timeout');
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - read;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      read += slice.byteLength;
      text += decoder.decode(slice, { stream: true });
    }
    text += decoder.decode();
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      await reader.cancel();
    } catch {
      // Stream already closed.
    }
  }
  return text;
}

const PRECEDING_URL_CHAR = /[A-Za-z0-9._~:/-]/;
const TRAILING_URL_CHAR = /[A-Za-z0-9._~:/?&=+%-]/;

function containsWithUrlBoundary(body: string, candidate: string): boolean {
  let fromIndex = 0;
  while (fromIndex <= body.length - candidate.length) {
    const idx = body.indexOf(candidate, fromIndex);
    if (idx === -1) return false;
    const before = idx > 0 ? body[idx - 1] : '';
    const afterIndex = idx + candidate.length;
    const after = afterIndex < body.length ? body[afterIndex] : '';
    const beforeOk = !before || !PRECEDING_URL_CHAR.test(before);
    const afterOk = !after || !TRAILING_URL_CHAR.test(after);
    if (beforeOk && afterOk) return true;
    fromIndex = idx + 1;
  }
  return false;
}

function bodyContainsTarget(body: string, sourceUrl: string, targetUrl: string): boolean {
  if (!body) return false;
  return urlCandidates(targetUrl, sourceUrl).some((candidate) => containsWithUrlBoundary(body, candidate));
}

/**
 * Spellings a backlink can take in the source document: absolute, absolute
 * without the trailing slash, HTML-escaped ampersands, and — only when the
 * source shares the exact same origin as the target — site-relative paths.
 */
export function urlCandidates(targetUrl: string, sourceUrl?: string): string[] {
  const candidates = new Set<string>();
  const trimmed = targetUrl.replace(/\/+$/, '');

  for (const value of new Set([targetUrl, trimmed])) {
    if (!value) continue;
    candidates.add(value);
    candidates.add(value.replace(/&/g, '&amp;'));
  }

  const origin = sourceUrl ? safeOrigin(sourceUrl) : null;
  if (origin) {
    try {
      const parsed = new URL(targetUrl);
      if (parsed.origin === origin) {
        const path = parsed.pathname;
        const pathWithSearch = `${parsed.pathname}${parsed.search}`;
        for (const rel of [path, path.replace(/\/+$/, ''), pathWithSearch, pathWithSearch.replace(/\/+$/, '')]) {
          if (!rel) continue;
          candidates.add(rel);
          candidates.add(rel.replace(/&/g, '&amp;'));
        }
      }
    } catch {
      // targetUrl was not absolute; nothing else to add.
    }
  }

  return [...candidates].filter(Boolean);
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
