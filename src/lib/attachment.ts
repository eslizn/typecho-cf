import { normalizeHttpUrl } from '@/lib/url';

export interface AttachmentMeta {
  path?: string;
  url?: string;
  name?: string;
  type?: string;
  size?: number;
  description?: string;
}

/**
 * Safely parse attachment metadata from the contents.text JSON field.
 * Returns an object with typed optional fields (path, url, name, type, size, description).
 * Never throws — returns {} on parse failure.
 */
export function parseAttachmentMeta(text: string | null | undefined): AttachmentMeta {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: AttachmentMeta = {};
    if (typeof parsed.path === 'string') result.path = parsed.path;
    if (typeof parsed.url === 'string') result.url = parsed.url;
    if (typeof parsed.name === 'string') result.name = parsed.name;
    if (typeof parsed.type === 'string') result.type = parsed.type;
    if (typeof parsed.size === 'number') result.size = parsed.size;
    if (typeof parsed.description === 'string') result.description = parsed.description;
    return result;
  } catch {
    return {};
  }
}

/** Parse attachment metadata JSON while retaining unknown/extension fields. */
export function parseRawAttachmentMeta(text: string | null | undefined): Record<string, unknown> {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return { ...(parsed as Record<string, unknown>) };
  } catch {
    return {};
  }
}

/** Validate a relative upload path segment list before accessing R2. */
export function isValidUploadRelativePath(relativePath: unknown): relativePath is string {
  if (typeof relativePath !== 'string' || !relativePath) return false;
  if (relativePath.startsWith('/') || relativePath.includes('\\') || relativePath.includes('\0') || relativePath.includes('//')) {
    return false;
  }
  const segments = relativePath.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/** Validate an R2 storage key rooted under `usr/uploads/` without traversal segments. */
export function isSafeUploadObjectPath(path: unknown): path is string {
  if (typeof path !== 'string' || !path.startsWith('usr/uploads/')) return false;
  return isValidUploadRelativePath(path.slice('usr/uploads/'.length));
}

/**
 * Resolve a safe browser-facing attachment URL.
 * Allows only `http:` / `https:` absolute URLs or single-leading-slash relative paths
 * (rejecting protocol-relative `//...`, backslashes, and control characters).
 */
export function resolveSafeMediaUrl(meta: Record<string, unknown>): string {
  const rawUrl = typeof meta.url === 'string' ? meta.url.trim() : '';
  if (rawUrl) {
    if (rawUrl.startsWith('/') && !rawUrl.startsWith('//') && !rawUrl.includes('\\') && !/[\u0000-\u001f\u007f]/.test(rawUrl)) {
      return rawUrl;
    }
    const normalized = normalizeHttpUrl(rawUrl);
    if (normalized) return normalized;
  }
  const rawPath = typeof meta.path === 'string' ? meta.path.trim().replace(/^\/+/, '') : '';
  if (rawPath && isValidUploadRelativePath(rawPath) && !/[\u0000-\u001f\u007f]/.test(rawPath)) {
    return `/${rawPath}`;
  }
  return '';
}
