// An account's own picture from a file the user chose: centre-cropped to a square and drawn at
// PICTURE_SIZE px, as a data URL (webp where the webview encodes it, else jpeg; png keeps a
// transparent picture's alpha). Only the picture is kept, never the file's path.
import { isAccountImage } from './accountAvatar.js';

export const PICTURE_SIZE = 160;

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('not an image')); };
    img.src = url;
  });
}

/** The square a centre crop takes from a `width` x `height` picture: `{ sx, sy, side }`. */
export function centreSquare(width, height) {
  const side = Math.min(width, height);
  return { sx: Math.round((width - side) / 2), sy: Math.round((height - side) / 2), side };
}

/**
 * `file` (an image File) as an account picture data URL. Rejects a file that is not an image the
 * webview can draw, or one that comes out too large to keep.
 */
export async function pictureFromFile(file, size = PICTURE_SIZE) {
  if (!file || !/^image\//.test(file.type || '')) throw new Error('not an image');
  const img = await loadImage(file);
  const { sx, sy, side } = centreSquare(img.naturalWidth || img.width, img.naturalHeight || img.height);
  if (!side) throw new Error('not an image');
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
  const candidates = file.type === 'image/png' ? ['image/png', 'image/webp', 'image/jpeg'] : ['image/webp', 'image/jpeg'];
  for (const type of candidates) {
    const url = canvas.toDataURL(type, 0.86);
    // A webview without that encoder hands back png: only keep what was asked for.
    if (url.startsWith(`data:${type};`) && isAccountImage(url)) return url;
  }
  throw new Error('picture too large');
}
