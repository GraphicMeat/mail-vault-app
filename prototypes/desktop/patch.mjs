// Apply preview edits to an app file. An anchor that no longer matches throws,
// so a changed source file fails the gallery build instead of going unpatched.
// Each edit is [anchor, replacement] or [anchor, replacement, 'all'].
export function patch(code, id, ...edits) {
  for (const [anchor, replacement, all] of edits) {
    const next = all ? code.replaceAll(anchor, replacement) : code.replace(anchor, replacement);
    if (next === code) throw new Error('Preview edit no longer matches ' + id + ': ' + String(anchor).slice(0, 120));
    code = next;
  }
  return code;
}
