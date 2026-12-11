// Signature pictures on the phone (desktop's signature images and ImageScaleDialog): a signature
// is its text plus, optionally, pictures (a logo) under it. The phone keeps both as desktop does,
// `signature.html`, built here from the text and the pictures; `signature.text` stays the text.
// Compose sends the HTML in the signature's place while its block is still in the message
// (engine compose.rs `Fields::html`).
//
// Only pictures the phone can carry count: inline `data:` images (a remote one would be a tracker
// and could vanish). A desktop signature's other HTML is kept as is until the phone changes the
// signature; then it is rebuilt from the text and the pictures.

const IMG = /<img\b[^>]*>/gi;
const attr = (tag, name) => {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[2] ?? m[3] ?? m[4] ?? '') : '';
};
const num = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };

/** The data: pictures of a signature's HTML, in order: `{ src, width, height }` (sizes or null). */
export function picturesOf(html) {
  if (typeof html !== 'string' || !html) return [];
  const out = [];
  for (const tag of html.match(IMG) || []) {
    const src = attr(tag, 'src');
    if (!/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src)) continue;
    const style = attr(tag, 'style');
    const styled = (k) => num((new RegExp(`${k}\\s*:\\s*(\\d+)px`, 'i').exec(style) || [])[1]);
    out.push({ src, width: num(attr(tag, 'width')) ?? styled('width'), height: num(attr(tag, 'height')) ?? styled('height') });
  }
  return out;
}

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The signature's HTML: its text (escaped, lines kept), then each picture at its size. '' without pictures. */
export function signatureHtml(text, pictures) {
  if (!pictures?.length) return '';
  const body = String(text || '').trim();
  const lines = body ? `<div>${body.split('\n').map(escape).join('<br>')}</div>` : '';
  const pics = pictures.map((p) => {
    const size = p.width ? ` width="${p.width}"${p.height ? ` height="${p.height}"` : ''}` : '';
    return `<div><img src="${escape(p.src)}"${size} alt=""></div>`;
  }).join('');
  return lines + pics;
}

/** The HTML compose sends for an account's signature: only one with pictures, and only while on. */
export function signatureHtmlFor(accountSettings) {
  const sig = accountSettings?.signature;
  if (!sig || sig.enabled === false || !picturesOf(sig.html).length) return '';
  return sig.html;
}

/** A picture shown `width` wide keeps its file's proportions. */
export function heightFor(width, natural) {
  return natural?.width > 0 && natural?.height > 0 ? Math.max(1, Math.round(width * natural.height / natural.width)) : null;
}
