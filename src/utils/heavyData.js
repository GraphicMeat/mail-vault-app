// Compose state can hold tens of MB of attachment bytes as base64 strings. Strings are immutable
// and shared, so copying or comparing the state never needs to walk those bytes: JSON does, on the
// thread the user types on. No imports: App's own chunk uses this.

/** A string this long travels and is compared by reference. */
export const HEAVY = 64 * 1024;
const heavy = value => typeof value === 'string' && value.length > HEAVY;

/** `JSON.parse(JSON.stringify(value))` for plain data, sharing the strings. */
export function cloneData(value) {
  if (!value || typeof value !== 'object') return value;
  if (typeof value.toJSON === 'function') return value.toJSON();
  if (Array.isArray(value)) return value.map(item => (item === undefined ? null : cloneData(item)));
  const copy = {};
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined && typeof value[key] !== 'function') copy[key] = cloneData(value[key]);
  }
  return copy;
}

/** Whether two plain values hold the same data; a missing field and an undefined one are the same. */
export function sameData(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) return left.length === right.length && left.every((item, index) => sameData(item, right[index]));
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(key => sameData(left[key], right[key]));
}

// Two 32-bit rolling hashes over every character, plus the length.
function fingerprint(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  return `bytes:${text.length}:${(a >>> 0).toString(16)}:${(b >>> 0).toString(16)}`;
}

// ── Pictures inside the message text ──
//
// In the app a big picture's `data:` URI is a short name in the HTML, and its bytes are kept once
// beside it: the text is read, parsed and compared on every key press. The name is made from the
// bytes, so it is the same after a restart, in another window and in the daemon (`picture_ref`,
// src-core/src/drafts.rs). Whatever leaves the app gets the bytes back (`restorePictures`).
const PICTURE = 'mv-picture:';
const NAMED = /"(mv-picture:[0-9a-z-]+)"/g;
const PICTURE_URI = /^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/]+=*$/;
const pictures = new Map(); // name -> data URI
const pictureNames = new Map(); // data URI -> name

// The phone's engine keeps the bytes in a file: name (or a small picture's own URI) -> its entry there.
const pictureFiles = new Map();
export const pictureFile = name => pictureFiles.get(name);
export const keepPictureFile = (name, file) => { pictureFiles.set(name, file); };
export function dropPictureFiles(handles) {
  let dropped = false;
  for (const [name, file] of pictureFiles) if (handles.includes(file.handle)) dropped = pictureFiles.delete(name);
  return dropped;
}

const keepPicture = (name, uri) => { pictures.set(name, uri); pictureNames.set(uri, name); };

/** The name that stands for `uri` in the message text; a small picture, or no picture, as it is. */
export function pictureName(uri) {
  if (!heavy(uri)) return uri;
  const known = pictureNames.get(uri);
  if (known) return known;
  if (!PICTURE_URI.test(uri)) return uri;
  const name = PICTURE + fingerprint(uri).slice('bytes:'.length).replaceAll(':', '-');
  if (pictures.has(name)) return uri; // two pictures, one name: the second stays whole
  keepPicture(name, uri);
  return name;
}

/** `html` with its big pictures by name. */
export function shortenPictures(html) {
  if (!heavy(html)) return html;
  let short = '', done = 0;
  for (let at = html.indexOf('"data:image/'); at >= 0; at = html.indexOf('"data:image/', at + 1)) {
    const end = html.indexOf('"', at + 1);
    if (end < 0) break;
    if (end - at <= HEAVY) continue;
    const uri = html.slice(at + 1, end);
    const name = pictureName(uri);
    if (name === uri) continue;
    short += html.slice(done, at + 1) + name;
    done = at = end;
  }
  return done ? short + html.slice(done) : html;
}

const namesIn = html => [...html.matchAll(NAMED)].map(match => match[1]);
/** `html` with the bytes back in, except for the names in `but`; a name nothing is kept for stays. */
export const restorePictures = (html, but = []) => (typeof html === 'string' && html.includes(PICTURE)
  ? html.replace(NAMED, (whole, name) => (pictures.has(name) && !but.includes(name) ? `"${pictures.get(name)}"` : whole)) : html);
/** Names in `html` whose bytes are not here. */
export const missingPictures = html => namesIn(html || '').filter(name => !pictures.has(name));

const editHtml = (value, edit, key) => {
  if (typeof value === 'string') return key === 'body' || key === 'html' ? edit(value) : value;
  if (!value || typeof value !== 'object' || key === '_replyTo') return value;
  let copy = null;
  for (const field of Object.keys(value)) {
    const next = editHtml(value[field], edit, field);
    if (next !== value[field]) (copy ||= Array.isArray(value) ? [...value] : { ...value })[field] = next;
  }
  return copy || value;
};
/** Compose state with the pictures of every text in it by name; the same object when there are none. */
export const shortenData = value => editHtml(value, shortenPictures);
/** Compose state that leaves compose, whole again. Throws rather than let a picture go missing. */
export function restoreData(value) {
  if (missingPictures(value?.body).length) throw new Error('compose.preparationUnavailable');
  return editHtml(value, html => restorePictures(html));
}

/** The bytes of every picture named in `value`, HTML or compose state: { name: data URI }. */
export function picturesIn(value) {
  const found = {};
  editHtml(value, html => {
    for (const name of namesIn(html)) if (pictures.has(name)) found[name] = pictures.get(name);
    return html;
  }, 'html');
  return found;
}
export function keepPictures(found) {
  for (const [name, uri] of Object.entries(found || {})) if (name.startsWith(PICTURE) && !pictures.has(name)) keepPicture(name, uri);
}
/** No compose window is left: nothing names a picture any more. */
export function forgetPictures() { pictures.clear(); pictureNames.clear(); pictureFiles.clear(); }

const fingerprints = new WeakMap(); // attachment object -> { content, print }

/** JSON of compose content with every attachment's bytes as a fingerprint, read once per
 *  attachment object. The same after a restart, and for content already holding fingerprints. */
export function contentSignature(content) {
  return JSON.stringify(content, function replace(key, value) {
    if (key === 'html' && heavy(value)) return shortenPictures(value);
    if (key !== 'content' || !heavy(value)) return value;
    let known = fingerprints.get(this);
    if (known?.content !== value) fingerprints.set(this, known = { content: value, print: fingerprint(value) });
    return known.print;
  });
}

const REF = '$bytes';
const refOf = value => (value && typeof value === 'object' && typeof value[REF] === 'string' ? value[REF] : null);
function mapData(value, visit) {
  const seen = visit(value);
  if (seen !== undefined) return seen;
  if (Array.isArray(value)) return value.map(item => mapData(item, visit));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapData(item, visit)]));
  return value;
}

/** Sending side of a channel that carries the same bytes again and again: each heavy string goes
 *  once, then by its name. A string counts as held by the other side once `delivered` is called. */
export function createBytesSender() {
  const names = new Map(); // string -> name, both what the other side holds
  let count = 0;
  return {
    pack(value) {
      const bytes = {};
      const fresh = new Map();
      for (const [name, uri] of Object.entries(picturesIn(value))) if (names.get(uri) !== name) { fresh.set(uri, name); bytes[name] = uri; }
      const packed = mapData(cloneData(value), item => {
        if (!heavy(item)) return undefined;
        let name = names.get(item) ?? fresh.get(item);
        if (!name) { name = `b${++count}`; fresh.set(item, name); bytes[name] = item; }
        return { [REF]: name };
      });
      return { value: packed, bytes, delivered: () => { for (const [text, name] of fresh) names.set(text, name); } };
    },
    /** The other side lost something: send every string whole again. */
    reset: () => names.clear(),
  };
}

/** Receiving side: the value with its bytes back. Throws when it was never given some of them. */
export function createBytesReceiver() {
  const held = new Map();
  return {
    unpack(value, bytes) {
      keepPictures(bytes);
      for (const [name, text] of Object.entries(bytes || {})) if (!name.startsWith(PICTURE)) held.set(name, text);
      return mapData(value, item => {
        const name = refOf(item);
        if (!name) return undefined;
        if (!held.has(name)) throw new Error('compose bytes missing');
        return held.get(name);
      });
    },
  };
}
