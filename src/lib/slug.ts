import { and, eq, ne, or, isNull } from 'drizzle-orm';
import { schema, type Database } from '@/db';
import { SLUG_RESOLVE_MAX_SUFFIX } from '@/lib/constants';
import { normalizeSlug } from '@/lib/input';

const CONTENT_SLUG_WRITE_ATTEMPTS = 8;

/** Return true when a slug consists exclusively of ASCII digits (e.g. "2", "123"). */
export function isNumericOnlySlug(slug: string): boolean {
  return /^\d+$/.test(slug);
}

/** Default fallback slug for standalone pages so auto-generated page slugs are never numeric-only. */
export function defaultPageSlug(cid: number): string {
  return `page-${cid}`;
}

export async function resolveUniqueContentSlug(
  db: Database,
  desired: unknown,
  cid: number,
  fallback?: string,
): Promise<string> {
  const base = normalizeSlug(desired, fallback || String(cid)) || String(cid);
  let candidate = base;
  for (let suffix = 0; suffix <= SLUG_RESOLVE_MAX_SUFFIX; suffix += 1) {
    const existing = await db.query.contents.findFirst({
      columns: { cid: true },
      where: and(
        eq(schema.contents.slug, candidate),
        ne(schema.contents.cid, cid),
        or(isNull(schema.contents.type), ne(schema.contents.type, 'revision')),
      ),
    });
    if (!existing) return candidate;
    candidate = cid > 0
      ? (suffix === 0 ? `${base}-${cid}` : `${base}-${cid}-${suffix + 1}`)
      : `${base}-${suffix + 2}`;
  }
  return `${base}-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Resolve and persist a content slug, retrying only when another writer wins
 * the same slug between the availability read and the write.
 */
export async function writeWithUniqueContentSlug<T>(
  db: Database,
  desired: unknown,
  cid: number,
  write: (slug: string) => Promise<T>,
  fallback?: string,
): Promise<T> {
  for (let attempt = 0; attempt < CONTENT_SLUG_WRITE_ATTEMPTS; attempt++) {
    const slug = await resolveUniqueContentSlug(db, desired, cid, fallback);
    try {
      return await write(slug);
    } catch (error) {
      if (!isContentSlugUniqueConflict(error) || attempt === CONTENT_SLUG_WRITE_ATTEMPTS - 1) {
        throw error;
      }
    }
  }
  throw new Error('Content slug could not be made unique after bounded retries.');
}

/** Match only the partial unique constraint owned by content slug writes. */
export function isContentSlugUniqueConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error &&
      /unique constraint failed:\s*[`"']?typecho_contents\.slug\b/i.test(current.message)) {
      return true;
    }
    if (typeof current !== 'object') break;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export async function resolveUniqueMetaSlug(
  db: Database,
  desired: unknown,
  type: 'category' | 'tag',
  mid = 0,
  fallback = '',
): Promise<string> {
  const base = normalizeSlug(desired, fallback) || (mid ? String(mid) : type);
  let candidate = base;
  for (let suffix = 1; suffix <= SLUG_RESOLVE_MAX_SUFFIX + 1; suffix += 1) {
    const conditions = [eq(schema.metas.slug, candidate), eq(schema.metas.type, type)];
    if (mid) conditions.push(ne(schema.metas.mid, mid));
    const existing = await db.query.metas.findFirst({
      columns: { mid: true },
      where: and(...conditions),
    });
    if (!existing) return candidate;
    candidate = `${base}-${suffix + 1}`;
  }
  return `${base}-${crypto.randomUUID().slice(0, 8)}`;
}

export function isMetaSlugUniqueConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error &&
      /unique constraint failed:.*(?:typecho_metas\.|typecho_metas_type_slug)/i.test(current.message)) {
      return true;
    }
    if (typeof current !== 'object') break;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export async function writeWithUniqueMetaSlug<T>(
  db: Database,
  desired: unknown,
  type: 'category' | 'tag',
  mid: number,
  write: (slug: string) => Promise<T>,
  fallback = '',
): Promise<T> {
  for (let attempt = 0; attempt < CONTENT_SLUG_WRITE_ATTEMPTS; attempt += 1) {
    const slug = await resolveUniqueMetaSlug(db, desired, type, mid, fallback);
    try {
      return await write(slug);
    } catch (error) {
      if (!isMetaSlugUniqueConflict(error) || attempt === CONTENT_SLUG_WRITE_ATTEMPTS - 1) {
        throw error;
      }
    }
  }
  throw new Error('Meta slug could not be made unique after bounded retries.');
}
