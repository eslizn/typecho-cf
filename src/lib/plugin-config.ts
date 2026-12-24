import type { AdminActionContext } from '@/lib/admin-auth';
import { PLUGIN_CONFIG_TIMEOUT_MS } from '@/lib/constants';
import { setOption, type SiteOptions } from '@/lib/options';
import {
  applyFilter,
  getPlugin,
  getPluginConfigDefaults,
  getPluginInitFailures,
  isPluginActive,
  loadPluginConfig,
  parsePluginConfigFormData,
  pluginHasConfig,
  PLUGIN_CONFIG_ROW_ID,
  type PluginConfigField,
} from '@/lib/plugin';
import { withTimeout } from '@/lib/timeout';
import {
  allowlistConfigSettings as allowlistSettings,
  findTokenValidationError,
  isRecord,
  maskConfigDefinitions as maskedDefinitions,
  maskConfigValues as maskValues,
  restoreConfigSecrets as restoreSecrets,
  stripConfigRowIds,
} from '@/lib/config';

export { CONFIG_SECRET_PLACEHOLDER as PLUGIN_CONFIG_SECRET_PLACEHOLDER } from '@/lib/config';
export { PLUGIN_CONFIG_ROW_ID };

export class PluginConfigurationError extends Error {
  constructor(
    public readonly code: 'not_found' | 'inactive' | 'invalid' | 'validation_failed',
    message: string,
    public readonly status: 400 | 404 = code === 'not_found' ? 404 : 400,
  ) {
    super(message);
    this.name = 'PluginConfigurationError';
  }
}

export interface PluginConfigurationView {
  plugin: string;
  name: string;
  fields: Record<string, PluginConfigField>;
  values: Record<string, unknown>;
}

export interface PluginConfigurationSaveInput {
  pluginId: string;
  settings: Record<string, unknown> | FormData;
  request: Request;
}

export interface PluginConfigurationSaveResult {
  success: true;
  message: string;
  plugin: string;
  settings: Record<string, unknown>;
}

function assertTokenValues(
  fields: Record<string, PluginConfigField>,
  submitted: Record<string, unknown>,
  auth: AdminActionContext,
): void {
  const issue = findTokenValidationError(fields, submitted);
  if (!issue) return;
  if (issue.code === 'limit') {
    throw new PluginConfigurationError('validation_failed', auth.i18n.t(
      'admin.config.tokenLimitReached',
      { max: issue.max },
      `At most ${issue.max} tokens are allowed.`,
    ));
  }
  if (issue.code === 'duplicate') {
    throw new PluginConfigurationError('validation_failed', auth.i18n.t(
      'admin.config.tokenDuplicate',
      {},
      'Duplicate access tokens are not allowed.',
    ));
  }
  throw new PluginConfigurationError('validation_failed', auth.i18n.t(
    'admin.config.tokenInvalid',
    {},
    'Access tokens must be 16-128 characters using letters, digits, underscore, or hyphen.',
  ));
}

function isR2BindingLike(value: unknown): boolean {
  return !!value
    && typeof value === 'object'
    && typeof (value as R2Bucket).get === 'function'
    && typeof (value as R2Bucket).put === 'function'
    && typeof (value as R2Bucket).delete === 'function'
    && typeof (value as R2Bucket).head === 'function'
    && typeof (value as R2Bucket).list === 'function';
}

async function assertR2BindingSelections(
  fields: Record<string, PluginConfigField>,
  values: Record<string, unknown>,
  auth: AdminActionContext,
): Promise<void> {
  let availableBindings: Set<string> | null = null;
  const loadBindings = async (): Promise<Set<string> | null> => {
    if (availableBindings !== null) return availableBindings;
    try {
      const mod = await import('cloudflare:workers');
      const runtimeEnv = (mod as unknown as { env?: Record<string, unknown> }).env;
      if (!runtimeEnv || typeof runtimeEnv !== 'object') return null;
      const names = new Set<string>();
      for (const [name, value] of Object.entries(runtimeEnv)) {
        if (isR2BindingLike(value)) names.add(name);
      }
      availableBindings = names;
      return names;
    } catch {
      return null;
    }
  };

  const inspect = async (defs: Record<string, PluginConfigField>, record: Record<string, unknown>): Promise<void> => {
    for (const [key, field] of Object.entries(defs)) {
      const val = record[key];
      if (field.optionsSource === 'r2Bindings' && typeof val === 'string' && val.trim()) {
        const bindings = await loadBindings();
        if (bindings && bindings.size > 0 && !bindings.has(val.trim())) {
          throw new PluginConfigurationError(
            'validation_failed',
            auth.i18n.t('admin.config.invalidR2Binding', { name: val.trim() }, `R2 binding "${val.trim()}" is not configured.`),
          );
        }
      } else if (field.type === 'object' && field.itemFields && isRecord(val)) {
        await inspect(field.itemFields, val);
      } else if (field.type === 'repeatable' && field.itemFields && Array.isArray(val)) {
        for (const row of val) {
          if (isRecord(row)) await inspect(field.itemFields, row);
        }
      }
    }
  };

  await inspect(fields, values);
}

function getDefinition(pluginId: string) {
  const plugin = getPlugin(pluginId);
  if (!plugin || !pluginHasConfig(pluginId) || !plugin.manifest.config) {
    throw new PluginConfigurationError('not_found', '插件不存在或无配置项');
  }
  return { plugin, fields: plugin.manifest.config };
}

export function getPluginConfigurationView(
  options: SiteOptions | Record<string, unknown>,
  pluginId: string,
): PluginConfigurationView {
  const { plugin, fields } = getDefinition(pluginId);
  const values = loadPluginConfig(options, pluginId);
  return {
    plugin: pluginId,
    name: plugin.manifest.name,
    fields: maskedDefinitions(fields),
    values: maskValues(fields, values),
  };
}

export async function savePluginConfiguration(
  auth: AdminActionContext,
  input: PluginConfigurationSaveInput,
): Promise<PluginConfigurationSaveResult> {
  const pluginId = input.pluginId.trim();
  if (!pluginId) throw new PluginConfigurationError('invalid', '请指定插件标识');
  const { fields } = getDefinition(pluginId);
  if (!isPluginActive(auth.pluginCtx, pluginId)) {
    const requested = auth.pluginCtx.requestedPlugins?.includes(pluginId);
    const failed = Object.hasOwn(getPluginInitFailures(), pluginId);
    if (requested && failed) {
      throw new PluginConfigurationError(
        'validation_failed',
        auth.i18n.t('admin.config.pluginInitFailed', {}, 'The plugin is enabled but failed to initialize. Check logs and retry later.'),
      );
    }
    throw new PluginConfigurationError('inactive', '请先启用插件');
  }

  const submitted = input.settings instanceof FormData
    ? parsePluginConfigFormData(fields, input.settings)
    : input.settings;
  if (!isRecord(submitted)) {
    throw new PluginConfigurationError('invalid', '请提供配置数据');
  }
  assertTokenValues(fields, submitted, auth);

  const defaults = getPluginConfigDefaults(pluginId);
  const previous = loadPluginConfig(auth.options, pluginId);
  const sanitized = allowlistSettings(fields, submitted, defaults);
  const restored = restoreSecrets(fields, sanitized, previous);
  await assertR2BindingSelections(fields, restored, auth);

  let validation: { success?: boolean; settings?: Record<string, unknown>; error?: string };
  const validationFallback = auth.i18n.t(
    'admin.config.validationFailed',
    {},
    'Plugin configuration validation failed.',
  );
  try {
    validation = await withTimeout(
      applyFilter(auth.pluginCtx, 'plugin:config:beforeSave', {
        success: true,
        settings: restored,
      }, {
        pluginId,
        settings: restored,
        db: auth.db,
        options: auth.options,
        user: auth.user,
        request: input.request,
        i18n: auth.i18n,
        capabilityRuntime: auth.pluginCtx.capabilityRuntime,
      }),
      PLUGIN_CONFIG_TIMEOUT_MS,
      auth.i18n.t(
        'admin.config.validationTimeout',
        {},
        'Plugin configuration validation timed out. Try again later.',
      ),
    );
  } catch (error) {
    throw new PluginConfigurationError(
      'validation_failed',
      error instanceof Error ? error.message : validationFallback,
    );
  }

  if (!validation?.success) {
    throw new PluginConfigurationError(
      'validation_failed',
      validation?.error || validationFallback,
    );
  }

  const validatedInput = isRecord(validation.settings) ? validation.settings : restored;
  assertTokenValues(fields, validatedInput, auth);
  const finalAllowed = allowlistSettings(fields, validatedInput, restored);
  await assertR2BindingSelections(fields, finalAllowed, auth);
  const finalSettings = stripConfigRowIds(fields, restoreSecrets(fields, finalAllowed, previous)) as Record<string, unknown>;
  await setOption(auth.db, `plugin:${pluginId}`, JSON.stringify(finalSettings));

  return {
    success: true,
    message: auth.i18n.t('admin.config.pluginSaved', {}, 'Plugin settings saved'),
    plugin: pluginId,
    settings: maskValues(fields, finalSettings),
  };
}
