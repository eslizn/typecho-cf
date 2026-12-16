import { shouldUseSecureCookie, timeSafeEqual } from '@/lib/auth';

export const UNAPPROVED_COMMENT_COOKIE = '__typecho_unapproved_comment';

const MAX_PENDING_ENTRIES = 10;
const COOKIE_MAX_AGE = 3600; // 1 hour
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

interface PendingEntry {
  cid: number;
  coid: number;
  exp: number;
  sig: string;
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

function parsePendingEntries(cookieHeader: string | null): PendingEntry[] {
  const raw = readCookieValue(cookieHeader, UNAPPROVED_COMMENT_COOKIE);
  if (!raw) return [];
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return [];
  }
  const entries: PendingEntry[] = [];
  for (const item of decoded.split(',')) {
    const parts = item.split(':');
    if (parts.length !== 4) continue;
    const [cidStr, coidStr, expStr, sig] = parts;
    if (
      !/^[1-9]\d*$/.test(cidStr)
      || !/^[1-9]\d*$/.test(coidStr)
      || !/^[1-9]\d*$/.test(expStr)
      || !/^[a-f0-9]{32}$/.test(sig)
    ) {
      continue;
    }
    entries.push({
      cid: Number(cidStr),
      coid: Number(coidStr),
      exp: Number(expStr),
      sig,
    });
  }
  return entries;
}

async function signPendingComment(secret: string, cid: number, coid: number, exp: number): Promise<string> {
  const digest = await hmacSha256Hex(secret, `unapproved-comment:${cid}:${coid}:${exp}`);
  return digest.slice(0, 32);
}

export function hasUnapprovedCommentCookie(cookieHeader: string | null): boolean {
  return readCookieValue(cookieHeader, UNAPPROVED_COMMENT_COOKIE).length > 0;
}

/**
 * Return verified, unexpired waiting comment IDs owned by this browser for `cid`.
 */
export async function getUnapprovedCommentIds(
  cookieHeader: string | null,
  secret: string,
  cid: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<number[]> {
  if (!cookieHeader || !secret || cid <= 0) return [];
  const entries = parsePendingEntries(cookieHeader);
  const validIds: number[] = [];
  const seen = new Set<number>();
  for (const entry of entries) {
    if (entry.cid !== cid || entry.exp < nowSeconds || seen.has(entry.coid)) continue;
    const expected = await signPendingComment(secret, entry.cid, entry.coid, entry.exp);
    if (timeSafeEqual(entry.sig, expected)) {
      seen.add(entry.coid);
      validIds.push(entry.coid);
    }
  }
  return validIds;
}

export async function buildUnapprovedCommentCookieHeader(
  cookieHeader: string | null,
  secret: string,
  cid: number,
  coid: number,
  request?: Request,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const existing = parsePendingEntries(cookieHeader)
    .filter(entry => entry.exp >= nowSeconds && !(entry.cid === cid && entry.coid === coid));
  const exp = nowSeconds + COOKIE_MAX_AGE;
  const sig = await signPendingComment(secret, cid, coid, exp);
  existing.push({ cid, coid, exp, sig });
  const trimmed = existing.slice(-MAX_PENDING_ENTRIES);
  const serialized = trimmed.map(e => `${e.cid}:${e.coid}:${e.exp}:${e.sig}`).join(',');
  const secureFlag = shouldUseSecureCookie(request) ? '; Secure' : '';
  return `${UNAPPROVED_COMMENT_COOKIE}=${encodeURIComponent(serialized)}; Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}`;
}
