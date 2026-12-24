import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function readProjectFile(path: string): string {
  return readFileSync(join(process.cwd(), path), 'utf8');
}

describe('admin dismissible notices', () => {
  it('places the close button on the right side and vertically centers it', () => {
    const css = readProjectFile('public/css/admin.css');

    expect(css).toContain('.typecho-dismissible { position: relative; padding-right: 42px !important; }');
    expect(css).toContain('.typecho-notice-close { position: absolute; top: 50%; right: 10px;');
    expect(css).toContain('transform: translateY(-50%)');
  });

  it('restores inner spacing after option-tab styles reset padding', () => {
    const css = readProjectFile('public/css/admin.css');
    const tabsRule = css.indexOf('.typecho-option-tabs {');
    const noticeRule = css.indexOf('.typecho-option-tabs.admin-notice {');

    expect(noticeRule).toBeGreaterThan(tabsRule);
    expect(css).toContain('.typecho-option-tabs.admin-notice { padding: 10px 42px 10px 15px; }');
  });

  it('uses the same dismissible structure for AI writer notices', () => {
    const source = readProjectFile('src/plugins/typecho-plugin-scribe/editor-ui.ts');

    expect(source).toContain('notice typecho-dismissible');
    expect(source).toContain("closeButton.className = 'typecho-notice-close'");
    expect(source).toContain("closeButton.setAttribute('aria-label', messages.close || '关闭提示')");
  });

  it('does not auto-close WebDAV warnings or errors', () => {
    const source = readProjectFile('src/plugins/typecho-plugin-webdav/index.ts');

    expect(source).toContain('if(type==="success")_noticeTimer=setTimeout');
    expect(source).toContain('},3000)}');
    expect(source).not.toContain('},5000)}');
  });

  it('does not leak Turnstile plugin styles into global admin CSS', () => {
    const css = readProjectFile('public/css/admin.css');

    expect(css).not.toContain('.typecho-turnstile');
  });
});
