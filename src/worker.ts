import { handle } from '@astrojs/cloudflare/handler';
import 'virtual:typecho-plugin-registry';
import { queue, scheduled as queueScheduled } from '@/plugins/typecho-plugin-queue/worker-events';

const LOGIN_FAILURE_PURGE_INTERVAL_MS = 10 * 60_000;
let lastScheduledPurgeAt = 0;

async function runScheduledLoginFailurePurge(env: Env, scheduledTime: number): Promise<void> {
  const now = Number.isFinite(scheduledTime) && scheduledTime > 0 ? scheduledTime : Date.now();
  if (lastScheduledPurgeAt > 0 && now - lastScheduledPurgeAt < LOGIN_FAILURE_PURGE_INTERVAL_MS) {
    return;
  }
  try {
    const [{ getPrimaryDb, schema }, { loadOptions }, { purgeExpiredLoginFailures, readLoginRateLimitConfig }, { REGISTER_RATE_LIMIT }] = await Promise.all([
      import('@/db'),
      import('@/lib/options'),
      import('@/lib/login-rate-limit'),
      import('@/lib/constants'),
    ]);
    if (!schema?.loginFailures) return;
    const primaryDb = getPrimaryDb(env.DB);
    if (typeof primaryDb?.delete !== 'function') return;
    const options = await loadOptions(primaryDb);
    const loginCfg = readLoginRateLimitConfig(options as unknown as Record<string, unknown>);
    const retentionSeconds = Math.max(loginCfg.windowSeconds, REGISTER_RATE_LIMIT.windowSeconds);
    await purgeExpiredLoginFailures(primaryDb, retentionSeconds, now);
    lastScheduledPurgeAt = now;
  } catch {
    // Best-effort cleanup; never break Cron execution if tables are absent or DB is unavailable.
  }
}

const scheduled: ExportedHandlerScheduledHandler<Env> = async (controller, env, ctx) => {
  await queueScheduled(controller, env, ctx);
  await runScheduledLoginFailurePurge(env, controller.scheduledTime);
};

const worker = {
  fetch: handle,
  scheduled,
  queue,
};

export default worker satisfies ExportedHandler<Env>;
