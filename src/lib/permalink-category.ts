import { sql, type SQLWrapper } from 'drizzle-orm';
import { schema } from '@/db';

/** For stored post links, the lowest-mid category with a slug is canonical. */
export function permalinkCategorySql(
  pattern?: string | null,
  contentId: SQLWrapper = sql`${schema.contents.cid}`,
) {
  // Most sites use a pattern without this token: do no relationship lookup.
  if (!pattern?.includes('{category}')) return sql<string | null>`NULL`;
  return sql<string | null>`(
    SELECT term.slug
    FROM ${schema.relationships} AS rel
    JOIN ${schema.metas} AS term ON term.mid = rel.mid
    WHERE rel.cid = ${contentId} AND term.type = 'category' AND term.slug <> ''
    ORDER BY rel.mid ASC
    LIMIT 1
  )`;
}
