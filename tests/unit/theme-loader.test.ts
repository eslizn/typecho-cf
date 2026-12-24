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

  it('exposes auto-discovered screenshots on manifest and emits valid virtual imports for digit-leading theme IDs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-theme-loader-'));
    temporaryRoots.push(root);

    const themeName = '2026-theme-demo';
    const dir = join(root, 'src', 'themes', themeName);
    mkdirSync(join(dir, 'components'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: themeName,
      keywords: ['typecho', 'theme'],
    }));
    writeFileSync(join(dir, 'theme.json'), JSON.stringify({
      id: themeName,
      name: '2026 Demo',
    }));
    writeFileSync(join(dir, 'style.css'), 'body {}');
    writeFileSync(join(dir, 'screenshot.png'), 'png');
    writeFileSync(join(dir, 'components', 'Index.astro'), '<div>demo</div>');
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { [themeName]: `file:src/themes/${themeName}` },
    }));

    const [theme] = discoverThemes(root);
    expect(theme.manifest.screenshot).toBe('screenshot.png');

    const hook = themeLoaderIntegration().hooks['astro:config:setup']!;
    let vitePlugin: { load: (id: string) => string | undefined } | undefined;
    const updateConfig = vi.fn((cfg: any) => {
      vitePlugin = cfg.vite.plugins[0];
    });
    await hook({
      command: 'sync',
      config: { root: pathToFileURL(root) },
      updateConfig,
    } as unknown as HookParameters<'astro:config:setup'>);

    const code = vitePlugin!.load('\0virtual:theme-templates')!;
    expect(code).toContain(`import Theme_0_2026_theme_demo_Index from "/src/themes/${themeName}/components/Index.astro";`);
    expect(code).toContain(`"${themeName}": { Index: Theme_0_2026_theme_demo_Index }`);
  });

  it('discovers custom page templates under components/pages/*.astro and exposes them on manifest and virtual module', async () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-theme-loader-'));
    temporaryRoots.push(root);

    const themeName = 'typecho-theme-custom-pages';
    const dir = join(root, 'src', 'themes', themeName);
    mkdirSync(join(dir, 'components', 'pages'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: themeName,
      keywords: ['typecho', 'theme'],
    }));
    writeFileSync(join(dir, 'theme.json'), JSON.stringify({
      id: themeName,
      name: 'Custom Pages Theme',
    }));
    writeFileSync(join(dir, 'style.css'), 'body {}');
    writeFileSync(join(dir, 'components', 'Page.astro'), '<div>default page</div>');
    writeFileSync(join(dir, 'components', 'pages', 'archives.astro'), '<div>archives page</div>');
    writeFileSync(join(dir, 'components', 'pages', 'links.astro'), '<div>links page</div>');
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { [themeName]: `file:src/themes/${themeName}` },
    }));

    const [theme] = discoverThemes(root);
    expect(theme.manifest.pageTemplates).toEqual(['archives', 'links']);

    const hook = themeLoaderIntegration().hooks['astro:config:setup']!;
    let vitePlugin: { load: (id: string) => string | undefined } | undefined;
    const updateConfig = vi.fn((cfg: any) => {
      vitePlugin = cfg.vite.plugins[0];
    });
    await hook({
      command: 'sync',
      config: { root: pathToFileURL(root) },
      updateConfig,
    } as unknown as HookParameters<'astro:config:setup'>);

    const code = vitePlugin!.load('\0virtual:theme-templates')!;
    expect(code).toContain(`components/pages/archives.astro`);
    expect(code).toContain(`components/pages/links.astro`);
    expect(code).toContain(`pageTemplates: { "archives":`);
  });

  it('skips themes whose id or stylesheet attempts path traversal', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-theme-loader-'));
    temporaryRoots.push(root);

    const badCssDir = join(root, 'src', 'themes', 'bad-css');
    mkdirSync(badCssDir, { recursive: true });
    writeFileSync(join(badCssDir, 'package.json'), JSON.stringify({
      name: 'bad-css',
      keywords: ['typecho', 'theme'],
    }));
    writeFileSync(join(badCssDir, 'theme.json'), JSON.stringify({
      id: 'bad-css',
      name: 'Bad CSS',
      stylesheet: '../escape.css',
    }));
    writeFileSync(join(root, 'src', 'themes', 'escape.css'), 'body {}');

    const badIdDir = join(root, 'src', 'themes', 'bad-id');
    mkdirSync(badIdDir, { recursive: true });
    writeFileSync(join(badIdDir, 'package.json'), JSON.stringify({
      name: 'bad-id',
      keywords: ['typecho', 'theme'],
    }));
    writeFileSync(join(badIdDir, 'theme.json'), JSON.stringify({
      id: '../escape',
      name: 'Bad ID',
    }));
    writeFileSync(join(badIdDir, 'style.css'), 'body {}');

    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: {
        'bad-css': 'file:src/themes/bad-css',
        'bad-id': 'file:src/themes/bad-id',
      },
    }));

    expect(discoverThemes(root)).toEqual([]);
  });
});
