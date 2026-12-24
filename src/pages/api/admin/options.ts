import type { APIRoute } from 'astro';
import { setOptionsBatch } from '@/lib/options';
import { isAdminActionResponse, requireAdminAction, safeAdminRedirectUrl } from '@/lib/admin-auth';
import { createAdminSuccessRedirect } from '@/lib/admin-flash';
import { REQUEST_BODY_LIMITS } from '@/lib/constants';
import { readCachedAdminFormData } from '@/lib/auth';
import { InputError, inputErrorMessage } from '@/lib/input';
import { and, eq } from 'drizzle-orm';
import { schema } from '@/db';
import { parseFrontPageCid, parseSiteOptionsInput, SiteOptionsInputError } from '@/lib/options-input';
import { textError } from '@/lib/http';
import { i18nMessage, matchSupportedLocale } from '@/lib/i18n';
import { getAvailableTranslationLocales } from '@/lib/i18n-registry';

const ALLOWED_OPTIONS_PAGES = new Set([
  '/admin/options-general',
  '/admin/options-discussion',
  '/admin/options-reading',
  '/admin/options-permalink',
]);

export const POST: APIRoute = async ({ request }) => {
  const auth = await requireAdminAction(request, 'administrator');
  if (isAdminActionResponse(auth)) return auth;

  const referer = safeAdminRedirectUrl(
    request.headers.get('referer'),
    auth.options.siteUrl || '',
    '/admin/options-general',
  );

  let entries: Record<string, string>;
  let redirectTarget = referer;
  try {
    const formData = await readCachedAdminFormData(request, REQUEST_BODY_LIMITS.adminForm);
    const pageField = formData.get('_page')?.toString()?.trim() || '';
    const candidatePage = pageField.split('?')[0];
    const explicitPagePath = ALLOWED_OPTIONS_PAGES.has(candidatePage) ? candidatePage : '';
    const sourcePath = explicitPagePath || referer.split('?')[0];
    if (explicitPagePath && !request.headers.get('referer')) {
      redirectTarget = explicitPagePath;
    }
    entries = parseSiteOptionsInput({ formData, sourcePath });
  } catch (error) {
    if (error instanceof InputError) {
      return textError(error.status, inputErrorMessage(error), undefined, auth.i18n);
    }
    if (error instanceof SiteOptionsInputError) {
      return textError(400, i18nMessage('admin.error.invalidRequest', 'Invalid request.'), undefined, auth.i18n);
    }
    throw error;
  }

  if (
    entries.lang !== undefined &&
    entries.lang !== '' &&
    matchSupportedLocale(
      entries.lang,
      getAvailableTranslationLocales(auth.pluginCtx.activatedPlugins).map(({ locale }) => locale),
    ) === null
  ) {
    return textError(400, i18nMessage('admin.error.invalidRequest', 'Invalid request.'), undefined, auth.i18n);
  }

  const frontPageCid = parseFrontPageCid(entries.frontPage);
  if (frontPageCid !== null) {
    const page = await auth.db.query.contents.findFirst({
      where: and(eq(schema.contents.cid, frontPageCid), eq(schema.contents.type, 'page')),
      columns: { cid: true },
    });
    if (!page) {
      return textError(400, i18nMessage('admin.options.frontPageNotFound', 'The selected front page does not exist.'), undefined, auth.i18n);
    }
  }

  await setOptionsBatch(auth.db, entries);

  return createAdminSuccessRedirect(
    request,
    auth.options,
    auth.uid,
    i18nMessage('admin.notice.saved', 'Saved successfully.'),
    redirectTarget,
  );
};
