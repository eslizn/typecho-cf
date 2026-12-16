/**
 * Hierarchical category helpers (typecho_metas.parent).
 *
 * All tree traversals guard against dangling parents and corrupted cycles so
 * malformed database rows can never loop infinitely.
 */

export interface CategoryNodeRow {
  mid: number;
  name: string | null;
  slug: string | null;
  description?: string | null;
  count?: number | null;
  order?: number | null;
  parent?: number | null;
}

export interface CategoryTreeNode<T extends CategoryNodeRow = CategoryNodeRow> {
  item: T;
  depth: number;
  directory: string;
  children: Array<CategoryTreeNode<T>>;
}

export interface FlattenedCategory<T extends CategoryNodeRow = CategoryNodeRow> {
  item: T;
  depth: number;
  directory: string;
  descendantMids: number[];
  childrenCount: number;
}

function compareCategories(a: CategoryNodeRow, b: CategoryNodeRow): number {
  const orderDiff = (a.order ?? 0) - (b.order ?? 0);
  return orderDiff !== 0 ? orderDiff : a.mid - b.mid;
}

/**
 * Build a cycle-safe tree of categories ordered by (order ASC, mid ASC).
 */
export function buildCategoryTree<T extends CategoryNodeRow>(rows: readonly T[]): Array<CategoryTreeNode<T>> {
  const sorted = [...rows].sort(compareCategories);
  const byId = new Map<number, T>(sorted.map((row) => [row.mid, row]));
  const childrenByParent = new Map<number, T[]>();

  const hasValidParentChain = (row: T): boolean => {
    const parentId = row.parent ?? 0;
    if (!parentId || parentId === row.mid || !byId.has(parentId)) return false;
    const seen = new Set<number>([row.mid]);
    let cursor: number | null | undefined = parentId;
    while (cursor && byId.has(cursor)) {
      if (seen.has(cursor)) return false;
      seen.add(cursor);
      cursor = byId.get(cursor)?.parent ?? 0;
    }
    return true;
  };

  for (const row of sorted) {
    const parentId = hasValidParentChain(row) ? (row.parent ?? 0) : 0;
    const list = childrenByParent.get(parentId) ?? [];
    list.push(row);
    childrenByParent.set(parentId, list);
  }

  const visited = new Set<number>();
  const buildNode = (row: T, depth: number, prefix: string): CategoryTreeNode<T> => {
    visited.add(row.mid);
    const slug = (row.slug || String(row.mid)).replace(/^\/+|\/+$/g, '');
    const directory = prefix ? `${prefix}/${slug}` : slug;
    const rawChildren = childrenByParent.get(row.mid) ?? [];
    const children: Array<CategoryTreeNode<T>> = [];
    for (const child of rawChildren) {
      if (visited.has(child.mid)) continue;
      children.push(buildNode(child, depth + 1, directory));
    }
    return { item: row, depth, directory, children };
  };

  const roots = (childrenByParent.get(0) ?? []).map((row) => buildNode(row, 0, ''));
  // Defensive fallback for any row that somehow remained unvisited.
  for (const row of sorted) {
    if (!visited.has(row.mid)) roots.push(buildNode(row, 0, ''));
  }
  return roots;
}

/**
 * Depth-first flattened category list with depth, directory path, and descendant mid closure.
 */
export function flattenCategoryTree<T extends CategoryNodeRow>(rows: readonly T[]): Array<FlattenedCategory<T>> {
  const tree = buildCategoryTree(rows);
  const flattened: Array<FlattenedCategory<T>> = [];

  const collect = (node: CategoryTreeNode<T>): number[] => {
    const entry: FlattenedCategory<T> = {
      item: node.item,
      depth: node.depth,
      directory: node.directory,
      descendantMids: [node.item.mid],
      childrenCount: node.children.length,
    };
    flattened.push(entry);
    for (const child of node.children) {
      entry.descendantMids.push(...collect(child));
    }
    return entry.descendantMids;
  };

  for (const root of tree) collect(root);
  return flattened;
}

/**
 * Return `[mid, ...allDescendantMids]` safely without cycles.
 */
export function getCategoryDescendantMids(rows: readonly CategoryNodeRow[], targetMid: number): number[] {
  const flattened = flattenCategoryTree(rows);
  const found = flattened.find((entry) => entry.item.mid === targetMid);
  return found ? found.descendantMids : [targetMid];
}

/**
 * Map every category mid to its slash-separated directory path (e.g. `parent/child`).
 */
export function buildCategoryDirectoryMap(rows: readonly CategoryNodeRow[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const entry of flattenCategoryTree(rows)) {
    map.set(entry.item.mid, entry.directory);
  }
  return map;
}

/**
 * Return true if assigning `candidateParentMid` as parent of `mid` is invalid
 * (self-parent, nonexistent parent, or creates a cycle).
 */
export function isInvalidCategoryParent(
  rows: readonly CategoryNodeRow[],
  mid: number,
  candidateParentMid: number,
): boolean {
  if (candidateParentMid === 0) return false;
  if (candidateParentMid < 0 || candidateParentMid === mid) return true;
  const byId = new Map(rows.map((row) => [row.mid, row]));
  if (!byId.has(candidateParentMid)) return true;

  const seen = new Set<number>([mid]);
  let cursor: number | null | undefined = candidateParentMid;
  while (cursor && byId.has(cursor)) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parent ?? 0;
  }
  return false;
}
