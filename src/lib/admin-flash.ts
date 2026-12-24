import type { SiteOptions } from '@/lib/options';
import { isRequestHttps, timeSafeEqual, validateAuthToken, getAuthCookies } from '@/lib/auth';
import { getDb } from '@/db';
import { env } from 'cloudflare:workers';
import { getAuthenticatedAdminUid, safeAdminRedirectUrl } from '@/lib/admin-auth';
import type { I18n, I18nMessage } from '@/lib/i18n';
import { normalizeI18nMessage, resolveI18nMessage } from '@/lib/i18n';

export const ADMIN_FLASH_COOKIE = '__typecho_admin_flash';
const FLASH_TTL_SECONDS = 90;
const MAX_MESSAGE_LENGTH = 500;
const textEncoder = new TextEncoder();

export type AdminFlashKind = 'error' | 'success';

export interface AdminFlashNotice {
  kind: AdminFlashKind;
  message: string;
}

interface AdminFlashPayload {
  uid: number;
  kind?: AdminFlashKind;
  message: string | I18nMessage;
  expiresAt: number;
}

async function digest(value: string): Promise<string> {
  const bytes = textEncoder.encode(value);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function encode(value: string): string {
  const bytes = encodeURIComponent(value).replace(/%([0-9A-F]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return btoa(bytes)
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function decode(value: string): string | null {
  try {
    const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4);
    const bytes = atob(padded);
    const escaped = Array.from(bytes, byte => `%${byte.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
    return decodeURIComponent(escaped);
  } catch {
    return null;
  }
}

function cookieValue(request: Request): string | null {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === ADMIN_FLASH_COOKIE) return rest.join('=') || null;
  }
  return null;
}

function setCookie(value: string, request: Request, maxAge: number): string {
  const secure = isRequestHttps(request) ? '; Secure' : '';
  return `${ADMIN_FLASH_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function isAdminHtmlFormRequest(request: Request): boolean {
  if (request.method.toUpperCase() !== 'POST') return false;
  const contentType = request.headers.get('content-type')?.toLowerCase() || '';
  if (!contentType.startsWith('application/x-www-form-urlencoded') &&
      !contentType.startsWith('multipart/form-data')) return false;
  const accept = request.headers.get('accept')?.toLowerCase() || '';
  return !accept.includes('application/json') && request.headers.get('x-requested-with')?.toLowerCase() !== 'xmlhttprequest';
}

export function adminFallbackForApiPath(path: string): string {
  if (path.includes('/theme-config')) return '/admin/themes';
  if (path.includes('/plugin-config')) return '/admin/plugins';
  if (path.includes('/options')) return '/admin/options-general';
  if (path.includes('/content')) return '/admin/manage-posts';
  if (path.includes('/user')) return '/admin/manage-users';
  if (path.includes('/meta') || path.includes('/tags')) return '/admin/manage-tags';
  if (path.includes('/media') || path.includes('/upload')) return '/admin/manage-medias';
  if (path.includes('/comment')) return '/admin/manage-comments';
  return '/admin';
}

export async function buildAdminFlashCookie(
  request: Request,
  options: Pick<SiteOptions, 'secret'> | null | undefined,
  uid: number,
  message: string | I18nMessage,
  kind: AdminFlashKind = 'error',
): Promise<string | null> {
  if (!options?.secret) return null;
  const payload: AdminFlashPayload = {
    uid,
    kind,
    message: normalizeAdminFlashMessage(message),
    expiresAt: Math.floor(Date.now() / 1000) + FLASH_TTL_SECONDS,
  };
  const encoded = encode(JSON.stringify(payload));
  const signature = await digest(`${options.secret}|${encoded}`);
  return setCookie(`${encoded}.${signature}`, request, FLASH_TTL_SECONDS);
}

export async function createAdminErrorRedirect(
  request: Request,
  options: SiteOptions,
  uid: number,
  message: string | I18nMessage,
  fallback: string,
  status = 303,
): Promise<Response> {
  const target = safeAdminRedirectUrl(request.headers.get('referer'), options?.siteUrl || '', fallback);
  const headers = new Headers({ Location: target });
  const cookie = await buildAdminFlashCookie(request, options, uid, message, 'error');
  if (cookie) headers.set('Set-Cookie', cookie);
  return new Response(null, { status, headers });
}

export async function createAdminSuccessRedirect(
  request: Request,
  options: Pick<SiteOptions, 'secret'> | null | undefined,
  uid: number,
  message: string | I18nMessage,
  targetUrl: string,
  status = 302,
): Promise<Response> {
  const headers = new Headers({ Location: targetUrl });
  const cookie = await buildAdminFlashCookie(request, options, uid, message, 'success');
  if (cookie) headers.set('Set-Cookie', cookie);
  return new Response(null, { status, headers });
}

export async function readAdminFlashNotice(
  request: Request,
  options: SiteOptions,
  uid: number,
  i18n?: I18n,
): Promise<AdminFlashNotice | null> {
  const value = cookieValue(request);
  if (!value || !options.secret) return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const encoded = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  const expected = await digest(`${options.secret}|${encoded}`);
  if (!timeSafeEqual(signature, expected)) return null;
  const raw = decode(encoded);
  if (!raw) return null;
  try {
    const payload = JSON.parse(raw) as AdminFlashPayload;
    if (payload.uid !== uid || payload.expiresAt < Math.floor(Date.now() / 1000)) return null;
    const kind: AdminFlashKind = payload.kind === 'success' ? 'success' : 'error';
    if (typeof payload.message === 'string') {
      return { kind, message: payload.message.slice(0, MAX_MESSAGE_LENGTH) };
    }
    const descriptor = normalizeI18nMessage(payload.message);
    const resolved = descriptor ? resolveI18nMessage(descriptor, i18n) : null;
    return resolved ? { kind, message: resolved } : null;
  } catch {
    return null;
  }
}

export async function readAdminFlash(
  request: Request,
  options: SiteOptions,
  uid: number,
  i18n?: I18n,
): Promise<string | null> {
  const notice = await readAdminFlashNotice(request, options, uid, i18n);
  return notice ? notice.message : null;
}

function normalizeAdminFlashMessage(message: string | I18nMessage): string | I18nMessage {
  if (typeof message === 'string') return message.trim().slice(0, MAX_MESSAGE_LENGTH) || 'Operation failed';
  const descriptor = normalizeI18nMessage(message);
  if (!descriptor) return 'Operation failed';
  if (JSON.stringify(descriptor).length <= MAX_MESSAGE_LENGTH) return descriptor;
  return (descriptor.fallbackText || descriptor.key).slice(0, MAX_MESSAGE_LENGTH);
}

export function clearAdminFlash(request: Request): string {
  return setCookie('', request, 0);
}

export async function getAdminUserForFlash(request: Request, options: SiteOptions): Promise<number | null> {
  const cachedUid = getAuthenticatedAdminUid(request);
  if (cachedUid !== undefined) return cachedUid;
  const { token } = getAuthCookies(request.headers.get('cookie'));
  if (!token || !options.secret) return null;
  const auth = await validateAuthToken(token, options.secret, getDb(env.DB, 'first-primary'));
  return auth?.uid ?? null;
}
