import { safeJsonForScript } from '@/lib/escape';

/**
 * Upstream Typecho-style client-side comment anti-spam token assembly.
 *
 * Instead of emitting `<input type="hidden" name="_" value="<token>">` directly
 * in static HTML, the server splits the hex token into chunks that a lightweight
 * inline script reassembles and injects into `#comment-form` in the browser.
 * Naive non-JS form scrapers cannot submit without running the script, while
 * cached public pages stay completely stateless and deterministic.
 */

export function buildCommentAntiSpamScript(token: string): string {
  if (!token) return '';
  // Split token into chunks and reverse every odd chunk so the raw token string
  // does not appear verbatim in HTML source.
  const chunkSize = 8;
  const parts: Array<{ s: string; r: number }> = [];
  for (let i = 0; i < token.length; i += chunkSize) {
    const slice = token.slice(i, i + chunkSize);
    const rev = parts.length % 2 === 1 ? 1 : 0;
    parts.push({
      s: rev ? slice.split('').reverse().join('') : slice,
      r: rev,
    });
  }
  const encodedParts = safeJsonForScript(parts);
  return `(function(){var p=${encodedParts};function k(){for(var o='',i=0;i<p.length;i++){o+=p[i].r?p[i].s.split('').reverse().join(''):p[i].s;}return o;}function bind(){var f=document.getElementById('comment-form');if(!f)return;function ensure(){var el=f.querySelector('input[name="_"]');if(!el){el=document.createElement('input');el.type='hidden';el.name='_';f.appendChild(el);}el.value=k();}ensure();f.addEventListener('submit',ensure);}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',bind);}else{bind();}})();`;
}
