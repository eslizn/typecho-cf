/**
 * G4-1 verifies that schema-sql emits the new compound + author/group
 * indexes that backfill from middleware bootstrap.
 */
import { describe, it, expect } from 'vitest';
import { generateCreateSQL, generateIndexSQL } from '@/lib/schema-sql';

function emittedIndexNames(statements: string[]): Set<string> {
  const names = new Set<string>();
  for (const stmt of statements) {
    const match = stmt.match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS `(typecho_\w+)`/);
    if (match) names.add(match[1]);
  }
  return names;
}

describe('schema-sql index emission (G4-1)', () => {
  const create = generateCreateSQL().join('\n');
  const indexStatements = generateIndexSQL();
  const indexNames = emittedIndexNames(indexStatements);
  const index = indexStatements.join('\n');

  it('emits the composite content index and drops the deprecated prefix index', () => {
    expect(indexNames.has('typecho_contents_type_status_created')).toBe(true);
    expect(indexNames.has('typecho_contents_type_status')).toBe(false);
    expect(emittedIndexNames(generateCreateSQL()).has('typecho_contents_type_status_created')).toBe(true);
  });

  it('emits the authorId scan helper', () => {
    expect(indexNames.has('typecho_contents_authorId')).toBe(true);
  });

  it('emits the relationships (mid, cid) composite index and omits the deprecated mid-only index', () => {
    expect(indexNames.has('typecho_relationships_mid_cid')).toBe(true);
    expect(indexNames.has('typecho_relationships_mid')).toBe(false);
  });

  it('emits the comment status+owner composite', () => {
    expect(indexNames.has('typecho_comments_status_owner')).toBe(true);
  });

  it('emits the user.group and case-insensitive user.screenName indexes', () => {
    expect(indexNames.has('typecho_users_group')).toBe(true);
    expect(indexNames.has('typecho_users_screenName')).toBe(true);
  });

  it('emits the meta type+slug composite', () => {
    expect(indexNames.has('typecho_metas_type_slug')).toBe(true);
  });

  it('emits the FTS5 search index with trigram tokenizer and sync triggers on fresh install', () => {
    expect(create).toContain('CREATE VIRTUAL TABLE IF NOT EXISTS `typecho_contents_fts` USING fts5');
    expect(create).toContain("tokenize='trigram'");
    expect(create).toContain('CREATE TRIGGER IF NOT EXISTS typecho_contents_fts_ai');
  });

  it('keeps FTS DDL out of the index backfill (ensureFtsReady handles it)', () => {
    expect(index).not.toContain('typecho_contents_fts');
  });

  it('every emitted index uses CREATE INDEX IF NOT EXISTS for idempotent backfill', () => {
    for (const stmt of generateIndexSQL()) {
      expect(stmt).toMatch(/CREATE (UNIQUE )?INDEX IF NOT EXISTS/);
    }
  });

  it('generateIndexSQL is a strict subset of generateCreateSQL', () => {
    const all = new Set(generateCreateSQL());
    for (const stmt of generateIndexSQL()) {
      expect(all.has(stmt)).toBe(true);
    }
  });
});
