import { sql, type SQLWrapper } from 'drizzle-orm';
import { schema } from '@/db';

/** For stored post links, the lowest-mid category with a slug is canonical. */
export function permalinkCategorySql(
  pattern?: string | null,
  contentId: SQLWrapper = sql`${schema.contents.cid}`,
) {
  const needsDirectory = !!pattern?.includes('{directory}');
  const needsCategory = !!pattern?.includes('{category}');
  // Most sites use a pattern without category tokens: do no relationship lookup.
  if (!needsDirectory && !needsCategory) return sql<string | null>`NULL`;

  if (needsDirectory) {
    return sql<string | null>`(
      WITH RECURSIVE cat_chain(mid, parent, path, depth) AS (
        SELECT mid, parent, slug, 1 FROM (
          SELECT term.mid AS mid, coalesce(term.parent, 0) AS parent, term.slug AS slug
          FROM ${schema.relationships} AS rel
          JOIN ${schema.metas} AS term ON term.mid = rel.mid
          WHERE rel.cid = ${contentId} AND term.type = 'category' AND term.slug <> ''
          ORDER BY rel.mid ASC
          LIMIT 1
        )
        UNION ALL
        SELECT p.mid, coalesce(p.parent, 0), p.slug || '/' || cat_chain.path, cat_chain.depth + 1
        FROM cat_chain
        JOIN ${schema.metas} AS p ON p.mid = cat_chain.parent AND p.type = 'category'
        WHERE cat_chain.parent > 0 AND cat_chain.depth < 16 AND p.slug <> ''
      )
      SELECT path FROM cat_chain ORDER BY depth DESC LIMIT 1
    )`;
  }

  return sql<string | null>`(
    SELECT term.slug
    FROM ${schema.relationships} AS rel
    JOIN ${schema.metas} AS term ON term.mid = rel.mid
    WHERE rel.cid = ${contentId} AND term.type = 'category' AND term.slug <> ''
    ORDER BY rel.mid ASC
    LIMIT 1
  )`;
}
