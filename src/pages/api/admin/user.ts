import type { APIRoute } from 'astro';
import { schema } from '@/db';
import { hashPassword, generateRandomString, readCachedAdminFormData } from '@/lib/auth';
import { PASSWORD_MIN_LENGTH, REQUEST_BODY_LIMITS } from '@/lib/constants';
import { isAdminActionResponse, requireAdminAction } from '@/lib/admin-auth';
import { invalidateSiteCache } from '@/lib/cache';
import { InputError, inputErrorResponse } from '@/lib/input';
import { normalizeHttpUrl } from '@/lib/url';
import { and, eq, ne, sql } from 'drizzle-orm';
import { i18nMessage } from '@/lib/i18n';
import { textError } from '@/lib/http';

const SCREEN_NAME_MAX_LENGTH = 150;

function isUniqueConstraintError(error: unknown): 'name' | 'mail' | 'screenName' | 'unknown' | null {
  const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}` : String(error ?? '');
  if (!/unique constraint failed/i.test(message)) return null;
  if (/\.screenName\b|typecho_users_screenName|lower\(\s*`?"?screenName`?"?\s*\)/i.test(message)) return 'screenName';
  if (/\.mail\b|typecho_users_mail/i.test(message)) return 'mail';
  if (/\.name\b|typecho_users_name/i.test(message)) return 'name';
  return 'unknown';
}

export const POST: APIRoute = async ({ request }) => {
  const auth = await requireAdminAction(request, 'administrator');
  if (isAdminActionResponse(auth)) return auth;
  const db = auth.db;

  let formData: FormData;
  try {
    formData = await readCachedAdminFormData(request, REQUEST_BODY_LIMITS.adminForm);
  } catch (err) {
    if (err instanceof InputError) return inputErrorResponse(err, auth.i18n);
    throw err;
  }
  const error = (status: number, key: string, variables: Record<string, string | number> = {}, fallback = key) =>
    textError(status, i18nMessage(key, fallback, variables), undefined, auth.i18n);
  const action = formData.get('do')?.toString() || 'create';
  const uid = parseInt(formData.get('uid')?.toString() || '0', 10);
  const name = formData.get('name')?.toString()?.trim() || '';
  const mail = formData.get('mail')?.toString()?.trim() || '';
  const screenName = formData.get('screenName')?.toString()?.trim() || '';
  const url = formData.get('url')?.toString()?.trim() || '';
  const groupInput = formData.get('group')?.toString() || 'subscriber';
  const VALID_GROUPS = ['administrator', 'editor', 'contributor', 'subscriber'];
  const group = VALID_GROUPS.includes(groupInput) ? groupInput : 'subscriber';
  const password = formData.get('password')?.toString() || '';
  const confirm = formData.get('confirm')?.toString() || '';

  if (screenName.length > SCREEN_NAME_MAX_LENGTH) {
    return error(400, 'auth.nicknameTooLong', {}, 'The nickname is too long.');
  }

  if (action === 'create') {
    if (!name || !mail || !password) {
      return error(400, 'admin.user.incomplete', {}, 'Please complete all required fields.');
    }
    if (name.length < 2 || name.length > 32) {
      return error(400, 'admin.user.usernameLength', {}, 'Username must be between 2 and 32 characters.');
    }
    if (password.length < PASSWORD_MIN_LENGTH) {
      return error(400, 'admin.user.passwordTooShort', { count: PASSWORD_MIN_LENGTH }, 'The password must be at least {count} characters.');
    }
    if (password !== confirm) {
      return error(400, 'admin.user.passwordMismatch', {}, 'The two passwords do not match.');
    }

    const effectiveScreenName = screenName || name;
    const [[[existingName], [existingMail], [existingScreenName]], hashedPassword] = await Promise.all([
      db.batch([
        db.select({ uid: schema.users.uid }).from(schema.users)
          .where(eq(schema.users.name, name)).limit(1),
        db.select({ uid: schema.users.uid }).from(schema.users)
          .where(eq(schema.users.mail, mail)).limit(1),
        db.select({ uid: schema.users.uid }).from(schema.users)
          .where(sql`lower(${schema.users.screenName}) = lower(${effectiveScreenName})`).limit(1),
      ]),
      hashPassword(password),
    ]);
    if (existingName) {
      return error(409, 'admin.user.usernameTaken', {}, 'This username is already in use.');
    }
    if (existingMail) {
      return error(409, 'admin.user.emailTaken', {}, 'This email address is already in use.');
    }
    if (existingScreenName) {
      return error(409, 'admin.user.screenNameTaken', {}, 'This nickname is already in use.');
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
      return error(400, 'admin.user.emailInvalid', {}, 'The email address is invalid.');
    }

    let normalizedUrl: string | null = null;
    if (url) {
      const parsed = normalizeHttpUrl(url);
      if (parsed === null) return error(400, 'admin.user.urlInvalid', {}, 'The profile URL is invalid.');
      normalizedUrl = parsed;
    }

    const authCode = generateRandomString(32);
    const now = Math.floor(Date.now() / 1000);

    try {
      await db.insert(schema.users).values({
        name,
        password: hashedPassword,
        mail,
        url: normalizedUrl,
        screenName: effectiveScreenName,
        created: now,
        activated: now,
        logged: 0,
        group,
        authCode,
      });
    } catch (caught) {
      const conflict = isUniqueConstraintError(caught);
      if (conflict === 'mail') return error(409, 'admin.user.emailTaken', {}, 'This email address is already in use.');
      if (conflict === 'screenName') return error(409, 'admin.user.screenNameTaken', {}, 'This nickname is already in use.');
      if (conflict === 'name') return error(409, 'admin.user.usernameTaken', {}, 'This username is already in use.');
      if (conflict === 'unknown') return error(409, 'admin.user.conflict', {}, 'User details conflict with an existing account.');
      throw caught;
    }

    const { createAdminSuccessRedirect } = await import('@/lib/admin-flash');
    return createAdminSuccessRedirect(
      request,
      auth.options,
      auth.uid,
      i18nMessage('admin.notice.created', 'Created successfully.'),
      '/admin/manage-users',
    );
  }

  if (action === 'update' && uid) {
    const screenNameCondition = screenName
      ? sql`lower(${schema.users.screenName}) = lower(${screenName})`
      : sql`lower(${schema.users.screenName}) = lower((SELECT ${schema.users.name} FROM ${schema.users} WHERE ${schema.users.uid} = ${uid} LIMIT 1))`;
    const [[existing], [existingMail], [existingScreenName], [masterRow]] = await db.batch([
      db.select().from(schema.users).where(eq(schema.users.uid, uid)).limit(1),
      db.select({ uid: schema.users.uid }).from(schema.users)
        .where(and(eq(schema.users.mail, mail), ne(schema.users.uid, uid))).limit(1),
      db.select({ uid: schema.users.uid }).from(schema.users)
        .where(and(screenNameCondition, ne(schema.users.uid, uid))).limit(1),
      db.select({ minUid: sql<number | null>`MIN(${schema.users.uid})` }).from(schema.users),
    ]);
    if (!existing) {
      return error(404, 'admin.user.notFound', {}, 'The user does not exist.');
    }

    if (!mail) {
      return error(400, 'admin.user.emailRequired', {}, 'Email is required.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
      return error(400, 'admin.user.emailInvalid', {}, 'The email address is invalid.');
    }

    if (existingMail) {
      return error(409, 'admin.user.emailTaken', {}, 'This email address is already in use.');
    }
    if (existingScreenName) {
      return error(409, 'admin.user.screenNameTaken', {}, 'This nickname is already in use.');
    }
    if (group !== 'administrator' && masterRow?.minUid === uid && existing.group === 'administrator') {
      return error(400, 'admin.user.masterAdminProtected', {}, 'The primary administrator cannot be demoted.');
    }

    let normalizedUrl: string | null = null;
    if (url) {
      const parsed = normalizeHttpUrl(url);
      if (parsed === null) return error(400, 'admin.user.urlInvalid', {}, 'The profile URL is invalid.');
      normalizedUrl = parsed;
    }

    const nextScreenName = screenName || existing.name;
    const updateData: Record<string, unknown> = {
      mail,
      screenName: nextScreenName,
      url: normalizedUrl,
      group,
    };

    if (password) {
      if (password.length < PASSWORD_MIN_LENGTH) {
        return error(400, 'admin.user.passwordTooShort', { count: PASSWORD_MIN_LENGTH }, 'The password must be at least {count} characters.');
      }
      if (password !== confirm) {
        return error(400, 'admin.user.passwordMismatch', {}, 'The two passwords do not match.');
      }
      updateData.password = await hashPassword(password);
      // Password changes revoke every existing session for this user.
      updateData.authCode = generateRandomString(32);
    }

    // Count at the write boundary: two administrators cannot both demote
    // themselves after reading the same earlier count, and the primary master
    // administrator (MIN(uid)) cannot be demoted.
    let updated: { uid: number } | undefined;
    try {
      [updated] = await db.update(schema.users).set(updateData).where(and(
        eq(schema.users.uid, uid),
        group !== 'administrator'
          ? sql`(${schema.users.group} IS NOT 'administrator' OR (${schema.users.uid} != (SELECT MIN(${schema.users.uid}) FROM ${schema.users}) AND (SELECT COUNT(*) FROM ${schema.users} WHERE ${schema.users.group} = 'administrator') > 1))`
          : undefined,
      )).returning({ uid: schema.users.uid });
    } catch (caught) {
      const conflict = isUniqueConstraintError(caught);
      if (conflict === 'mail') return error(409, 'admin.user.emailTaken', {}, 'This email address is already in use.');
      if (conflict === 'screenName') return error(409, 'admin.user.screenNameTaken', {}, 'This nickname is already in use.');
      if (conflict === 'unknown') return error(409, 'admin.user.conflict', {}, 'User details conflict with an existing account.');
      throw caught;
    }
    if (!updated) {
      const stillExists = await db.query.users.findFirst({
        where: eq(schema.users.uid, uid),
        columns: { uid: true },
      });
      if (!stillExists) {
        return error(404, 'admin.user.notFound', {}, 'The user does not exist.');
      }
      return error(400, 'admin.user.lastAdmin', {}, 'The last administrator cannot be demoted.');
    }

    if (nextScreenName !== existing.screenName || normalizedUrl !== existing.url) {
      await invalidateSiteCache(db);
    }

    const { createAdminSuccessRedirect } = await import('@/lib/admin-flash');
    return createAdminSuccessRedirect(
      request,
      auth.options,
      auth.uid,
      i18nMessage('admin.notice.updated', 'Updated successfully.'),
      `/admin/user?uid=${uid}`,
    );
  }

  return error(400, 'admin.user.invalidAction', {}, 'Invalid action.');
};
