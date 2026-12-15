import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverPlugins } from '@/integrations/plugin-loader';
import { planPluginActivation, planPluginActivationAction, type PluginDependencyNode } from '@/lib/plugin-dependencies';

const temporaryRoots: string[] = [];

function writePlugin(directory: string, packageName: string): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({
    name: packageName,
    keywords: ['typecho', 'plugin'],
    typecho: { plugin: { id: packageName, name: packageName } },
  }));
  writeFileSync(join(directory, 'index.ts'), 'export default function init() {}');
}

function writePackage(directory: string, value: Record<string, unknown>): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify(value));
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('plugin loader declared dependencies', () => {
  it('extracts localized names and descriptions for the plugin list', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const name = 'typecho-plugin-localized';
    writePlugin(join(root, 'src', 'plugins', name), name);
    const locales = join(root, 'src', 'plugins', name, 'locales');
    mkdirSync(locales, { recursive: true });
    writeFileSync(join(locales, 'zh-CN.json'), JSON.stringify({
      [`plugin.${name}.name`]: '本地化插件',
      [`plugin.${name}.description`]: '中文描述',
      [`plugin.${name}.config.mode.label`]: '模式',
    }));
    writeFileSync(join(locales, 'en.json'), JSON.stringify({
      [`plugin.${name}.description`]: 'English description',
    }));
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { [name]: `file:src/plugins/${name}` },
    }));

    const plugins = discoverPlugins(root);

    expect(plugins[0].manifest.displayLocales).toEqual({
      'zh-CN': { name: '本地化插件', description: '中文描述' },
      en: { description: 'English description' },
    });
  });

  it('keeps local and nested imports root-relative through a symlinked checkout', () => {
    const directory = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(directory);
    const root = join(directory, 'checkout');
    const alias = join(directory, 'alias');
    const local = 'typecho-plugin-local';
    const nested = 'typecho-plugin-nested';
    writePlugin(join(root, 'src', 'plugins', local), local);
    writePackage(join(root, 'src', 'plugins', local), {
      name: local,
      keywords: ['typecho', 'plugin'],
      dependencies: { [nested]: '1.0.0' },
    });
    writePlugin(join(root, 'src', 'plugins', local, 'node_modules', nested), nested);
    writePackage(root, { dependencies: { [local]: `file:src/plugins/${local}` } });
    symlinkSync(root, alias, 'dir');
    const plugins = discoverPlugins(alias);
    expect(plugins.map(plugin => plugin.importPath)).toEqual([
      `/src/plugins/${local}/index.ts`,
      `/src/plugins/${local}/node_modules/${nested}/index.ts`,
    ]);
  });

  it('resolves workspace dependencies through the linked source package', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const local = 'typecho-plugin-workspace';
    writePlugin(join(root, 'src', 'plugins', local), local);
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    symlinkSync(join(root, 'src', 'plugins', local), join(root, 'node_modules', local), 'dir');
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { [local]: 'workspace:*' },
    }));

    const plugins = discoverPlugins(root);

    expect(plugins.map(plugin => plugin.packageName)).toEqual([local]);
    expect(plugins[0].packageDir).toBe(join(realpathSync(root), 'src', 'plugins', local));
    expect(plugins[0].importPath).toBe(`/src/plugins/${local}/index.ts`);
  });

  it('ignores a typecho plugin that is only present in node_modules', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    writePlugin(join(root, 'node_modules', 'typecho-plugin-unlisted'), 'typecho-plugin-unlisted');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: {} }));

    expect(discoverPlugins(root)).toEqual([]);
  });

  it('discovers declared local and registry-style plugins', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const localName = 'typecho-plugin-local';
    const externalName = 'typecho-plugin-external';
    writePlugin(join(root, 'src', 'plugins', localName), localName);
    writePlugin(join(root, 'node_modules', externalName), externalName);
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: {
        [localName]: `file:src/plugins/${localName}`,
        [externalName]: '1.0.0',
      },
    }));

    const plugins = discoverPlugins(root);

    expect(plugins.map(plugin => plugin.packageName)).toEqual([localName, externalName]);
    expect(plugins[0].importPath).toBe(`/src/plugins/${localName}/index.ts`);
    expect(plugins[1].importPath).toBe(`${externalName}/index.ts`);
  });

  it('discovers transitive plugins from runtime dependency metadata', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const parent = 'typecho-plugin-parent';
    const dependency = 'typecho-plugin-dependency';
    writePlugin(join(root, 'node_modules', parent), parent);
    writePackage(join(root, 'node_modules', parent), {
      name: parent,
      version: '1.0.0',
      keywords: ['typecho', 'plugin'],
      typecho: { plugin: { id: parent, name: parent, version: '1.0.0' } },
      dependencies: { [dependency]: '^2.0.0' },
    });
    writePackage(join(root, 'node_modules', dependency), {
      name: dependency,
      version: '2.1.0',
      keywords: ['typecho', 'plugin'],
      typecho: { plugin: { id: dependency, name: dependency, version: '2.1.0' } },
    });
    writeFileSync(join(root, 'node_modules', dependency, 'index.ts'), 'export default function init() {}');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { [parent]: '1.0.0' } }));

    const plugins = discoverPlugins(root);
    expect(plugins.map(plugin => plugin.id)).toEqual([parent, dependency]);
    expect(plugins[0].dependencies).toEqual([{
      pluginId: dependency,
      packageName: dependency,
      range: '^2.0.0',
      kind: 'required',
    }]);
    expect(plugins[0].issues).toEqual([]);
  });

  it('imports a transitive plugin from its nested node_modules path', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const parent = 'typecho-plugin-parent';
    const dependency = 'typecho-plugin-nested-dependency';
    writePackage(join(root, 'node_modules', parent), {
      name: parent,
      version: '1.0.0',
      keywords: ['typecho', 'plugin'],
      typecho: { plugin: { id: parent, name: parent, version: '1.0.0' } },
      dependencies: { [dependency]: '^1.0.0' },
    });
    writeFileSync(join(root, 'node_modules', parent, 'index.ts'), 'export default function init() {}');
    writePlugin(join(root, 'node_modules', parent, 'node_modules', dependency), dependency);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { [parent]: '1.0.0' } }));

    const plugins = discoverPlugins(root);
    expect(plugins.map(plugin => plugin.id)).toEqual([parent, dependency]);
    expect(plugins[1].importPath).toBe(`/node_modules/${parent}/node_modules/${dependency}/index.ts`);
  });

  it('ignores dev-only plugins and keeps optional dependency failures non-blocking', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const parent = 'typecho-plugin-parent';
    const devOnly = 'typecho-plugin-dev-only';
    writePlugin(join(root, 'node_modules', devOnly), devOnly);
    writePackage(join(root, 'node_modules', parent), {
      name: parent,
      version: '1.0.0',
      keywords: ['typecho', 'plugin'],
      typecho: { plugin: { id: parent, name: parent, version: '1.0.0' } },
      optionalDependencies: { 'typecho-plugin-missing-optional': '^1.0.0' },
    });
    writeFileSync(join(root, 'node_modules', parent, 'index.ts'), 'export default function init() {}');
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      dependencies: { [parent]: '1.0.0' },
      devDependencies: { [devOnly]: '1.0.0' },
    }));

    const plugins = discoverPlugins(root);
    expect(plugins.map(plugin => plugin.id)).toEqual([parent]);
    expect(plugins[0].issues).toEqual([]);
  });

  it('treats a non-semver dependency specifier as unverifiable instead of blocking', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const parent = 'typecho-plugin-parent';
    const dependency = 'typecho-plugin-latest-dependency';
    writePlugin(join(root, 'node_modules', parent), parent);
    writePackage(join(root, 'node_modules', parent), {
      name: parent,
      version: '1.0.0',
      keywords: ['typecho', 'plugin'],
      typecho: { plugin: { id: parent, name: parent, version: '1.0.0' } },
      dependencies: { [dependency]: 'latest' },
    });
    writePackage(join(root, 'node_modules', dependency), {
      name: dependency,
      version: '3.2.1',
      keywords: ['typecho', 'plugin'],
      typecho: { plugin: { id: dependency, name: dependency, version: '3.2.1' } },
    });
    writeFileSync(join(root, 'node_modules', dependency, 'index.ts'), 'export default function init() {}');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { [parent]: '1.0.0' } }));

    const plugins = discoverPlugins(root);
    const consumer = plugins.find(plugin => plugin.id === parent)!;
    expect(consumer.dependencies).toEqual([{
      pluginId: dependency,
      packageName: dependency,
      range: 'latest',
      kind: 'required',
    }]);
    expect(consumer.issues).toEqual([{
      pluginId: parent,
      dependencyId: dependency,
      code: 'unverifiable-dependency-range',
      message: expect.stringContaining('not a semver range'),
    }]);

    // The diagnostic is informational: the admin can still enable both
    // plugins, and the range check reports no version mismatch.
    const nodes = new Map<string, PluginDependencyNode>(
      plugins.map(plugin => [plugin.id, {
        id: plugin.id,
        dependencies: plugin.dependencies,
        issues: plugin.issues,
      }] as [string, PluginDependencyNode]),
    );
    const plan = planPluginActivation([parent, dependency], nodes);
    expect(plan.blocked).toEqual([]);
    expect(plan.effective).toEqual([dependency, parent]);
    expect(plan.diagnostics.map(issue => issue.code)).toEqual(['unverifiable-dependency-range']);
  });

  it('still reports a required dependency whose installed version misses the range', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const parent = 'typecho-plugin-parent';
    const dependency = 'typecho-plugin-old-dependency';
    writePlugin(join(root, 'node_modules', parent), parent);
    writePackage(join(root, 'node_modules', parent), {
      name: parent,
      version: '1.0.0',
      keywords: ['typecho', 'plugin'],
      typecho: { plugin: { id: parent, name: parent, version: '1.0.0' } },
      dependencies: { [dependency]: '^9.0.0' },
    });
    writePackage(join(root, 'node_modules', dependency), {
      name: dependency,
      version: '3.2.1',
      keywords: ['typecho', 'plugin'],
      typecho: { plugin: { id: dependency, name: dependency, version: '3.2.1' } },
    });
    writeFileSync(join(root, 'node_modules', dependency, 'index.ts'), 'export default function init() {}');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { [parent]: '1.0.0' } }));

    const consumer = discoverPlugins(root).find(plugin => plugin.id === parent)!;
    expect(consumer.issues).toEqual([{
      pluginId: parent,
      dependencyId: dependency,
      code: 'unsatisfied-required-dependency',
      message: expect.stringContaining('but 3.2.1 is installed'),
    }]);
  });

  it('preserves manifest fields when id is omitted and normalizes ./ entry paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const pkgName = 'typecho-plugin-no-id';
    const dir = join(root, 'src', 'plugins', pkgName);
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writePackage(dir, {
      name: pkgName,
      version: '1.2.3',
      keywords: ['typecho', 'plugin'],
      typecho: {
        plugin: {
          name: 'Custom Display Name',
          entry: './dist/main.js',
          config: { enabled: { type: 'checkbox', label: 'Enabled', default: '1' } },
        },
      },
    });
    writeFileSync(join(dir, 'dist', 'main.js'), 'export default function init() {}');
    writePackage(root, { dependencies: { [pkgName]: `file:src/plugins/${pkgName}` } });

    const [plugin] = discoverPlugins(root);
    expect(plugin.id).toBe(pkgName);
    expect(plugin.manifest.name).toBe('Custom Display Name');
    expect(plugin.manifest.config).toEqual({ enabled: { type: 'checkbox', label: 'Enabled', default: '1' } });
    expect(plugin.entryFile).toBe('dist/main.js');
    expect(plugin.importPath).toBe(`/src/plugins/${pkgName}/dist/main.js`);
  });

  it('does not flag installed non-plugin libraries whose name contains plugin', () => {
    const root = mkdtempSync(join(tmpdir(), 'typecho-plugin-loader-'));
    temporaryRoots.push(root);

    const host = 'typecho-plugin-host';
    const helperLib = 'markdown-it-plugin-helper';
    writePlugin(join(root, 'node_modules', host), host);
    writePackage(join(root, 'node_modules', host), {
      name: host,
      version: '1.0.0',
      keywords: ['typecho', 'plugin'],
      typecho: { plugin: { id: host, name: host } },
      dependencies: { [helperLib]: '^1.0.0' },
    });
    writePackage(join(root, 'node_modules', helperLib), {
      name: helperLib,
      version: '1.0.0',
      keywords: ['markdown'],
    });
    writePackage(root, { dependencies: { [host]: '1.0.0' } });

    const [plugin] = discoverPlugins(root);
    expect(plugin.issues).toEqual([]);
  });
});


describe('plugin activation dependency plans', () => {
  const nodes = new Map<string, PluginDependencyNode>([
    ['provider', { id: 'provider' }],
    ['consumer', {
      id: 'consumer',
      dependencies: [{ pluginId: 'provider', packageName: 'provider', range: '^1.0.0', kind: 'required' }],
    }],
    ['optional-consumer', {
      id: 'optional-consumer',
      dependencies: [{ pluginId: 'provider', packageName: 'provider', range: '^1.0.0', kind: 'optional' }],
    }],
  ]);

  it('does not auto-enable required dependencies', () => {
    const plan = planPluginActivation(['consumer'], nodes);
    expect(plan.effective).toEqual([]);
    expect(plan.blocked).toEqual(['consumer']);
    expect(plan.diagnostics[0].code).toBe('dependency-not-active');
  });

  it('orders active dependencies before their consumers', () => {
    expect(planPluginActivation(['consumer', 'provider'], nodes).effective)
      .toEqual(['provider', 'consumer']);
  });

  it('cascades required dependents but leaves optional consumers available', () => {
    const plan = planPluginActivationAction(
      ['provider', 'consumer', 'optional-consumer'],
      'provider',
      'deactivate',
      nodes,
    );
    expect(plan.ok).toBe(true);
    expect(plan.cascadedDependents).toEqual(['consumer']);
    expect(plan.effective).toEqual(['optional-consumer']);
  });

  it('still blocks a plugin whose dependency issue is a real version mismatch', () => {
    const plan = planPluginActivation(['consumer-blocked', 'provider'], new Map<string, PluginDependencyNode>([
      ['provider', { id: 'provider' }],
      ['consumer-blocked', {
        id: 'consumer-blocked',
        dependencies: [{ pluginId: 'provider', packageName: 'provider', range: '^9.0.0', kind: 'required' }],
        issues: [{
          pluginId: 'consumer-blocked',
          dependencyId: 'provider',
          code: 'unsatisfied-required-dependency',
          message: 'version mismatch',
        }],
      }],
    ]));
    expect(plan.blocked).toEqual(['consumer-blocked']);
    expect(plan.effective).toEqual(['provider']);
  });

  it('does not block a plugin whose only issue is an unverifiable range', () => {
    const plan = planPluginActivation(['consumer-notice', 'provider'], new Map<string, PluginDependencyNode>([
      ['provider', { id: 'provider' }],
      ['consumer-notice', {
        id: 'consumer-notice',
        dependencies: [{ pluginId: 'provider', packageName: 'provider', range: 'latest', kind: 'required' }],
        issues: [{
          pluginId: 'consumer-notice',
          dependencyId: 'provider',
          code: 'unverifiable-dependency-range',
          message: 'cannot verify the range',
        }],
      }],
    ]));
    expect(plan.blocked).toEqual([]);
    expect(plan.effective).toEqual(['provider', 'consumer-notice']);
  });
});
