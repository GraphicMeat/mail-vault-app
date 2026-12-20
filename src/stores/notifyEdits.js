// Which account notification fields the person edited since the last save.
// A rule the engine could not read is filled with defaults, so a diff cannot
// tell an edit from a default; the phone storage sends exactly these fields.
const edits = new Map();

export function markNotifyEdit(accountId, field) {
  if (!edits.has(accountId)) edits.set(accountId, new Set());
  edits.get(accountId).add(field);
}

export function takeNotifyEdits(accountId) {
  const fields = edits.get(accountId);
  edits.delete(accountId);
  return fields;
}
