/**
 * Centralised security response-header construction.
 *
 * Splitting this out of middleware.ts lets the same builder serve both
 * normal HTML routes (full CSP) and worker-managed early responses
 * (install redirect, asset proxy) without each call site reinventing
 * directives.
 */
import { isRequestHttps } from '@/lib/auth';
import { applyFilterSafely, type HookContext } from '@/lib/plugin';
import type { I18n } from '@/lib/i18n';

/**
 * The default Content-Security-Policy. Tuned for the bundled minimal
 * theme + common embedded content (the markdown sanitizer permits embedded
 * youtube/bilibili/vimeo iframes, and gravatar URLs are images).
 *
 * Plugins that need extra origins can extend the directives via the
 * `csp:directives` filter hook instead of editing this map.
 */
export type CspDirectives = Record<string, string[]>;

export function defaultCspDirectives(): CspDirectives {
  return {
    'default-src': ["'self'"],
    'img-src': ["'self'", 'data:', 'https://www.gravatar.com', 'https:'],
    'style-src': ["'self'", "'unsafe-inline'"],
    'script-src': ["'self'", "'unsafe-inline'"],
    'font-src': ["'self'", 'data:'],
    'connect-src': ["'self'"],
    'frame-src': [
      'https://www.youtube.com',
      'https://player.bilibili.com',
      'https://player.vimeo.com',
    ],
    'frame-ancestors': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
  };
}

/**
 * Mutate a directive map: add new sources to a key, deduping. Used by
 * plugin authors via the csp:directives filter hook.
 */
export function addCspSource(directives: CspDirectives, key: string, sources: string[]): void {
  const existing = new Set(directives[key] || []);
  for (const src of sources) existing.add(src);
  directives[key] = Array.from(existing);
}

const CSP_DIRECTIVE_NAME_RE = /^[a-z0-9-]+$/i;
const CSP_INVALID_SOURCE_RE = /[;\r\n\s]/;
const MANDATORY_CSP_DIRECTIVES = ['frame-ancestors', 'base-uri', 'form-action'] as const;

export function serializeCsp(directives: CspDirectives): string {
  return Object.entries(directives)
    .filter(([key, srcs]) => CSP_DIRECTIVE_NAME_RE.test(key) && Array.isArray(srcs) && srcs.length > 0)
    .map(([key, srcs]) => {
      const validSources = srcs.filter(
        (s): s is string => typeof s === 'string' && s.length > 0 && !CSP_INVALID_SOURCE_RE.test(s),
      );
      return validSources.length > 0 ? `${key} ${validSources.join(' ')}` : '';
    })
    .filter((entry) => entry.includes(' '))
    .join('; ');
}

function ensureMandatoryDirectives(directives: CspDirectives): CspDirectives {
  const defaults = defaultCspDirectives();
  const merged: CspDirectives = { ...directives };
  for (const key of MANDATORY_CSP_DIRECTIVES) {
    const existing = merged[key];
    const hasValid = Array.isArray(existing) && existing.some(
      (s): s is string => typeof s === 'string' && s.length > 0 && !CSP_INVALID_SOURCE_RE.test(s),
    );
    if (!hasValid) {
      merged[key] = defaults[key];
    }
  }
  return merged;
}

export interface SecurityHeaderContext {
  request?: Request;
  /** Request-local translator for plugins that need localized diagnostics. */
  i18n?: I18n;
  /**
   * Set when the response is for an upload-served file. We tighten the
   * policy considerably because user-uploaded assets shouldn't be able
   * to source code from anywhere — including the site itself.
   */
  upload?: boolean;
}

/**
 * Apply the project's standard security headers to a Response. Existing
 * headers are preserved (the route handler had a chance to override
 * before us). HSTS only fires for https requests so dev http on
 * localhost still works (G8-6 / G1-8 alignment).
 */
export async function applySecurityHeaders(
  response: Response,
  secCtx: SecurityHeaderContext = {},
  pluginCtx?: HookContext,
): Promise<Response> {
  const isHttps = isRequestHttps(secCtx.request);
  const additions: Array<[string, string]> = [
    ['X-Content-Type-Options', 'nosniff'],
    ['X-Frame-Options', 'DENY'],
    ['Referrer-Policy', 'strict-origin-when-cross-origin'],
    ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'],
    ['Cross-Origin-Opener-Policy', 'same-origin'],
    ['Cross-Origin-Resource-Policy', 'same-origin'],
  ];
  if (isHttps) additions.push(['Strict-Transport-Security', 'max-age=31536000; includeSubDomains']);

  // Only build/filter CSP when the response does not already carry one —
  // avoids invoking csp:directives on cache hits and upload responses.
  if (!response.headers.has('Content-Security-Policy')) {
    let cspString: string;
    if (secCtx.upload) {
      cspString = "default-src 'none'; sandbox; style-src 'unsafe-inline'";
    } else if (pluginCtx) {
      let directives = defaultCspDirectives();
      try {
        const filtered = await applyFilterSafely(pluginCtx, 'csp:directives', directives, {
          request: secCtx.request,
          i18n: secCtx.i18n,
          capabilityRuntime: pluginCtx.capabilityRuntime,
        });
        if (filtered && typeof filtered === 'object') {
          directives = filtered as CspDirectives;
        }
      } catch {
        // Plugin failures already logged by applyFilterSafely.
      }
      cspString = serializeCsp(ensureMandatoryDirectives(directives)) || serializeCsp(defaultCspDirectives());
    } else {
      cspString = serializeCsp(defaultCspDirectives());
    }
    additions.push(['Content-Security-Policy', cspString]);
  }

  // Skip if all are already present — avoids cloning the response when
  // a previous middleware has already done the work.
  const have = (key: string) => response.headers.has(key);
  if (additions.every(([key]) => have(key))) return response;

  const headers = new Headers(response.headers);
  for (const [key, value] of additions) {
    if (!headers.has(key)) headers.set(key, value);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
