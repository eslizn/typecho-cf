/**
 * Persistent brute-force throttle for the admin login form.
 *
 * Counters live in D1 (typecho_login_failures) so that Cloudflare Workers
 * spawning many isolates per PoP — and requests balanced across PoPs — see
 * the same count. Previous in-isolate `Map` gave the attacker effectively
 * N × maxFailures attempts where N was the number of isolates they hit.
 *
 * Locked is keyed by client IP only — locking by username creates a
 * trivial DoS where any attacker can lock out a known administrator. IPs
 * trade off a small amount of false positives behind shared NATs for a
 * meaningful guard against credential stuffing.
 */

import { schema, type Database } from '@/db';
import { REGISTER_RATE_LIMIT } from '@/lib/constants';
import { and, eq, lt, sql } from 'drizzle-orm';

type LoginRateLimitDatabase = Pick<Database, 'query' | 'insert' | 'delete'>;

export interface LoginRateLimitConfig {
  enabled: boolean;
  /** Sliding window in seconds during which failures accumulate. */
  windowSeconds: number;
  /** Failures before the IP is locked. */
  maxFailures: number;
  /** Lock duration in seconds. */
  banSeconds: number;
}

export const DEFAULT_LOGIN_RATE_LIMIT: LoginRateLimitConfig = {
  enabled: true,
  windowSeconds: 300,
  maxFailures: 5,
  banSeconds: 900,
};

const AUTO_PURGE_INTERVAL_MS = 10 * 60_000;
let lastAutoPurgeAt = 0;

/**
 * Read login rate-limit configuration from the merged options object.
 * Falls back to defaults for any missing/invalid value so the worker can
 * never fail open due to a typo in the admin form.
 */
export function readLoginRateLimitConfig(options: Record<string, unknown>): LoginRateLimitConfig {
  const num = (key: string, fallback: number, min: number, max: number) => {
    const raw = options[key];
    const parsed = typeof raw === 'number' ? raw : parseInt(String(raw ?? ''), 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(parsed)));
  };

  return {
    enabled: options.loginFailBanEnabled === undefined
      ? DEFAULT_LOGIN_RATE_LIMIT.enabled
      : (options.loginFailBanEnabled !== 0 && options.loginFailBanEnabled !== '0' && options.loginFailBanEnabled !== false),
    windowSeconds: num('loginFailBanWindowSeconds', DEFAULT_LOGIN_RATE_LIMIT.windowSeconds, 10, 86_400),
    maxFailures: num('loginFailBanMaxFailures', DEFAULT_LOGIN_RATE_LIMIT.maxFailures, 1, 100),
    banSeconds: num('loginFailBanSeconds', DEFAULT_LOGIN_RATE_LIMIT.banSeconds, 10, 86_400),
  };
}

/**
 * Returns the lock expiry in milliseconds, or 0 if not locked. Expired bans
 * are intentionally left in place so ongoing sliding-window attempts keep
 * accumulating; out-of-band cleanup runs via `purgeExpiredLoginFailures`.
 */
export async function loginLockedUntil(
  db: LoginRateLimitDatabase,
  ip: string,
  config: LoginRateLimitConfig,
  now = Date.now(),
): Promise<number> {
  if (!config.enabled || !ip) return 0;
  const row = await db.query.loginFailures.findFirst({ where: eq(schema.loginFailures.ip, ip) });
  if (!row) return 0;
  if (row.bannedUntil > now) return row.bannedUntil;
  return 0;
}

export async function recordLoginFailure(
  db: LoginRateLimitDatabase,
  ip: string,
  config: LoginRateLimitConfig,
  now = Date.now(),
  executionContext?: { waitUntil(promise: Promise<unknown>): void } | null,
): Promise<void> {
  if (!config.enabled || !ip) return;
  const windowMs = config.windowSeconds * 1000;
  const banMs = config.banSeconds * 1000;
  const windowCutoff = now - windowMs;
  const firstBan = config.maxFailures <= 1 ? now + banMs : 0;
  const inWindow = sql`${schema.loginFailures.windowStartedAt} >= ${windowCutoff}`;
  const nextFailures = sql<number>`case
    when ${inWindow} then ${schema.loginFailures.failures} + 1
    else 1
  end`;

  // One UPSERT owns the read, increment, window reset, and threshold decision.
  // Concurrent requests can no longer read the same old count and overwrite
  // one another with identical values.
  await db.insert(schema.loginFailures)
    .values({ ip, failures: 1, windowStartedAt: now, bannedUntil: firstBan })
    .onConflictDoUpdate({
      target: schema.loginFailures.ip,
      set: {
        failures: nextFailures,
        windowStartedAt: sql`case
          when ${inWindow} then ${schema.loginFailures.windowStartedAt}
          else ${now}
        end`,
        bannedUntil: sql`case
          when ${nextFailures} >= ${config.maxFailures} then ${now + banMs}
          else 0
        end`,
      },
    });

  // Throttled best-effort cleanup (at most once per 10 minutes per isolate)
  // so typecho_login_failures stays bounded even if Cron is not enabled.
  if (
    typeof (db as { delete?: unknown }).delete === 'function'
    && (lastAutoPurgeAt === 0 || now - lastAutoPurgeAt >= AUTO_PURGE_INTERVAL_MS)
  ) {
    lastAutoPurgeAt = now;
    const retentionSeconds = Math.max(config.windowSeconds, REGISTER_RATE_LIMIT.windowSeconds);
    const cleanup = purgeExpiredLoginFailures(db, retentionSeconds, now).catch(() => undefined);
    if (executionContext?.waitUntil) {
      executionContext.waitUntil(cleanup);
    } else {
      void cleanup;
    }
  }
}

export async function clearLoginFailures(db: LoginRateLimitDatabase, ip: string): Promise<void> {
  if (!ip) return;
  await db.delete(schema.loginFailures).where(eq(schema.loginFailures.ip, ip));
}

/**
 * Delete rows whose window and ban have both expired. Callers can invoke
 * this from a scheduled job or throttled background task.
 *
 * Pass `windowSeconds` (taking the max of login and registration windows)
 * to also clean up rows whose sliding window has aged out even though a ban
 * was never issued.
 */
export async function purgeExpiredLoginFailures(
  db: LoginRateLimitDatabase,
  windowSeconds?: number,
  now = Date.now(),
): Promise<void> {
  if (windowSeconds && windowSeconds > 0) {
    const windowExpiry = now - windowSeconds * 1000;
    await db.delete(schema.loginFailures).where(and(
      lt(schema.loginFailures.bannedUntil, now),
      lt(schema.loginFailures.windowStartedAt, windowExpiry),
    ));
    return;
  }
  await db.delete(schema.loginFailures).where(and(
    sql`${schema.loginFailures.bannedUntil} > 0`,
    lt(schema.loginFailures.bannedUntil, now),
  ));
}

// ─── Per-actor sliding-window rate limiter ─────────────────────────────────
// Reused by the upload endpoint (G5-4) and public feedback endpoints.

interface SlidingWindowState {
  count: number;
  maxRequests: number;
  windowStartedAt: number;
  expiresAt: number;
}

const SLIDING_WINDOW_MAX_KEYS = 2048;
const slidingWindows = new Map<string, SlidingWindowState>();

export interface SlidingWindowConfig {
  windowSeconds: number;
  maxRequests: number;
}

function evictSlidingWindows(now: number): void {
  if (slidingWindows.size <= SLIDING_WINDOW_MAX_KEYS) return;
  for (const [entryKey, entry] of slidingWindows) {
    if (entry.expiresAt <= now) {
      slidingWindows.delete(entryKey);
    }
  }
  if (slidingWindows.size <= SLIDING_WINDOW_MAX_KEYS) return;
  // Prefer evicting unblocked entries first so a flood of new keys cannot
  // displace active bans before their window expires.
  for (const [entryKey, entry] of slidingWindows) {
    if (slidingWindows.size <= SLIDING_WINDOW_MAX_KEYS) break;
    if (entry.count < entry.maxRequests) {
      slidingWindows.delete(entryKey);
    }
  }
  while (slidingWindows.size > SLIDING_WINDOW_MAX_KEYS) {
    const oldestKey = slidingWindows.keys().next().value;
    if (oldestKey === undefined) break;
    slidingWindows.delete(oldestKey);
  }
}

/**
 * Returns true if the request is allowed under the sliding window for
 * the given key, false if rate-limited. Intentionally light — no Retry
 * timestamps; callers should report 429 with a `Retry-After: <window>`
 * header.
 */
export function trackSlidingWindow(
  key: string,
  config: SlidingWindowConfig,
  now = Date.now(),
): boolean {
  const windowMs = config.windowSeconds * 1000;
  const state = slidingWindows.get(key);
  if (!state || now - state.windowStartedAt >= windowMs) {
    // Refresh insertion order so eviction drops oldest entries first.
    slidingWindows.delete(key);
    slidingWindows.set(key, {
      count: 1,
      maxRequests: config.maxRequests,
      windowStartedAt: now,
      expiresAt: now + windowMs,
    });
    evictSlidingWindows(now);
    return true;
  }
  state.maxRequests = config.maxRequests;
  if (state.count >= config.maxRequests) return false;
  state.count += 1;
  return true;
}

/** For tests only. */
export function resetSlidingWindow(): void {
  slidingWindows.clear();
  lastAutoPurgeAt = 0;
}
