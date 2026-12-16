/**
 * Pagination utilities
 */

export interface PaginationInfo {
  currentPage: number;
  totalPages: number;
  totalItems: number;
  pageSize: number;
  hasPrev: boolean;
  hasNext: boolean;
  prevUrl: string | null;
  nextUrl: string | null;
  pages: number[];
  pageUrls: Record<number, string>;
}

/**
 * Build Typecho Box-style numbered pagination sequence with ellipsis markers.
 */
export function buildPageNavigatorItems(
  currentPage: number,
  totalPages: number,
  splitPage = 3,
): Array<number | 'ellipsis'> {
  if (totalPages <= 1) return totalPages === 1 ? [1] : [];
  const safeCurrent = Math.min(Math.max(1, currentPage), totalPages);
  const from = Math.max(1, safeCurrent - splitPage);
  const to = Math.min(totalPages, safeCurrent + splitPage);

  const items: Array<number | 'ellipsis'> = [];
  if (from > 1) {
    items.push(1);
    if (from > 2) items.push('ellipsis');
  }
  for (let i = from; i <= to; i++) {
    items.push(i);
  }
  if (to < totalPages) {
    if (to < totalPages - 1) items.push('ellipsis');
    items.push(totalPages);
  }
  return items;
}

/**
 * Calculate pagination info
 */
export function paginate(
  totalItems: number,
  currentPage: number,
  pageSize: number,
  baseUrl: string,
  maxVisible = 10
): PaginationInfo {
  const safePageSize = Math.max(1, pageSize);
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  const page = Math.min(Math.max(1, currentPage), totalPages);

  // Calculate visible page numbers
  let start = Math.max(1, page - Math.floor(maxVisible / 2));
  const end = Math.min(totalPages, start + maxVisible - 1);
  start = Math.max(1, end - maxVisible + 1);

  const pages: number[] = [];
  for (let i = start; i <= end; i++) {
    pages.push(i);
  }

  const buildPageUrl = (p: number): string => {
    if (p === 1) return baseUrl;
    const separator = baseUrl.endsWith('/') ? '' : '/';
    return `${baseUrl}${separator}page/${p}/`;
  };

  const pageUrls: Record<number, string> = {};
  for (const p of pages) {
    pageUrls[p] = buildPageUrl(p);
  }
  for (const item of buildPageNavigatorItems(page, totalPages)) {
    if (typeof item === 'number' && !pageUrls[item]) {
      pageUrls[item] = buildPageUrl(item);
    }
  }

  return {
    currentPage: page,
    totalPages,
    totalItems,
    pageSize,
    hasPrev: page > 1,
    hasNext: page < totalPages,
    prevUrl: page > 1 ? buildPageUrl(page - 1) : null,
    nextUrl: page < totalPages ? buildPageUrl(page + 1) : null,
    pages,
    pageUrls,
  };
}
