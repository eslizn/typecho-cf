import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const themeModule = readFileSync(join(process.cwd(), 'src/lib/theme.ts'), 'utf-8');
const defaultThemeManifest = JSON.parse(readFileSync(join(process.cwd(), 'src/themes/typecho-theme-minimal/theme.json'), 'utf-8')) as Record<string, unknown>;

describe('theme config metadata and registry wiring', () => {
  it('exposes upstream-compatible logoUrl and sidebarBlock configuration on the built-in default theme', () => {
    expect(defaultThemeManifest.config).toBeDefined();
    expect(Object.keys(defaultThemeManifest.config as Record<string, unknown>)).toEqual([
      'logoUrl',
      'sidebarBlock',
    ]);
  });

  it('initializes the theme registry for API entrypoints without page-ssr', () => {
    expect(themeModule).toContain("from 'virtual:typecho-theme-registry'");
    expect(themeModule).toContain('for (const entry of themeRegistryEntries)');
  });
});
