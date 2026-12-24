/**
 * Outbound Pingback discovery and delivery with strict SSRF protection.
 *
 * When a public post/page with allowPing='1' is published, extracts external
 * links, discovers each target's Pingback endpoint (via X-Pingback header or
 * <link rel="pingback">), and sends an XML-RPC pingback.ping call.
 *
 * Every outbound URL — initial target, redirect hop, and discovered endpoint —
 * must pass the SSRF guard (public http/https, standard ports 80/443, no
 * credentials, no localhost/private/link-local/loopback/reserved IPs).
 */
import { renderContent } from '@/lib/markdown';

const MAX_OUTBOUND_LINKS = 10;
const MAX_REDIRECT_HOPS = 3;
const FETCH_TIMEOUT_MS = 4000;
const MAX_HTML_INSPECT_BYTES = 64 * 1024;

function isPrivateOrReservedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function parseStrictIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isDisallowedHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.home.arpa')
  ) {
    return true;
  }

  // Reject raw IPv6 literals outright for outbound pingbacks: prevents ::1,
  // fc00::/7, fe80::/10, and ::ffff:127.0.0.1 bypasses.
  if (host.includes(':')) return true;

  // Reject integer / hex / octal shorthand IPv4 encodings (e.g. 2130706433, 0x7f000001).
  if (/^(?:0x[\da-f]+|\d+)$/i.test(host)) return true;

  // Reject single-label hostnames (e.g. `metadata`, `db`, `redis`).
  if (!host.includes('.')) return true;

  // Check dotted IPv4 (including weird octal/hex dotted forms).
  if (/^[\da-fx.]+$/i.test(host) && host.split('.').every((seg) => /^(?:0x[\da-f]+|\d+)$/i.test(seg))) {
    const ipv4 = parseStrictIpv4(host);
    if (!ipv4) return true; // malformed/octal/hex IPv4
    return isPrivateOrReservedIpv4(ipv4);
  }

  return false;
}

/**
 * Validate that a URL is safe for server-initiated outbound HTTP requests.
 */
export function isSafeOutboundUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  const port = parsed.port;
  if (port) {
    const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
    if (port !== defaultPort) return null;
  }

  if (isDisallowedHostname(parsed.hostname)) return null;
  return parsed;
}

function decodeHtmlAttrEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&#x26;/gi, '&')
    .replace(/&#38;/g, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

/**
 * Extract up to `limit` unique external, SSRF-safe http(s) links from rendered HTML.
 */
export function extractExternalLinks(
  html: string,
  siteUrl: string,
  limit = MAX_OUTBOUND_LINKS,
): string[] {
  let siteOrigin = '';
  try {
    siteOrigin = new URL(siteUrl).origin;
  } catch {
    siteOrigin = '';
  }

  const seen = new Set<string>();
  const links: string[] = [];
  const anchorRegex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const match of html.matchAll(anchorRegex)) {
    const rawHref = decodeHtmlAttrEntities((match[1] ?? match[2] ?? match[3] ?? '').trim());
    if (!rawHref) continue;
    const safe = isSafeOutboundUrl(rawHref);
    if (!safe) continue;
    if (siteOrigin && safe.origin === siteOrigin) continue;
    safe.hash = '';
    const normalized = safe.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    links.push(normalized);
    if (links.length >= limit) break;
  }
  return links;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function fetchWithSsrfGuard(
  rawUrl: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<{ response: Response; finalUrl: string } | null> {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const safe = isSafeOutboundUrl(currentUrl);
    if (!safe) return null;

    const response = await fetchImpl(safe.toString(), {
      ...init,
      redirect: 'manual',
      signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_REDIRECT_HOPS) return null;
      try {
        currentUrl = new URL(location, safe).toString();
      } catch {
        return null;
      }
      continue;
    }

    return { response, finalUrl: safe.toString() };
  }
  return null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      out += decoder.decode(slice, { stream: true });
      total += slice.byteLength;
    }
    out += decoder.decode();
  } finally {
    try {
      await reader.cancel();
    } catch {}
  }
  return out;
}

function extractPingbackLinkFromHtml(html: string, baseUrl: string): string | null {
  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const relMatch = tag.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const relValue = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '').toLowerCase();
    if (!relValue.split(/\s+/).includes('pingback')) continue;
    const hrefMatch = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const rawHref = decodeHtmlAttrEntities((hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim());
    if (!rawHref) continue;
    try {
      return new URL(rawHref, baseUrl).toString();
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Discover a target page's Pingback XML-RPC endpoint via X-Pingback header or HTML <link rel="pingback">.
 */
export async function discoverPingbackEndpoint(
  targetUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const fetched = await fetchWithSsrfGuard(
      targetUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
          'User-Agent': 'Typecho-CF Pingback/1.0',
        },
      },
      fetchImpl,
    );
    if (!fetched) return null;
    if (!fetched.response.ok) {
      await fetched.response.body?.cancel().catch(() => undefined);
      return null;
    }

    const headerEndpoint = fetched.response.headers.get('x-pingback')?.trim();
    if (headerEndpoint) {
      await fetched.response.body?.cancel().catch(() => undefined);
      try {
        const resolved = new URL(headerEndpoint, fetched.finalUrl).toString();
        return isSafeOutboundUrl(resolved)?.toString() ?? null;
      } catch {
        return null;
      }
    }

    const contentType = (fetched.response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('html') && !contentType.includes('xhtml')) {
      await fetched.response.body?.cancel().catch(() => undefined);
      return null;
    }

    const snippet = await readBoundedText(fetched.response, MAX_HTML_INSPECT_BYTES);
    const linkEndpoint = extractPingbackLinkFromHtml(snippet, fetched.finalUrl);
    if (!linkEndpoint) return null;
    return isSafeOutboundUrl(linkEndpoint)?.toString() ?? null;
  } catch {
    return null;
  }
}

/**
 * Send a single XML-RPC pingback.ping notification.
 */
export async function sendPingback(
  sourceUri: string,
  targetUri: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const safeSource = isSafeOutboundUrl(sourceUri);
  const safeTarget = isSafeOutboundUrl(targetUri);
  if (!safeSource || !safeTarget) return false;

  try {
    const endpoint = await discoverPingbackEndpoint(safeTarget.toString(), fetchImpl);
    if (!endpoint) return false;

    const xmlBody = `<?xml version="1.0" encoding="UTF-8"?>`
      + `<methodCall>`
      + `<methodName>pingback.ping</methodName>`
      + `<params>`
      + `<param><value><string>${escapeXml(safeSource.toString())}</string></value></param>`
      + `<param><value><string>${escapeXml(safeTarget.toString())}</string></value></param>`
      + `</params>`
      + `</methodCall>`;

    const fetched = await fetchWithSsrfGuard(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          'User-Agent': 'Typecho-CF Pingback/1.0',
        },
        body: xmlBody,
      },
      fetchImpl,
    );
    if (!fetched || !fetched.response.ok) return false;
    const responseText = await readBoundedText(fetched.response, 8192);
    return !/<fault\b/i.test(responseText);
  } catch {
    return false;
  }
}

/**
 * Render content, extract external links, and send Pingbacks to discovered endpoints.
 * Never throws; intended for non-blocking background execution via waitUntil().
 */
export async function dispatchOutboundPingbacks(params: {
  sourceUrl: string;
  contentText: string;
  siteUrl: string;
  fetchImpl?: typeof fetch;
}): Promise<number> {
  const safeSource = isSafeOutboundUrl(params.sourceUrl);
  if (!safeSource) return 0;

  const renderedHtml = renderContent(params.contentText || '').html;
  const externalLinks = extractExternalLinks(renderedHtml, params.siteUrl, MAX_OUTBOUND_LINKS);
  if (externalLinks.length === 0) return 0;

  const fetchImpl = params.fetchImpl ?? fetch;
  const results = await Promise.allSettled(
    externalLinks.map((target) => sendPingback(safeSource.toString(), target, fetchImpl)),
  );
  return results.filter((r) => r.status === 'fulfilled' && r.value).length;
}
