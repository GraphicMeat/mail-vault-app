// Order-sensitive 32-bit digest of a row list's uids, for cache keys that
// length and end uids cannot tell apart. One pass, far cheaper than the
// threading it saves.
export function uidDigest(rows) {
  let h = 0;
  for (const e of rows) h = (Math.imul(h, 31) + (e.uid | 0)) | 0;
  return h;
}
