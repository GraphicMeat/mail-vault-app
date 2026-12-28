// ── transfer/phonePictures: pictures small enough for the phone's set-up code ──
//
// The code is a series of QR frames read one by one, so a photo-sized logo would crowd out the rest.
// Pictures (in signatures, account pictures, the export brand) stay as they are while together they
// are small; else each is redrawn to its share of the room. One that cannot be redrawn stays, and
// the daemon leaves pictures out, and says so, when the code cannot hold them.

/** Bytes all pictures of a code may take together: about twenty frames. */
export const PICTURES_BYTES = 12 * 1024;
const WIDTHS = [480, 320, 240, 160, 96, 64];
const DATA_IMAGE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+=*/gi;
const bytesOf = url => Math.floor((url.length - url.indexOf(',') - 1) * 3 / 4);

/** `url` drawn at most `maxBytes` big: `{ url, width }` (`width`: the original's), or null when it cannot be. */
async function redraw(url, maxBytes) {
  const [head, data] = url.split(',');
  const blob = new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: head.slice(5, head.indexOf(';')) });
  const bitmap = await createImageBitmap(blob);
  try {
    let best = null;
    for (const max of WIDTHS) {
      const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const { data: pixels } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const opaque = pixels.every((v, i) => i % 4 !== 3 || v === 255);
      // JPEG has no transparency. Never WebP: a signature goes out in mail, and Outlook does not draw it.
      const made = [canvas.toDataURL('image/png'), ...(opaque ? [canvas.toDataURL('image/jpeg', 0.75)] : [])];
      const smallest = made.reduce((a, b) => (b.length < a.length ? b : a));
      if (!best || smallest.length < best.length) best = smallest;
      if (bytesOf(best) <= maxBytes) break;
    }
    return best && best.length < url.length ? { url: best, width: bitmap.width } : null;
  } finally {
    bitmap.close?.();
  }
}

/**
 * `text => text` with every picture of `texts` (signature html, or a data URL alone) made small
 * enough. An `<img>` without a width keeps the size it was shown at.
 */
export async function pictureFitter(texts, draw = redraw) {
  const urls = [...new Set(texts.flatMap(text => String(text ?? '').match(DATA_IMAGE) || []))];
  if (urls.reduce((sum, url) => sum + bytesOf(url), 0) <= PICTURES_BYTES) return text => text;
  const share = Math.floor(PICTURES_BYTES / urls.length);
  const smaller = new Map();
  for (const url of urls) {
    if (bytesOf(url) <= share) continue;
    try {
      const made = await draw(url, share);
      if (made) smaller.set(url, made);
    } catch {
      // Not a picture this webview can decode.
    }
  }
  const swap = text => text.replace(DATA_IMAGE, url => smaller.get(url)?.url ?? url);
  return text => (typeof text === 'string'
    ? swap(text.replace(/<img\b[^>]*>/gi, tag => {
      const width = smaller.get(tag.match(DATA_IMAGE)?.[0])?.width;
      return width && !/\swidth\s*=|[\s;"']width\s*:/i.test(tag) ? tag.replace(/^<img/i, `<img width="${width}"`) : tag;
    }))
    : text);
}
