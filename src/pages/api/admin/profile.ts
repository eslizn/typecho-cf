import type { APIRoute } from 'astro';
import { schema } from '@/db';
import {
  clearAuthCookieHeaders,
  generateRandomString,
  hasPermission,
  hashPassword,
  readCachedAdminFormData,
  verifyPassword,
} from '@/lib/auth';
import { setUserOptionsBatch, USER_WRITING_OPTION_KEYS } from '@/lib/options';
import { PASSWORD_MIN_LENGTH, REQUEST_BODY_LIMITS } from '@/lib/constants';
import { isAdminActionResponse, requireAdminAction } from '@/lib/admin-auth';
import { createAdminSuccessRedirect } from '@/lib/admin-flash';
import { invalidateSiteCache } from '@/lib/cache';
import { InputError, inputErrorResponse } from '@/lib/input';
import { normalizeHttpUrl } from '@/lib/url';
import { eq, and, ne, sql } from 'drizzle-orm';
import { i18nMessage } from '@/lib/i18n';
import { textError } from '@/lib/http';

const SCREEN_NAME_MAX_LENGTH = 150;

function isUniqueConstraintError(error: unknown): 'mail' | 'screenName' | 'unknown' | null {
  const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}` : String(error ?? '');
  if (!/unique constraint failed/i.test(message)) return null;
  if (/\.screenName\b|typecho_users_screenName|lower\(\s*`?"?screenName`?"?\s*\)/i.test(message)) return 'screenName';
  if (/\.mail\b|typecho_users_mail/i.test(message)) return 'mail';
  return 'unknown';
}

export const POST: APIRoute = async ({ request }) => {
  const auth = await requireAdminAction(request, 'subscriber');
  if (isAdminActionResponse(auth)) return auth;

  let formData: FormData;
  try {
    formData = await readCachedAdminFormData(request, REQUEST_BODY_LIMITS.adminForm);
  } catch (err) {
    if (err instanceof InputError) return inputErrorResponse(err, auth.i18n);
    throw err;
  }
  const error = (status: number, key: string, variables: Record<string, string | number> = {}, fallback = key) =>
    textError(status, i18nMessage(key, fallback, variables), undefined, auth.i18n);

  const action = formData.get('do')?.toString() || 'profile';
  if (action === 'writing') {
    if (!hasPermission(auth.user.group || 'visitor', 'contributor')) {
      return error(403, 'core.error.forbidden', {}, 'Forbidden');
    }
    const entries: Record<string, string> = {};
    for (const key of USER_WRITING_OPTION_KEYS) {
      entries[key] = formData.get(key)?.toString() === '1' ? '1' : '0';
    }
    await setUserOptionsBatch(auth.db, auth.uid, entries);
    return createAdminSuccessRedirect(
      request,
      auth.options,
      auth.uid,
      i18nMessage('admin.notice.saved', 'Saved successfully.'),
      '/admin/profile',
    );
  }

  const screenName = formData.get('screenName')?.toString()?.trim() || auth.user.name || '';
  const mail = formData.get('mail')?.toString()?.trim() || '';
  const url = formData.get('url')?.toString()?.trim() || '';
  const password = formData.get('password')?.toString() || '';
  const passwordConfirm = formData.get('passwordConfirm')?.toString() || '';
  const currentPassword = formData.get('currentPassword')?.toString() || '';

  if (screenName.length > SCREEN_NAME_MAX_LENGTH) {
    return error(400, 'auth.nicknameTooLong', {}, 'The nickname is too long.');
  }

  if (!mail) return error(400, 'admin.profile.emailRequired', {}, 'Email is required.');

  // Basic email format validation
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
    return error(400, 'admin.profile.emailInvalid', {}, 'The email address is invalid.');
  }

  // Check email and nickname uniqueness (exclude current user)
  const [[existingMail], [existingScreenName]] = await auth.db.batch([
    auth.db.select({ uid: schema.users.uid }).from(schema.users)
      .where(and(eq(schema.users.mail, mail), ne(schema.users.uid, auth.uid))).limit(1),
    auth.db.select({ uid: schema.users.uid }).from(schema.users)
      .where(and(sql`lower(${schema.users.screenName}) = lower(${screenName})`, ne(schema.users.uid, auth.uid))).limit(1),
  ]);
  if (existingMail) {
    return error(409, 'admin.profile.emailTaken', {}, 'This email address is already used by another user.');
  }
  if (existingScreenName) {
    return error(409, 'admin.profile.screenNameTaken', {}, 'This nickname is already used by another user.');
  }

  const updateData: Record<string, unknown> = {
    screenName,
    mail,
  };

  if (formData.has('url')) {
    if (url) {
      const normalizedUrl = normalizeHttpUrl(url);
      if (normalizedUrl === null) {
        return error(400, 'admin.profile.urlInvalid', {}, 'The profile URL is invalid.');
      }
      updateData.url = normalizedUrl;
    } else {
      updateData.url = null;
    }
  }

  if (password) {
    if (!currentPassword) {
      return error(400, 'admin.profile.currentPasswordRequired', {}, 'Enter your current password.');
    }
    if (!auth.user.password || await verifyPassword(currentPassword, auth.user.password) !== true) {
      return error(403, 'admin.profile.currentPasswordInvalid', {}, 'The current password is incorrect.');
    }
    if (password !== passwordConfirm) {
      return error(400, 'admin.profile.passwordMismatch', {}, 'The two passwords do not match.');
    }
    if (password.length < PASSWORD_MIN_LENGTH) {
      return error(400, 'admin.profile.passwordTooShort', { count: PASSWORD_MIN_LENGTH }, 'The password must be at least {count} characters.');
    }
    updateData.password = await hashPassword(password);
    updateData.authCode = generateRandomString(32);
  }

  try {
    await auth.db.update(schema.users).set(updateData).where(eq(schema.users.uid, auth.uid));
  } catch (caught) {
    const conflict = isUniqueConstraintError(caught);
    if (conflict === 'mail') return error(409, 'admin.profile.emailTaken', {}, 'This email address is already used by another user.');
    if (conflict === 'screenName') return error(409, 'admin.profile.screenNameTaken', {}, 'This nickname is already used by another user.');
    if (conflict === 'unknown') return error(409, 'admin.profile.conflict', {}, 'Profile details conflict with an existing account.');
    throw caught;
  }

  if (
    screenName !== auth.user.screenName
    || (Object.prototype.hasOwnProperty.call(updateData, 'url') && updateData.url !== auth.user.url)
  ) {
    await invalidateSiteCache(auth.db);
  }

  if (password) {
    const headers = new Headers({ Location: '/admin/login?password=changed' });
    for (const cookie of clearAuthCookieHeaders(request)) headers.append('Set-Cookie', cookie);
    return new Response(null, { status: 302, headers });
  }

  return createAdminSuccessRedirect(
    request,
    auth.options,
    auth.uid,
    i18nMessage('admin.notice.saved', 'Saved successfully.'),
    '/admin/profile',
  );
};
