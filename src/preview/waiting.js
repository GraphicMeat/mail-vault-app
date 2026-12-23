// The messages a delete or move took off the lists while its Undo toast shows (workspace.js `hold`).
// The engine does not know of it yet and still returns them: every read leaves them out.
export const hidden=new Set();
export const rowId=(accountId,folder,uid)=>JSON.stringify([accountId,folder,Number(uid)]);
export const notWaiting=r=>!hidden.has(rowId(r._accountId,r._mailbox,r.uid));
