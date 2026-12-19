// One `<script>` of the reader frame's own (frameScriptSources.js), stamped with the frame's CSP
// nonce. By default the file on the app's origin with its inputs as data- attributes: the only
// form a srcdoc frame runs under the phone's `script-src 'self'`. `inline` (the source builder)
// writes the text into the tag instead, for the file:// popup, which has no origin to load from.
import { FRAME_SCRIPT_DIR } from './frameScriptSources.js';

const escapeAttr = (s) => String(s).replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]);

export function frameScriptTag(file, { nonce = '', data = {}, inline = null } = {}) {
  const n = nonce ? ` nonce="${nonce}"` : '';
  // `</script` in a label or in Dark Reader's text would end the tag early.
  if (inline) return `<script${n}>${inline(JSON.stringify(data)).replace(/<\/script/gi, '<\\/script')}</script>`;
  const attrs = Object.entries(data).map(([k, v]) => ` data-${k}="${escapeAttr(v)}"`).join('');
  return `<script${n}${attrs} src="${import.meta.env.BASE_URL}${FRAME_SCRIPT_DIR}${file}"></script>`;
}
