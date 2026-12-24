import { eq, and, sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { schema } from '@/db';
import { generateRandomString } from '@/lib/auth';
import {
  getCachedOptions,
  setCachedOptions,
  recordCacheVersion,
  resetCacheVersionMemo,
  peekCacheVersion,
} from '@/lib/cache';
import {
  advanceOptionsSnapshotGeneration,
  getOptionsSnapshotGeneration,
} from '@/lib/options-snapshot-generation';
import { DEFAULT_TIMEZONE, isIanaTimezone, type TimezoneSetting } from '@/lib/timezone';

export interface SiteOptions {
  theme: string;
  /** IANA time zone identifier. */
  timezone: TimezoneSetting;
  lang: string;
  charset: string;
  contentType: string;
  title: string;
  description: string;
  keywords: string;
  siteUrl: string;
  frontPage: string;
  frontArchive: number;
  pageSize: number;
  postsListSize: number;
  commentsListSize: number;
  postDateFormat: string;
  commentDateFormat: string;
  defaultCategory: number;
  allowRegister: number;
  defaultAllowComment: number;
  defaultAllowPing: number;
  defaultAllowFeed: number;
  feedFullText: number;
  markdown: number;
  commentsRequireMail: number;
  commentsRequireURL: number;
  commentsRequireModeration: number;
  commentsWhitelist: number;
  commentsMaxNestingLevels: number;
  commentsPostTimeout: number;
  commentsUrlNofollow: number;
  commentsShowUrl: number;
  commentsMarkdown: number;
  commentsPageBreak: number;
  commentsThreaded: number;
  commentsPageSize: number;
  commentsPageDisplay: string;
  commentsOrder: string;
  commentsCheckReferer: number;
  commentsAutoClose: number;
  commentsPostIntervalEnable: number;
  commentsPostInterval: number;
  commentsShowCommentOnly: number;
  commentsAvatar: number;
  commentsAvatarRating: string;
  commentsAntiSpam: number;
  commentsHTMLTagAllowed: string | null;
  attachmentTypes: string;
  secret: string;
  installed: number;
  editorSize: number;
  autoSave: number;
  cacheEnabled: number;
  cacheVersion: number;
  activatedPlugins: string;
  permalinkPattern: string;
  pagePattern: string;
  categoryPattern: string;
  loginFailBanEnabled: number;
  loginFailBanWindowSeconds: number;
  loginFailBanMaxFailures: number;
  loginFailBanSeconds: number;
  feedItems: number;
  [key: string]: string | number | null | undefined;
}

const defaultOptions: Partial<SiteOptions> = {
  theme: 'typecho-theme-minimal',
  timezone: DEFAULT_TIMEZONE,
  lang: 'zh_CN',
  charset: 'UTF-8',
  contentType: 'text/html',
  title: 'Hello World',
  description: 'Your description here.',
  keywords: 'typecho,blog',
  frontPage: 'recent',
  frontArchive: 0,
  pageSize: 5,
  postsListSize: 10,
  commentsListSize: 10,
  postDateFormat: 'Y-m-d',
  commentDateFormat: 'F jS, Y',
  defaultCategory: 1,
  allowRegister: 0,
  defaultAllowComment: 1,
  defaultAllowPing: 1,
  defaultAllowFeed: 1,
  feedFullText: 1,
  markdown: 1,
  commentsRequireMail: 1,
  commentsRequireURL: 0,
  commentsRequireModeration: 0,
  commentsWhitelist: 0,
  commentsMaxNestingLevels: 5,
  commentsPostTimeout: 24 * 3600 * 30,
  commentsUrlNofollow: 1,
  commentsShowUrl: 1,
  commentsMarkdown: 0,
  commentsPageBreak: 0,
  commentsThreaded: 1,
  commentsPageSize: 20,
  commentsPageDisplay: 'last',
  commentsOrder: 'ASC',
  commentsCheckReferer: 1,
  commentsAutoClose: 0,
  commentsPostIntervalEnable: 1,
  commentsPostInterval: 60,
  commentsShowCommentOnly: 0,
  commentsAvatar: 1,
  commentsAvatarRating: 'G',
  commentsAntiSpam: 1,
  commentsHTMLTagAllowed: null,
  attachmentTypes: '@image@',
  cacheEnabled: 1,
  cacheVersion: 0,
  installed: 0,
  editorSize: 350,
  autoSave: 0,
  loginFailBanEnabled: 1,
  loginFailBanWindowSeconds: 300,
  loginFailBanMaxFailures: 5,
  loginFailBanSeconds: 900,
  feedItems: 10,
};

// Site options change rarely. Local writes invalidate this snapshot
// immediately; cross-PoP writes become visible once peekCacheVersion
// observes the bumped stamp (memo TTL ~60s), even while the parsed
// snapshot TTL is longer.
// Isolate-level (not WeakMap-by-db): getDb() builds a fresh Sessions handle
// per request, so a Database-keyed WeakMap never hits across requests.
const OPTIONS_SNAPSHOT_TTL_MS = 300_000;
type OptionsSnapshot = {
  value: SiteOptions;
  expiresAt: number;
  generation: number;
  /** Stamp observed when the snapshot was built — must match peekCacheVersion. */
  cacheVersion: string;
};
type PendingOptionsLoad = { promise: Promise<SiteOptions>; generation: number; cacheVersion: string };
let optionSnapshot: OptionsSnapshot | null = null;
let pendingOptionLoad: PendingOptionsLoad | null = null;

/** Drop the in-isolate parsed options snapshot and advance its generation. */
export function invalidateOptionsSnapshot(): void {
  advanceOptionsSnapshotGeneration();
  optionSnapshot = null;
  pendingOptionLoad = null;
}

/** Test-only: drop the isolate options snapshot. */
export function resetOptionsSnapshot(): void {
  optionSnapshot = null;
  pendingOptionLoad = null;
}

async function executeOptionBatch(db: Database, statements: any[]): Promise<unknown[]> {
  if (typeof (db as any).batch === 'function') {
    const results = await (db as any).batch(statements);
    return Array.isArray(results) ? results : [];
  }
  // Lightweight plugin adapters and unit-test doubles may implement only
  // Drizzle statements. Production D1 always takes the single-round-trip path.
  const results: unknown[] = [];
  for (const statement of statements) results.push(await statement);
  return results;
}

function cacheVersionUpsert(db: Database) {
  const stmt = db
    .insert(schema.options)
    .values({ name: 'cacheVersion', user: 0, value: '1' })
    .onConflictDoUpdate({
      target: [schema.options.user, schema.options.name],
      set: {
        value: sql`cast(coalesce(${schema.options.value}, '0') as integer) + 1`,
      },
    });
  return typeof (stmt as any).returning === 'function'
    ? stmt.returning({ value: schema.options.value })
    : stmt;
}

function applyReturnedCacheVersion(batchResults: unknown[]): void {
  const last = batchResults[batchResults.length - 1];
  const stamp = Array.isArray(last)
    ? (last[0] as { value?: string | null } | undefined)?.value
    : undefined;
  if (typeof stamp === 'string' && stamp.length > 0) {
    recordCacheVersion(stamp);
  } else {
    resetCacheVersionMemo();
  }
}

/**
 * Load all global options from database (with Cache API caching).
 *
 * This is a pure loader — it never mutates the row set. Call
 * `ensureSecret()` once at install time (or during migration) to
 * bootstrap the `secret` option. A missing secret here surfaces as
 * `opts.secret === undefined` so downstream code can fail fast rather
 * than picking up a race-generated value that varies between requests.
 */
export async function loadOptions(
  db: Database,
  getPrimaryDb?: () => Database,
): Promise<SiteOptions> {
  const now = Date.now();
  const generation = getOptionsSnapshotGeneration();
  // Cross-PoP writes bump cacheVersion in D1. The memo bound is ~60s, so a
  // remote plugin activation / options change is visible here within that
  // window even when the parsed snapshot TTL is longer.
  const currentVersion = await peekCacheVersion(db);
  if (
    optionSnapshot &&
    optionSnapshot.generation === generation &&
    optionSnapshot.expiresAt > now &&
    optionSnapshot.cacheVersion === currentVersion
  ) {
    return { ...optionSnapshot.value };
  }

  if (
    optionSnapshot &&
    optionSnapshot.cacheVersion !== currentVersion
  ) {
    // Stamp moved (local or remote) — drop the stale parsed snapshot.
    optionSnapshot = null;
    pendingOptionLoad = null;
  }

  if (
    pendingOptionLoad &&
    pendingOptionLoad.generation === generation &&
    pendingOptionLoad.cacheVersion === currentVersion
  ) {
    return { ...await pendingOptionLoad.promise };
  }

  const pending = loadOptionsFresh(db, currentVersion, getPrimaryDb);
  const pendingRecord = { promise: pending, generation, cacheVersion: currentVersion };
  pendingOptionLoad = pendingRecord;
  try {
    const value = await pending;
    const loadedVersion = String(value.cacheVersion ?? 0);
    const loadedNum = Number(loadedVersion);
    const expectedNum = Number(currentVersion);
    const isStaleReplica = Number.isFinite(loadedNum) && Number.isFinite(expectedNum) && loadedNum < expectedNum;
    if (getOptionsSnapshotGeneration() === generation && !isStaleReplica) {
      optionSnapshot = {
        value,
        expiresAt: Date.now() + OPTIONS_SNAPSHOT_TTL_MS,
        generation,
        cacheVersion: loadedVersion,
      };
    }
    return { ...value };
  } finally {
    if (pendingOptionLoad === pendingRecord) {
      pendingOptionLoad = null;
    }
  }
}

async function readOptionsRows(db: Database): Promise<SiteOptions> {
  const rows = await db
    .select()
    .from(schema.options)
    .where(eq(schema.options.user, 0));

  const opts: Record<string, string | number | null | undefined> = { ...defaultOptions };
  const rawNames = new Set<string>();
  for (const row of rows) {
    opts[row.name] = row.value;
    rawNames.add(row.name);
  }
  // Imported PHP Typecho databases store `commentsRequireUrl` (camelCase),
  // whereas Typecho-CF writes `commentsRequireURL`. Fall back when only the
  // upstream key is present so migrated installs keep their setting.
  if (!rawNames.has('commentsRequireURL') && rawNames.has('commentsRequireUrl')) {
    opts.commentsRequireURL = opts.commentsRequireUrl;
  }

  // Parse numeric values
  const numericKeys = [
    'frontArchive', 'pageSize', 'postsListSize',
    'commentsListSize', 'defaultCategory', 'allowRegister', 'defaultAllowComment',
    'defaultAllowPing', 'defaultAllowFeed', 'feedFullText', 'markdown',
    'commentsRequireMail', 'commentsRequireURL', 'commentsRequireModeration',
    'commentsWhitelist', 'commentsMaxNestingLevels', 'commentsPostTimeout',
    'commentsUrlNofollow', 'commentsShowUrl', 'commentsMarkdown',
    'commentsPageBreak', 'commentsThreaded', 'commentsPageSize',
    'commentsCheckReferer', 'commentsAutoClose', 'commentsPostIntervalEnable',
    'commentsPostInterval', 'commentsShowCommentOnly', 'commentsAvatar',
    'commentsAntiSpam', 'installed', 'editorSize', 'autoSave',
    'gzip', 'cacheEnabled', 'cacheVersion',
    'loginFailBanEnabled', 'loginFailBanWindowSeconds',
    'loginFailBanMaxFailures', 'loginFailBanSeconds',
    'feedItems',
  ];

  for (const key of numericKeys) {
    if (typeof opts[key] === 'string') {
      opts[key] = parseInt(opts[key] as string, 10) || 0;
    }
  }

  return normalizeOptions(opts);
}

async function loadOptionsFresh(
  db: Database,
  expectedVersion?: string,
  getPrimaryDb?: () => Database,
): Promise<SiteOptions> {
  // Try cache first — key is versioned by cacheVersion so cross-PoP
  // writes automatically bust the entry (one D1 read is much cheaper
  // than reloading all rows).
  const cached = await getCachedOptions(db);
  if (cached) {
    return normalizeOptions(cached);
  }

  let normalizedOptions = await readOptionsRows(db);
  const expectedNum = expectedVersion !== undefined ? Number(expectedVersion) : NaN;
  const loadedNum = Number(normalizedOptions.cacheVersion ?? 0);
  if (
    getPrimaryDb &&
    Number.isFinite(expectedNum) &&
    Number.isFinite(loadedNum) &&
    loadedNum < expectedNum
  ) {
    // D1 read replica is behind the already-observed cacheVersion; reload once
    // from primary so the isolate neither returns nor caches stale options.
    normalizedOptions = await readOptionsRows(getPrimaryDb());
  }

  // Write to cache for subsequent requests, keyed by the version stamp
  // present at read time.
  await setCachedOptions(normalizedOptions, normalizedOptions.cacheVersion ?? 0);

  return normalizedOptions;
}

/** Normalize option rows to the current runtime representation. */
function normalizeOptions(options: Record<string, unknown>): SiteOptions {
  const normalized = { ...options };
  if (normalized.lang === null || normalized.lang === undefined) normalized.lang = 'zh_CN';
  const timezone = normalized.timezone;
  if (typeof timezone !== 'string' || !isIanaTimezone(timezone)) {
    normalized.timezone = DEFAULT_TIMEZONE;
  }
  return normalized as SiteOptions;
}

/**
 * Ensure the site has a `secret` option, generating one if missing. Kept
 * out of loadOptions() so the read path stays free of writes — otherwise
 * the very first request on a legacy PHP-Typecho migration would race
 * multiple isolates each generating a different secret.
 *
 * Callers: install flow (on fresh setup) and a one-shot migration path
 * for imported PHP databases where the secret used to live in
 * config.inc.php.
 */
export async function ensureSecret(
  db: Database,
  getPrimaryDb?: () => Database,
): Promise<string> {
  const readDb = getPrimaryDb ? getPrimaryDb() : db;
  const existing = await getOption(readDb, 'secret');
  if (existing) return existing;
  const secret = generateRandomString(32);
  // The initial read may race another isolate. Only fill a missing/empty
  // value; an established signing key must never be overwritten.
  const results = await executeOptionBatch(db, [
    db.insert(schema.options)
      .values({ name: 'secret', user: 0, value: secret })
      .onConflictDoUpdate({
        target: [schema.options.user, schema.options.name],
        set: { value: secret },
        setWhere: sql`${schema.options.value} IS NULL OR ${schema.options.value} = ''`,
      }),
    cacheVersionUpsert(db),
  ]);
  applyReturnedCacheVersion(results);
  invalidateOptionsSnapshot();
  const persisted = await getOption(getPrimaryDb ? getPrimaryDb() : db, 'secret');
  if (!persisted) throw new Error('Failed to initialize site signing key');
  return persisted;
}

/**
 * Get a single option value
 */
export async function getOption(db: Database, name: string, userId = 0): Promise<string | null> {
  const row = await db.query.options.findFirst({
    where: and(eq(schema.options.name, name), eq(schema.options.user, userId)),
  });
  return row?.value ?? null;
}

/**
 * Set an option value. Bumps the shared cacheVersion so every PoP's
 * options-cache read on the next request misses (via the versioned
 * cache key in cache.ts) — this is the only cross-PoP-safe invalidation
 * primitive we have.
 *
 * The bump happens BEFORE the write to close a race where a concurrent
 * read could still hit the pre-bump cache key: readers on the next
 * request see the new cacheVersion, miss the cache, and reload from D1.
 */
export async function setOption(db: Database, name: string, value: string, userId = 0): Promise<void> {
  const write = db
    .insert(schema.options)
    .values({ name, user: userId, value })
    .onConflictDoUpdate({
      target: [schema.options.user, schema.options.name],
      set: { value },
    });
  if (name === 'cacheVersion') {
    await write;
    recordCacheVersion(value);
  } else {
    const results = await executeOptionBatch(db, [
      write,
      cacheVersionUpsert(db),
    ]);
    applyReturnedCacheVersion(results);
  }
  invalidateOptionsSnapshot();
}

/**
 * Delete an option. Bumps cacheVersion — see setOption().
 */
export async function deleteOption(db: Database, name: string, userId = 0): Promise<void> {
  const remove = db
    .delete(schema.options)
    .where(and(eq(schema.options.name, name), eq(schema.options.user, userId)));
  if (name === 'cacheVersion') {
    await remove;
    resetCacheVersionMemo();
  } else {
    const results = await executeOptionBatch(db, [
      remove,
      cacheVersionUpsert(db),
    ]);
    applyReturnedCacheVersion(results);
  }
  invalidateOptionsSnapshot();
}

/**
 * Write many options in one batch and bump cacheVersion exactly once at
 * the end. Prefer this over a loop of `setOption()` calls whenever the
 * updates are semantically one atomic change (install, admin bulk save)
 * — it halves D1 writes because the per-key cacheVersion bumps are
 * collapsed into a single bump.
 *
 * Any entry named `cacheVersion` is applied but never triggers a
 * secondary bump (would recurse).
 */
export async function setOptionsBatch(
  db: Database,
  entries: Record<string, string>,
  userId = 0,
): Promise<void> {
  const keys = Object.keys(entries);
  if (keys.length === 0) return;
  const hasExplicitCacheVersion = Object.prototype.hasOwnProperty.call(entries, 'cacheVersion');
  const statements: any[] = keys.map((name) =>
    db
      .insert(schema.options)
      .values({ name, user: userId, value: entries[name] })
      .onConflictDoUpdate({
        target: [schema.options.user, schema.options.name],
        set: { value: entries[name] },
      })
  );
  if (!hasExplicitCacheVersion) {
    statements.push(cacheVersionUpsert(db));
  }
  const results = await executeOptionBatch(db, statements);
  if (hasExplicitCacheVersion) {
    recordCacheVersion(entries.cacheVersion);
  } else {
    applyReturnedCacheVersion(results);
  }
  invalidateOptionsSnapshot();
}

export interface UserWritingOptions {
  markdown: number;
  autoSave: number;
  defaultAllowComment: number;
  defaultAllowPing: number;
  defaultAllowFeed: number;
}

export const USER_WRITING_OPTION_KEYS = [
  'markdown',
  'autoSave',
  'defaultAllowComment',
  'defaultAllowPing',
  'defaultAllowFeed',
] as const;

/**
 * Load per-user writing preferences (`typecho_options.user = uid`) overlaid on
 * top of site-wide defaults.
 */
export async function loadUserWritingOptions(
  db: Database,
  uid: number,
  siteOptions: SiteOptions,
): Promise<UserWritingOptions> {
  const result: UserWritingOptions = {
    markdown: Number(siteOptions.markdown ?? 1) ? 1 : 0,
    autoSave: Number(siteOptions.autoSave ?? 0) ? 1 : 0,
    defaultAllowComment: Number(siteOptions.defaultAllowComment ?? 1) ? 1 : 0,
    defaultAllowPing: Number(siteOptions.defaultAllowPing ?? 1) ? 1 : 0,
    defaultAllowFeed: Number(siteOptions.defaultAllowFeed ?? 1) ? 1 : 0,
  };
  if (!uid || uid <= 0) return result;
  const rows = await db
    .select()
    .from(schema.options)
    .where(eq(schema.options.user, uid));
  const allowed = new Set<string>(USER_WRITING_OPTION_KEYS);
  for (const row of rows) {
    if (!allowed.has(row.name)) continue;
    const key = row.name as keyof UserWritingOptions;
    result[key] = row.value === '1' ? 1 : 0;
  }
  return result;
}

/**
 * Persist per-user options (`typecho_options.user = uid`) without bumping the
 * global public edge-cache version.
 */
export async function setUserOptionsBatch(
  db: Database,
  uid: number,
  entries: Record<string, string>,
): Promise<void> {
  const keys = Object.keys(entries);
  if (!uid || uid <= 0 || keys.length === 0) return;
  const statements: any[] = keys.map((name) =>
    db
      .insert(schema.options)
      .values({ name, user: uid, value: entries[name] })
      .onConflictDoUpdate({
        target: [schema.options.user, schema.options.name],
        set: { value: entries[name] },
      }),
  );
  await executeOptionBatch(db, statements);
}

/**
 * Compute derived URLs from options
 */
export function computeUrls(opts: SiteOptions) {
  const siteUrl = opts.siteUrl?.replace(/\/$/, '') || '';
  return {
    siteUrl,
    adminUrl: `${siteUrl}/admin/`,
    loginUrl: `${siteUrl}/admin/login`,
    registerUrl: `${siteUrl}/admin/register`,
    logoutUrl: `${siteUrl}/api/users/logout`,
    profileUrl: `${siteUrl}/admin/profile`,
    feedUrl: `${siteUrl}/feed`,
    feedRssUrl: `${siteUrl}/feed/rss`,
    feedAtomUrl: `${siteUrl}/feed/atom`,
    commentsFeedUrl: `${siteUrl}/feed/comments`,
    commentsFeedRssUrl: `${siteUrl}/feed/rss/comments`,
    commentsFeedAtomUrl: `${siteUrl}/feed/atom/comments`,
    themeUrl: (file: string) => `${siteUrl}/themes/${opts.theme}/${file}`,
  };
}
