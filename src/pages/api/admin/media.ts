import type { APIRoute } from 'astro';
import { schema } from '@/db';
import { isAdminActionResponse, requireAdminAction } from '@/lib/admin-auth';
import { createAdminSuccessRedirect } from '@/lib/admin-flash';
import { parseAttachmentMeta } from '@/lib/attachment';
import { deleteAttachments } from '@/lib/attachment-lifecycle';
import { REQUEST_BODY_LIMITS, UPLOAD_RATE_LIMIT } from '@/lib/constants';
import { trackSlidingWindow } from '@/lib/login-rate-limit';
import { applyFilter, doHook } from '@/lib/plugin';
import { writeWithUniqueContentSlug } from '@/lib/slug';
import { uploadToR2, UploadError } from '@/lib/upload';
import { readAdminFormOrError } from '@/lib/input';
import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { i18nMessage } from '@/lib/i18n';
import { textError } from '@/lib/http';

export const POST: APIRoute = async ({ request }) => {
  const isMultipart = (request.headers.get('content-type') || '').toLowerCase().startsWith('multipart/form-data');
  const maxBodyBytes = isMultipart ? REQUEST_BODY_LIMITS.uploadEnvelope : undefined;
  const auth = await requireAdminAction(request, 'editor', maxBodyBytes ? { maxBodyBytes } : undefined);
  if (isAdminActionResponse(auth)) return auth;

  const formData = await readAdminFormOrError(request, maxBodyBytes, auth.i18n);
  if (formData instanceof Response) return formData;
  const error = (status: number, key: string, variables: Record<string, string | number> = {}, fallback = key) =>
    textError(status, i18nMessage(key, fallback, variables), undefined, auth.i18n);
  const action = formData.get('do')?.toString() || 'update';
  const cid = parseInt(formData.get('cid')?.toString() || '0', 10);

  if (!cid) return error(400, 'admin.media.badRequest', {}, 'Bad Request');

  if (action === 'delete') {
    const result = await deleteAttachments({
      db: auth.db,
      bucket: env.BUCKET,
      pluginCtx: auth.pluginCtx,
      actor: { uid: auth.uid, group: auth.user.group, user: auth.user },
      request,
      options: auth.options,
    }, [cid]);
    if (result.missing.includes(cid)) return error(404, 'admin.media.notFound', {}, 'Not Found');
    if (result.forbidden.includes(cid)) return error(403, 'admin.media.forbidden', {}, 'Forbidden');
    return createAdminSuccessRedirect(
      request,
      auth.options,
      auth.uid,
      i18nMessage('admin.notice.deleted', 'Deleted successfully.'),
      '/admin/manage-medias',
    );
  }

  const attachment = await auth.db.query.contents.findFirst({
    where: eq(schema.contents.cid, cid),
  });

  if (!attachment || attachment.type !== 'attachment') {
    return error(404, 'admin.media.notFound', {}, 'Not Found');
  }

  if (action === 'replace') {
    if (!trackSlidingWindow(`upload:${auth.uid}`, UPLOAD_RATE_LIMIT)) {
      return textError(
        429,
        i18nMessage('admin.upload.rateLimited', 'Uploads are temporarily rate limited. Try again later.'),
        { 'Retry-After': String(UPLOAD_RATE_LIMIT.windowSeconds) },
        auth.i18n,
      );
    }
    const file = formData.get('file') as File | null;
    if (!file || typeof file === 'string' || file.size === 0) {
      return error(400, 'admin.upload.fileRequired', {}, 'No file was uploaded.');
    }
    const beforeResult = await applyFilter(auth.pluginCtx, 'upload:before', { rejected: null as string | null }, {
      file,
      request,
      options: auth.options,
      user: auth.user,
      capabilityRuntime: auth.pluginCtx.capabilityRuntime,
    });
    if (beforeResult?.rejected) {
      return textError(403, String(beforeResult.rejected), undefined, auth.i18n);
    }

    const oldMeta = parseAttachmentMeta(attachment.text) as Record<string, unknown>;
    const oldPath = typeof oldMeta.path === 'string' && oldMeta.path.trim() ? oldMeta.path : null;
    const bucket = env.BUCKET;
    let uploaded;
    try {
      uploaded = await uploadToR2(bucket, file, auth.options.siteUrl, auth.options.attachmentTypes);
    } catch (uploadErr) {
      if (uploadErr instanceof UploadError) {
        const message = uploadErr.code === 'extension_unknown'
          ? i18nMessage('admin.upload.extensionUnknown', 'The file extension could not be recognized: {name}', uploadErr.variables)
          : uploadErr.code === 'type_not_allowed'
            ? i18nMessage('admin.upload.typeNotAllowed', 'This file type is not allowed: {type}', uploadErr.variables)
            : uploadErr.code === 'file_too_large'
              ? i18nMessage('admin.upload.fileTooLarge', 'The file is larger than the 10 MB limit.')
              : uploadErr.code === 'filename_required'
                ? i18nMessage('admin.upload.filenameRequired', 'A filename is required.')
                : uploadErr.code === 'filename_invalid'
                  ? i18nMessage('admin.upload.filenameInvalid', 'The filename is invalid.')
                  : i18nMessage('admin.upload.extensionNotAllowed', 'This file extension is not allowed: {extension}', uploadErr.variables);
        return textError(400, message, undefined, auth.i18n);
      }
      throw uploadErr;
    }

    const nextMeta: Record<string, unknown> = {
      name: uploaded.name,
      path: uploaded.path,
      size: uploaded.size,
      type: uploaded.type,
      url: uploaded.url,
    };
    if (typeof oldMeta.description === 'string' && oldMeta.description.trim()) {
      nextMeta.description = oldMeta.description.trim();
    }

    try {
      await auth.db.update(schema.contents).set({
        text: JSON.stringify(nextMeta),
        modified: Math.floor(Date.now() / 1000),
      }).where(eq(schema.contents.cid, cid));
    } catch (dbErr) {
      await bucket.delete(uploaded.path).catch(() => undefined);
      throw dbErr;
    }

    if (oldPath && oldPath !== uploaded.path) {
      await bucket.delete(oldPath).catch(() => undefined);
    }
    await doHook(auth.pluginCtx, 'upload:after', { ...uploaded, cid }, {
      request,
      options: auth.options,
      user: auth.user,
      i18n: auth.i18n,
      capabilityRuntime: auth.pluginCtx.capabilityRuntime,
    });

    return createAdminSuccessRedirect(
      request,
      auth.options,
      auth.uid,
      i18nMessage('admin.notice.updated', 'Updated successfully.'),
      `/admin/media?cid=${cid}`,
    );
  }

  // Update attachment metadata
  const name = formData.get('name')?.toString()?.trim() || attachment.title;
  if (action !== 'update') return error(400, 'admin.media.invalidAction', {}, 'Invalid action.');

  const existingMeta = parseAttachmentMeta(attachment.text) as Record<string, unknown>;
  let nextText = attachment.text;
  if (formData.has('description')) {
    const description = formData.get('description')?.toString()?.trim() || '';
    const updatedMeta: Record<string, unknown> = { ...existingMeta };
    if (description) updatedMeta.description = description;
    else delete updatedMeta.description;
    nextText = JSON.stringify(updatedMeta);
  }

  await writeWithUniqueContentSlug(
    auth.db,
    formData.get('slug')?.toString() || attachment.slug,
    cid,
    (slug) => auth.db.update(schema.contents).set({
      title: name,
      slug,
      text: nextText,
      modified: Math.floor(Date.now() / 1000),
    }).where(eq(schema.contents.cid, cid)),
    attachment.title || String(cid),
  );

  return createAdminSuccessRedirect(
    request,
    auth.options,
    auth.uid,
    i18nMessage('admin.notice.saved', 'Saved successfully.'),
    `/admin/media?cid=${cid}`,
  );
};
