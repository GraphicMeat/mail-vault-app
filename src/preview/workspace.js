import {SEARCH_LIMIT,searchPhone} from './mobileSearch';
import { oauthSignIn, cancelOAuth } from '../mobile/oauth';
import {useMailStore as mail} from '../stores/mailStore';
import {useSettingsStore as settings} from '../stores/settingsStore';
import {useSearchStore as search} from '../stores/searchStore';
import {searchedRows} from '../stores/searchRows';
import {emailKey,emailScopeKey,selectionKey,vaultKey,_resolveMailboxPath} from '../stores/slices/unifiedHelpers';
import {deriveArchivedUnion,setArchivedGroup} from '../stores/slices/messageListSlice';
import {hydrateInlineImages} from '../services/attachmentUtils';
import {isImportUid} from '../utils/importUid';
import {patchEverywhere} from '../stores/messageRows';
import {pruneSelectedThread} from '../stores/slices/readerThread';
import {openAfterDelete} from '../services/workflows/messageMutations';
import {useViewStore,scheduleViewCountsRefresh} from '../stores/viewStore';
import {selectableUnder} from '../services/workflows/mailboxTree';
import {openNotified} from '../services/workflows/openNotified';
import {leaveOverlayPage} from '../services/overlayPages';
import {serverUids} from '../stores/slices/serverUids';
import {accountsInScope} from '../services/accountGroups';
import {useMobileStore as phone,MAX_APPLY} from '../mobile/store';
import {daemonCall as rpc,listen,takeNotificationTap} from '../mobile/transport';
import {body,connection,deskAccount,header,notSent,phoneAccount,refusal,sentHeaders} from './transport';
import {openedSubject} from '../utils/insights/messageIdentity';
import {createManualRefreshThrottle} from '../utils/manualRefreshThrottle';
import {bindWorkflowPorts} from '../stores/workflowPorts';
import {useScheduledStore} from '../stores/scheduledStore';
import {useSnoozeStore} from '../stores/snoozeStore';
import {useTagStore} from '../stores/tagStore';
import {useAutoTagStore} from '../stores/autoTagStore';
import {recountNativeInbox} from '../stores/unreadCounts';
import {UNDO_TOAST_MS} from '../stores/slices/undoSlice';
import {mailboxLabel} from '../utils/imapUtf7';
import {errorCodeOf,errorKey} from '../mobile/errors';
import {openCompose} from '../utils/composeOpener';
import {discardDraft,draftData} from './compose';
import {readPremium,refreshPremium} from './billing';
import {hidden,notWaiting,rowId} from './waiting';
import {recipientAddress,splitRecipientList} from '../shared/recipientTokens';
import {t} from '../i18n';

const current=mail.getState;
const set=mail.setState;
const fail=error=>set({error:error.message||String(error),loading:false,loadingMore:false});
const keyOf=row=>selectionKey(row,current());
const allRows=()=>[...current().emails,...current().localEmails,...current().sentEmails,...searchedRows(search.getState())];
// The open message too: one opened by its place (Insights, Notes to Self) is in no list.
const lookup=key=>[...allRows(),current().selectedEmail].find(row=>row&&keyOf(row)===String(key));
// `asked`: when the server was asked for the folders on screen; 0 = not yet (they were just opened).
let navigation=0,selection=0,query=0,pages=[],asked=0;
let readTimer;
const PREVIEW_AFTER_MS=150;
let openThread; // the shared store's own, before connectPhone wraps it
function cancel(){selection++;clearTimeout(readTimer)}
/** A folder no pass has fetched (`synced`), and the pass asked for it has not ended: its mail is on
 *  the way, so an empty list says loading, never "no emails". */
function arriving(p){
  if(p.synced!==false)return false;
  const s=phone.getState().syncState?.[p.account.id];
  return !s||s.state==='syncing'||s.at<asked;
}
// What the engine's archive holds of `pairs` ([accountId, folder]). A list that cannot be read
// keeps the ids last known.
async function loadArchived(pairs){
  await Promise.all(pairs.map(async([accountId,folder])=>{
    const uids=await rpc('mobile.archive.list',{accountId,folder}).then(r=>r.uids,()=>null);
    setArchivedGroup(accountId,folder,uids&&new Set(uids));
  }));
}
// The ids of the folders on screen: the list's, the Sent mail threaded with it, a search's or a view's.
function archivedOnScreen(){
  const pairs=new Map(pages.map(p=>[JSON.stringify([p.account.id,p.folder]),[p.account.id,p.folder]]));
  for(const r of [...current().sentEmails,...searchedRows(search.getState())])pairs.set(JSON.stringify([r._accountId,r._mailbox]),[r._accountId,r._mailbox]);
  return [...pairs.values()];
}
function showArchived(){
  const ids=deriveArchivedUnion(current().archivedEmailIds,archivedOnScreen());
  for(const p of pages)for(const r of p.rows)if(r.draftId)ids.add(vaultKey(r._accountId,r._mailbox,r.uid));
  set({archivedEmailIds:ids,savedEmailIds:ids});
}
// Archive and Unarchive are the desktop's, which place a message by the desktop's view names: here
// All Inboxes, a search or a view is none of those, so what the screen shows is read again after.
function thenShowArchived(action){
  return async(...args)=>{
    try{return await action(...args)}
    finally{
      await loadArchived(archivedOnScreen());
      showArchived();
      current().updateSortedEmails();
    }
  };
}
function publish(all){
  const rows=all.filter(notWaiting);
  // A message only the archive holds, or a draft written here, is no server row: it is listed as
  // the vault's.
  const here=r=>isImportUid(r.uid)||!!r.draftId;
  const emails=rows.filter(r=>!here(r));
  showArchived();
  set({emails,localEmails:rows.filter(here),loadedCount:rows.length,totalEmails:pages.reduce((n,p)=>n+p.total,0)-(all.length-rows.length),olderOnServer:pages.reduce((n,p)=>n+(p.older||0),0),
    hasMoreEmails:pages.some(p=>p.cursor),serverUids:serverUids(new Set(emails.map(e=>e.uid)),{complete:false}),
    _sortedEmailsFingerprint:'',loading:!rows.length&&pages.some(arriving),loadingMore:false});
  current().updateSortedEmails();
}
// The drafts written on this phone, as rows of their account's Drafts folder. The server has none of
// them, so their uid is this page's own, below zero; `draftId` is the engine's.
const isDrafts=({account,folder})=>current().accountMailboxes[account.id]?.find(f=>f.path===folder)?.specialUse?.toLowerCase()==='\\drafts';
// The engine keeps a draft's recipients as the line the user typed; a row lists them one by one.
const parties=line=>splitRecipientList(line).map(entry=>{
  const address=recipientAddress(entry);
  return {address:address||entry,name:address?entry.replace(/<[^<>]*>\s*$/,'').trim().replace(/^"(.*)"$/,'$1'):entry};
}).map(p=>p.name.toLowerCase()===p.address.toLowerCase()?{...p,name:''}:p);
const draftUid=id=>-parseInt(id.slice(4,16),16)-1;
async function draftRows(places){
  const drafts=places.some(isDrafts)?await rpc('mobile.drafts.list').catch(()=>[]):[];
  return p=>!isDrafts(p)?[]:drafts.filter(d=>d.accountId===p.account.id).map(d=>({...header({uid:draftUid(d.id),dateMs:d.updatedMs,
    subject:d.subject,to:parties(d.to),fromAddress:p.account.email,seen:true},p.account,p.folder),_origin:'local_draft',draftId:d.id}));
}
async function openDraft(id){openCompose({initialData:await draftData(id)})}
/** A message the engine could not send, or may have: said in the desktop's outbox bubbles until the
 *  user sends it again, edits it or drops it. */
function showUnsent(){
  const paint=rows=>set({outboxItems:rows.filter(r=>r.state==='failed'||r.state==='uncertain').map(r=>({
    id:r.id,status:r.state==='failed'?'error':'uncertain',error:t(notSent(r)),
    composeState:{initialData:{subject:r.subject,to:r.to,_accountId:r.accountId}},
    async edit(){
      try{
        const {id}=await rpc('mobile.outbox.toDraft',{id:r.id});
        void phone.getState().loadOutbox();
        await openDraft(id);
      }catch(error){fail(error)}
    }}))});
  set({retryOutbox:id=>phone.getState().retryOutbox(id),dismissOutbox:id=>phone.getState().discardOutbox(id)});
  phone.subscribe((next,prev)=>{
    if(next.outbox===prev.outbox)return;
    paint(next.outbox);
    // The Scheduled folder and its badge are the same rows.
    void useScheduledStore.getState().loadRows().catch(()=>{});
  });
  paint(phone.getState().outbox);
}
/** What the phone store has to say in one line (a change the server refused, a daily limit near): the
 *  desktop's toast. An unsent message has its bubble (showUnsent). */
function showNotices(){
  phone.subscribe(({notice},prev)=>{
    if(!notice||notice===prev.notice||notice.key.startsWith('mobile.outbox.toast.'))return;
    const error=t(notice.key,notice.params);
    set({error,errorType:notice.key.startsWith('transferLimit.')?'warning':'error',errorTypeFor:error});
  });
}
/** Asks the engine to check each folder on screen, under the name its account has for it. An open view
 *  finds mail in any folder: every account then, whose folder list tells which of them changed. */
const refreshPages=()=>Promise.all((useViewStore.getState().activeViewId
  ?accountsInScope(current().accounts,settings.getState()).map(account=>({account,folder:'INBOX'})):pages)
  .map(p=>rpc('mobile.sync.refresh',{accountId:p.account.id,folder:p.folder})));
/** How many rows to read next of a folder read again, or 0 once it reaches the last row the list holds
 *  of it by now (a page may come in meanwhile): what it lacks, then for the new mail above a few,
 *  twice as many each time (a whole page would make the list that much longer with every refresh). */
function short(p){
  const held=pages.find(q=>q.account.id===p.account.id&&q.folder===p.folder)?.rows.filter(r=>!r.draftId)||[];
  const last=held.at(-1),end=p.rows.at(-1);
  if(!p.cursor||!last||!end||end.dateMs<last.dateMs||(end.dateMs===last.dateMs&&end.uid<=last.uid))return 0;
  const past=p.rows.length-held.length;
  return past<0?-past:Math.max(10,past);
}
/** Reads the next page of each folder, or the `first`: of `from`, which is the list once it is read.
 *  Until then, and when it cannot be read, the list stays what it was. */
async function loadMore(first=false,from=pages){
  if(!first && (current().loadingMore||current().loading))return;
  const token=navigation,shown=pages;
  set({loadingMore:!first});
  try {
    const archived=loadArchived(from.map(p=>[p.account.id,p.folder]));
    const drafts=first?await draftRows(from):()=>[];
    const read=async(p,mine,limit=100)=>{
      const result=await rpc('mobile.messages.page',{accountId:p.account.id,folder:p.folder,cursor:p.cursor,limit});
      const written=mine?mine.length:p.drafts;
      return {...p,total:result.total+written,drafts:written,synced:result.synced,older:result.older||0,cursor:result.nextCursor,rows:[...p.rows,...(mine||[]),...result.rows.map(row=>header(row,p.account,p.folder))]};
    };
    let next=await Promise.all(from.map(p=>first?read(p,drafts(p)):p.cursor?read(p):p));
    await archived;
    if(token!==navigation)return;
    // Read again, a list keeps every page it had.
    while(first&&next.some(short)){
      next=await Promise.all(next.map(p=>{const left=short(p);return left?read(p,null,left):p}));
      if(token!==navigation)return;
    }
    // The list was read again meanwhile: this page followed the old one.
    if(!first&&shown!==pages)return set({loadingMore:false});
    pages=next;
    // A folder is checked each time it is opened, and one no pass has fetched until one does.
    if(!asked){
      asked=Date.now();
      refreshPages().catch(fail);
    }
    publish(next.flatMap(p=>p.rows).sort((a,b)=>b.dateMs-a.dateMs));
  }catch(error){if(token===navigation)fail(error)}
}
// Tells the engine what is on screen: it listens for new mail there while the app is in front
// (src-mobile-engine/src/live.rs), and none of it notifies once the app leaves.
async function reportScreen(foreground=!document.hidden,resumed=false){
  const ids=[...new Set(pages.map(p=>p.account.id))];
  await rpc('mobile.app.state',{foreground,...(ids.length&&{accountId:ids[0]}),...(ids.length>1&&{shownAccountIds:ids}),
    ...(foreground&&resumed&&{resumed:true})}).catch(()=>{});
}
/** `branch`: `folder` with the folders under it ({root,paths}, the desktop's loadSubtree), each read a
 *  page at a time like the accounts of All Inboxes. */
async function navigate(accountId,folder='INBOX',unified=false,group=null,refresh=false,branch=null){
  const token=++navigation;
  const accounts=current().accounts;
  const scope=unified?accountsInScope(accounts,{...settings.getState(),group}):accounts.filter(a=>a.id===accountId);
  if(!refresh){
    asked=0;
    current().closeEmail();
    current().clearSelection();
    search.getState().clearSearch();
    set({emails:[],sortedEmails:[],localEmails:[],loading:true,activeAccountId:accountId,
      activeMailbox:folder,mailboxScope:branch,unifiedFolder:unified?folder:null,unifiedInbox:unified,unifiedGroup:group,mailboxes:current().accountMailboxes[accountId]||[]});
  }
  const places=branch?branch.paths.map(path=>[scope[0],path])
    :scope.map(account=>[account,unified?_resolveMailboxPath(current().accountMailboxes[account.id],folder):folder]);
  const start=places.map(([account,folder])=>({account,folder,rows:[],cursor:null,total:0,
    // Kept while a refresh reads again: a pass that ends meanwhile still asks for one more read.
    synced:refresh?pages.find(p=>p.account.id===account.id&&p.folder===folder)?.synced:undefined}));
  if(!refresh){
    pages=start;
    void reportScreen();
  }
  if(token===navigation)await loadMore(true,start);
  // INBOX threads with the Sent mail (getChatEmails); after the list, so it never waits on it.
  if(token===navigation){
    const sent=folder==='INBOX'?(await sentHeaders(scope,current().accountMailboxes).catch(()=>[])).filter(notWaiting):[];
    // An open conversation keeps its older messages, as they are now.
    const more=[...sent,...await threadRest(sent)];
    if(token===navigation){
      set({sentEmails:more});
      void showFound(more);
      // Every account's unread badge. A list of one account counts itself (updateSortedEmails);
      // All Inboxes and the other folders do not.
      if(accountId)void recountNativeInbox(accountId);
    }
  }
}
/** What the engine lists of the open conversation beyond the rows read so far. It joins the threads
 *  beside the Sent mail (getChatEmails), never the list. */
async function threadRest(sent=current().sentEmails,here=current().selectedThread?.emails.find(r=>!r._fromSentFolder&&!r.draftId)){
  const page=here&&pages.find(p=>p.account.id===here._accountId&&p.folder===here._mailbox);
  if(!page)return [];
  const {rows=[]}=await rpc('mobile.messages.thread',{accountId:here._accountId,folder:here._mailbox,uid:here.uid}).catch(()=>({}));
  const known=new Set([...page.rows,...sent].map(keyOf));
  return rows.map(r=>({...header(r,page.account,page.folder),_fromSentFolder:false})).filter(r=>!known.has(keyOf(r))&&notWaiting(r));
}
async function completeThread(){
  const token=navigation;
  const more=await threadRest();
  if(token===navigation&&more.length)set({sentEmails:[...current().sentEmails,...more]});
}
/** A list row that stands alone only because its conversation's older mail is not in the list yet
 *  opens as that conversation, as it will once the list reaches it. */
async function openWholeThread(row,token){
  if(settings.getState().threadMode==='flat'||search.getState().searchActive)return;
  const more=await threadRest(undefined,row);
  if(token!==selection||!more.length)return;
  set({sentEmails:[...current().sentEmails,...more]});
  const thread=[...current().getThreads().values()].find(th=>th.emails.some(r=>keyOf(r)===keyOf(row)));
  if(thread?.emails.length>1)openThread(thread);
}
// Rows from outside the list (Sent, a search, a view): their folders' archived ids join it.
async function showFound(rows){
  const listed=new Set(pages.map(p=>JSON.stringify([p.account.id,p.folder])));
  const more=[...new Set(rows.map(r=>JSON.stringify([r._accountId,r._mailbox])))].filter(k=>!listed.has(k));
  if(!more.length)return;
  await loadArchived(more.map(k=>JSON.parse(k)));
  showArchived();
  current().updateSortedEmails();
}
/** The list from the rows already read, for a change that must not wait for the engine. */
function repaint(){
  publish(pages.flatMap(p=>p.rows).sort((a,b)=>b.dateMs-a.dateMs));
  set({sentEmails:current().sentEmails.filter(notWaiting)});
}
function refresh(){
  const {activeAccountId,activeMailbox,unifiedInbox,unifiedGroup,mailboxScope}=current();
  return navigate(activeAccountId,activeMailbox,unifiedInbox,unifiedGroup,true,mailboxScope);
}
/** The folders and their counts as the engine has them now. */
async function readFolders(ids){
  const accountMailboxes={},folderStatus={};
  await Promise.all(ids.map(async id=>{
    const {folders}=await rpc('mobile.folders.list',{accountId:id});
    accountMailboxes[id]=folders;
    folderStatus[id]=Object.fromEntries(folders.map(f=>[f.path,{...f,messages:f.total}]));
  }));
  return {accountMailboxes,folderStatus};
}
/** Reads the folders again: a new account's arrive with its first pass, others can change on the
 *  server or in their counts. */
async function followFolders(ids){
  const read=await readFolders(ids);
  const {accountMailboxes:was,folderStatus,accounts,activeAccountId}=current();
  const changed=ids.filter(id=>accounts.some(a=>a.id===id)&&JSON.stringify(was[id])!==JSON.stringify(read.accountMailboxes[id]));
  if(!changed.length)return;
  const pick=from=>Object.fromEntries(changed.map(id=>[id,from[id]]));
  const accountMailboxes={...was,...pick(read.accountMailboxes)};
  set({accountMailboxes,folderStatus:{...folderStatus,...pick(read.folderStatus)},
    ...(changed.includes(activeAccountId)&&{mailboxes:accountMailboxes[activeAccountId]})});
}
export async function reloadAccounts(preferred){
  const {accounts:raw}=await rpc('mobile.accounts.list');
  // With each account's Sent folder pick (sentFolderOverride), which sentHeaders reads.
  const accounts=await Promise.all(raw.map(deskAccount));
  const {accountMailboxes,folderStatus}=await readFolders(accounts.map(a=>a.id));
  const id=accounts.find(a=>a.id===preferred)?.id||accounts[0]?.id||null;
  set({accounts,accountMailboxes,folderStatus,activeAccountId:id,mailboxes:accountMailboxes[id]||[]});
  return navigate(id,'INBOX',!preferred&&accounts.length>1);
}
// Resolve against the live reader only after the engine accepts the delete.
// The list still has the old order here, including the row we count from.
function afterDelete(rows){
  const live=current();
  const removed=new Set(rows.map(keyOf));
  const gone=row=>removed.has(keyOf(row));
  const thread=pruneSelectedThread(live,gone);
  if(thread?.selectedThread){
    set(thread);
  }else if(thread||removed.has(live.selectedEmailId)){
    const isOpen=row=>keyOf(row)===live.selectedEmailId;
    const next=openAfterDelete(live,isOpen,gone)??openAfterDelete(live,gone,gone);
    live.closeEmail();
    // A draft opens Compose: never on its own.
    if(next&&!next.draftId)void selectEmail(keyOf(next),null,null,null,next);
  }
  if(search.getState().searchActive){
    const listed=search.getState().searchResults.length;
    search.getState().removeSearchResults(rows.map(emailKey));
    // The open view's total goes with its rows, as on the desktop (pruneSearchResults).
    useViewStore.getState().messagesLeft(listed-search.getState().searchResults.length);
  }
}
// A refusal keeps none of the rest from being done: it is thrown once everything was tried.
async function apply(groups,kind,target){
  let refused=null;
  const attempt=run=>run().catch(error=>{refused??=error});
  for(const {accountId,folder,uids,drafts} of groups){
    for(const draftId of drafts)await attempt(()=>discardDraft({draftId}));
    for(let i=0;i<uids.length;i+=MAX_APPLY)await attempt(async()=>{
      const result=await rpc('mobile.actions.apply',{accountId,folder,uids:uids.slice(i,i+MAX_APPLY),kind,...(target?{target}:{})});
      if(result.skipped?.length)throw new Error(t('errors.someUnchanged'));
    });
  }
  if(refused)throw refused;
}
// A delete or move waits here while its Undo toast shows, its rows (waiting.js) already off the list:
// in the other folder a message has another uid, so once sent there is nothing to take back. One at
// a time; the next one, leaving the app or removing an account sends it at once. `handed` ends when the
// engine has every one sent so far, `sending` when the list was read again after: the next delete
// waits for neither.
let waiting=null;
let handed=Promise.resolve();
let sending=Promise.resolve();
function hold(groups,kind,target,count){
  const ids=groups.flatMap(g=>[...g.uids,...g.drafts.map(draftUid)].map(uid=>rowId(g.accountId,g.folder,uid)));
  ids.forEach(id=>hidden.add(id));
  // A shake asks before it undoes (shake.js): not sent from under the question.
  const due=()=>{if(current().undoAsking)mine.timer=setTimeout(due,500);else void sendWaiting()};
  const mine=waiting={groups,kind,target,ids,timer:setTimeout(due,UNDO_TOAST_MS)};
  current().setUndo({labelKey:kind==='move'?'undo.moved':'undo.deleted',
    labelParams:{count,...(kind==='move'&&{folder:mailboxLabel(target.split(/[./]/).pop())})},
    run:async()=>{
      if(waiting!==mine)return;
      waiting=null;
      clearTimeout(mine.timer);
      ids.forEach(id=>hidden.delete(id));
      await refresh();
      await mine.after?.();
    }});
  mine.undoId=current().undo?.id;
}
function sendWaiting(){
  const held=waiting;
  if(held){
    waiting=null;
    clearTimeout(held.timer);
    if(current().undo?.id===held.undoId)current().clearUndo();
    const taken=handed.then(()=>apply(held.groups,held.kind,held.target)).then(()=>null,error=>error);
    handed=taken;
    sending=sending.then(async()=>sent(held,await taken)).catch(fail);
  }
  return sending;
}
async function sent(held,refused){
  // Gone from the rows read before too, or a repaint ahead of the refresh would show them again.
  const gone=new Set(held.ids);
  if(!refused)pages=pages.map(p=>{
    const rows=p.rows.filter(r=>!gone.has(rowId(r._accountId,r._mailbox,r.uid)));
    return {...p,rows,total:p.total-(p.rows.length-rows.length)};
  });
  held.ids.forEach(id=>hidden.delete(id));
  await refresh();
  if(refused)fail(refused);
}
const inTrash=({accountId,folder})=>current().accountMailboxes[accountId]?.find(f=>f.path===folder)?.specialUse?.toLowerCase()==='\\trash';
const FLAGS={seen:['seen','\\Seen',true],unseen:['seen','\\Seen',false],flag:['flagged','\\Flagged',true],unflag:['flagged','\\Flagged',false]};
/** Shows a flag change on every copy of `rows` at once: the list, the open message, a search's hits
 *  and a view's. Only the folders on screen are read again after it. Returns what takes it back. */
const flagged=(rows,kind)=>{const [,flag,on]=FLAGS[kind];return rows.filter(r=>!!r?.flags?.includes(flag)!==on)};
function paintFlag(rows,kind){
  if(!FLAGS[kind])return ()=>{};
  const [field,flag,on]=FLAGS[kind];
  const changed=flagged(rows,kind);
  const paint=value=>patchEverywhere(changed.map(r=>emailScopeKey(r,current())),row=>({...row,[field]:value,
    flags:[...(row.flags||[]).filter(f=>f!==flag),...(value?[flag]:[])]}));
  paint(on);
  // One just read stays under the Unread filter until the filter is set again.
  if(kind==='seen')current().keepVisibleWhileUnreadFiltered(rows.map(keyOf));
  return ()=>paint(!on);
}
// The user's own star or read change, taken back from the Undo toast as on desktop. A message that
// opening it marked read offers none (`act` alone).
const FLAG_UNDO={seen:['undo.markedRead','unseen'],unseen:['undo.markedUnread','seen'],flag:['undo.starred','unflag'],unflag:['undo.unstarred','flag']};
async function setFlag(rows,kind){
  const changed=FLAGS[kind]&&!rows.includes(undefined)?flagged(rows,kind).filter(r=>!r.draftId):[];
  await act(rows,kind);
  if(!changed.length)return;
  const [labelKey,back]=FLAG_UNDO[kind];
  current().setUndo({labelKey,labelParams:{count:changed.length},
    // The rows as they are now: only the flag is taken back.
    run:()=>act(changed.map(r=>lookup(keyOf(r))||r),back,null,{clearSelection:false})});
}
async function act(rows,kind,target,{clearSelection=true}={}){
  const groups=new Map();
  // A draft of this phone's is on no server: it can only be deleted.
  const deleting=kind==='delete'||kind==='purge';
  if(kind==='move'&&rows.some(r=>r?.draftId))throw new Error(t('errors.someUnchanged'));
  for(const row of rows){
    if(!row)throw new Error(t('errors.notInList'));
    if(row.draftId&&!deleting)continue;
    const { _accountId:accountId,_mailbox:folder,uid}=row;
    const id=JSON.stringify([accountId,folder]);
    if(!groups.has(id))groups.set(id,{accountId,folder,uids:[],drafts:[]});
    if(row.draftId)groups.get(id).drafts.push(row.draftId);else groups.get(id).uids.push(uid);
  }
  const places=[...groups.values()];
  const takeBack=paintFlag(rows,kind);
  try{
    if(kind==='delete'||kind==='move')void sendWaiting();
    if(rows.length&&(kind==='move'||kind==='delete'&&!places.some(inTrash)))hold(places,kind,target,rows.length);
    else await apply(places,kind,target);
    if(kind==='delete'||kind==='purge')afterDelete(rows);
    if(kind==='move'&&rows.some(r=>keyOf(r)===current().selectedEmailId))current().closeEmail();
    if(clearSelection)current().clearSelection();
    if(kind==='delete'||kind==='move')repaint();
  }catch(error){takeBack();throw error}finally{await refresh()}
}
// The Notes board deletes each copy of a note by its place, all in one go: one delete, one Undo.
let copies=null;
function deleteCopy(uid,{accountId,mailboxOverride}){
  copies??={rows:[],done:Promise.resolve().then(()=>{const {rows}=copies;copies=null;return act(rows,'delete',null,{clearSelection:false})})};
  copies.rows.push({uid,_accountId:accountId,_mailbox:mailboxOverride});
  return copies.done;
}
/** The row a place names, whatever folder is on screen: a list's, else the engine's. */
async function rowAt({accountId,mailbox,uid}){
  const shown=allRows().find(r=>r.uid===Number(uid)&&r._accountId===accountId&&r._mailbox===mailbox);
  if(shown)return shown;
  const account=current().accounts.find(a=>a.id===accountId);
  const {rows=[]}=account?await rpc('mobile.messages.thread',{accountId,folder:mailbox,uid:Number(uid)}):{};
  const row=rows.find(r=>r.uid===Number(uid));
  if(!row)throw new Error(t('insights.messageUnavailable'));
  return header(row,account,mailbox);
}
/** `location` {accountId,mailbox,uid}: a message in any folder (Insights, Notes to Self), whose opener
 *  shows a failure itself and hears false when another message was opened meanwhile. A bare uid
 *  (goToMessage, a contact's mail) is one of the open account, in `mailbox` or the open folder. */
async function selectEmail(key,source,mailbox,location,clicked){
  const at=location||(Number.isInteger(key)?{accountId:current().activeAccountId,mailbox:mailbox||current().activeMailbox,uid:key}:null);
  let row=clicked||(at?null:lookup(key));
  if(!row&&!at)return;
  if(row?.draftId)return openDraft(row.draftId).catch(fail);
  cancel();
  const token=selection;
  if(!row){
    try{row=await rowAt(at)}catch(error){if(location)throw error;return fail(error)}
    if(token!==selection)return false;
  }
  // The message as it is now, less what stands in for its body: a star or a read mark can change
  // while that is on its way.
  const live=()=>{
    const {_bodyLoading,text,...now}=keyOf(row)===current().selectedEmailId&&current().selectedEmail||row;
    return row.text===undefined?now:{...now,text:row.text};
  };
  set({selectedEmailId:keyOf(row),selectedEmail:row,selectedThread:null,loadingEmail:true,
    lastSelectedAccountId:row._accountId,selectedEmailSource:row.source||'server'});
  if(clicked)void openWholeThread(row,token);
  // What the list knows stands in while the body downloads, as on the desktop (selectEmail.js): the
  // message is on screen with its actions, the preview too when an earlier read left one. A body
  // already on the phone answers sooner than that.
  setTimeout(()=>{
    if(token===selection&&current().loadingEmail)set({selectedEmail:{...live(),text:row.previewText||'',_bodyLoading:true},loadingEmail:false});
  },PREVIEW_AFTER_MS);
  try{
    const message=await body(row._accountId,row._mailbox,row.uid);
    if(token!==selection)return false;
    const open=live();
    set({selectedEmail:{...open,...message},loadingEmail:false});
    const subject=openedSubject(message);
    if(subject&&subject!==row.subject)patchEverywhere([emailScopeKey(row,current())],r=>({...r,subject}));
    // Its embedded pictures (`cid:`) come after the text: one not on the phone yet is a download.
    void hydrateInlineImages(message,row._accountId,row._mailbox).then(full=>{
      if(full!==message&&token===selection)set({selectedEmail:{...current().selectedEmail,attachments:full.attachments}});
    });
    const {markAsReadMode,markAsReadDelay}=settings.getState();
    // The automatic read belongs to the reader, even if a selection started
    // in the list while the timer was running.
    if(!open.seen&&['auto','delay'].includes(markAsReadMode))
      readTimer=setTimeout(()=>act([row],'seen',null,{clearSelection:false}).catch(fail),markAsReadMode==='delay'?1000*markAsReadDelay:0);
  }catch(error){
    if(token!==selection)return false;
    // The reader says why, with Try again (EmailViewer): the engine's message is its error code.
    const known=errorCodeOf(error.message)===error.message;
    const open=live();
    set({loadingEmail:false,selectedEmail:{...open,_bodyGone:error.code==='GONE',_bodyError:known?t(errorKey(error.message)):error.message||String(error)}});
    if(location)throw error;
  }
}
function bindSearch(){
  search.subscribe((next,prev)=>{if(next.searchResults!==prev.searchResults||next.searchThreadRows!==prev.searchThreadRows)void showFound(searchedRows(next))});
  const {clearSearch:clear,performSearch:desktop}=search.getState();
  // The search asking servers now. A new one, or a cancel, ends its folder searches at once.
  let asking=null;
  const stop=()=>{if(asking)rpc('mobile.search.cancel',{searchId:asking}).catch(()=>{});asking=null};
  search.setState({clearSearch(){query++;stop();clear()},async performSearch({recordHistory=true}={}){
    const token=++query;
    stop();
    const {searchFilters:f,searchQuery:text}=search.getState();
    // Nothing to search for: the desktop store ends the search, asking no daemon.
    if(!text.trim()&&!f.sender&&!f.dateFrom&&!f.dateTo&&!f.hasAttachments&&!f.starred)return desktop({recordHistory});
    const state=current();
    const {accounts}=state;
    search.setState({searchActive:true,isSearching:true,searchLive:!recordHistory,searchError:null,searchCloseMatch:null,...(recordHistory&&{searchResults:[]}),searchViewDefinition:null});
    const searchId=asking=crypto.randomUUID();
    try{
      const show=found=>search.getState().showRows(found.flatMap(row=>{
        const account=accounts.find(a=>a.id===row.accountId);
        return account?[header(row,account,row.folder)]:[];
      }).filter(notWaiting));
      const result=await searchPhone({rpc,searchId,query:text,filters:f,mail:state,prefs:settings.getState(),active:()=>token===query,
        // Each folder's hits as they come; the search goes on.
        onRows:found=>{show(found.slice(0,SEARCH_LIMIT));search.setState({isSearching:true})}});
      if(token!==query)return;
      show(result.rows);
      const {rows}=result;
      search.setState({searchViewDefinition:result.definition,searchError:result.error,searchFailedFolders:result.failed,searchIndexCoverage:result.coverage,searchCloseMatch:result.closeMatch});
      if(recordHistory&&(!result.error||rows.length))settings.getState().addSearchToHistory(text);
    }catch(error){if(token===query){search.setState({isSearching:false,searchResults:[],searchError:error.message});fail(error)}}
    finally{if(asking===searchId)asking=null}
  }});
}
/** The refresh icon turns while the engine reports an account syncing, or a tap's refresh runs. */
export function syncSpinner(engine=phone){
  let tap=false;
  const paint=()=>set({manualRefreshSpinning:tap||Object.values(engine.getState().syncState||{}).some(s=>s?.state==='syncing')});
  engine.subscribe((next,prev)=>{if(next.syncState!==prev.syncState)paint()});
  return on=>{tap=on;paint()};
}
// A failed pass's code as the desktop's connectionErrorType and connectionErrorCode (Sidebar's notice).
const FAILURES={AUTH_FAILED:['serverError','auth'],TLS_FAILED:['serverError','tls'],NEEDS_AUTH:['oauthExpired',null],TIMEOUT:['timeout',null]};
// INVALID is any failure the engine cannot name; its own text is the account form's ("check the details").
const failureOf=code=>{
  const [type,errorCode]=navigator.onLine===false?['offline',null]:FAILURES[code]||['serverError',null];
  return {type,code:errorCode,message:t(errorKey(code==='INVALID'?'INTERNAL':code))};
};
/** Keeps the open account's connection fields, which the account row, its notice and Settings read,
 *  in step with the engine's sync reports. Returns a stop. */
export function watchConnection(engine=phone){
  const paint=(opened=false)=>{
    const {accounts=[],syncState={}}=engine.getState();
    // Refused before the app closed: the engine holds the account and may report nothing.
    const codeOf=(account,sync)=>account?.needsAuth?'NEEDS_AUTH':account?.authRefused?'AUTH_FAILED':sync?.state==='error'?sync.code||'INTERNAL':null;
    const id=current().activeAccountId;
    const sync=syncState[id];
    const code=codeOf(accounts.find(a=>a.id===id),sync);
    // The others show it on their rows: All Inboxes has no open account to say it for.
    const was=current().failingAccounts;
    // With the reason (the desktop's are plain marks): `held` heals only by hand, `at` names the report.
    set({failingAccounts:Object.fromEntries(accounts.flatMap(a=>{
      const why=codeOf(a,syncState[a.id]);
      if(why)return [[a.id,{...failureOf(why),held:!!(a.needsAuth||a.authRefused),at:(syncState[a.id]?.state==='syncing'?was[a.id]?.at:syncState[a.id]?.at)||0}]];
      return was[a.id]&&syncState[a.id]?.state==='syncing'?[[a.id,was[a.id]]]:[];
    }))});
    if(code){
      const {type,code:errorCode,message}=failureOf(code);
      set({connectionStatus:'error',connectionErrorType:type,connectionErrorCode:errorCode,connectionError:message});
    // A pass running after a failure keeps the notice until it ends.
    }else if(opened||sync?.state!=='syncing'||current().connectionStatus!=='error')set({connectionStatus:'connected',connectionErrorType:null,connectionErrorCode:null,connectionError:null});
  };
  const stops=[
    engine.subscribe((next,prev)=>{if(next.syncState!==prev.syncState||next.accounts!==prev.accounts)paint()}),
    mail.subscribe((next,prev)=>{if(next.activeAccountId!==prev.activeAccountId)paint(true)}),
  ];
  paint();
  return ()=>stops.forEach(stop=>stop());
}
// Settings > Behavior > Auto-refresh interval (minutes, 0 never): the folders on screen, while the
// app is in front. In the background the system schedules the runs. Quiet: the connection notice
// reports a server that does not answer.
function followRefreshInterval(){
  let timer;
  const follow=minutes=>{
    clearInterval(timer);
    timer=minutes>0?setInterval(()=>{
      if(!document.hidden)refreshPages().then(refresh).catch(error=>console.warn('[refresh]',error?.message||error));
    },minutes*60_000):undefined;
  };
  follow(settings.getState().refreshInterval);
  settings.subscribe((next,prev)=>{if(next.refreshInterval!==prev.refreshInterval)follow(next.refreshInterval)});
}
export async function connectPhone(){
  const selected=()=>Array.from(current().selectedEmailIds,lookup);
  const active=()=>current().activeAccountId;
  openThread=current().selectThread;
  const folderOp=async (op,params)=>{
    const id=active();
    const done=await rpc('mobile.folders.'+op,{accountId:id,...params});
    // `inTrash`: nothing was done; the page asks before it deletes for good (FolderOps).
    if(!done?.inTrash)await reloadAccounts(id);
    return done;
  };
  async function sync(){
    try{await refreshPages();await refresh()}catch(error){fail(error)}
  }
  // Retry on one account. The engine asks a server that refused its password only through a call of
  // its own (src-mobile-engine/src/hold.rs), and the account may not be the one on screen.
  async function retry(accountId){
    if(phone.getState().accounts.find(a=>a.id===accountId)?.authRefused)await phone.getState().retrySignIn(accountId);
    else if(pages.some(p=>p.account.id===accountId))await sync();
    else await rpc('mobile.sync.refresh',{accountId}).catch(fail);
  }
  // The engine queues the pass and answers at once: the icon follows its sync reports.
  // The account as the engine has it after a new sign-in; the one on screen stays.
  const signedIn=async run=>{
    const result=await run;
    if(result.ok){await reloadAccounts(active());await sync()}
    return result;
  };
  const refreshNow=createManualRefreshThrottle(sync,syncSpinner());
  bindWorkflowPorts({deleteEmailFromServer:deleteCopy,reloadListInView:refresh,
    // `hold` made the offer; the board adds what else its Undo puts back.
    setDeleteUndo:(_,{afterRestore})=>{if(waiting)waiting.after=afterRestore}});
  for(const name of ['saveEmailsLocally','removeLocalEmail','removeLocalEmails'])set({[name]:thenShowArchived(current()[name])});
  // A phone has no backup drive to ask about.
  set({backupConfigured:false,refreshBackedUpUids:async()=>{}});
  set({init:async()=>{},activateAccount:(id,path,{_backgroundRefresh}={})=>_backgroundRefresh?retry(id):navigate(id,path||'INBOX'),setActiveAccount:id=>navigate(id),
    loadSubtree:(id,root)=>navigate(id,root,false,null,false,{root,paths:selectableUnder(root,current().accountMailboxes[id])}),
    setUnifiedInbox:(enabled,group)=>navigate(active(),'INBOX',enabled,group),
    switchUnifiedFolder:path=>navigate(active(),path,true,current().unifiedGroup),
    loadUnifiedInbox:refresh,loadEmails:refresh,loadMoreEmails:()=>loadMore(),refreshCurrentView:refreshNow,refreshAllAccounts:({accountId}={})=>accountId?retry(accountId):sync(),
    selectThread:(...args)=>{openThread(...args);void completeThread()},
    selectEmail,_cancelSelection:cancel,markSelectedAsRead:()=>setFlag(selected(),'seen'),markSelectedAsUnread:()=>setFlag(selected(),'unseen'),
    setSelectedFlagged:on=>setFlag(selected(),on?'flag':'unflag'),toggleFlagged:key=>setFlag([lookup(key)],lookup(key)?.flagged?'unflag':'flag'),
    deleteSelectedFromServer:()=>act(selected(),'delete'),deleteMessages:(targets,opts)=>act(targets.map(t=>lookup(t.key)),opts?.everywhere?'purge':'delete'),
    moveEmails:(keys,to)=>act(Array.from(keys,lookup),'move',to),
    markEmailReadStatus:(key,read)=>setFlag([lookup(key)],read?'seen':'unseen'),
    deleteEmailFromServer:(uid,opts={})=>act([lookup(uid)??allRows().find(r=>r.uid===uid&&r._accountId===(opts.accountId||active())&&r._mailbox===(opts.mailboxOverride||current().activeMailbox))],'delete'),
    createFolder:(parent,name)=>folderOp('create',{parent:parent||undefined,name}),
    renameFolder:(path,name)=>folderOp('rename',{path,name}),deleteFolder:(path,{permanent}={})=>folderOp('delete',{path,permanent}),
    moveFolder:(path,parent)=>folderOp('move',{path,parent:parent||undefined}),
    // The phone engine stores credentials and creates the account on finish.
    // Never exchange the code twice or send a second accounts.add.
    cancelNativeSignIn: cancelOAuth,
    async nativeSignIn(provider, email) {
      const result = await oauthSignIn(provider, email);
      if (result.ok) {
        await reloadAccounts(result.account.id);
        await sync();
      }
      return result;
    },
    nativeReconnect:accountId=>signedIn(phone.getState().reauth(accountId)),
    nativeSwitchToImap:accountId=>signedIn(phone.getState().switchToImap(accountId)),
    async addAccount(data){
      const reply=await rpc('mobile.accounts.add',connection(data));
      if(!reply.ok)throw refusal(reply);
      await reloadAccounts(reply.account.id);
      await sync();
      return phoneAccount(reply.account);
    },
    async removeAccount(accountId){
      await sendWaiting();
      const result = await rpc('mobile.accounts.remove',{accountId});
      await reloadAccounts();
      if (!result?.removed) throw new Error(t('settings.accounts.removeFailed'));
    }
  });
  bindSearch();
  watchConnection();
  phone.setState({appState:reportScreen});
  showUnsent();
  showNotices();
  followRefreshInterval();
  // Before the first screen: it is the subscribe screen without Premium (SubscriptionGate).
  await readPremium();
  void refreshPremium();
  window.addEventListener('aria-phone-compose',()=>{if(pages.some(isDrafts))void refresh();void phone.getState().loadOutbox()});
  window.addEventListener('aria-phone-error',e=>fail(new Error(e.detail)));
  await phone.getState().init();
  await reloadAccounts();
  // Accounts from before the lessons came to the phone: dated a day back, so the first is due now.
  // Adding an account starts them itself (App's accountAdded), and a start already set stays.
  if(current().accounts.length){
    // Off with no day to count from is a code's doing, from a computer that never had the lessons:
    // nobody turned them off here.
    if(settings.getState().tipsStartedAt==null)settings.getState().setTipMessages(true);
    settings.getState().noteAccountAdded(Date.now()-24*60*60*1000);
  }
  const views=useViewStore.getState();
  void views.loadViews().then(()=>views.refreshCounts()).catch(fail);
  settings.subscribe((next,prev)=>{
    if(prev.hideViewMail && !next.hideViewMail)
      void rpc('mobile.views.setHidden',{viewIds:null}).then(refresh).catch(fail);
  });
  useViewStore.subscribe((next,prev)=>{
    if(next.activeViewId && next.activeViewId!==prev.activeViewId){
      cancel();
      current().closeEmail();
      current().clearSelection();
      // Checked as it is opened, like a folder.
      refreshPages().catch(fail);
    }
  });
  let timer;
  // New mail can change what a view holds: its badge counts again, and the view
  // on screen runs again when its count moved (viewStore refreshCounts).
  listen('mobile.folder.changed',()=>{clearTimeout(timer);timer=setTimeout(()=>{void refresh();
    void followFolders(current().accounts.map(a=>a.id)).catch(()=>{})},150);scheduleViewCountsRefresh()});
  // A rule tagged mail or went through older mail: the stores the desktop's own events reach.
  listen('mobile.tags.assigned',({tagId,items=[]})=>{
    useTagStore.getState().applyAssigned({tagId,items:items.map(({folder,...i})=>({...i,mailbox:folder}))}).catch(()=>{});
  });
  listen('mobile.autoTags.progress',p=>useAutoTagStore.getState()[p.done?'applyComplete':'applyProgress'](p));
  // A snooze that ended: its message shows again, and the folder on screen is asked for it.
  listen('mobile.snooze.woken',({id})=>{
    useSnoozeStore.getState().applyEvent({id,state:'woken'});
    refreshPages().catch(fail);
  });
  // A pass that finds nothing changes no folder: its end is what tells an empty folder from one
  // still on its way.
  phone.subscribe((next,prev)=>{
    const ended=next.syncState===prev.syncState?[]:Object.keys(next.syncState).filter(id=>next.syncState[id]?.state==='idle'&&prev.syncState[id]?.state!=='idle');
    if(ended.length)void followFolders(ended).catch(()=>{});
    if(next.syncState!==prev.syncState&&!current().emails.length&&
      pages.some(p=>p.synced===false&&next.syncState[p.account.id]!==prev.syncState[p.account.id]))void refresh();
  });
  async function resume({back=true}={}){
    // First, and without the list read after it: the system suspends the app soon after.
    if(document.hidden){
      void sendWaiting();
      await handed;
    }
    await phone.getState().appState(!document.hidden,true);
    if(document.hidden)return;
    void refreshPremium();
    void useSnoozeStore.getState().loadRows().catch(()=>{}); // One may have ended meanwhile.
    await openTap();
    await refresh();
    // Mail read or moved elsewhere meanwhile, in any folder: the live listener asks for INBOX alone.
    if(back)await refreshPages();
  }
  // A notification tapped, taken from the shell once: on every return to the app, and when the
  // shell says so with the app already open.
  async function openTap(){
    const tap=await takeNotificationTap();
    if(!tap)return;
    leaveOverlayPage();
    await openNotified({accountId:tap.accountId,mailbox:tap.folder,uid:tap.uid,viewId:tap.viewId});
  }
  listen('mobile.notification.open',()=>openTap().catch(fail));
  document.addEventListener('visibilitychange',()=>resume().catch(fail));
  await resume({back:false}).catch(fail);
}
