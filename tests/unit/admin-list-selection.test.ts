/**
 * Guard for the admin list selection affordances.
 *
 * Regression: the row checkbox column used the responsive `kit-hidden-mb`
 * helper (hidden below 768px) while the pages still advertised bulk actions,
 * so on a narrow window there was no way to select a row at all. The select
 * column is now marked explicitly and the operate bar is flex-aligned, which
 * are CSS/markup contracts that cannot be asserted without a DOM harness.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('admin list selection', () => {
  it('keeps the select column and operate bar laid out by CSS, not by the responsive helper', () => {
    const css = readFileSync(join(process.cwd(), 'public/css/admin.css'), 'utf-8');

    expect(css).toContain('.typecho-list-table td.typecho-select-cell');
    expect(css).toContain('.typecho-list-operate .operate { display: flex; align-items: center;');
    expect(css).toContain('.btn-group { display: inline-block; vertical-align: middle; }');
  });
});
