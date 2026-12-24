/**
 * Astro integration: Theme Loader
 * 
 * Scans packages declared by the root package.json whose package.json
 * keywords contain both "typecho" and "theme", reads their theme.json,
 * copies CSS and assets to public/themes/{id}/, and registers all themes at
 * startup.
 *
 * NEW: Also scans for Astro template components in each theme's components/
 * directory and generates a Vite virtual module `virtual:theme-templates`
 * that maps theme IDs to their template components.
 */
import type { AstroIntegration } from 'astro';
import { readFileSync, existsSync, mkdirSync, cpSync, rmSync, statSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverDeclaredPackages, isSafeOutputId, resolveContainedPath } from './declared-packages';
import {
  MAX_TRANSLATION_ENTRIES,
  MAX_TRANSLATION_KEY_LENGTH,
  MAX_TRANSLATION_VALUE_LENGTH,
  normalizeLocale,
} from '../lib/i18n';

interface DiscoveredTheme {
  id: string;
  packageName: string;
  packageDir: string;
  importBase?: string;
  manifest: Record<string, any>;
  cssFile: string;
  screenshotFile?: string;
  locales: Record<string, Record<string, string>>;
  /** Astro component files found in components/ directory */
  components: Record<string, string>; // e.g. { Index: '/abs/path/Index.astro' }
  /** Optional custom page templates found in components/pages/*.astro */
  pageTemplates: Record<string, string>; // e.g. { archives: '/abs/path/components/pages/archives.astro' }
}

const TEMPLATE_TYPES = ['Index', 'Post', 'Page', 'Archive', 'NotFound'] as const;
const PAGE_TEMPLATE_FILE_PATTERN = /^([a-zA-Z0-9_-]+)\.astro$/;

/**
 * Check if a package's keywords contain both "typecho" and "theme" (case-insensitive).
 */
function isTypechoTheme(keywords: unknown): boolean {
  if (!Array.isArray(keywords)) return false;
  const lower = keywords.map((k: unknown) => String(k).toLowerCase());
  return lower.includes('typecho') && lower.includes('theme');
}

/**
 * Derive theme ID from package name or manifest.
 * Uses the full package name as the theme ID (no prefix stripping).
 */
function deriveThemeId(packageName: string, manifest?: Record<string, any>): string {
  if (manifest?.id) return manifest.id;
  return packageName;
}

export function discoverThemes(rootDir: string): DiscoveredTheme[] {
  const themes = new Map<string, DiscoveredTheme>();

  const addTheme = (theme: DiscoveredTheme | null): void => {
    if (theme) themes.set(theme.id, theme);
  };

  for (const dependency of discoverDeclaredPackages(rootDir)) {
    addTheme(tryLoadTheme(dependency.packageName, dependency.packageDir, dependency.importBase));
  }

  return [...themes.values()];
}

/**
 * Try to load a theme from a package directory.
 * First checks package.json keywords for ["typecho", "theme"],
 * then looks for theme.json or package.json.typecho.theme for manifest.
 */
function tryLoadTheme(packageName: string, packageDir: string, importBase?: string): DiscoveredTheme | null {
  const pkgJsonPath = join(packageDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return null;

  let pkgJson: Record<string, any>;
  try {
    pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));
  } catch {
    return null;
  }

  // Gate: keywords must contain both "typecho" and "theme"
  if (!isTypechoTheme(pkgJson.keywords)) return null;

  // Try theme.json first
  const manifestPath = join(packageDir, 'theme.json');
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      return buildTheme(packageName, packageDir, manifest, importBase);
    } catch (err) {
      console.warn(`[theme-loader] Failed to parse theme.json from ${packageName}:`, err);
      return null;
    }
  }

  // Fallback: package.json with typecho.theme field
  if (pkgJson.typecho?.theme) {
    const manifest = pkgJson.typecho.theme;
    return buildTheme(packageName, packageDir, manifest, importBase);
  }

  // Fallback: construct manifest from package.json fields
  const manifest: Record<string, any> = {
    name: pkgJson.name || packageName,
    description: pkgJson.description || '',
    author: typeof pkgJson.author === 'string' ? pkgJson.author : pkgJson.author?.name || '',
    version: pkgJson.version || '0.0.0',
  };
  return buildTheme(packageName, packageDir, manifest, importBase);
}

function buildTheme(
  packageName: string,
  packageDir: string,
  manifest: Record<string, any>,
  importBase?: string,
): DiscoveredTheme | null {
  const id = deriveThemeId(packageName, manifest);
  if (!isSafeOutputId(id)) {
    console.warn(`[theme-loader] Theme ${packageName}: invalid theme id "${id}", skipping.`);
    return null;
  }
  const cssFile = manifest.stylesheet || 'style.css';
  const cssPath = resolveContainedPath(packageDir, cssFile);

  if (!cssPath || !existsSync(cssPath)) {
    console.warn(`[theme-loader] Theme ${packageName}: CSS file ${cssFile} is invalid or not found, skipping.`);
    return null;
  }

  // Scan for Astro template components
  const components = scanThemeComponents(packageDir);
  const pageTemplates = scanThemePageTemplates(packageDir);
  const locales = scanThemeLocales(packageDir);
  const screenshotFile = findScreenshot(packageDir, manifest.screenshot);
  const nextManifest: Record<string, any> = { ...manifest, id };
  if (screenshotFile) {
    nextManifest.screenshot = screenshotFile;
  } else {
    delete nextManifest.screenshot;
  }
  const pageTemplateNames = Object.keys(pageTemplates);
  if (pageTemplateNames.length > 0) {
    nextManifest.pageTemplates = pageTemplateNames;
  } else {
    delete nextManifest.pageTemplates;
  }

  return {
    id,
    packageName,
    packageDir,
    importBase,
    manifest: nextManifest,
    cssFile,
    screenshotFile,
    components,
    pageTemplates,
    locales,
  };
}

/**
 * Scan a theme's components/ directory for Astro template files.
 * Returns a map like { Index: '/abs/path/to/Index.astro', Post: '...' }
 */
function scanThemeComponents(packageDir: string): Record<string, string> {
  const compsDir = join(packageDir, 'components');
  const result: Record<string, string> = {};

  if (!existsSync(compsDir) || !statSync(compsDir).isDirectory()) return result;

  for (const type of TEMPLATE_TYPES) {
    const filePath = join(compsDir, `${type}.astro`);
    if (existsSync(filePath)) {
      result[type] = filePath;
    }
  }

  return result;
}

/**
 * Scan a theme's components/pages/ directory for custom page templates.
 * Returns a deterministic sorted map like { archives: '/abs/path/components/pages/archives.astro' }.
 */
function scanThemePageTemplates(packageDir: string): Record<string, string> {
  const pagesDir = join(packageDir, 'components', 'pages');
  const result: Record<string, string> = {};

  if (!existsSync(pagesDir) || !statSync(pagesDir).isDirectory()) return result;

  const filenames = readdirSync(pagesDir).sort();
  for (const filename of filenames) {
    const match = filename.match(PAGE_TEMPLATE_FILE_PATTERN);
    if (!match) continue;
    const filePath = join(pagesDir, filename);
    if (!statSync(filePath).isFile()) continue;
    result[match[1]] = filePath;
  }

  return result;
}

function findScreenshot(packageDir: string, configuredScreenshot?: string): string | undefined {
  if (configuredScreenshot) {
    const path = resolveContainedPath(packageDir, configuredScreenshot);
    if (path && existsSync(path)) return configuredScreenshot;
  }

  // Try common screenshot filenames
  for (const name of ['screenshot.png', 'screenshot.jpg', 'screenshot.webp', 'preview.png', 'preview.jpg']) {
    if (existsSync(join(packageDir, name))) return name;
  }

  return undefined;
}

function copyThemeAssets(theme: DiscoveredTheme, publicDir: string): void {
  if (!isSafeOutputId(theme.id)) return;
  const themePublicDir = join(publicDir, 'themes', theme.id);
  mkdirSync(themePublicDir, { recursive: true });

  // Copy main CSS
  const srcCss = resolveContainedPath(theme.packageDir, theme.cssFile);
  if (srcCss && existsSync(srcCss)) {
    cpSync(srcCss, join(themePublicDir, 'style.css'));
  }

  // Copy screenshot if exists
  if (theme.screenshotFile) {
    const srcScreenshot = resolveContainedPath(theme.packageDir, theme.screenshotFile);
    if (srcScreenshot && existsSync(srcScreenshot)) {
      const ext = theme.screenshotFile.split('.').pop() || 'png';
      cpSync(srcScreenshot, join(themePublicDir, `screenshot.${ext}`));
    }
  }

  // Copy additional stylesheets if specified
  if (theme.manifest.stylesheets && Array.isArray(theme.manifest.stylesheets)) {
    for (const extra of theme.manifest.stylesheets) {
      if (typeof extra !== 'string') continue;
      const srcExtra = resolveContainedPath(theme.packageDir, extra);
      const destExtra = resolveContainedPath(themePublicDir, extra);
      if (srcExtra && destExtra && existsSync(srcExtra)) {
        mkdirSync(dirname(destExtra), { recursive: true });
        cpSync(srcExtra, destExtra);
      }
    }
  }

  // Copy assets directory if exists
  const assetsDir = resolveContainedPath(theme.packageDir, 'assets');
  if (assetsDir && existsSync(assetsDir) && statSync(assetsDir).isDirectory()) {
    cpSync(assetsDir, join(themePublicDir, 'assets'), { recursive: true });
  }
}

/**
 * Generate the virtual module source code for `virtual:theme-templates`.
 * This is a build-time generated module that maps theme IDs to their Astro components.
 */
function generateVirtualModule(discoveredThemes: DiscoveredTheme[]): string {
  const imports: string[] = [];
  const entries: string[] = [];

  // All themes (including default) are discovered via npm packages
  discoveredThemes.forEach((theme, index) => {
    const compEntries: string[] = [];
    const importRoot = theme.importBase ?? theme.packageName;
    const safeId = theme.id.replace(/[^a-zA-Z0-9_$]/g, '_');
    for (const type of TEMPLATE_TYPES) {
      if (theme.components[type]) {
        const varName = `Theme_${index}_${safeId}_${type}`;
        const specifier = `${importRoot}/components/${type}.astro`;
        imports.push(`import ${varName} from ${JSON.stringify(specifier)};`);
        compEntries.push(`${type}: ${varName}`);
      }
    }
    const pageTplEntries: string[] = [];
    for (const templateName of Object.keys(theme.pageTemplates)) {
      const safeTpl = templateName.replace(/[^a-zA-Z0-9_$]/g, '_');
      const varName = `Theme_${index}_${safeId}_Page_${safeTpl}`;
      const specifier = `${importRoot}/components/pages/${templateName}.astro`;
      imports.push(`import ${varName} from ${JSON.stringify(specifier)};`);
      pageTplEntries.push(`${JSON.stringify(templateName)}: ${varName}`);
    }
    if (pageTplEntries.length > 0) {
      compEntries.push(`pageTemplates: { ${pageTplEntries.join(', ')} }`);
    }
    if (compEntries.length > 0) {
      entries.push(`  ${JSON.stringify(theme.id)}: { ${compEntries.join(', ')} }`);
    }
  });

  return `${imports.join('\n')}

export const themeTemplates = {
${entries.join(',\n')}
};
`;
}

/** Discover static JSON catalogs under a theme's local locales/ directory. */
function scanThemeLocales(packageDir: string): Record<string, Record<string, string>> {
  const localesDir = join(packageDir, 'locales');
  if (!existsSync(localesDir) || !statSync(localesDir).isDirectory()) return {};

  const locales: Record<string, Record<string, string>> = {};
  for (const filename of readdirSync(localesDir)) {
    if (!filename.endsWith('.json')) continue;
    const locale = normalizeLocale(filename.slice(0, -'.json'.length));
    if (!locale) {
      console.warn(`[theme-loader] Ignoring invalid locale catalog ${filename} in ${packageDir}`);
      continue;
    }
    try {
      const parsed = JSON.parse(readFileSync(join(localesDir, filename), 'utf-8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('catalog must be an object');
      const entries = Object.entries(parsed);
      if (entries.length > MAX_TRANSLATION_ENTRIES) throw new Error('catalog is too large');
      const messages: Record<string, string> = {};
      for (const [key, value] of entries) {
        if (!key || key.length > MAX_TRANSLATION_KEY_LENGTH || typeof value !== 'string' || value.length > MAX_TRANSLATION_VALUE_LENGTH) {
          throw new Error(`invalid message ${key}`);
        }
        messages[key] = value;
      }
      locales[locale] = messages;
    } catch (error) {
      console.warn(`[theme-loader] Failed to parse locale catalog ${filename} in ${packageDir}:`, error);
    }
  }
  return locales;
}

/** Generate data-only theme registrations for every server entrypoint. */
function generateThemeRegistryModule(discoveredThemes: DiscoveredTheme[]): string {
  const entries = discoveredThemes.map((theme) => ({
    packageName: theme.packageName,
    manifest: theme.manifest,
    cssPath: `/themes/${theme.id}/style.css`,
    locales: theme.locales,
  }));
  return `export const themeRegistryEntries = ${JSON.stringify(entries)};\n`;
}

export default function themeLoaderIntegration(): AstroIntegration {
  let discoveredThemes: DiscoveredTheme[] = [];

  return {
    name: 'typecho-theme-loader',
    hooks: {
      'astro:config:setup': ({ command, config, updateConfig }) => {
        const rootDir = config.root ? fileURLToPath(config.root) : process.cwd();
        const publicDir = join(rootDir, 'public');

        // Discover themes
        discoveredThemes = discoverThemes(rootDir);

        if (command !== 'sync') {
          const themesRoot = join(publicDir, 'themes');
          if (existsSync(themesRoot) && statSync(themesRoot).isDirectory()) {
            const activeIds = new Set(discoveredThemes.map(theme => theme.id));
            for (const entry of readdirSync(themesRoot)) {
              if (!activeIds.has(entry)) {
                rmSync(join(themesRoot, entry), { recursive: true, force: true });
              }
            }
          }
        }

        if (discoveredThemes.length > 0) {
          console.log(`[theme-loader] Discovered ${discoveredThemes.length} theme(s):`);
          for (const theme of discoveredThemes) {
            const compCount = Object.keys(theme.components).length;
            console.log(`  - ${theme.manifest.name || theme.id} (${theme.packageName}) [${compCount} component(s)]`);
            // Type generation needs the registry, not served assets. Do not
            // write into the public directory a concurrent build is reading.
            if (command !== 'sync') copyThemeAssets(theme, publicDir);
          }
        } else {
          console.log('[theme-loader] No npm themes found. Only the built-in default theme is available.');
        }

        // Generate virtual module source
        const virtualModuleCode = generateVirtualModule(discoveredThemes);
        const themeRegistryCode = generateThemeRegistryModule(discoveredThemes);

        // Add Vite plugin for the virtual module
        updateConfig({
          vite: {
            plugins: [{
              name: 'typecho-theme-templates',
              resolveId(id: string) {
                if (id === 'virtual:theme-templates') return '\0virtual:theme-templates';
                if (id === 'virtual:typecho-theme-registry') return '\0virtual:typecho-theme-registry';
              },
              load(id: string) {
                if (id === '\0virtual:theme-templates') return virtualModuleCode;
                if (id === '\0virtual:typecho-theme-registry') return themeRegistryCode;
              },
            }],
          },
        });

      },

      'astro:build:done': () => {
        if (discoveredThemes.length > 0) {
          console.log(`[theme-loader] Build complete. ${discoveredThemes.length} theme(s) bundled.`);
        }
      },
    },
  };
}
