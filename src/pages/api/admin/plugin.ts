/**
 * Plugin management API
 * POST: Activate/deactivate a plugin
 */
import type { APIRoute } from 'astro';
import { setOptionsBatch } from '@/lib/options';
import { isAdminActionResponse, jsonAdminActionError, requireAdminAction } from '@/lib/admin-auth';
import { getRequestCoreContext } from '@/lib/context';
import {
  pluginExists,
  parseActivatedPlugins,
  setActivatedPlugins,
  getAvailablePlugins,
  pluginHasConfig,
  getPluginConfigDefaults,
  getPluginActivationActionPlan,
  loadPluginConfig,
  refreshPluginRoutes,
  getPluginRouteClaimsSnapshot,
} from '@/lib/plugin';
import { createRequestCapabilityRuntime } from '@/lib/request-capability';
import { createRequestI18n } from '@/lib/i18n-runtime';
import { jsonError, jsonOk } from '@/lib/http';
import { REQUEST_BODY_LIMITS } from '@/lib/constants';
import { readBoundedJson } from '@/lib/input';
import { i18nMessage } from '@/lib/i18n';

export const POST: APIRoute = async ({ request }) => {
  const auth = await requireAdminAction(request, 'administrator');
  if (isAdminActionResponse(auth)) {
    return jsonAdminActionError(request, auth);
  }

  try {
    const body = await readBoundedJson(request, REQUEST_BODY_LIMITS.adminForm) as { plugin?: string; action?: string };
    const pluginId = body.plugin;
    const action = body.action; // 'activate' or 'deactivate'

    if (!pluginId || typeof pluginId !== 'string') {
      return jsonError(400, i18nMessage('admin.api.pluginRequired', 'Please specify a plugin.'), undefined, auth.i18n);
    }

    if (action !== 'activate' && action !== 'deactivate') {
      return jsonError(400, i18nMessage('admin.api.pluginActionInvalid', 'Invalid action. Use activate or deactivate.'), undefined, auth.i18n);
    }

    const currentIds = parseActivatedPlugins(auth.options.activatedPlugins as string | undefined);
    const isLegacyCleanup = action === 'deactivate' && currentIds.includes(pluginId);
    if (!pluginExists(pluginId) && !isLegacyCleanup) {
      return jsonError(404, i18nMessage('admin.api.pluginNotFound', 'Plugin "{id}" does not exist. Install it with npm first.', { id: pluginId }), undefined, auth.i18n);
    }

    // Build the same dependency-aware action plan used by the admin page.
    const activationPlan = getPluginActivationActionPlan(currentIds, pluginId, action);
    if (!activationPlan.ok) {
      const details = activationPlan.diagnostics
        .filter(issue => issue.pluginId === pluginId || issue.dependencyId === pluginId)
        .map(issue => issue.message)
        .join(' ');
      return jsonError(400, details || 'Plugin dependencies are not satisfied.', undefined, auth.i18n);
    }

    const optionWrites: Record<string, string> = {};
    if (action === 'activate' && pluginHasConfig(pluginId)) {
      // Save default config on activation (like PHP Typecho)
      const defaults = getPluginConfigDefaults(pluginId);
      if (Object.keys(defaults).length > 0 && !auth.options[`plugin:${pluginId}`]) {
        optionWrites[`plugin:${pluginId}`] = JSON.stringify(defaults);
      }
    }

    // Save defaults and effective activation set in one atomic batch
    const newIds = activationPlan.effective;
    const serialized = JSON.stringify(newIds);
    optionWrites.activatedPlugins = serialized;
    await setOptionsBatch(auth.db, optionWrites);
    for (const [name, value] of Object.entries(optionWrites)) {
      (auth.options as Record<string, unknown>)[name] = value;
    }
    await setActivatedPlugins(auth.pluginCtx, newIds);
    auth.pluginCtx.routeResolverFailures = refreshPluginRoutes(
      auth.pluginCtx.activatedPlugins,
      id => loadPluginConfig(auth.options, id),
    );
    auth.pluginCtx.routeClaims = getPluginRouteClaimsSnapshot();
    auth.pluginCtx.capabilityRuntime = createRequestCapabilityRuntime({
      request,
      db: auth.db,
      options: auth.options,
      activatedPlugins: auth.pluginCtx.activatedPlugins,
      activationGeneration: auth.pluginCtx.activationGeneration,
    });
    const core = getRequestCoreContext(request);
    if (core) {
      const runtime = createRequestI18n(auth.options.lang, request, auth.pluginCtx.activatedPlugins);
      core.pluginCtx.activatedPlugins = auth.pluginCtx.activatedPlugins;
      core.pluginCtx.requestedPlugins = auth.pluginCtx.requestedPlugins;
      core.pluginCtx.activationDiagnostics = auth.pluginCtx.activationDiagnostics;
      core.pluginCtx.activationGeneration = auth.pluginCtx.activationGeneration;
      core.pluginCtx.routeClaims = auth.pluginCtx.routeClaims;
      core.pluginCtx.routeResolverFailures = auth.pluginCtx.routeResolverFailures;
      core.pluginCtx.capabilityRuntime = auth.pluginCtx.capabilityRuntime;
      core.i18n = runtime.i18n;
      core.resolvedLocale = runtime.resolvedLocale;
      core.autoLocale = runtime.autoLocale;
      auth.i18n = runtime.i18n;
    }

    // setOption() advanced cacheVersion above: public pages and other PoPs
    // pick up the new plugin set on their next request.

    return jsonOk({
      success: true,
      message: action === 'activate'
        ? auth.i18n.t('admin.plugin.activated', { id: pluginId }, 'Plugin "{id}" enabled')
        : auth.i18n.t('admin.plugin.deactivated', { id: pluginId }, 'Plugin "{id}" disabled'),
      plugin: pluginId,
      action,
      activatedPlugins: newIds,
      cascadedDependents: activationPlan.cascadedDependents,
      diagnostics: activationPlan.diagnostics,
      cleanedPlugins: currentIds.filter(id => !newIds.includes(id)),
    });
  } catch {
    return jsonError(400, i18nMessage('admin.error.invalidRequest', 'Invalid request.'), undefined, auth.i18n);
  }
};

/**
 * GET: List all available plugins and their activation status
 */
export const GET: APIRoute = async ({ request }) => {
  const auth = await requireAdminAction(request, 'administrator', { csrf: false, plugins: true });
  if (isAdminActionResponse(auth)) {
    return jsonAdminActionError(request, auth);
  }

  // `activatedPlugins` is the effective, request-local set after dependency
  // filtering. Keep the persisted administrator intent separate so an
  // invalid legacy entry cannot be reported as active merely because it is
  // still present in D1.
  const activatedIds = [...auth.pluginCtx.activatedPlugins];
  const requestedIds = auth.pluginCtx.requestedPlugins
    ? [...auth.pluginCtx.requestedPlugins]
    : parseActivatedPlugins(auth.options.activatedPlugins as string | undefined);
  const plugins = getAvailablePlugins(auth.pluginCtx);

  return jsonOk({
    plugins: plugins.map(p => ({
      id: p.id,
      name: p.isActive ? auth.i18n.t(`plugin.${p.id}.name`, {}, p.manifest.name) : p.manifest.name,
      description: p.isActive
        ? auth.i18n.t(`plugin.${p.id}.description`, {}, p.manifest.description || '')
        : p.manifest.description,
      author: p.manifest.author,
      version: p.manifest.version,
      homepage: p.manifest.homepage,
      isActive: p.isActive,
      status: p.status,
      packageName: p.packageName,
      dependencies: p.dependencies ?? [],
      dependencyIssues: p.dependencyIssues ?? [],
    })),
    activatedPlugins: activatedIds,
    requestedPlugins: requestedIds,
    diagnostics: auth.pluginCtx.activationDiagnostics ?? [],
  });
};
