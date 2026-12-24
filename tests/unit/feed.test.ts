/**
 * Unit tests for src/lib/feed.ts
 *
 * Tests CDATA injection prevention, XML escaping, and feed format generation
 * for RSS 2.0, Atom 1.0, and RSS 1.0 feeds.
 */
import { describe, it, expect } from 'vitest';
import { generateRss2, generateAtom, generateRss1 } from '@/lib/feed';
import type { FeedConfig, FeedItem } from '@/lib/feed';
import { clampFeedItems } from '@/lib/feed-helpers';
import { createI18n } from '@/lib/i18n';

const baseConfig: FeedConfig = {
  title: 'Test Blog',
  description: 'A test blog',
  link: 'https://example.com',
  feedUrl: 'https://example.com/feed',
  language: 'zh-CN',
  lastBuildDate: new Date('2026-03-15T12:00:00Z'),
};

function makeItem(overrides: Partial<FeedItem> = {}): FeedItem {
  return {
    title: 'Test Post',
    link: 'https://example.com/post/1',
    content: '<p>Hello World</p>',
    date: new Date('2026-03-15T10:00:00Z'),
    author: 'Alice',
    categories: ['tech'],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// CDATA injection prevention
// ---------------------------------------------------------------------------
describe('CDATA injection prevention', () => {
  const maliciousContent = 'before ]]> <script>alert("xss")</script> after';

  it('RSS 2.0: escapes ]]> in CDATA content', () => {
    const xml = generateRss2(baseConfig, [makeItem({ content: maliciousContent })]);
    // The raw ]]> should NOT appear — it should be split into ]]]]><![CDATA[>
    expect(xml).not.toContain(']]> <script>');
    expect(xml).toContain(']]]]><![CDATA[>');
    // The CDATA structure should remain valid
    expect(xml).toContain('<![CDATA[');
  });

  it('Atom: escapes ]]> in CDATA content', () => {
    const xml = generateAtom(baseConfig, [makeItem({ content: maliciousContent })]);
    expect(xml).not.toContain(']]> <script>');
    expect(xml).toContain(']]]]><![CDATA[>');
  });

  it('RSS 1.0: escapes ]]> in CDATA content', () => {
    const xml = generateRss1(baseConfig, [makeItem({ content: maliciousContent })]);
    expect(xml).not.toContain(']]> <script>');
    expect(xml).toContain(']]]]><![CDATA[>');
  });

  it('handles content with multiple ]]> sequences', () => {
    const content = 'first ]]> middle ]]> last';
    const xml = generateRss2(baseConfig, [makeItem({ content })]);
    // Count occurrences of the escaped pattern
    const matches = xml.match(/\]\]\]\]><!\[CDATA\[>/g);
    expect(matches).toHaveLength(2);
  });

  it('leaves normal content unchanged in CDATA', () => {
    const normalContent = '<p>Normal <strong>HTML</strong> content</p>';
    const xml = generateRss2(baseConfig, [makeItem({ content: normalContent })]);
    expect(xml).toContain(`<![CDATA[${normalContent}]]>`);
  });
});

// ---------------------------------------------------------------------------
// XML escaping
// ---------------------------------------------------------------------------
describe('XML escaping in feeds', () => {
  it('escapes special characters in titles', () => {
    const xml = generateRss2(baseConfig, [makeItem({ title: 'Test & "quotes" <tags>' })]);
    expect(xml).toContain('Test &amp; &quot;quotes&quot; &lt;tags&gt;');
  });

  it('escapes special characters in config title', () => {
    const config = { ...baseConfig, title: 'Blog & More' };
    const xml = generateRss2(config, []);
    expect(xml).toContain('<title>Blog &amp; More</title>');
  });

  it('escapes author names', () => {
    const xml = generateRss2(baseConfig, [makeItem({ author: 'O\'Brien & Co' })]);
    expect(xml).toContain('O&apos;Brien &amp; Co');
  });

  it('escapes category names', () => {
    const xml = generateRss2(baseConfig, [makeItem({ categories: ['C++ & C#'] })]);
    expect(xml).toContain('C++ &amp; C#');
  });
});

// ---------------------------------------------------------------------------
// RSS 2.0 structure
// ---------------------------------------------------------------------------
describe('generateRss2()', () => {
  it('generates valid RSS 2.0 XML structure', () => {
    const xml = generateRss2(baseConfig, [makeItem()]);
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<rss version="2.0"');
    expect(xml).toContain('<channel>');
    expect(xml).toContain('<item>');
    expect(xml).toContain('</channel>');
    expect(xml).toContain('</rss>');
  });

  it('includes atom:link self reference', () => {
    const xml = generateRss2(baseConfig, []);
    expect(xml).toContain('rel="self"');
    expect(xml).toContain('type="application/rss+xml"');
  });

  it('handles empty items list', () => {
    const xml = generateRss2(baseConfig, []);
    expect(xml).toContain('<channel>');
    expect(xml).not.toContain('<item>');
  });

  it('includes pubDate for items', () => {
    const xml = generateRss2(baseConfig, [makeItem()]);
    expect(xml).toContain('<pubDate>');
  });

  it('uses excerpt for description if available', () => {
    const xml = generateRss2(baseConfig, [makeItem({ excerpt: 'Short summary' })]);
    expect(xml).toContain('<description>Short summary</description>');
  });

  it('uses the request translator for RSS language when no explicit language is supplied', () => {
    const xml = generateRss2({
      ...baseConfig,
      language: undefined,
      i18n: createI18n({ locale: 'en', catalogs: {} }),
    }, []);
    expect(xml).toContain('<language>en</language>');
  });
});

// ---------------------------------------------------------------------------
// Atom 1.0 structure
// ---------------------------------------------------------------------------
describe('generateAtom()', () => {
  it('generates valid Atom 1.0 XML structure', () => {
    const xml = generateAtom(baseConfig, [makeItem()]);
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(xml).toContain('<entry>');
    expect(xml).toContain('</feed>');
  });

  it('includes self link', () => {
    const xml = generateAtom(baseConfig, []);
    expect(xml).toContain('rel="self"');
  });

  it('uses ISO 8601 date format', () => {
    const xml = generateAtom(baseConfig, [makeItem()]);
    expect(xml).toContain('<published>');
    expect(xml).toMatch(/<published>\d{4}-\d{2}-\d{2}T/);
  });
});

// ---------------------------------------------------------------------------
// RSS 1.0 (RDF) structure
// ---------------------------------------------------------------------------
describe('generateRss1()', () => {
  it('generates valid RSS 1.0 RDF structure', () => {
    const xml = generateRss1(baseConfig, [makeItem()]);
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<rdf:RDF');
    expect(xml).toContain('</rdf:RDF>');
    expect(xml).toContain('<rdf:Seq>');
  });

  it('includes rdf:about on channel', () => {
    const xml = generateRss1(baseConfig, [makeItem()]);
    expect(xml).toContain(`rdf:about="`);
  });

  it('uses ISO 8601 dc:date format', () => {
    const xml = generateRss1(baseConfig, [makeItem()]);
    expect(xml).toContain('<dc:date>');
    expect(xml).toMatch(/<dc:date>\d{4}-\d{2}-\d{2}T/);
  });
});

// ---------------------------------------------------------------------------
// G7-6: description vs content:encoded distinction
// ---------------------------------------------------------------------------
describe('description vs content:encoded (G7-6)', () => {
  it('RSS 2.0 uses excerpt for description even when full content is provided', () => {
    const xml = generateRss2(baseConfig, [makeItem({
      excerpt: 'Short summary',
      content: '<p>Full body</p>',
    })]);
    expect(xml).toContain('<description>Short summary</description>');
    expect(xml).toContain('<![CDATA[<p>Full body</p>]]>');
  });

  it('RSS 2.0 omits content:encoded when content is empty', () => {
    const xml = generateRss2(baseConfig, [makeItem({
      excerpt: 'Only excerpt',
      content: '',
    })]);
    expect(xml).toContain('<description>Only excerpt</description>');
    expect(xml).not.toContain('<content:encoded>');
  });

  it('Atom falls back to <summary> when content is empty', () => {
    const xml = generateAtom(baseConfig, [makeItem({
      excerpt: 'Just a summary',
      content: '',
    })]);
    expect(xml).toContain('<summary>Just a summary</summary>');
    expect(xml).not.toContain('<content type="html">');
  });

  it('Atom uses <content type="html"> when content is provided', () => {
    const xml = generateAtom(baseConfig, [makeItem({
      excerpt: 'Excerpt',
      content: '<p>Body</p>',
    })]);
    expect(xml).toContain('<content type="html">');
    expect(xml).not.toContain('<summary>');
  });

  it('RSS 1.0 omits content:encoded when content is empty', () => {
    const xml = generateRss1(baseConfig, [makeItem({
      excerpt: 'Just excerpt',
      content: '',
    })]);
    expect(xml).toContain('<description>Just excerpt</description>');
    expect(xml).not.toContain('<content:encoded>');
  });

  it('RSS 2.0 emits xmlns:slash, <comments>, and <slash:comments> when comment metadata is present', () => {
    const xml = generateRss2(baseConfig, [makeItem({
      commentsNum: 7,
      commentsUrl: 'https://example.com/archives/1/#comments',
    })]);
    expect(xml).toContain('xmlns:slash="http://purl.org/rss/1.0/modules/slash/"');
    expect(xml).toContain('<comments>https://example.com/archives/1/#comments</comments>');
    expect(xml).toContain('<slash:comments>7</slash:comments>');
  });

  it('Atom 1.0 emits <subtitle>, rel="alternate", and <id> referencing feedUrl', () => {
    const xml = generateAtom(
      { ...baseConfig, feedUrl: 'https://example.com/feed/atom' },
      [makeItem()],
    );
    expect(xml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(xml).toContain('<subtitle>A test blog</subtitle>');
    expect(xml).toContain('<link href="https://example.com" rel="alternate" type="text/html"/>');
    expect(xml).toContain('<id>https://example.com/feed/atom</id>');
  });
});

describe('clampFeedItems', () => {
  it('clamps 0 to the minimum rather than falling back to the default', () => {
    expect(clampFeedItems(0)).toBe(5);
    expect(clampFeedItems('0')).toBe(5);
    expect(clampFeedItems(100)).toBe(50);
    expect(clampFeedItems('invalid')).toBe(10);
  });
});
