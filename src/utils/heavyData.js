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
const fingerprints = new WeakMap(); // attachment object -> { content, print }

/** JSON of compose content with every attachment's bytes as a fingerprint, read once per
 *  attachment object. The same after a restart, and for content already holding fingerprints. */
export function contentSignature(content) {
  return JSON.stringify(content, function replace(key, value) {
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
      for (const [name, text] of Object.entries(bytes || {})) held.set(name, text);
      return mapData(value, item => {
        const name = refOf(item);
        if (!name) return undefined;
        if (!held.has(name)) throw new Error('compose bytes missing');
        return held.get(name);
      });
    },
  };
}
