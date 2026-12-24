import { escapeAttr, parsePluginOption, timeSafeEqual } from 'typecho/plugin-sdk';
import type { I18n, PluginInitContext } from 'typecho/plugin-sdk';
import en from './locales/en.json';
import zhCN from './locales/zh-CN.json';

type SpamMode = 'spam' | 'waiting' | 'discard';

interface AntiSpamConfig {
  mode: SpamMode;
  honeypot: boolean;
  timeCheck: boolean;
  minTime: number;
  maxTime: number;
  linkCheck: boolean;
  maxLinks: number;
}

interface MutableCommentData {
  _rejected?: string;
  [key: string]: unknown;
}

interface HookExtra {
  options?: Record<string, unknown>;
  request?: Request;
  formData?: FormData;
  isLoggedIn?: boolean;
  i18n?: I18n;
}

const DEFAULTS: AntiSpamConfig = {
  mode: 'spam',
  honeypot: true,
  timeCheck: true,
  minTime: 3,
  maxTime: 86400,
  linkCheck: false,
  maxLinks: 2,
};

const VALID_MODES: readonly SpamMode[] = ['spam', 'waiting', 'discard'] as const;

function validateMode(raw: unknown): SpamMode {
  const s = String(raw || '');
  return (VALID_MODES as readonly string[]).includes(s) ? s as SpamMode : DEFAULTS.mode;
}

const PLUGIN_ID = 'typecho-plugin-antispam';
const HONEYPOT_FIELD = 'address_confirm';
const TOKEN_FIELD = 'antispam_token';
export const ANTISPAM_TOKEN_PATH = '/_antispam/token';

function isTimeCheckEnabled(raw: Readonly<Record<string, unknown>>): boolean {
  return raw.timeCheck !== '0' && raw.timeCheck !== false;
}

function intOrDefault(raw: unknown, fallback: number, min: number): number {
  const n = parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

function getConfig(options?: Record<string, unknown>): AntiSpamConfig {
  const raw = parsePluginOption(options?.[`plugin:${PLUGIN_ID}`]);
  return {
    mode: validateMode(raw.mode),
    honeypot: raw.honeypot !== '0' && raw.honeypot !== false,
    timeCheck: isTimeCheckEnabled(raw),
    minTime: intOrDefault(raw.minTime, DEFAULTS.minTime, 0),
    maxTime: intOrDefault(raw.maxTime, DEFAULTS.maxTime, 1),
    linkCheck: raw.linkCheck === '1' || raw.linkCheck === true,
    maxLinks: intOrDefault(raw.maxLinks, DEFAULTS.maxLinks, 0),
  };
}

function getSecret(options?: Record<string, unknown>): string {
  return String(options?.secret || '');
}

let cachedHmacKey: CryptoKey | null = null;
let cachedHmacSecret: string | null = null;

async function getHmacKey(secret: string): Promise<CryptoKey> {
  if (cachedHmacKey && cachedHmacSecret === secret) return cachedHmacKey;
  const encoder = new TextEncoder();
  cachedHmacKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  cachedHmacSecret = secret;
  return cachedHmacKey;
}

async function hmacSha256(message: string, secret: string): Promise<string> {
  const key = await getHmacKey(secret);
  const encoder = new TextEncoder();
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return Array.from(new Uint8Array(signature))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function encodeToken(timestamp: number, signature: string): string {
  return `${timestamp.toString(16)}:${signature}`;
}

function decodeToken(token: string): { timestamp: number; signature: string } | null {
  const idx = token.indexOf(':');
  if (idx === -1) return null;
  const tsHex = token.substring(0, idx);
  const sig = token.substring(idx + 1);
  if (!/^[0-9a-f]+$/i.test(tsHex) || !/^[0-9a-f]{64}$/i.test(sig)) return null;
  const timestamp = parseInt(tsHex, 16);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) return null;
  return { timestamp, signature: sig };
}

async function generateToken(
  secret: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const sig = await hmacSha256(String(now), secret);
  return encodeToken(now, sig);
}

async function validateToken(
  token: string,
  secret: string,
  minTime: number,
  maxTime: number,
  i18n?: I18n,
): Promise<string | null> {
  const t = (key: string, fallback: string, variables?: Record<string, string | number>) =>
    i18n?.t(key, variables, fallback) ?? fallback;

  if (!secret) return t('plugin.typecho-plugin-antispam.reason.siteSecretMissing', '站点安全密钥未配置');
  if (!token) return t('plugin.typecho-plugin-antispam.reason.tokenMissing', '安全令牌缺失');

  const decoded = decodeToken(token);
  if (!decoded) return t('plugin.typecho-plugin-antispam.reason.tokenInvalid', '安全令牌无效');

  const expectedSig = await hmacSha256(String(decoded.timestamp), secret);
  // Constant-time comparison, matching every other secret check in the project.
  if (!timeSafeEqual(decoded.signature, expectedSig)) return t('plugin.typecho-plugin-antispam.reason.tokenVerificationFailed', '安全令牌验证失败');

  const now = Math.floor(Date.now() / 1000);
  const age = now - decoded.timestamp;

  if (age < minTime) {
    return t(
      'plugin.typecho-plugin-antispam.reason.tooFast',
      `提交过快，请${minTime - age}秒后再试`,
      { seconds: minTime - age },
    );
  }
  if (age > maxTime) {
    return t('plugin.typecho-plugin-antispam.reason.expired', '页面已过期，请刷新后重新提交');
  }

  return null;
}

function countLinks(text: string): number {
  const urlPattern = /https?:\/\/[^\s]+/gi;
  const matches = text.match(urlPattern);
  return matches ? matches.length : 0;
}

function buildHoneypotHtml(i18n?: I18n): string {
  const label = i18n?.t('plugin.typecho-plugin-antispam.ui.address', undefined, 'Address') ?? 'Address';
  return `<div style="position:absolute;left:-9999px;top:auto;width:1px;height:1px;overflow:hidden;" aria-hidden="true" tabindex="-1">
<label for="comment-${HONEYPOT_FIELD}">${escapeAttr(label)}</label>
<input type="text" name="${escapeAttr(HONEYPOT_FIELD)}" id="comment-${escapeAttr(HONEYPOT_FIELD)}" form="comment-form" tabindex="-1" autocomplete="off">
</div>`;
}

/**
 * Emit an empty hidden token input plus a lightweight loader that fetches a
 * fresh, uncached token from ANTISPAM_TOKEN_PATH when the comment form is
 * present. Keeping the SSR HTML free of render timestamps preserves public
 * edge caching while measuring each visitor's real dwell time.
 */
function buildTokenLoaderHtml(): string {
  const inputId = `comment-${TOKEN_FIELD}`;
  return `<input type="hidden" id="${escapeAttr(inputId)}" name="${escapeAttr(TOKEN_FIELD)}" value="" form="comment-form">`
    + `<script>(function(){`
    + `var form=document.getElementById('comment-form');`
    + `var input=document.getElementById(${JSON.stringify(inputId)});`
    + `if(!form||!input)return;`
    + `var pending=fetch(${JSON.stringify(ANTISPAM_TOKEN_PATH)},{method:'GET',credentials:'same-origin',cache:'no-store'})`
    + `.then(function(r){return r.ok?r.json():null;})`
    + `.then(function(d){if(d&&typeof d.token==='string')input.value=d.token;})`
    + `.catch(function(){});`
    + `var submitting=false;`
    + `form.addEventListener('submit',function(e){`
    + `if(submitting||input.value||!pending)return;`
    + `e.preventDefault();`
    + `var p=pending;pending=null;`
    + `p.then(function(){`
    + `submitting=true;`
    + `try{if(typeof form.requestSubmit==='function'){form.requestSubmit();}else{form.submit();}}`
    + `finally{submitting=false;}`
    + `});`
    + `});`
    + `})();</script>`;
}

function buildSnippet(options?: Record<string, unknown>, i18n?: I18n): { headHtml: string; bodyHtml: string } {
  const config = getConfig(options);

  let bodyHtml = '';

  if (config.honeypot) {
    bodyHtml += buildHoneypotHtml(i18n);
  }

  if (config.timeCheck && getSecret(options)) {
    bodyHtml += buildTokenLoaderHtml();
  }

  return { headHtml: '', bodyHtml };
}

function rejectComment(commentData: MutableCommentData, mode: SpamMode, reason: string): MutableCommentData {
  // Structured log line: greppable by event name, and free of comment content.
  console.log({ event: 'antispam_spam_detected', action: mode, reason });
  if (mode === 'discard') {
    commentData._rejected = reason;
  } else if (mode === 'waiting') {
    commentData.status = 'waiting';
  } else {
    commentData.status = 'spam';
  }
  return commentData;
}

interface RouteResult {
  handled: boolean;
  response?: Response;
}

interface RouteExtra {
  request?: Request;
  path?: string;
  options?: Record<string, unknown>;
  i18n?: I18n;
}

export default function init({ addHook, pluginId, registerRouteResolver, registerTranslations }: PluginInitContext): void {
  registerTranslations?.('en', en);
  registerTranslations?.('zh-CN', zhCN);

  registerRouteResolver?.(({ config }) => (
    isTimeCheckEnabled(config) ? [{ path: ANTISPAM_TOKEN_PATH, match: 'exact' }] : []
  ));

  addHook('request:route', pluginId, async (
    result: RouteResult,
    extra?: RouteExtra,
  ): Promise<RouteResult> => {
    if (result?.handled || !extra?.request || !extra.path) return result;
    const normalizedPath = extra.path.replace(/\/+$/, '');
    if (normalizedPath !== ANTISPAM_TOKEN_PATH) return result;

    const config = getConfig(extra.options);
    if (!config.timeCheck) return result;

    const noStoreHeaders = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
    };
    if (extra.request.method.toUpperCase() !== 'GET') {
      return {
        handled: true,
        response: new Response(JSON.stringify({ error: 'Method not allowed' }), {
          status: 405,
          headers: { ...noStoreHeaders, Allow: 'GET' },
        }),
      };
    }

    const secret = getSecret(extra.options);
    if (!secret) {
      return {
        handled: true,
        response: new Response(JSON.stringify({
          error: extra.i18n?.t(
            'plugin.typecho-plugin-antispam.reason.siteSecretMissing',
            undefined,
            '站点安全密钥未配置',
          ) ?? '站点安全密钥未配置',
        }), { status: 503, headers: noStoreHeaders }),
      };
    }

    const token = await generateToken(secret);
    return {
      handled: true,
      response: new Response(JSON.stringify({ token }), {
        status: 200,
        headers: noStoreHeaders,
      }),
    };
  });

  addHook('comment:beforeSave', pluginId, async (
    commentData: MutableCommentData,
    extra?: HookExtra,
  ) => {
    if (!extra?.options) return commentData;

    const config = getConfig(extra.options);

    // Skip checks for logged-in users
    if (extra.isLoggedIn) return commentData;

    // 1. Honeypot check
    if (config.honeypot) {
      const honeypotValue = extra.formData?.get(HONEYPOT_FIELD)?.toString() || '';
      if (honeypotValue) {
        return rejectComment(
          commentData,
          config.mode,
          extra.i18n?.t(
            'plugin.typecho-plugin-antispam.reason.honeypot',
            undefined,
            '检测到垃圾评论特征',
          ) ?? '检测到垃圾评论特征',
        );
      }
    }

    // 2. Time check
    if (config.timeCheck) {
      const secret = getSecret(extra.options);
      if (secret) {
        const token = extra.formData?.get(TOKEN_FIELD)?.toString() || '';
        const error = await validateToken(token, secret, config.minTime, config.maxTime, extra.i18n);
        if (error) {
          return rejectComment(commentData, config.mode, error);
        }
      }
    }

    // 3. Link check
    if (config.linkCheck) {
      const text = String(commentData.text || '');
      const links = countLinks(text);
      if (links > config.maxLinks) {
        const msg = config.maxLinks === 0
          ? extra.i18n?.t(
            'plugin.typecho-plugin-antispam.reason.linksNotAllowed',
            undefined,
            '评论中不允许包含链接',
          ) ?? '评论中不允许包含链接'
          : extra.i18n?.t(
            'plugin.typecho-plugin-antispam.reason.tooManyLinks',
            { count: config.maxLinks },
            `评论中链接数量超过限制（最多${config.maxLinks}个）`,
          ) ?? `评论中链接数量超过限制（最多${config.maxLinks}个）`;
        return rejectComment(commentData, config.mode, msg);
      }
    }

    return commentData;
  });

  addHook('plugin:config:beforeSave', pluginId, (
    result: { success?: boolean; settings?: Record<string, unknown>; error?: string },
    extra?: { pluginId?: string; settings?: Record<string, unknown>; i18n?: I18n },
  ) => {
    if (extra?.pluginId !== pluginId) return result;
    const settings = extra.settings || {};
    const parseNonNegativeInt = (raw: unknown, fallback: number): number | null => {
      if (raw === undefined || raw === null || raw === '') return fallback;
      const text = String(raw).trim();
      if (!/^\d+$/.test(text)) return null;
      const parsed = Number(text);
      return Number.isSafeInteger(parsed) ? parsed : null;
    };
    const minTime = parseNonNegativeInt(settings.minTime, DEFAULTS.minTime);
    const maxTime = parseNonNegativeInt(settings.maxTime, DEFAULTS.maxTime);
    if (minTime === null || maxTime === null || maxTime < 1 || minTime > maxTime) {
      return {
        success: false,
        error: extra.i18n?.t(
          'plugin.typecho-plugin-antispam.error.timeRangeInvalid',
          undefined,
          '最短提交时间必须是非负整数，且不能大于最长有效时间',
        ) ?? '最短提交时间必须是非负整数，且不能大于最长有效时间',
      };
    }
    return {
      success: true,
      settings: {
        ...settings,
        minTime: String(minTime),
        maxTime: String(maxTime),
      },
    };
  });

  addHook('frontend:footer', pluginId, (
    bodyHtml: string,
    extra?: { options?: Record<string, unknown>; pageContext?: { hasComments?: boolean }; i18n?: I18n },
  ) => {
    if (!extra?.pageContext?.hasComments) return bodyHtml;
    const snippet = buildSnippet(extra?.options, extra.i18n);
    return bodyHtml + snippet.bodyHtml;
  });
}
