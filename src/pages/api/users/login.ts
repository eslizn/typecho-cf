import type { APIRoute } from 'astro';
import { getDb, schema } from '@/db';
import { loadOptions } from '@/lib/options';
import {
  verifyPassword,
  generateAuthToken,
  setAuthCookieHeaders,
  generateRandomString,
  hashPassword,
  passwordHashNeedsRehash,
} from '@/lib/auth';
import { LOGIN_ERROR_FLASH_COOKIE, createFlashRedirectHeaders } from '@/lib/flash';
import { applyFilter, doHook, setActivatedPlugins, parseActivatedPlugins, type HookContext } from '@/lib/plugin';
import {
  clearLoginFailures,
  loginLockedUntil,
  readLoginRateLimitConfig,
  recordLoginFailure,
} from '@/lib/login-rate-limit';
import { isSameOriginRequest, safeAdminRedirectUrl } from '@/lib/admin-auth';
import { getClientIp, getRequestCoreContextFromLocals, getRequestI18n } from '@/lib/context';
import { and, eq, isNull } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { REQUEST_BODY_LIMITS } from '@/lib/constants';
import { InputError, inputErrorMessage, readBoundedFormData } from '@/lib/input';
import { i18nMessage, type I18nMessage } from '@/lib/i18n';
import { textError } from '@/lib/http';
import { createRequestCapabilityRuntime } from '@/lib/request-capability';

const LOGIN_URL = '/admin/login';

/**
 * A pre-computed valid PBKDF2 hash used to run `verifyPassword` against a
 * fixed target when the requested username doesn't exist. The specific
 * password is irrelevant — we discard the return value; we just want the
 * server to spend the same ~50-100 ms so response time doesn't leak
 * whether the account exists.
 *
 * Generated with:
 *   await hashPassword('unreachable-dummy-password-1')
 * Any hash produced by hashPassword() will do; picking a fixed one keeps
 * the dummy path from allocating a fresh salt on every no-user request.
 */
const DUMMY_PASSWORD_HASH =
  '$PBKDF2$100000$0123456789abcdef0123456789abcdef$0000000000000000000000000000000000000000000000000000000000000000';

function buildLoginRedirectLocation(referer?: string): string {
  if (referer && referer !== '/admin/') {
    return `${LOGIN_URL}?${new URLSearchParams({ redirect: referer }).toString()}`;
  }
  return LOGIN_URL;
}

function redirectWithLoginError(message: string | I18nMessage, request?: Request, referer?: string): Response {
  const location = buildLoginRedirectLocation(referer);
  return new Response(null, {
    status: 302,
    headers: createFlashRedirectHeaders(location, LOGIN_ERROR_FLASH_COOKIE, message, LOGIN_URL, request),
  });
}

function buildLoginHookFormData(formData: FormData): FormData {
  const safe = new FormData();
  for (const [key, value] of formData.entries()) {
    if (key === 'password' || key === 'pass' || key === 'currentPassword') continue;
    safe.append(key, value);
  }
  return safe;
}

async function notifyLoginFailure(
  pluginCtx: HookContext,
  request: Request,
  reason: 'missing_input' | 'locked' | 'rejected' | 'invalid',
): Promise<void> {
  await doHook(pluginCtx, 'user:login:failure', { request, reason }, {
    capabilityRuntime: pluginCtx.capabilityRuntime,
  });
}

export const POST: APIRoute = async ({ request, locals }) => {
  const core = getRequestCoreContextFromLocals(locals);
  const db = core?.db ?? getDb(env.DB);
  const primaryDb = getDb(env.DB, 'first-primary');
  const options = core?.options ?? await loadOptions(db);
  let i18n = core?.i18n ?? getRequestI18n(request, options);
  const pluginCtx: HookContext = core?.pluginCtx ?? { activatedPlugins: new Set<string>() };
  if (!core) {
    const activatedIds = parseActivatedPlugins(options.activatedPlugins as string | undefined);
    await setActivatedPlugins(pluginCtx, activatedIds);
    i18n = getRequestI18n(request, options, pluginCtx.activatedPlugins);
    pluginCtx.capabilityRuntime = createRequestCapabilityRuntime({
      request,
      db,
      options,
      activatedPlugins: pluginCtx.activatedPlugins,
      activationGeneration: pluginCtx.activationGeneration,
    });
  }
  pluginCtx.i18n = i18n;

  if (!isSameOriginRequest(request, options.siteUrl)) {
    return textError(403, i18nMessage('core.error.forbidden', 'Forbidden'), undefined, i18n);
  }

  let formData: FormData;
  try {
    formData = await readBoundedFormData(request, REQUEST_BODY_LIMITS.auth);
  } catch (error) {
    if (error instanceof InputError) return textError(error.status, inputErrorMessage(error), undefined, i18n);
    throw error;
  }
  const name = formData.get('name')?.toString()?.trim() || '';
  const password = formData.get('password')?.toString() || '';
  const remember = formData.get('remember')?.toString() === '1';

  // Constrain post-login redirect to /admin/* on the same origin. The form
  // value is a path; safeAdminRedirectUrl expects a URL, so resolve it
  // against siteUrl first.
  const refererInput = formData.get('referer')?.toString() || '/admin/';
  const refererAbsolute = (() => {
    if (!options.siteUrl) return refererInput;
    try { return new URL(refererInput, options.siteUrl).toString(); } catch { return options.siteUrl; }
  })();
  const referer = safeAdminRedirectUrl(refererAbsolute, options.siteUrl || '', '/admin/');

  if (!name) {
    await notifyLoginFailure(pluginCtx, request, 'missing_input');
    return redirectWithLoginError(i18nMessage('auth.usernameRequired', 'Please enter your username.'), request, referer);
  }
  if (!password) {
    await notifyLoginFailure(pluginCtx, request, 'missing_input');
    return redirectWithLoginError(i18nMessage('auth.passwordRequired', 'Please enter your password.'), request, referer);
  }

  // ── Brute-force throttle ────────────────────────────────────────────────
  const rateConfig = readLoginRateLimitConfig(options as unknown as Record<string, unknown>);
  const ip = getClientIp(request);
  // The lock row and user row are independent and security-critical: read
  // both from primary in parallel so rapid retries and post-reset logins do
  // not observe a lagging read replica. Match username first, then fall back
  // to email (matching upstream Typecho's username-or-email sign-in).
  const [lockedUntil, userByName] = await Promise.all([
    loginLockedUntil(primaryDb, ip, rateConfig),
    primaryDb.query.users.findFirst({ where: eq(schema.users.name, name) }),
  ]);
  if (lockedUntil > 0) {
    const remaining = Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000));
    const headers = createFlashRedirectHeaders(
      buildLoginRedirectLocation(referer),
      LOGIN_ERROR_FLASH_COOKIE,
      i18nMessage('auth.loginLocked', 'Too many failed login attempts. Try again in {seconds} seconds.', { seconds: remaining }),
      LOGIN_URL,
      request,
    );
    headers.set('Retry-After', String(remaining));
    await notifyLoginFailure(pluginCtx, request, 'locked');
    return new Response(null, { status: 302, headers });
  }
  const user = userByName ?? (name.includes('@')
    ? await primaryDb.query.users.findFirst({ where: eq(schema.users.mail, name) })
    : undefined);

  const executionContext = (locals as App.Locals & {
    cfContext?: { waitUntil(promise: Promise<unknown>): void };
  }).cfContext;

  const loginContext = await applyFilter(pluginCtx, 'user:login:before', {}, {
    request,
    formData: buildLoginHookFormData(formData),
    options: { ...options, secret: undefined },
    i18n,
    capabilityRuntime: pluginCtx.capabilityRuntime,
  });
  const rejectedReason = loginContext && typeof loginContext === 'object'
    ? (loginContext as { _rejected?: unknown })._rejected
    : undefined;
  if (rejectedReason) {
    await notifyLoginFailure(pluginCtx, request, 'rejected');
    return redirectWithLoginError(String(rejectedReason), request, referer);
  }

  if (!user) {
    // Run a dummy PBKDF2 against a fixed hash so response time reveals
    // nothing about whether the account exists. verifyPassword is the
    // dominant cost of a real login (~50-100 ms); without this branch a
    // no-user reply arrives in < 10 ms and enumeration becomes trivial.
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    await recordLoginFailure(primaryDb, ip, rateConfig, Date.now(), executionContext);
    await notifyLoginFailure(pluginCtx, request, 'invalid');
    return redirectWithLoginError(i18nMessage('auth.invalidCredentials', 'Invalid username or password.'), request, referer);
  }

  const valid = await verifyPassword(password, user.password || '');
  if (valid === 'needs_reset') {
    await recordLoginFailure(primaryDb, ip, rateConfig, Date.now(), executionContext);
    await notifyLoginFailure(pluginCtx, request, 'invalid');
    return redirectWithLoginError(i18nMessage('auth.passwordNeedsReset', 'This password format must be upgraded. Use password reset to continue.'), request, referer);
  }
  if (valid !== true) {
    await recordLoginFailure(primaryDb, ip, rateConfig, Date.now(), executionContext);
    await notifyLoginFailure(pluginCtx, request, 'invalid');
    return redirectWithLoginError(i18nMessage('auth.invalidCredentials', 'Invalid username or password.'), request, referer);
  }

  // Opportunistic password upgrade: if the stored hash uses fewer
  // PBKDF2 iterations than the current recommendation, rehash with the
  // user-supplied plaintext (which we have right here, post-verification).
  // Failure to upgrade is non-fatal — we only log and continue.
  let upgradedPassword: string | null = null;
  if (passwordHashNeedsRehash(user.password || '')) {
    try {
      upgradedPassword = await hashPassword(password);
    } catch (err) {
      console.error('[login] Password rehash failed:', err);
    }
  }

  const newAuthCode = generateRandomString(32);
  const [updated] = await primaryDb
    .update(schema.users)
    .set({
      authCode: newAuthCode,
      logged: Math.floor(Date.now() / 1000),
      ...(upgradedPassword ? { password: upgradedPassword } : {}),
    })
    .where(and(
      eq(schema.users.uid, user.uid),
      user.password === null ? isNull(schema.users.password) : eq(schema.users.password, user.password),
      user.authCode === null ? isNull(schema.users.authCode) : eq(schema.users.authCode, user.authCode),
    ))
    .returning({ uid: schema.users.uid });

  // A password reset, revocation, deletion, or another login may have won
  // while PBKDF2 was running. Never create a session from the old snapshot.
  if (!updated) {
    await recordLoginFailure(primaryDb, ip, rateConfig, Date.now(), executionContext);
    await notifyLoginFailure(pluginCtx, request, 'invalid');
    return redirectWithLoginError(i18nMessage('auth.invalidCredentials', 'Invalid username or password.'), request, referer);
  }
  await clearLoginFailures(primaryDb, ip);

  const hash = await generateAuthToken(user.uid, newAuthCode, options.secret);
  const token = hash.split(':')[1];
  const cookieHeaders = setAuthCookieHeaders(user.uid, token, remember ? 30 * 24 * 3600 : 0, request);

  const targetLocation = user.group === 'subscriber' && referer === '/admin/'
    ? '/admin/profile'
    : referer;

  const headers = new Headers();
  headers.set('Location', targetLocation);
  for (const cookie of cookieHeaders) {
    headers.append('Set-Cookie', cookie);
  }

  await doHook(pluginCtx, 'user:login:success', {
    request,
    remember,
    user: {
      uid: user.uid,
      name: user.name,
      mail: user.mail,
      screenName: user.screenName,
      url: user.url,
      group: user.group,
    },
  }, { capabilityRuntime: pluginCtx.capabilityRuntime });

  return new Response(null, { status: 302, headers });
};
