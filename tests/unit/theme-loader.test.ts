import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HookParameters } from 'astro';
import { afterEach, describe, expect, it, vi } from 'vitest';
import themeLoaderIntegration, { discoverThemes } from '@/integrations/theme-loader';

const temporaryRoots: string[] = [];

function writeTheme(
  directory: string,
  config: Record<string, unknown> | undefined,
  locales?: Record<string, Record<string, string>>,
): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({
    name: 'typecho-theme-fixture',
    keywords: ['typecho', 'theme'],
  }));
  writeFileSync(join(directory, 'theme.json'), JSON.stringify({
    id: 'typecho-theme-fixture',
    name: 'Fixture',
    ...(config ? { config } : {}),
  }));
  writeFileSync(join(directory, 'style.css'), 'body {}');
  if (locales) {
    const localesDir = join(directory, 'locales');
    mkdirSync(localesDir, { recursive: true });
    for (const [locale, messages] of Object.entries(locales)) {
      writeFileSync(join(localesDir, `${locale}.json`), JSON.stringify(messages));
    }
  }
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('theme loader local file dependencies', () => {
  it('registers themes during sync but only copies assets when they are needed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-theme-loader-'));
    temporaryRoots.push(root);
    const themeName = 'typecho-theme-fixture';
    writeTheme(join(root, 'src', 'themes', themeName), undefined);
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { [themeName]: `file:src/themes/${themeName}` },
    }));

    const hook = themeLoaderIntegration().hooks['astro:config:setup']!;
    const updateConfig = vi.fn();
    const config = { root: pathToFileURL(root) };
    const asset = join(root, 'public', 'themes', themeName, 'style.css');

    await hook({ command: 'sync', config, updateConfig } as unknown as HookParameters<'astro:config:setup'>);
    expect(updateConfig).toHaveBeenCalledOnce();
    expect(existsSync(asset)).toBe(false);
    await hook({ command: 'build', config, updateConfig } as unknown as HookParameters<'astro:config:setup'>);
    expect(readFileSync(asset, 'utf8')).toBe('body {}');
  });

  it('prefers the current source manifest over a stale node_modules snapshot', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-theme-loader-'));
    temporaryRoots.push(root);

    writeTheme(join(root, 'node_modules', 'typecho-theme-fixture'), undefined);
    writeTheme(join(root, 'src', 'themes', 'typecho-theme-fixture'), {
      footerText: { type: 'text', label: 'Footer text' },
    });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: {
        'typecho-theme-fixture': 'file:src/themes/typecho-theme-fixture',
      },
    }));

    const [theme] = discoverThemes(root);

    expect(theme.packageDir).toBe(join(realpathSync(root), 'src', 'themes', 'typecho-theme-fixture'));
    expect(theme.manifest.config).toEqual({
      footerText: { type: 'text', label: 'Footer text' },
    });
  });

  it('resolves workspace dependencies through the linked source package', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-theme-loader-'));
    temporaryRoots.push(root);

    const themeName = 'typecho-theme-fixture';
    writeTheme(join(root, 'src', 'themes', themeName), undefined);
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    symlinkSync(join(root, 'src', 'themes', themeName), join(root, 'node_modules', themeName), 'dir');
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { [themeName]: 'workspace:*' },
    }));

    const [theme] = discoverThemes(root);

    expect(theme.packageDir).toBe(join(realpathSync(root), 'src', 'themes', themeName));
  });

  it('ignores an unlisted theme that only exists in node_modules', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-theme-loader-'));
    temporaryRoots.push(root);

    writeTheme(join(root, 'node_modules', 'typecho-theme-unlisted'), undefined);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: {} }));

    expect(discoverThemes(root)).toEqual([]);
  });

  it('discovers theme-local translation catalogs and normalizes locale names', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-theme-loader-'));
    temporaryRoots.push(root);

    writeTheme(join(root, 'src', 'themes', 'typecho-theme-fixture'), undefined, {
      zh_CN: { 'theme.greeting': '你好' },
      en: { 'theme.greeting': 'Hello' },
    });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: {
        'typecho-theme-fixture': 'file:src/themes/typecho-theme-fixture',
      },
    }));

    const [theme] = discoverThemes(root);

    expect(theme.locales).toEqual({
      'zh-CN': { 'theme.greeting': '你好' },
      en: { 'theme.greeting': 'Hello' },
    });
  });
});
