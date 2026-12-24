import { buildPermalink, escapeAttr, escapeHtml, fetchWithTimeout, getOption, hasPermission, normalizeHttpUrl, parseAttachmentMeta, parsePluginOption, renderMarkdown, safeJsonForScript, stripHtmlTags, stripTypechoMarkers } from 'typecho/plugin-sdk';
import type { I18n, PluginInitContext, TimezoneSetting } from 'typecho/plugin-sdk';
import type { Database } from 'typecho/db';
import { schema } from 'typecho/db';
import { env } from 'cloudflare:workers';
import { and, eq, sql } from 'drizzle-orm';
import { INTERNAL_PLUGIN_FIELD_PREFIX } from '@/lib/constants';
import { permalinkCategorySql } from '@/lib/permalink-category';
import sanitizeHtml from 'sanitize-html';
import en from './locales/en.json';
import zhCN from './locales/zh-CN.json';

const PLUGIN_ID = 'typecho-plugin-wechat-publisher';
const WECHAT_API_BASE = 'https://api.weixin.qq.com';
export const MAX_WECHAT_BODY_IMAGES = 20;
export const MAX_WECHAT_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_WECHAT_SYNC_IMAGE_BYTES = 30 * 1024 * 1024;
export const WECHAT_IMAGE_UPLOAD_CONCURRENCY = 3;
const WECHAT_IMAGE_TRANSFER_TIMEOUT_MS = 12_000;

interface WeChatImageBudget {
  usedBytes: number;
}

function translate(i18n: I18n | undefined, key: string, fallback: string, variables?: Record<string, string | number>): string {
  return i18n?.t(key, variables, fallback) ?? fallback;
}

interface WeChatMpConfig {
  appId: string;
  appSecret: string;
  author: string;
  defaultCoverUrl: string;
  sourceUrlMode: 'permalink' | 'empty';
  needOpenComment: '0' | '1';
  onlyFansCanComment: '0' | '1';
}

interface PluginActionResult {
  handled?: boolean;
  success?: boolean;
  error?: string;
  mediaId?: string;
  mode?: 'created' | 'updated';
  uploadedImages?: number;
}

interface SyncPayload {
  cid?: number | string;
}

interface WeChatJson {
  errcode?: number;
  errmsg?: string;
  access_token?: string;
  expires_in?: number;
  media_id?: string;
  url?: string;
}

interface WeChatArticle {
  title: string;
  author: string;
  digest: string;
  content: string;
  content_source_url: string;
  thumb_media_id: string;
  need_open_comment: number;
  only_fans_can_comment: number;
}

interface SyncState {
  mediaId: string;
  updatedAt: number;
}

class WeChatApiError extends Error {
  errcode?: number;

  constructor(label: string, message: string, errcode?: number) {
    super(`${label}失败：${message}`);
    this.name = 'WeChatApiError';
    this.errcode = errcode;
  }
}

const DEFAULTS: WeChatMpConfig = {
  appId: '',
  appSecret: '',
  author: '',
  defaultCoverUrl: '',
  sourceUrlMode: 'permalink',
  needOpenComment: '0',
  onlyFansCanComment: '0',
};

const WECHAT_SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'blockquote',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'ul', 'ol', 'li', 'pre', 'code',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'img', 'a', 'hr', 'span', 'section',
  ],
  allowedAttributes: {
    a: ['href', 'title', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height'],
    '*': ['style'],
  },
  allowedSchemes: ['http', 'https', 'data'],
};

const MAX_IMAGE_REDIRECTS = 3;

function decodeHtmlAttrEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function sanitizeSecretError(message: string): string {
  return message
    .replace(/([?&](?:access_token|secret)=)[^&\s]+/gi, '$1[redacted]')
    .slice(0, 512);
}

function isPublicImageUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host === 'metadata.google.internal') {
    return false;
  }
  if (host.includes(':')) return false;
  const ipv4 = host.split('.');
  if (ipv4.length === 4 && ipv4.every(part => /^\d+$/.test(part))) {
    const octets = ipv4.map(Number);
    if (octets.some(n => n > 255)) return false;
    const [a, b] = octets;
    if (
      a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
      || a >= 224
    ) {
      return false;
    }
  }
  return true;
}

function getConfig(options?: Record<string, unknown>): WeChatMpConfig {
  const config = {
    ...DEFAULTS,
    ...parsePluginOption(options?.[`plugin:${PLUGIN_ID}`]),
  };
  return {
    appId: String(config.appId || '').trim(),
    appSecret: String(config.appSecret || '').trim(),
    author: String(config.author || '').trim(),
    defaultCoverUrl: String(config.defaultCoverUrl || '').trim(),
    sourceUrlMode: config.sourceUrlMode === 'empty' ? 'empty' : 'permalink',
    needOpenComment: config.needOpenComment === '1' ? '1' : '0',
    onlyFansCanComment: config.onlyFansCanComment === '1' ? '1' : '0',
  };
}

export function normalizeConfig(settings?: Record<string, unknown>, i18n?: I18n): WeChatMpConfig {
  const config = getConfig({ [`plugin:${PLUGIN_ID}`]: settings || {} });
  if (!config.appId || !config.appSecret) {
    throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.configRequired', '请填写微信公众号 AppID 和 AppSecret'));
  }
  if (config.defaultCoverUrl && (!normalizeHttpUrl(config.defaultCoverUrl) || !isPublicImageUrl(config.defaultCoverUrl))) {
    throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.coverUrlInvalid', '默认封面图片 URL 格式不正确，必须使用 http 或 https'));
  }
  return config;
}

function autopEscaped(text: string): string {
  return text
    .replace(/\r\n|\r/g, '\n')
    .split(/\n{2,}/)
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => `<p>${escapeHtml(part).replace(/\n/g, '<br />')}</p>`)
    .join('\n');
}

export function renderWeChatHtml(text: string): string {
  if (!text) return '';
  const source = text.trim();
  let html: string;
  if (source.startsWith('<!--markdown-->')) {
    html = renderMarkdown(source);
  } else if (/<\/?[a-z][\s\S]*>/i.test(source)) {
    html = source.replace(/<!--more-->/g, '');
  } else {
    html = autopEscaped(stripTypechoMarkers(source));
  }
  return sanitizeHtml(html, WECHAT_SANITIZE_OPTIONS);
}

export function extractImageUrls(html: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    const url = decodeHtmlAttrEntities((match[1] || '').trim());
    if (!url || /^data:/i.test(url) || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function absoluteUrl(url: string, siteUrl?: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('//')) return `https:${url}`;
  const base = siteUrl || 'https://typecho-cf.local';
  return new URL(url, base.endsWith('/') ? base : `${base}/`).toString();
}

function replaceImageUrls(html: string, replacements: Map<string, string>): string {
  return html.replace(/(<img\b[^>]*\bsrc=["'])([^"']+)(["'][^>]*>)/gi, (all, prefix, src, suffix) => {
    const next = replacements.get(src) ?? replacements.get(decodeHtmlAttrEntities(src.trim()));
    return next ? `${prefix}${escapeAttr(next)}${suffix}` : all;
  });
}

function filenameFromUrl(url: string, contentType = ''): string {
  try {
    const pathname = new URL(url).pathname;
    const name = pathname.split('/').pop();
    if (name) return name;
  } catch {}
  const name = url.split(/[?#]/, 1)[0]?.split('/').pop();
  if (name) return name;
  if (contentType.includes('png')) return 'image.png';
  if (contentType.includes('gif')) return 'image.gif';
  if (contentType.includes('webp')) return 'image.webp';
  return 'image.jpg';
}

function localUploadKeyFromUrl(url: string, siteUrl?: string): { key: string; definitive: boolean } | null {
  const value = url.trim();
  if (!value) return null;
  if (value.startsWith('usr/uploads/')) return { key: value, definitive: true };
  if (value.startsWith('/usr/uploads/')) return { key: value.slice(1), definitive: true };

  try {
    const parsed = new URL(value.startsWith('//') ? `https:${value}` : value);
    if (!parsed.pathname.startsWith('/usr/uploads/')) return null;
    const sameSite = siteUrl ? parsed.origin === new URL(siteUrl).origin : false;
    return { key: parsed.pathname.slice(1), definitive: sameSite };
  } catch {
    return null;
  }
}

function getDefaultUploadBucket(): R2Bucket | null {
  const bucket = env.BUCKET;
  return bucket && typeof bucket.get === 'function' ? bucket : null;
}

async function requestWeChatJson(url: string, init: RequestInit, label: string, i18n?: I18n): Promise<WeChatJson> {
  const response = await fetchWithTimeout(
    url,
    init,
    12_000,
    translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.requestTimeout', '微信公众号接口请求超时'),
  );
  const data = await response.json().catch(() => null) as WeChatJson | null;
  if (!response.ok || !data || (typeof data.errcode === 'number' && data.errcode !== 0)) {
    const message = data?.errmsg || response.statusText || translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.unknownError', '未知错误');
    throw new WeChatApiError(label, message, data?.errcode);
  }
  return data;
}

async function getAccessToken(config: WeChatMpConfig, i18n?: I18n): Promise<{ token: string; ttlMs: number }> {
  const params = new URLSearchParams({
    grant_type: 'client_credential',
    appid: config.appId,
    secret: config.appSecret,
  });
  const data = await requestWeChatJson(`${WECHAT_API_BASE}/cgi-bin/token?${params.toString()}`, {
    method: 'GET',
  }, translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.operation.getAccessToken', '获取 access_token'), i18n);
  if (!data.access_token) throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.accessTokenMissing', '微信公众号未返回 access_token'));
  const expiresIn = Number(data.expires_in);
  const ttlMs = Number.isFinite(expiresIn) && expiresIn > 120
    ? Math.min(7_000_000, (expiresIn - 120) * 1000)
    : 7_000_000;
  return { token: data.access_token, ttlMs };
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function tokenCacheKey(config: WeChatMpConfig): string {
  return `${config.appId}\0${config.appSecret}`;
}

function invalidateAccessToken(config: WeChatMpConfig): void {
  tokenCache.delete(tokenCacheKey(config));
}

function isInvalidAccessTokenError(error: unknown): boolean {
  return error instanceof WeChatApiError && (error.errcode === 40001 || error.errcode === 40014 || error.errcode === 42001);
}

async function getAccessTokenCached(config: WeChatMpConfig, i18n?: I18n, forceRefresh = false): Promise<string> {
  const cacheKey = tokenCacheKey(config);
  if (!forceRefresh) {
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.token;
  }
  const { token, ttlMs } = await getAccessToken(config, i18n);
  tokenCache.set(cacheKey, { token, expiresAt: Date.now() + ttlMs });
  return token;
}

async function readBoundedImageBody(
  body: ReadableStream<Uint8Array> | null,
  contentType: string,
  budget: WeChatImageBudget,
  onReader: (reader: ReadableStreamDefaultReader<Uint8Array>) => void,
  i18n?: I18n,
): Promise<Blob> {
  if (!body) throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.imageBodyMissing', '图片响应没有内容'));
  const reader = body.getReader();
  onReader(reader);
  const chunks: Uint8Array[] = [];
  let imageBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      imageBytes += value.byteLength;
      budget.usedBytes += value.byteLength;
      if (imageBytes > MAX_WECHAT_IMAGE_BYTES) {
        throw new Error(translate(
          i18n,
          'plugin.typecho-plugin-wechat-publisher.message.imageTooLarge',
          `单张图片超过 10 MiB 限制，请压缩图片后重试`,
        ));
      }
      if (budget.usedBytes > MAX_WECHAT_SYNC_IMAGE_BYTES) {
        throw new Error(translate(
          i18n,
          'plugin.typecho-plugin-wechat-publisher.message.syncImagesTooLarge',
          `本次同步图片总量超过 30 MiB 限制，请减少或压缩图片后重试`,
        ));
      }
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks as BlobPart[], { type: contentType });
}

async function fetchImageBlob(
  url: string,
  siteUrl: string | undefined,
  budget: WeChatImageBudget,
  i18n?: I18n,
): Promise<{ blob: Blob; filename: string }> {
  const imageUrl = absoluteUrl(url, siteUrl);
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timeoutError: Error | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timeoutError = new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.requestTimeout', '图片读取超时，请稍后重试'));
      controller.abort();
      if (reader) void reader.cancel(timeoutError).catch(() => undefined);
      reject(timeoutError);
    }, WECHAT_IMAGE_TRANSFER_TIMEOUT_MS);
  });

  const readResponse = async (
    body: ReadableStream<Uint8Array> | null,
    contentType: string,
    contentLength?: number,
  ): Promise<{ blob: Blob; filename: string }> => {
    const rejectEarly = async (error: Error): Promise<never> => {
      await body?.cancel().catch(() => undefined);
      throw error;
    };
    if (timeoutError) return rejectEarly(timeoutError);
    if (typeof contentLength === 'number' && contentLength > MAX_WECHAT_IMAGE_BYTES) {
      return rejectEarly(new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.imageTooLarge', '单张图片超过 10 MiB 限制，请压缩图片后重试')));
    }
    if (typeof contentLength === 'number' && budget.usedBytes + contentLength > MAX_WECHAT_SYNC_IMAGE_BYTES) {
      return rejectEarly(new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.syncImagesTooLarge', '本次同步图片总量超过 30 MiB 限制，请减少或压缩图片后重试')));
    }
    if (!contentType.toLowerCase().startsWith('image/')) {
      return rejectEarly(new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.notImage', `不是可上传的图片：${imageUrl}`)));
    }
    const blob = await readBoundedImageBody(body, contentType, budget, value => { reader = value; }, i18n);
    return { blob, filename: filenameFromUrl(imageUrl, contentType) };
  };

  const operation = async (): Promise<{ blob: Blob; filename: string }> => {
    const localUpload = localUploadKeyFromUrl(url, siteUrl);
    if (localUpload) {
      const bucket = getDefaultUploadBucket();
      if (bucket) {
        const object = await bucket.get(localUpload.key);
        if (object) {
          const contentType = object.httpMetadata?.contentType || 'image/jpeg';
          return readResponse(object.body, contentType, object.size);
        }
        if (localUpload.definitive) {
          throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.localImageMissing', `读取站内图片失败：R2 对象不存在：${localUpload.key}`));
        }
      }
    }

    let currentUrl = imageUrl;
    let response: Response | null = null;
    for (let redirectCount = 0; redirectCount <= MAX_IMAGE_REDIRECTS; redirectCount += 1) {
      if (!isPublicImageUrl(currentUrl)) {
        throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.coverUrlInvalid', '图片 URL 不合法或不允许访问内网地址'));
      }
      const next = await fetch(currentUrl, { method: 'GET', redirect: 'manual', signal: controller.signal });
      if (next.status >= 300 && next.status < 400) {
        const location = next.headers.get('location');
        await next.body?.cancel().catch(() => undefined);
        if (!location || redirectCount === MAX_IMAGE_REDIRECTS) {
          throw new Error(translate(
            i18n,
            'plugin.typecho-plugin-wechat-publisher.message.imageReadFailed',
            `读取图片失败：${next.status}，URL：${currentUrl}`,
            { status: next.status, url: currentUrl },
          ));
        }
        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.coverUrlInvalid', '图片重定向 URL 无效'));
        }
        continue;
      }
      response = next;
      break;
    }

    if (!response || !response.ok) {
      const status = response?.status ?? 0;
      await response?.body?.cancel().catch(() => undefined);
      throw new Error(translate(
        i18n,
        'plugin.typecho-plugin-wechat-publisher.message.imageReadFailed',
        `读取图片失败：${status}，URL：${currentUrl}`,
        { status, url: currentUrl },
      ));
    }
    const contentType = (response.headers.get('Content-Type') || '').trim();
    const contentLengthValue = Number(response.headers.get('Content-Length'));
    const contentLength = Number.isSafeInteger(contentLengthValue) && contentLengthValue >= 0
      ? contentLengthValue
      : undefined;
    return readResponse(response.body, contentType, contentLength);
  };

  try {
    return await Promise.race([operation(), timeoutPromise]);
  } catch (error) {
    if (timeoutError) throw timeoutError;
    throw error;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

async function uploadImage(
  accessToken: string,
  imageUrl: string,
  label: string,
  endpoint: string,
  extraParams?: Record<string, string>,
  siteUrl?: string,
  budget?: WeChatImageBudget,
  i18n?: I18n,
): Promise<WeChatJson> {
  const image = await fetchImageBlob(imageUrl, siteUrl, budget || { usedBytes: 0 }, i18n);
  const formData = new FormData();
  formData.append('media', image.blob, image.filename);
  const params = new URLSearchParams({ access_token: accessToken, ...(extraParams || {}) });
  return requestWeChatJson(`${WECHAT_API_BASE}${endpoint}?${params.toString()}`, {
    method: 'POST',
    body: formData,
  }, label, i18n);
}

async function uploadCoverImage(accessToken: string, imageUrl: string, siteUrl?: string, budget?: WeChatImageBudget, i18n?: I18n): Promise<string> {
  const data = await uploadImage(
    accessToken,
    imageUrl,
    translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.operation.uploadCover', '上传封面素材'),
    '/cgi-bin/material/add_material',
    { type: 'image' },
    siteUrl,
    budget,
    i18n,
  );
  if (!data.media_id) throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.coverMediaMissing', '微信公众号未返回封面素材 media_id'));
  return data.media_id;
}

async function uploadArticleImage(accessToken: string, imageUrl: string, siteUrl?: string, budget?: WeChatImageBudget, i18n?: I18n): Promise<string> {
  const data = await uploadImage(
    accessToken,
    imageUrl,
    translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.operation.uploadArticle', '上传正文图片'),
    '/cgi-bin/media/uploadimg',
    undefined,
    siteUrl,
    budget,
    i18n,
  );
  if (!data.url) throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.articleImageMissing', '微信公众号未返回正文图片 URL'));
  return data.url;
}

function plainDigest(html: string): string {
  return stripHtmlTags(html).slice(0, 120);
}

async function loadAuthorName(db: Database | undefined, authorId: number | null | undefined): Promise<string> {
  if (!db || !authorId) return '';
  const user = await db.query.users.findFirst({
    where: eq(schema.users.uid, authorId),
  }).catch(() => null);
  return user?.screenName || user?.name || '';
}

async function loadAttachmentCover(db: Database | undefined, cid: number): Promise<string> {
  if (!db) return '';
  const attachments = await db.query.contents.findMany({
    where: and(eq(schema.contents.parent, cid), eq(schema.contents.type, 'attachment')),
  }).catch(() => []);
  for (const attachment of attachments) {
    const meta = parseAttachmentMeta(attachment.text);
    if (meta.url && meta.type?.startsWith('image/')) return meta.url;
  }
  return '';
}

export const WECHAT_SYNC_STATE_FIELD_NAME = `${INTERNAL_PLUGIN_FIELD_PREFIX}${PLUGIN_ID}:sync`;

function legacySyncStateOptionName(cid: number): string {
  return `plugin:${PLUGIN_ID}:post:${cid}`;
}

function parseSyncState(value: string | null | undefined): SyncState | null {
  if (!value) return null;
  try {
    const data = JSON.parse(value) as Record<string, unknown>;
    const mediaId = typeof data.mediaId === 'string' ? data.mediaId.trim() : '';
    const updatedAt = Number(data.updatedAt);
    return mediaId ? { mediaId, updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0 } : null;
  } catch {
    return null;
  }
}

async function loadLegacyFieldSyncState(db: Database, cid: number): Promise<SyncState | null> {
  const row = await db.query.fields.findFirst({
    where: and(eq(schema.fields.cid, cid), eq(schema.fields.name, 'wechat_publisher_draft_media_id')),
  }).catch(() => null);
  const mediaId = row?.str_value?.trim();
  return mediaId ? { mediaId, updatedAt: 0 } : null;
}

async function loadSyncState(db: Database, cid: number): Promise<SyncState | null> {
  const fieldRow = await db.query.fields.findFirst({
    where: and(eq(schema.fields.cid, cid), eq(schema.fields.name, WECHAT_SYNC_STATE_FIELD_NAME)),
  }).catch(() => null);
  const fieldState = parseSyncState(fieldRow?.str_value);
  if (fieldState) return fieldState;

  // Transparent migration from previous typecho_options storage.
  const legacyOptionState = parseSyncState(await getOption(db, legacySyncStateOptionName(cid)).catch(() => null));
  if (legacyOptionState) {
    await saveSyncState(db, cid, legacyOptionState.mediaId);
    return legacyOptionState;
  }

  const legacyFieldState = await loadLegacyFieldSyncState(db, cid);
  if (legacyFieldState) {
    await saveSyncState(db, cid, legacyFieldState.mediaId);
  }
  return legacyFieldState;
}

async function saveSyncState(db: Database, cid: number, mediaId: string): Promise<void> {
  const serialized = JSON.stringify({
    mediaId,
    updatedAt: Math.floor(Date.now() / 1000),
  });
  await db.insert(schema.fields).values({
    cid,
    name: WECHAT_SYNC_STATE_FIELD_NAME,
    type: 'str',
    str_value: serialized,
    int_value: 0,
    float_value: 0,
  }).onConflictDoUpdate({
    target: [schema.fields.cid, schema.fields.name],
    set: {
      type: 'str',
      str_value: serialized,
      int_value: 0,
      float_value: 0,
    },
  });
}

async function addDraft(accessToken: string, article: WeChatArticle, i18n?: I18n): Promise<string> {
  const data = await requestWeChatJson(`${WECHAT_API_BASE}/cgi-bin/draft/add?access_token=${encodeURIComponent(accessToken)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ articles: [article] }),
  }, translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.operation.createDraft', '创建公众号草稿'), i18n);
  if (!data.media_id) throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.draftMediaMissing', '微信公众号未返回草稿 media_id'));
  return data.media_id;
}

async function updateDraft(accessToken: string, mediaId: string, article: WeChatArticle, i18n?: I18n): Promise<void> {
  await requestWeChatJson(`${WECHAT_API_BASE}/cgi-bin/draft/update?access_token=${encodeURIComponent(accessToken)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      media_id: mediaId,
      index: 0,
      articles: article,
    }),
  }, translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.operation.updateDraft', '更新公众号草稿'), i18n);
}

function isStaleDraftError(error: unknown): boolean {
  if (!(error instanceof WeChatApiError) || isInvalidAccessTokenError(error)) return false;
  if ([40007, 40008, 40050, 53503].includes(Number(error.errcode))) return true;
  return /invalid\s+media_id|media_id.*(?:not\s*exist|invalid)|draft.*(?:not\s*exist|deleted)|草稿.*(?:不存在|已删除)/i.test(error.message);
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;
  let failure: unknown;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      if (failed) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        results[index] = await map(items[index]);
      } catch (error) {
        failed = true;
        failure = error;
        return;
      }
    }
  }));
  if (failed) throw failure;
  return results;
}

async function syncPostToWeChat(
  db: Database | undefined,
  options: Record<string, unknown> | undefined,
  payload: SyncPayload,
  user?: { uid?: number | null; group?: string | null; screenName?: string | null; name?: string | null },
  i18n?: I18n,
): Promise<PluginActionResult> {
  const config = normalizeConfig(parsePluginOption(options?.[`plugin:${PLUGIN_ID}`]), i18n);
  const cid = Number(payload.cid);
  if (!Number.isInteger(cid) || cid <= 0) throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.postIdInvalid', '文章 ID 不正确'));
  if (!db) throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.databaseUnavailable', '数据库不可用'));

  const permalinkPattern = typeof options?.permalinkPattern === 'string' ? options.permalinkPattern : undefined;
  const post = await db.query.contents.findFirst({
    where: eq(schema.contents.cid, cid),
    extras: fields => ({
      category: permalinkCategorySql(
        config.sourceUrlMode === 'permalink' ? permalinkPattern : undefined, sql`${fields.cid}`,
      ).as('permalink_category'),
    }),
  });
  if (!post || !['post', 'post_draft'].includes(post.type || '')) {
    throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.postNotFound', '文章不存在或不是文章类型'));
  }
  if (!hasPermission(user?.group || 'visitor', 'editor') && post.authorId !== user?.uid) {
    throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.forbidden', '没有权限同步这篇文章'));
  }

  const siteUrl = typeof options?.siteUrl === 'string' ? options.siteUrl : '';
  const initialHtml = renderWeChatHtml(post.text || '');
  const imageUrls = extractImageUrls(initialHtml);
  if (imageUrls.length > MAX_WECHAT_BODY_IMAGES) {
    throw new Error(translate(
      i18n,
      'plugin.typecho-plugin-wechat-publisher.message.tooManyImages',
      `正文图片超过 ${MAX_WECHAT_BODY_IMAGES} 张限制，请减少图片后重试`,
      { limit: MAX_WECHAT_BODY_IMAGES },
    ));
  }
  const coverSource = imageUrls[0]
    || await loadAttachmentCover(db, cid)
    || config.defaultCoverUrl;
  if (!coverSource) {
    throw new Error(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.coverRequired', '微信公众号草稿需要封面图，请在正文添加图片或配置默认封面图片 URL'));
  }

  const authorName = config.author
    || await loadAuthorName(db, post.authorId)
    || user?.screenName
    || user?.name
    || '';
  const sourceUrl = config.sourceUrlMode === 'permalink' && post.type === 'post'
    ? buildPermalink(post, siteUrl, permalinkPattern, options?.pagePattern as string | undefined,
        typeof options?.timezone === 'string' ? options.timezone as TimezoneSetting : undefined)
    : '';
  const existingState = await loadSyncState(db, cid);

  const runWithToken = async (accessToken: string): Promise<PluginActionResult> => {
    const imageBudget: WeChatImageBudget = { usedBytes: 0 };
    const uploadResults = await mapWithConcurrency(imageUrls, WECHAT_IMAGE_UPLOAD_CONCURRENCY, async src => {
      const uploadedUrl = await uploadArticleImage(accessToken, src, siteUrl, imageBudget, i18n);
      return [src, uploadedUrl] as const;
    });
    const replacements = new Map<string, string>(uploadResults);
    const html = replaceImageUrls(initialHtml, replacements);

    const coverMediaId = await uploadCoverImage(accessToken, coverSource, siteUrl, imageBudget, i18n);
    const article: WeChatArticle = {
      title: (post.title || translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.untitled', '无标题')).slice(0, 64),
      author: authorName.slice(0, 8),
      digest: plainDigest(html),
      content: html,
      content_source_url: sourceUrl,
      thumb_media_id: coverMediaId,
      need_open_comment: config.needOpenComment === '1' ? 1 : 0,
      only_fans_can_comment: config.onlyFansCanComment === '1' ? 1 : 0,
    };

    let mediaId = existingState?.mediaId || '';
    let mode: 'created' | 'updated' = 'created';
    if (mediaId) {
      try {
        await updateDraft(accessToken, mediaId, article, i18n);
        mode = 'updated';
      } catch (error) {
        if (!isStaleDraftError(error)) throw error;
        mediaId = '';
      }
    }
    if (!mediaId) {
      mediaId = await addDraft(accessToken, article, i18n);
      mode = 'created';
    }

    await saveSyncState(db, cid, mediaId);
    return {
      handled: true,
      success: true,
      mediaId,
      mode,
      uploadedImages: imageUrls.length,
    };
  };

  let accessToken = await getAccessTokenCached(config, i18n);
  try {
    return await runWithToken(accessToken);
  } catch (error) {
    if (!isInvalidAccessTokenError(error)) throw error;
    invalidateAccessToken(config);
    accessToken = await getAccessTokenCached(config, i18n, true);
    return await runWithToken(accessToken);
  }
}

const inFlightSyncs = new Map<string, Promise<PluginActionResult>>();

function syncPostToWeChatOncePerCid(
  db: Database | undefined,
  options: Record<string, unknown> | undefined,
  payload: SyncPayload,
  user?: { uid?: number | null; group?: string | null; screenName?: string | null; name?: string | null },
  i18n?: I18n,
): Promise<PluginActionResult> {
  const cid = Number(payload.cid);
  if (!Number.isInteger(cid) || cid <= 0) {
    return syncPostToWeChat(db, options, payload, user, i18n);
  }
  // Scope coalescing by authorization tier / user ID so an unauthorized caller
  // can never latch onto an in-flight sync initiated by an authorized user.
  const scopeKey = hasPermission(user?.group || 'visitor', 'editor')
    ? `${cid}:editor`
    : `${cid}:user:${user?.uid ?? 0}`;
  const current = inFlightSyncs.get(scopeKey);
  if (current) return current;

  const pending = syncPostToWeChat(db, options, payload, user, i18n);
  inFlightSyncs.set(scopeKey, pending);
  const cleanup = (): void => {
    if (inFlightSyncs.get(scopeKey) === pending) inFlightSyncs.delete(scopeKey);
  };
  void pending.then(cleanup, cleanup);
  return pending;
}

interface ManagePostTitleActionPost {
  cid?: number | null;
  type?: string | null;
  text?: string | null;
}

const cachedConfigByOptions = new WeakMap<object, WeChatMpConfig>();
const IMAGE_SYNTAX_HINT_PATTERN = /!\[|<img\b|\[[^\]]+\]\[|\[[^\]]+\]:/i;

function getCachedConfig(options?: Record<string, unknown>): WeChatMpConfig {
  if (!options) return getConfig(options);
  const cached = cachedConfigByOptions.get(options);
  if (cached) return cached;
  const parsed = getConfig(options);
  cachedConfigByOptions.set(options, parsed);
  return parsed;
}

export function canRenderSyncTitleAction(post?: ManagePostTitleActionPost, options?: Record<string, unknown>): post is ManagePostTitleActionPost & { cid: number } {
  const cid = Number(post?.cid);
  if (!Number.isInteger(cid) || cid <= 0) return false;
  if (post?.type && !['post', 'post_draft'].includes(post.type)) return false;
  if (getCachedConfig(options).defaultCoverUrl) return true;
  const text = post?.text || '';
  if (!IMAGE_SYNTAX_HINT_PATTERN.test(text)) return false;
  return extractImageUrls(renderWeChatHtml(text)).length > 0;
}

function titleActionButton(cid: number, i18n?: I18n): string {
  const title = escapeAttr(translate(i18n, 'plugin.typecho-plugin-wechat-publisher.message.syncTitle', '同步到微信公众号草稿'));
  return `<a href="#" class="typecho-wechat-sync" data-cid="${cid}" title="${title}" aria-label="${title}">
<svg class="typecho-wechat-sync-icon" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <path d="M9.8 5C5.5 5 2 7.8 2 11.3c0 2 1.2 3.8 3.1 5l-.7 2.4 2.7-1.4c.8.2 1.7.4 2.7.4 4.3 0 7.8-2.8 7.8-6.3S14.1 5 9.8 5Z" fill="currentColor" opacity=".9"/>
  <path d="M15.3 11.2c3.7 0 6.7 2.4 6.7 5.3 0 1.6-.9 3.1-2.5 4.1l.6 2-2.3-1.2c-.8.2-1.6.3-2.5.3-3.7 0-6.7-2.4-6.7-5.3s3-5.2 6.7-5.2Z" fill="currentColor" opacity=".55"/>
  <circle cx="7.2" cy="10.6" r="1" fill="#fff"/>
  <circle cx="12.1" cy="10.6" r="1" fill="#fff"/>
</svg>
</a>`;
}

function adminFooterHtml(i18n?: I18n): string {
  const t = (key: string, fallback: string) => translate(i18n, key, fallback);
  const messages = safeJsonForScript({
    close: translate(i18n, 'admin.action.closeNotice', 'Close notice'),
    csrfMissing: t('plugin.typecho-plugin-wechat-publisher.message.csrfMissing', '缺少 CSRF token，无法同步'),
    syncing: t('plugin.typecho-plugin-wechat-publisher.message.syncing', '同步中'),
    syncFailed: t('plugin.typecho-plugin-wechat-publisher.message.syncFailed', '微信公众号同步失败'),
    updated: t('plugin.typecho-plugin-wechat-publisher.message.updated', '已更新微信公众号草稿：'),
    synced: t('plugin.typecho-plugin-wechat-publisher.message.synced', '已同步到微信公众号草稿：'),
  });
  return `<style>
.typecho-wechat-sync {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-left: 6px;
  color: #467b96;
  vertical-align: -3px;
}
.typecho-wechat-sync:hover,
.typecho-wechat-sync:focus {
  color: #2d627b;
}
.typecho-wechat-sync-icon {
  display: block;
}
.typecho-wechat-sync.is-busy {
  color: #999;
  pointer-events: none;
  width: auto;
  font-size: 12px;
}
</style>
<script>
(function() {
  var messages = ${messages};
  function notice(message, type) {
    var old = document.querySelector('.typecho-wechat-notice');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var box = document.createElement('div');
    var isError = type === 'error';
    box.className = 'typecho-wechat-notice typecho-option-tabs notice typecho-dismissible admin-notice ' + (isError ? 'notice-error admin-notice--error' : 'notice-success admin-notice--success');
    var p = document.createElement('p');
    p.textContent = message;
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'typecho-notice-close';
    closeBtn.setAttribute('aria-label', messages.close);
    closeBtn.textContent = '\u00d7';
    box.appendChild(p);
    box.appendChild(closeBtn);
    var main = document.querySelector('.typecho-page-main');
    if (main) main.insertBefore(box, main.firstChild);
  }

  function readError(data) {
    if (!data) return '';
    if (typeof data.error === 'string') return data.error;
    if (typeof data.message === 'string') return data.message;
    if (typeof data.errmsg === 'string') return data.errmsg;
    return '';
  }

  document.addEventListener('click', async function(event) {
    var target = event.target && event.target.closest ? event.target.closest('.typecho-wechat-sync') : null;
    if (!target) return;
    event.preventDefault();
    if (target.classList.contains('is-busy')) return;

    var csrf = document.querySelector('input[name="_"]');
    if (!csrf) {
      notice(messages.csrfMissing, 'error');
      return;
    }

    var oldHtml = target.innerHTML;
    target.textContent = messages.syncing;
    target.classList.add('is-busy');
    try {
      var response = await fetch('/api/admin/plugin-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          _: csrf.value,
          plugin: '${PLUGIN_ID}',
          action: 'sync',
          payload: { cid: target.getAttribute('data-cid') }
        })
      });
      var data = await response.json().catch(function() { return {}; });
      if (!response.ok || data.success === false) {
        throw new Error(readError(data) || messages.syncFailed);
      }
      notice((data.mode === 'updated' ? messages.updated : messages.synced) + (data.mediaId || ''), 'success');
    } catch (error) {
      notice(error && error.message ? error.message : messages.syncFailed, 'error');
    } finally {
      target.innerHTML = oldHtml;
      target.classList.remove('is-busy');
    }
  });
})();
</script>`;
}

export default function init({ addHook, pluginId, registerTranslations }: PluginInitContext): void {
  registerTranslations?.('en', en);
  registerTranslations?.('zh-CN', zhCN);

  addHook('admin:managePosts:titleActions', pluginId, (html: string, extra?: { post?: ManagePostTitleActionPost; options?: Record<string, unknown>; user?: { group?: string | null }; i18n?: I18n }) => {
    if (extra?.user && !hasPermission(extra.user.group || 'visitor', 'editor')) return html;
    const post = extra?.post;
    if (!canRenderSyncTitleAction(post, extra?.options)) return html;
    return html + titleActionButton(post.cid, extra?.i18n);
  });

  addHook('admin:footer', pluginId, (html: string, extra?: { activeMenu?: string; i18n?: I18n }) => {
    if (extra?.activeMenu !== 'manage-posts') return html;
    return html + adminFooterHtml(extra?.i18n);
  });

  addHook(
    'plugin:config:beforeSave',
    pluginId,
    (result: { success: boolean; settings?: Record<string, unknown>; error?: string }, extra?: { pluginId?: string; settings?: Record<string, unknown>; i18n?: I18n }) => {
      if (extra?.pluginId !== pluginId) return result;
      try {
        const normalized = normalizeConfig(extra.settings || {}, extra.i18n);
        tokenCache.clear();
        return { success: true, settings: normalized };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error
            ? sanitizeSecretError(error.message)
            : translate(extra?.i18n, 'plugin.typecho-plugin-wechat-publisher.message.configValidationFailed', '微信公众号配置校验失败'),
        };
      }
    },
  );

  addHook(
    `plugin:${pluginId}:action:authorize`,
    pluginId,
    (defaultRole: string, extra?: { action?: string }) => {
      // Sync-to-WeChat writes back to a third-party account and modifies
      // the post's meta. Only editors (or higher) should be able to
      // trigger it — contributor is too permissive.
      if (extra?.action === 'sync') return 'editor';
      return defaultRole;
    },
  );

  addHook(
    `plugin:${pluginId}:action`,
    pluginId,
    async (
      result: PluginActionResult,
      extra?: { action?: string; payload?: SyncPayload; options?: Record<string, unknown>; db?: Database; user?: { uid?: number; group?: string; screenName?: string; name?: string }; i18n?: I18n },
    ) => {
      if (extra?.action !== 'sync') return result;
      try {
        return await syncPostToWeChatOncePerCid(extra.db, extra.options, extra.payload || {}, extra.user, extra.i18n);
      } catch (error) {
        return {
          handled: true,
          success: false,
          error: error instanceof Error
            ? sanitizeSecretError(error.message)
            : translate(extra?.i18n, 'plugin.typecho-plugin-wechat-publisher.message.syncFailed', '同步微信公众号失败'),
        };
      }
    },
  );
}
