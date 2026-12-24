import { eq } from 'drizzle-orm';
import type { Database } from '@/db';
import { schema } from '@/db';
import { REQUEST_BODY_LIMITS } from '@/lib/constants';
import { InputError, inputErrorResponse, readBoundedFormData, readBoundedJson } from '@/lib/input';
import { i18nMessage, type I18n } from '@/lib/i18n';
import { textError } from '@/lib/http';

// Typecho user groups: administrator(0), editor(1), contributor(2), subscriber(3), visitor(4)
export const UserGroup = {
  administrator: 'administrator',
  editor: 'editor',
  contributor: 'contributor',
  subscriber: 'subscriber',
  visitor: 'visitor',
} as const;

export type UserGroupType = typeof UserGroup[keyof typeof UserGroup];

const groupHierarchy: Record<string, number> = {
  administrator: 0,
  editor: 1,
  contributor: 2,
  subscriber: 3,
  visitor: 4,
};

/**
 * Check if a user passes a certain group level
 * Lower number = higher privilege
 */
export function hasPermission(userGroup: string, requiredGroup: string, strict = false): boolean {
  if (!Object.prototype.hasOwnProperty.call(groupHierarchy, requiredGroup)) {
    return false;
  }
  const userLevel = Object.prototype.hasOwnProperty.call(groupHierarchy, userGroup)
    ? groupHierarchy[userGroup]
    : 4;
  const requiredLevel = groupHierarchy[requiredGroup];
  return strict ? userLevel === requiredLevel : userLevel <= requiredLevel;
}

/**
 * Ownership check with automatic admin override.
 *
 * `canManageResource(user, resource)` returns true when either:
 *   - the user is an administrator or an editor (Typecho's editor role manages
 *     every post and page, not just their own), or
 *   - the resource's owner id equals the user's uid.
 *
 * Prefer this over open-coding the pattern at API boundaries — it
 * centralises the admin-override rule so tightening (e.g. a
 * super-admin-only override) can happen in one place.
 */
export function canManageResource(
  user: { uid: number; group?: string | null },
  resource: { authorId?: number | null; ownerId?: number | null },
): boolean {
  const group = user.group || 'visitor';
  if (hasPermission(group, 'editor')) return true;
  const owner = resource.authorId ?? resource.ownerId ?? -1;
  return owner === user.uid;
}

/**
 * PBKDF2 iteration count for new hashes.
 *
 * Capped at 100,000 because Cloudflare Workers' Web Crypto rejects higher
 * PBKDF2 iteration counts in production (workerd#1346). OWASP recommends
 * 600,000 for PBKDF2-SHA256; we cannot reach that on this runtime.
 *
 * `verifyPassword` still honours the count embedded in a stored hash when it
 * is ≤ this value. Counts above the cap return `needs_reset` (they cannot be
 * verified on Workers). `passwordHashNeedsRehash` flags weaker hashes for
 * transparent upgrade after the next successful login.
 */
export const PBKDF2_ITERATIONS = 100_000;

/**
 * Hash a password using PBKDF2 with a random salt (Cloudflare Workers compatible).
 * Output format: $PBKDF2$iterations$salt$hash
 */
export async function hashPassword(password: string): Promise<string> {
  const iterations = PBKDF2_ITERATIONS;
  const salt = generateSalt(16);
  const hash = await pbkdf2Hash(password, salt, iterations);
  return `$PBKDF2$${iterations}$${salt}$${hash}`;
}

const textEncoder = new TextEncoder();

/**
 * Detect whether a stored PBKDF2 hash uses fewer iterations than the current
 * default. The login route uses this to opportunistically upgrade weaker
 * hashes without forcing a password reset.
 */
export function passwordHashNeedsRehash(storedHash: string): boolean {
  if (!storedHash.startsWith('$PBKDF2$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 5) return false;
  if (!/^[1-9]\d*$/.test(parts[2])) return false;
  const iter = Number(parts[2]);
  if (!Number.isSafeInteger(iter)) return false;
  return iter < PBKDF2_ITERATIONS;
}

/**
 * Verify a password against a stored hash.
 *
 * @returns `true` if the password matches, `'wrong_password'` if it doesn't,
 *          or `'needs_reset'` if the stored hash cannot be verified on this
 *          runtime (legacy formats, or PBKDF2 iterations above the Workers cap).
 */
export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<true | 'wrong_password' | 'needs_reset'> {
  if (storedHash.startsWith('$PBKDF2$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 5) return 'wrong_password';
    if (!/^[1-9]\d*$/.test(parts[2])) return 'wrong_password';
    const iterations = Number(parts[2]);
    const salt = parts[3];
    const hash = parts[4];
    if (!Number.isSafeInteger(iterations) || !salt || !hash) return 'wrong_password';
    // Production Workers throw on PBKDF2 iterations above the platform cap;
    // force a reset instead of surfacing a 500 on login.
    if (iterations > PBKDF2_ITERATIONS) return 'needs_reset';
    const computed = await pbkdf2Hash(password, salt, iterations);
    return timeSafeEqual(hash, computed) ? true : 'wrong_password';
  }
  // Legacy hash formats — password verification not possible, force reset
  if (storedHash.startsWith('$SHA256$') ||
      storedHash.startsWith('$PHPASS$') ||
      storedHash.startsWith('$MD5$') ||
      storedHash.startsWith('$LEGACY$')) {
    return 'needs_reset';
  }
  return 'wrong_password';
}

/**
 * Generate auth token for cookie
 */
export async function generateAuthToken(uid: number, authCode: string, secret: string): Promise<string> {
  const payload = `${uid}:${authCode}`;
  const hash = await sha256(secret + payload);
  return `${uid}:${hash}`;
}

/**
 * Validate auth token from cookie
 */
export async function validateAuthToken(
  token: string,
  secret: string,
  db: Database
): Promise<{ uid: number; user: typeof schema.users.$inferSelect } | null> {
  const parts = token.split(':');
  if (parts.length !== 2) return null;

  const rawUid = parts[0];
  const hash = parts[1];
  if (!/^[1-9]\d*$/.test(rawUid) || !hash) return null;

  const uid = Number(rawUid);
  if (!Number.isSafeInteger(uid)) return null;

  const user = await db.query.users.findFirst({
    where: eq(schema.users.uid, uid),
  });

  if (!user || !user.authCode) return null;

  // Reject reset tokens during normal auth — they can't be valid sessions
  if (user.authCode.startsWith('reset:')) return null;

  const expected = await sha256(secret + `${uid}:${user.authCode}`);
  if (!timeSafeEqual(hash, expected)) return null;

  return { uid, user };
}

/**
 * Generate a CSRF security token (matches Typecho's Security widget),
 * salted with the current 1-hour bucket so tokens auto-rotate. Validation
 * accepts the current bucket plus the previous bucket to absorb cached HTML
 * straddling the boundary, capping useful lifetime at ~2 hours.
 */
const CSRF_BUCKET_SECONDS = 3600;

function currentCsrfBucket(now = Date.now()): number {
  return Math.floor(now / 1000 / CSRF_BUCKET_SECONDS);
}

export async function generateSecurityToken(secret: string, authCode: string, uid: number, bucket?: number): Promise<string> {
  const b = bucket ?? currentCsrfBucket();
  return await sha256(`${secret}${authCode}${uid}|${b}`);
}

/**
 * Validate CSRF token (accepts current or previous bucket).
 */
export async function validateSecurityToken(
  token: string,
  secret: string,
  authCode: string,
  uid: number,
  now = Date.now(),
): Promise<boolean> {
  const bucket = currentCsrfBucket(now);
  const expectedCurrent = await generateSecurityToken(secret, authCode, uid, bucket);
  if (timeSafeEqual(token, expectedCurrent)) return true;
  const expectedPrev = await generateSecurityToken(secret, authCode, uid, bucket - 1);
  return timeSafeEqual(token, expectedPrev);
}

/**
 * Validate an admin CSRF token from a request and return an error Response
 * if invalid, or null if valid. Handles token extraction from FormData (_ field),
 * query string (_ param), or JSON body (_ field).
 *
 * Use this after auth validation in admin API endpoints that perform state changes.
 */
export async function requireAdminCSRF(
  request: Request,
  secret: string,
  authCode: string,
  uid: number,
  i18n?: I18n,
  maxBodyBytes: number = REQUEST_BODY_LIMITS.adminForm,
): Promise<Response | null> {
  const failureMessage = i18nMessage('core.error.csrf', 'CSRF validation failed');
  let token: string | null;
  try {
    token = await extractAdminCSRFToken(request, maxBodyBytes);
  } catch (error) {
    if (error instanceof InputError && error.status === 413) {
      return inputErrorResponse(error, i18n);
    }
    token = null;
  }
  if (!token) {
    return textError(403, failureMessage, undefined, i18n);
  }
  const valid = await validateSecurityToken(token, secret, authCode, uid);
  if (!valid) {
    return textError(403, failureMessage, undefined, i18n);
  }
  return null;
}

/**
 * Extract admin CSRF token from request.
 * Priority:
 *   1. X-CSRF-Token header (G8-3) — works for any method/content-type
 *      and avoids re-parsing the body. Preferred for fetch()/JSON clients.
 *   2. POST form data `_` field (legacy server-rendered form posts).
 *   3. POST JSON body `_` field.
 *   4. Query string `_` param (state-changing GETs are rare; covered for
 *      legacy callers).
 */
const parsedFormDataCache = new WeakMap<Request, Promise<FormData>>();
const parsedJsonBodyCache = new WeakMap<Request, Promise<unknown>>();

export function readCachedAdminFormData(request: Request, maxBodyBytes: number): Promise<FormData> {
  const existing = parsedFormDataCache.get(request);
  if (existing) return existing;
  const promise = readBoundedFormData(request.clone() as unknown as Request, maxBodyBytes);
  parsedFormDataCache.set(request, promise);
  void promise.catch(() => {
    if (parsedFormDataCache.get(request) === promise) parsedFormDataCache.delete(request);
  });
  return promise;
}

export function readCachedAdminJsonBody(request: Request, maxBodyBytes: number): Promise<unknown> {
  const existing = parsedJsonBodyCache.get(request);
  if (existing) return existing;
  const promise = readBoundedJson(request.clone() as unknown as Request, maxBodyBytes);
  parsedJsonBodyCache.set(request, promise);
  void promise.catch(() => {
    if (parsedJsonBodyCache.get(request) === promise) parsedJsonBodyCache.delete(request);
  });
  return promise;
}

async function extractAdminCSRFToken(request: Request, maxBodyBytes: number): Promise<string | null> {
  // 1. Header takes priority — covers fetch/AJAX clients without a body.
  const headerToken = request.headers.get('x-csrf-token');
  if (headerToken) return headerToken;

  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  // POST with FormData or JSON → read bounded body once (cached per Request)
  // so chunked uploads cannot bypass size limits and handlers avoid re-parsing.
  if (method === 'POST') {
    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/x-www-form-urlencoded') ||
        contentType.includes('multipart/form-data')) {
      try {
        const formData = await readCachedAdminFormData(request, maxBodyBytes);
        const token = formData.get('_')?.toString();
        if (token) return token;
      } catch (error) {
        if (error instanceof InputError && error.status === 413) throw error;
        /* ignore malformed parse errors */
      }
    }
    if (contentType.includes('application/json')) {
      try {
        const body = await readCachedAdminJsonBody(request, maxBodyBytes) as Record<string, unknown>;
        if (body && typeof body === 'object' && typeof body._ === 'string' && body._) return body._;
      } catch (error) {
        if (error instanceof InputError && error.status === 413) throw error;
        /* ignore malformed parse errors */
      }
    }
  }

  // Fallback: query string
  const queryToken = url.searchParams.get('_');
  if (queryToken) return queryToken;

  return null;
}

/**
 * Generate a comment-form CSRF token bound to the target content ID.
 * Token = sha256(secret + '&cid=' + cid). Same-page cached HTML is fine
 * because the token depends only on the cid the form targets.
 */
export async function generateCommentToken(secret: string, cid: number): Promise<string> {
  return await sha256(`${secret}&cid=${cid}`);
}

/**
 * Validate a comment form CSRF token. Rejects if it doesn't match the
 * cid-bound expected value — no referer fallback, so an attacker cannot
 * reuse a token issued for /archives/1/ to post on /archives/2/.
 */
export async function validateCommentToken(
  token: string,
  secret: string,
  cid: number,
): Promise<boolean> {
  const expected = await generateCommentToken(secret, cid);
  return timeSafeEqual(token, expected);
}

// ---- Utilities ----

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift));
}

function sha256Sync(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLen = len * 8;
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/**
 * Constant-time string comparison via fixed-length SHA-256 digests so
 * differing input lengths never trigger an early return.
 */
export function timeSafeEqual(a: string, b: string): boolean {
  const digestA = sha256Sync(textEncoder.encode(a));
  const digestB = sha256Sync(textEncoder.encode(b));
  let diff = 0;
  for (let i = 0; i < digestA.byteLength; i++) {
    diff |= digestA[i] ^ digestB[i];
  }
  return diff === 0;
}

async function sha256(message: string): Promise<string> {
  const msgUint8 = textEncoder.encode(message);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Derive a hex-encoded hash using PBKDF2 with SHA-256.
 */
async function pbkdf2Hash(password: string, salt: string, iterations: number): Promise<string> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: textEncoder.encode(salt),
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  const hashArray = Array.from(new Uint8Array(derivedBits));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generate a cryptographically random salt of the given length (in bytes),
 * returned as a hex-encoded string.
 */
function generateSalt(length: number): string {
  const array = new Uint8Array(length);
  crypto.getRandomValues(array);
  return Array.from(array)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Generate a cryptographically random alphanumeric string of the given length.
 * Uses rejection sampling to avoid modulo bias.
 */
export function generateRandomString(length: number): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const charsLen = chars.length; // 62
  // Largest multiple of charsLen that fits in a byte (252 = 62 * 4)
  const limit = 256 - (256 % charsLen);
  const result: string[] = [];
  while (result.length < length) {
    const batch = new Uint8Array(length - result.length);
    crypto.getRandomValues(batch);
    for (const b of batch) {
      if (result.length >= length) break;
      if (b < limit) {
        result.push(chars[b % charsLen]);
      }
    }
  }
  return result.join('');
}

// ---- Cookie helpers ----

const AUTH_COOKIE_NAME = '__typecho_uid';
const AUTH_CODE_COOKIE_NAME = '__typecho_authCode';

/**
 * Whether the request should be treated as HTTPS for Secure cookies / HSTS.
 * Prefer the request URL scheme (Cloudflare Workers serve https:// at the edge).
 * Also honour a trusted `x-forwarded-proto: https` for TLS-terminated proxies.
 *
 * Trust model: only enable forwarded-proto reliance behind a proxy that strips
 * or overwrites client-supplied X-Forwarded-Proto. On the Cloudflare Worker
 * edge the request URL is already https://, so the header is unused.
 */
export function isRequestHttps(request?: Request): boolean {
  if (!request) return true;
  try {
    if (new URL(request.url).protocol === 'https:') return true;
  } catch {
    return true;
  }
  const forwarded = request.headers.get('x-forwarded-proto');
  if (!forwarded) return false;
  return forwarded.split(',')[0]?.trim().toLowerCase() === 'https';
}

/**
 * Decide whether to emit the `Secure` cookie attribute. Production deploys
 * always run on HTTPS via Cloudflare, but `pnpm run dev` exposes the worker
 * over plain http://localhost. Marking cookies Secure on http drops them.
 */
export function shouldUseSecureCookie(request?: Request): boolean {
  return isRequestHttps(request);
}

export function getAuthCookies(cookieHeader: string | null): { token: string | null; uid: string | null; code: string | null } {
  if (!cookieHeader) return { token: null, uid: null, code: null };
  let uid: string | null = null;
  let code: string | null = null;
  // First-wins matches RFC 6265 and the other cookie helpers in src/lib.
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex);
    const val = trimmed.slice(eqIndex + 1);
    if (uid === null && key === AUTH_COOKIE_NAME) {
      uid = val || null;
    } else if (code === null && key === AUTH_CODE_COOKIE_NAME) {
      code = val || null;
    }
    if (uid !== null && code !== null) break;
  }
  if (uid && code) {
    return { token: `${uid}:${code}`, uid, code };
  }
  return { token: null, uid: null, code: null };
}

/**
 * Lightweight check used by the edge cache layer: returns true only when
 * both auth cookies are present and look syntactically valid (uid is a
 * number, code is non-empty). substring matching against the cookie header
 * is unsafe because attackers can name unrelated cookies similarly and
 * stale cookies linger after logout.
 */
export function hasAuthCookies(cookieHeader: string | null): boolean {
  const { uid, code } = getAuthCookies(cookieHeader);
  if (!uid || !code) return false;
  return /^\d+$/.test(uid) && code.length > 0;
}

export function setAuthCookieHeaders(uid: number, hash: string, maxAge = 30 * 24 * 3600, request?: Request): string[] {
  const secureFlag = shouldUseSecureCookie(request) ? '; Secure' : '';
  const base = `Path=/; HttpOnly${secureFlag}; SameSite=Lax`;
  const opts = maxAge > 0 ? `${base}; Max-Age=${maxAge}` : base;
  return [
    `${AUTH_COOKIE_NAME}=${uid}; ${opts}`,
    `${AUTH_CODE_COOKIE_NAME}=${hash}; ${opts}`,
  ];
}

export function clearAuthCookieHeaders(request?: Request): string[] {
  const secureFlag = shouldUseSecureCookie(request) ? '; Secure' : '';
  const opts = `Path=/; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=0`;
  return [
    `${AUTH_COOKIE_NAME}=; ${opts}`,
    `${AUTH_CODE_COOKIE_NAME}=; ${opts}`,
  ];
}

// ── Password reset tokens ─────────────────────────────────────────────

const RESET_TOKEN_PREFIX = 'reset:';
export const RESET_TOKEN_EXPIRY_SEC = 3600;

export function generateResetToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${RESET_TOKEN_PREFIX}${hex}`;
}

export async function hashResetToken(token: string): Promise<string> {
  return sha256(token);
}

export interface ResetToken {
  valid: boolean;
  uid?: number;
  error?: 'expired' | 'malformed' | 'consumed';
}

export async function parseResetToken(
  token: string,
  db: Database,
  now = Math.floor(Date.now() / 1000),
): Promise<ResetToken> {
  if (!token.startsWith(RESET_TOKEN_PREFIX)) return { valid: false, error: 'malformed' };
  const body = token.slice(RESET_TOKEN_PREFIX.length);
  if (!/^[a-f0-9]{64}$/.test(body)) return { valid: false, error: 'malformed' };

  const tokenHash = await hashResetToken(token);
  const pending = await db.query.passwordResetRequests.findFirst({
    where: eq(schema.passwordResetRequests.tokenHash, tokenHash),
    columns: { uid: true, expiresAt: true },
  });
  if (!pending?.uid || !pending.expiresAt) return { valid: false, error: 'consumed' };
  if (pending.expiresAt < now) return { valid: false, error: 'expired' };

  return { valid: true, uid: pending.uid };
}
