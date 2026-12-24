import { normalizeSlug } from '@/lib/input';
import type { I18n } from '@/lib/i18n';

export class WriteFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WriteFilterError';
  }
}

const COMMENT_STATUSES = new Set(['approved', 'waiting', 'spam']);
const CONTENT_STATUSES = new Set(['publish', 'draft', 'hidden', 'private', 'waiting']);
const BINARY_FLAGS = new Set(['0', '1']);

function msg(i18n: I18n | undefined, key: string, variables: Record<string, string | number>, fallback: string): string {
  return i18n ? i18n.t(key, variables, fallback) : fallback.replace(/\{([A-Za-z0-9_.-]+)\}/g, (_, k) => String(variables[k] ?? ''));
}

function record(value: unknown, i18n?: I18n): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new WriteFilterError(msg(i18n, 'core.writeFilter.objectRequired', {}, 'Plugin must return an object.'));
  }
  return value as Record<string, unknown>;
}

function stringField(value: unknown, field: string, max: number, nullable = false, i18n?: I18n): string | null {
  if (nullable && (value === null || value === undefined || value === '')) return null;
  if (typeof value !== 'string') {
    throw new WriteFilterError(msg(i18n, 'core.writeFilter.invalidField', { field }, 'Plugin returned an invalid {field}.'));
  }
  if (value.length > max) {
    throw new WriteFilterError(msg(i18n, 'core.writeFilter.fieldTooLong', { field }, 'Plugin returned a {field} that is too long.'));
  }
  return value;
}

function integerField(value: unknown, field: string, min: number, max: number, i18n?: I18n): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new WriteFilterError(msg(i18n, 'core.writeFilter.invalidField', { field }, 'Plugin returned an invalid {field}.'));
  }
  return value as number;
}

/**
 * Rebuild a comment row from the documented mutable fields. Protected fields
 * always come from the pre-filter record, so a plugin cannot redirect writes,
 * impersonate users, or alter ownership and threading relationships.
 */
export function validateFilteredComment(
  baseline: Record<string, unknown>,
  filtered: unknown,
  i18n?: I18n,
): Record<string, unknown> {
  const value = record(filtered, i18n);
  const status = stringField(value.status, 'status', 16, false, i18n);
  if (!COMMENT_STATUSES.has(status!)) {
    throw new WriteFilterError(msg(i18n, 'core.writeFilter.invalidField', { field: 'status' }, 'Plugin returned an invalid {field}.'));
  }

  const result: Record<string, unknown> = {
    cid: baseline.cid,
    created: baseline.created,
    author: stringField(value.author, 'author', 200, false, i18n),
    authorId: baseline.authorId,
    ownerId: baseline.ownerId,
    mail: stringField(value.mail, 'mail', 320, false, i18n),
    url: stringField(value.url, 'url', 2048, false, i18n),
    ip: baseline.ip,
    agent: baseline.agent,
    text: stringField(value.text, 'text', 10_000, false, i18n),
    type: baseline.type,
    status,
    parent: baseline.parent,
  };
  if (value._rejected !== undefined) {
    if (typeof value._rejected !== 'string') {
      throw new WriteFilterError(msg(i18n, 'core.writeFilter.invalidField', { field: '_rejected' }, 'Plugin returned an invalid {field}.'));
    }
    result._rejected = value._rejected.slice(0, 500);
  }
  return result;
}

/** Rebuild content data from the documented mutable contract and protected operation fields. */
export function validateFilteredContent(
  baseline: Record<string, unknown>,
  filtered: unknown,
  i18n?: I18n,
): Record<string, unknown> {
  const value = record(filtered, i18n);
  const status = stringField(value.status, 'status', 16, false, i18n);
  if (!CONTENT_STATUSES.has(status!)) {
    throw new WriteFilterError(msg(i18n, 'core.writeFilter.invalidField', { field: 'status' }, 'Plugin returned an invalid {field}.'));
  }
  const flags = ['allowComment', 'allowPing', 'allowFeed'] as const;
  const validatedFlags = Object.fromEntries(flags.map((field) => {
    const flag = stringField(value[field], field, 1, false, i18n);
    if (!BINARY_FLAGS.has(flag!)) {
      throw new WriteFilterError(msg(i18n, 'core.writeFilter.invalidField', { field }, 'Plugin returned an invalid {field}.'));
    }
    return [field, flag];
  }));

  return {
    title: stringField(value.title, 'title', 255, false, i18n),
    slug: normalizeSlug(stringField(value.slug, 'slug', 150, false, i18n) || ''),
    created: integerField(value.created, 'created', 1, 8_640_000_000_000, i18n),
    modified: baseline.modified,
    text: stringField(value.text, 'text', 256 * 1024, false, i18n),
    order: integerField(value.order, 'order', -2_147_483_648, 2_147_483_647, i18n),
    authorId: baseline.authorId,
    template: stringField(value.template, 'template', 255, true, i18n),
    type: baseline.type,
    parent: baseline.parent,
    status,
    password: stringField(value.password, 'password', 255, true, i18n),
    ...validatedFlags,
  };
}
