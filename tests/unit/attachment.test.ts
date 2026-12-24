import { describe, expect, it } from 'vitest';
import {
  isSafeUploadObjectPath,
  isValidUploadRelativePath,
  parseAttachmentMeta,
  parseRawAttachmentMeta,
  resolveSafeMediaUrl,
} from '@/lib/attachment';

describe('parseAttachmentMeta', () => {
  it('returns empty object for null/undefined/empty', () => {
    expect(parseAttachmentMeta(null)).toEqual({});
    expect(parseAttachmentMeta(undefined)).toEqual({});
    expect(parseAttachmentMeta('')).toEqual({});
  });

  it('parses valid JSON metadata including description', () => {
    const meta = parseAttachmentMeta(JSON.stringify({
      url: '/uploads/img.jpg',
      name: 'photo.jpg',
      type: 'image/jpeg',
      size: 204800,
      description: 'Harbour at dusk',
    }));
    expect(meta).toEqual({
      url: '/uploads/img.jpg',
      name: 'photo.jpg',
      type: 'image/jpeg',
      size: 204800,
      description: 'Harbour at dusk',
    });
  });

  it('returns empty object for invalid JSON', () => {
    expect(parseAttachmentMeta('not json')).toEqual({});
    expect(parseAttachmentMeta('{broken')).toEqual({});
  });

  it('omits fields with wrong types', () => {
    const meta = parseAttachmentMeta(JSON.stringify({
      url: 123,
      name: true,
      type: null,
      size: 'big',
      description: 456,
    }));
    // All fields have wrong types, so none should appear
    expect(meta.url).toBeUndefined();
    expect(meta.name).toBeUndefined();
    expect(meta.type).toBeUndefined();
    expect(meta.size).toBeUndefined();
    expect(meta.description).toBeUndefined();
  });

  it('handles JSON arrays gracefully', () => {
    const meta = parseAttachmentMeta('["a", "b"]');
    expect(meta).toEqual({});
  });

  it('handles JSON primitives gracefully', () => {
    expect(parseAttachmentMeta('"just a string"')).toEqual({});
    expect(parseAttachmentMeta('42')).toEqual({});
    expect(parseAttachmentMeta('true')).toEqual({});
    expect(parseAttachmentMeta('null')).toEqual({});
  });

  it('returns {} for null parsed result', () => {
    // JSON.parse('null') returns null, which is falsy
    expect(parseAttachmentMeta('null')).toEqual({});
  });
});

describe('attachment raw meta and path/URL guards', () => {
  it('preserves unknown extension fields in parseRawAttachmentMeta', () => {
    expect(parseRawAttachmentMeta(JSON.stringify({
      name: 'doc.pdf',
      description: 'Spec',
      customPluginField: { version: 2 },
    }))).toEqual({
      name: 'doc.pdf',
      description: 'Spec',
      customPluginField: { version: 2 },
    });
    expect(parseRawAttachmentMeta('[]')).toEqual({});
  });

  it('validates upload relative paths and R2 object keys', () => {
    expect(isValidUploadRelativePath('2026/05/photo.png')).toBe(true);
    expect(isSafeUploadObjectPath('usr/uploads/2026/05/photo.png')).toBe(true);
    for (const bad of ['', '/abs.png', 'a//b.png', '../secret', 'a/../b', 'a\\b', 'a\0b']) {
      expect(isValidUploadRelativePath(bad), bad).toBe(false);
    }
    expect(isSafeUploadObjectPath('other/prefix/file.png')).toBe(false);
    expect(isSafeUploadObjectPath('usr/uploads/../secret.png')).toBe(false);
  });

  it('rejects protocol-relative and non-HTTP URLs in resolveSafeMediaUrl', () => {
    expect(resolveSafeMediaUrl({ url: 'https://cdn.example.com/a.png' })).toBe('https://cdn.example.com/a.png');
    expect(resolveSafeMediaUrl({ url: '/usr/uploads/2026/05/a.png' })).toBe('/usr/uploads/2026/05/a.png');
    expect(resolveSafeMediaUrl({ url: '//evil.example/a.png' })).toBe('');
    expect(resolveSafeMediaUrl({ url: 'javascript:alert(1)' })).toBe('');
    expect(resolveSafeMediaUrl({ url: 'javascript:alert(1)', path: 'usr/uploads/2026/05/a.png' })).toBe('/usr/uploads/2026/05/a.png');
    expect(resolveSafeMediaUrl({ path: '../secret.png' })).toBe('');
  });
});
