import { shouldUseSecureCookie, timeSafeEqual } from '@/lib/auth';

export const CONTENT_PASSWORD_COOKIE = '__typecho_protect_password';

const MAX_UNLOCKED_ENTRIES = 20;
const COOKIE_MAX_AGE = 86_400; // 24 hours
const textEncoder = new TextEncoder();

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(message));
  return Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, '0')).join('');
}

function readCookieValue(cookieHeader: string | null, name: string): string {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    if (trimmed.slice(0, eqIndex) === name) {
      return trimmed.slice(eqIndex + 1);
    }
  }
  return '';
}

function parseUnlockedEntries(cookieHeader: string | null): Map<number, string> {
  const entries = new Map<number, string>();
  const raw = readCookieValue(cookieHeader, CONTENT_PASSWORD_COOKIE);
  if (!raw) return entries;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return entries;
  }
  for (const item of decoded.split(',')) {
    const [cidStr, sig] = item.split(':');
    if (!cidStr || !sig || !/^[1-9]\d*$/.test(cidStr) || !/^[a-f0-9]{32}$/.test(sig)) {
      continue;
    }
    const cid = Number(cidStr);
    if (Number.isSafeInteger(cid) && cid > 0) {
      entries.set(cid, sig);
    }
  }
  return entries;
}

export function hasContentPasswordCookie(cookieHeader: string | null): boolean {
  return readCookieValue(cookieHeader, CONTENT_PASSWORD_COOKIE).length > 0;
}

/**
 * Derive a deterministic per-(cid, password) HMAC signature keyed by site secret.
 * Changing the content's password automatically invalidates old cookies.
 */
export async function signContentPassword(secret: string, cid: number, password: string): Promise<string> {
  const digest = await hmacSha256Hex(secret, `content-password:${cid}:${password}`);
  return digest.slice(0, 32);
}

export async function verifyContentPasswordCookie(
  cookieHeader: string | null,
  secret: string,
  cid: number,
  password: string,
): Promise<boolean> {
  if (!cookieHeader || !secret || !password || cid <= 0) return false;
  const entries = parseUnlockedEntries(cookieHeader);
  const token = entries.get(cid);
  if (!token) return false;
  const expected = await signContentPassword(secret, cid, password);
  return timeSafeEqual(token, expected);
}

export async function buildContentPasswordCookieHeader(
  cookieHeader: string | null,
  secret: string,
  cid: number,
  password: string,
  request?: Request,
): Promise<string> {
  const entries = parseUnlockedEntries(cookieHeader);
  entries.delete(cid);
  const sig = await signContentPassword(secret, cid, password);
  entries.set(cid, sig);
  while (entries.size > MAX_UNLOCKED_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  const serialized = [...entries.entries()].map(([id, hash]) => `${id}:${hash}`).join(',');
  const secureFlag = shouldUseSecureCookie(request) ? '; Secure' : '';
  return `${CONTENT_PASSWORD_COOKIE}=${encodeURIComponent(serialized)}; Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}`;
}
