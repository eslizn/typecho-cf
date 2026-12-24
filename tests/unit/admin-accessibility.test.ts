import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');

describe('admin accessibility contracts', () => {
  it('provides a visible keyboard focus treatment', () => {
    expect(read('public/css/admin.css')).toContain(':focus-visible');
    expect(read('public/css/admin.css')).toContain('#E47E00');
  });
});
