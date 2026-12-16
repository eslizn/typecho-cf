/**
 * Structural guard for the shared admin editor bootstrap.
 *
 * write-post.astro and write-page.astro used to inline their own copies of the
 * editor jQuery (~380 lines each, and already drifting). The invariant is that
 * the bootstrap lives in exactly one place; this cannot be asserted by
 * rendering the pages (no DOM harness), so it asserts the single-source shape
 * directly.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const PAGES = ['src/pages/admin/write-post.astro', 'src/pages/admin/write-page.astro'];

function source(path: string): string {
  return readFileSync(join(process.cwd(), path), 'utf-8');
}

describe('admin editor bootstrap', () => {
  it.each(PAGES)('%s renders the shared EditorScript component', (path) => {
    const contents = source(path);
    expect(contents).toContain("from '@/components/admin/EditorScript.astro'");
    expect(contents).toContain('<EditorScript messagesJson={editorMessagesJson} />');
  });

  it.each(PAGES)('%s no longer carries its own copy of the editor script', (path) => {
    const contents = source(path);
    expect(contents).not.toContain('Typecho.insertFileToEditor');
    expect(contents).not.toContain('pastableTextarea');
  });

  it.each(PAGES)('%s uses the content-specific draft-save translation', (path) => {
    const contents = source(path);
    expect(contents).toContain("t('admin.action.saveDraft', {}, 'Save draft')");
    expect(contents).not.toContain("t('admin.action.save', {}, 'Save')} {t('admin.option.draft'");
  });

  it.each(PAGES)('%s labels the primary submit button with the publish action', (path) => {
    const contents = source(path);
    expect(contents).toMatch(/id="btn-submit".*admin\.action\.publish/);
    expect(contents).not.toMatch(/id="btn-submit".*admin\.option\.publish/);
  });

  it.each(PAGES)('%s submits the page preview without saving', (path) => {
    const contents = source(path);
    expect(contents).toContain('formaction="/admin/content-preview"');
    expect(contents).toContain('formmethod="post"');
    expect(contents).toContain('formtarget="_blank"');
    expect(contents).toContain("t('admin.action.preview', {}, 'Preview')}</button>");
    expect(contents).not.toContain("t('admin.action.preview', {}, 'Preview')} {t('admin.field");
  });

  it('does not keep the old local-preview button handler', () => {
    const component = source('src/components/admin/EditorScript.astro');
    expect(component).not.toContain("$('#btn-preview').click");
    expect(component).not.toContain("$('#btn-cancel-preview').click");
  });

  it('keeps the unsaved preview permalink on the preview document', () => {
    const route = source('src/pages/admin/content-preview.astro');
    expect(route).toContain("const previewPermalink = '#preview'");
    expect(route).not.toContain("new URL('#preview', Astro.request.url).toString()");
  });

  it('keeps the bootstrap in the component, parameterised by the message bundle', () => {
    const component = source('src/components/admin/EditorScript.astro');
    expect(component).toContain('<script type="application/json" id="editor-client-messages"');
    expect(component).toContain("JSON.parse(document.getElementById('editor-client-messages')");
    expect(component).not.toContain('= {messagesJson};');
    expect(component).not.toContain('editorMessagesJson');
    for (const vendor of ['hyperdown.js', 'pagedown.js', 'paste.js', 'purify.js', 'typecho-tags.js']) {
      expect(component).toContain(`/vendor/${vendor}`);
    }
  });

  it('sends the CSRF token with upload and delete requests', () => {
    const component = source('src/components/admin/EditorScript.astro');
    expect(component).toContain("uploadPanel.data('csrf')");
    expect(component).toContain("url: '/api/admin/upload'");
    expect(component).toContain("url: '/api/admin/upload?cid=' + attachCid");
    expect(component.match(/'X-CSRF-Token': csrf/g)).toHaveLength(2);
  });

  it('inserts Markdown attachments as reference-style links', () => {
    const component = source('src/components/admin/EditorScript.astro');
    expect(component).toContain("$('input[name=\"markdown\"]').length > 0");
    expect(component).toContain('definitionPattern');
    expect(component).toContain("'  [' + label + ']: ' + target");
    expect(component).toContain("next.replace(/\\s+$/, '') + '\\n' + definition");
    expect(component).toContain("'![' + labelText + '][' + label + ']'");
    expect(component).toContain("'[' + labelText + '][' + label + ']'");
    expect(component).not.toContain("md = '![' + title + ']('");
  });

  it.each(PAGES)('%s exposes the CSRF token on the upload panel', (path) => {
    const contents = source(path);
    expect(contents).toMatch(/id="upload-panel"[^>]*data-csrf=\{csrfToken\}/);
  });

  it('never interpolates server data inside an is:inline script body', () => {
    // Astro emits the body of an `is:inline` script verbatim, so `{foo}` reaches
    // the browser as literal text: `const messages = {foo};` is an object-literal
    // shorthand that throws ReferenceError and kills every handler in the file.
    // The bytes must therefore travel in a JSON script tag and be parsed.
    for (const path of ['src/layouts/Admin.astro', 'src/components/admin/EditorScript.astro']) {
      const contents = source(path);
      expect(contents, path).not.toMatch(/const\s+\w+\s*=\s*\{[A-Za-z_$][\w$]*\};/);
      expect(contents, path).toContain('JSON.parse(document.getElementById(');
    }
  });
});
