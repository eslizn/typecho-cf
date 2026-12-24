import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const themeRoot = join(process.cwd(), 'src/themes/typecho-theme-paperline');

describe('Paperline search control', () => {
  it('keeps the icon button from inheriting the larger submit-button minimum height', () => {
    const stylesheet = readFileSync(
      join(themeRoot, 'style.css'),
      'utf8',
    );

    expect(stylesheet).toContain('#search button');
    expect(stylesheet).toContain('min-height: 24px;');
  });

  it('styles the inline vector search icon cleanly', () => {
    const stylesheet = readFileSync(join(themeRoot, 'style.css'), 'utf8');
    const searchButtonRule = stylesheet.match(/#search button\s*\{([\s\S]*?)\}/)?.[1] ?? '';

    expect(stylesheet).toContain('#search button .search-icon');
    expect(searchButtonRule).toContain('display: flex;');
    expect(searchButtonRule).toContain('align-items: center;');
    expect(searchButtonRule).toContain('justify-content: center;');
  });
});
