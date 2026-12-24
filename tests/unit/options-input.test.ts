import { describe, expect, it } from 'vitest';
import { parseFrontPageCid, parseSiteOptionsInput, SiteOptionsInputError } from '@/lib/options-input';

function parse(values: Record<string, string>, sourcePath = '/admin/options-general') {
  const formData = new FormData();
  for (const [key, value] of Object.entries(values)) formData.set(key, value);
  return parseSiteOptionsInput({ formData, sourcePath });
}

describe('parseSiteOptionsInput()', () => {
  it('normalizes a valid settings submission and checkbox defaults', () => {
    expect(parse({
      title: 'Blog',
      siteUrl: 'https://example.com/',
      timezone: 'Asia/Shanghai',
      allowRegister: '1',
    })).toMatchObject({
      title: 'Blog',
      siteUrl: 'https://example.com',
      timezone: 'Asia/Shanghai',
      allowRegister: '1',
      cacheEnabled: '0',
    });
  });

  it('accepts supported IANA time zones', () => {
    expect(parse({ timezone: 'America/New_York' })).toMatchObject({
      timezone: 'America/New_York',
    });
  });

  it('ignores removed mail settings instead of persisting them', () => {
    const parsed = parse({
      mailEnabled: '1',
      mailFrom: 'blog@example.com',
      mailFromName: 'Blog',
      commentEmailEnabled: '1',
      commentEmailReplyEnabled: '1',
    });

    expect(parsed).not.toHaveProperty('mailEnabled');
    expect(parsed).not.toHaveProperty('mailFrom');
    expect(parsed).not.toHaveProperty('mailFromName');
    expect(parsed).not.toHaveProperty('commentEmailEnabled');
    expect(parsed).not.toHaveProperty('commentEmailReplyEnabled');
  });

  it('converts discussion units only after validating their ranges', () => {
    expect(parse({ commentsPostTimeout: '7', commentsPostInterval: '5' }, '/admin/options-discussion'))
      .toMatchObject({ commentsPostTimeout: '604800', commentsPostInterval: '300' });
  });

  it('preserves an explicit empty language and accepts legacy locale aliases', () => {
    expect(parse({ lang: '' })).toMatchObject({ lang: '' });
    expect(parse({ lang: 'zh_CN' })).toMatchObject({ lang: 'zh_CN' });
    expect(parse({ lang: 'en-US' })).toMatchObject({ lang: 'en-US' });
  });

  it.each([
    ['siteUrl', 'javascript:alert(1)'],
    ['siteUrl', 'https://user:secret@example.com'],
    ['siteUrl', 'https://example.com/blog'],
    ['pageSize', '0'],
    ['feedItems', '51'],
    ['timezone', '28800'],
    ['timezone', 'Not/A_Timezone'],
    ['allowRegister', 'true'],
    ['commentsOrder', 'RANDOM'],
    ['lang', '../en'],
  ])('rejects invalid %s without returning a partial result', (field, value) => {
    expect(() => parse({ title: 'must-not-save', [field]: value }))
      .toThrow(SiteOptionsInputError);
  });

  it('validates every permalink pattern kind', () => {
    expect(parse({
      permalinkPattern: 'custom',
      customPattern: '/{year}/{slug}/',
      pagePattern: '/pages/{cid}/',
      categoryPattern: '/topics/{slug}/',
    }, '/admin/options-permalink')).toMatchObject({
      permalinkPattern: '/{year}/{slug}/',
      pagePattern: '/pages/{cid}/',
      categoryPattern: '/topics/{slug}/',
    });

    expect(() => parse({ pagePattern: '/pages/{year}/' }, '/admin/options-permalink'))
      .toThrow(/Invalid pagePattern/);
  });

  it('rejects blank site titles and supports decimal comment posting intervals', () => {
    expect(() => parse({ title: '   ' })).toThrow(SiteOptionsInputError);
    expect(parse({ commentsPostInterval: '0.5' }, '/admin/options-discussion')).toMatchObject({
      commentsPostInterval: '30',
    });
    expect(parse({ commentsPostInterval: '0' }, '/admin/options-discussion')).toMatchObject({
      commentsPostInterval: '0',
    });
  });

  it.each([
    '/admin/{slug}/',
    '/api/{cid}/',
    '/attachment/{cid}/',
    '/author/{slug}/',
    '/blog/{slug}/',
    '/category/{slug}/',
    '/feed/{slug}/',
    '/search/{slug}/',
    '/sitemap/{slug}/',
    '/tag/{slug}/',
    '/usr/{slug}/',
    '/install/{cid}/',
    '/contents/{cid}/',
  ])('rejects permalink pattern colliding with reserved root %s', (pattern) => {
    expect(() => parse({ permalinkPattern: 'custom', customPattern: pattern }, '/admin/options-permalink'))
      .toThrow(SiteOptionsInputError);
    expect(() => parse({ pagePattern: pattern }, '/admin/options-permalink'))
      .toThrow(SiteOptionsInputError);
  });

  it('extracts valid static front page IDs', () => {
    expect(parseFrontPageCid('page:42')).toBe(42);
    expect(parseFrontPageCid('recent')).toBeNull();
    expect(parseFrontPageCid('page:0')).toBeNull();
    expect(parseFrontPageCid('page:abc')).toBeNull();
  });
});
