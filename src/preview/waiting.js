// The messages a delete or move took off the lists while its Undo toast shows (workspace.js `hold`).
// The engine does not know of it yet and still returns them: every read leaves them out.
export const hidden=new Set();
export const rowId=(accountId,folder,uid)=>JSON.stringify([accountId,folder,Number(uid)]);
/** They as the engine takes them, `{accountId: {folder: [uid]}}`, or null when nothing waits. A draft
 *  has a made-up negative uid here that the engine does not know. */
export function waitingByFolder(){
  const by={};
  for(const id of hidden){
    const [accountId,folder,uid]=JSON.parse(id);
    if(uid>=0)((by[accountId]??={})[folder]??=[]).push(uid);
  }
  return Object.keys(by).length?by:null;
}
export const notWaiting=r=>!hidden.has(rowId(r._accountId,r._mailbox,r.uid));
