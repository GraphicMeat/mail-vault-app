import * as db from '../db';

/// Read a folder's vault rows (`uids`, bare) into the list on screen, showing
/// them as they come: the read goes in steps (header cache, search index,
/// files). A row already shown stays until the read is through; what the vault
/// no longer has goes then. `here`: whether that folder is still on screen.
export async function readArchivedRows(store, accountId, mailbox, uids, { here, project = rows => rows, draftFrame } = {}) {
  const wanted = new Set(uids);
  const paint = (rows, whole) => {
    if (!here()) return;
    const read = new Set(rows.map(row => row.uid));
    const coming = whole ? [] : (store.getState().localEmails || []).filter(row => wanted.has(row.uid) && !read.has(row.uid));
    store.setState({ localEmails: project(coming.length ? [...rows, ...coming] : rows) });
    store.getState().updateSortedEmails();
  };
  const all = await db.getArchivedEmails(accountId, mailbox, uids, rows => paint(rows, false), draftFrame);
  if (all?.length) paint(all, true);
}
