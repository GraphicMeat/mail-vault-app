import { findSentMailboxPath } from '../utils/sentFolder';
import { bareContentId } from '../utils/cidRefs';
import { partUrl } from '../mobile/inlineImages';
import { daemonCall as rpc, DaemonError, listen, shareFile } from '../mobile/transport';
import { errorKey } from '../mobile/errors';
import { MAX_APPLY } from '../mobile/store';
import { isImportUid } from '../utils/importUid';
import { wallClockAt, zonedTimeToEpoch } from '../utils/scheduledTime';
import { SHELL, invoke as shellInvoke } from './shell';
import { flushSafeStorage } from './storage';
import {hidden,rowId,waitingByFolder} from './waiting';
export { DaemonError };
export const DAEMON_OWNED = new Set();
export const isDaemonAvailable = async () => false;
export const getDaemonStatus = async () => ({running:false});
export const getDaemonHealth = () => ({alive:false});

// The engine keeps the secret and only says whether it has one (`needsAuth`: it does not).
export function phoneAccount(a){
  return {...a,...(a.oauth&&{authType:'oauth2',oauth2Provider:a.provider,oauth2Transport:a.kind==='graph'?'graph':'imap'}),credentialStored:!a.needsAuth,imapSecurity:a.security,name:a.displayName||a.email,imap:{host:a.imapHost,port:a.imapPort,secure:a.security==='ssl'},
    smtp:{host:a.smtpHost,port:a.smtpPort,secure:a.smtpSecurity==='ssl'}};
}
export function connection(a){
  if (a.jmapSessionUrl) return {
    kind: 'jmap', email: a.email, password: a.password,
    displayName: a.name || a.displayName, jmapUrl: a.jmapSessionUrl, jmapUsername: a.jmapUsername,
  };
  return {email:a.email,displayName:a.name||a.displayName,password:a.password,
    imapHost:a.imapHost||a.imap?.host,imapPort:Number(a.imapPort||a.imap?.port||993),
    smtpHost:a.smtpHost||a.smtp?.host,smtpPort:Number(a.smtpPort||a.smtp?.port||587),
    security:a.security||a.imapSecurity||((a.imapSecure??a.imap?.secure)===false?'starttls':'ssl'),
    smtpSecurity:a.smtpSecurity||((a.smtpSecure??a.smtp?.secure)?'ssl':'starttls')};
}
// An account the engine did not take: its message is the code's catalog key, which
// describeConnectionError puts in words.
const settingsReply=reply=>{if(!reply.ok)throw new DaemonError(reply.code,reply.code);return reply};
export const refusal=reply=>new DaemonError(errorKey(reply.code),reply.code);
export function header(row,account,folder){
  const flags=[];
  if(row.seen)flags.push('\\Seen');
  if(row.flagged)flags.push('\\Flagged');
  return {...row,_accountId:account.id,_accountEmail:account.email,_mailbox:folder,
    from:{name:row.fromName||'',address:row.fromAddress||''},date:new Date(row.dateMs).toISOString(),
    has_attachments:!!row.hasAttachments,flags,previewText:row.snippet,
    // The engine's uid for a message only its archive holds: the server's copy is gone.
    ...(isImportUid(row.uid)?{source:'local-only',isArchived:true,serverDeleted:true}:{source:'server'})};
}
export async function body(accountId,folder,uid){
  const result=await rpc('mobile.message.body',{accountId,folder,uid:Number(uid)});
  if(result.gone)throw new DaemonError('Message is no longer available','GONE');
  // The desktop reader types a part by `contentType`; the engine names it `mime`.
  const attachments=result.attachments?.map(a=>({...a,contentType:a.contentType??a.mime}));
  return {...result,...(attachments&&{attachments}),uid:Number(uid),_accountId:accountId,_mailbox:folder};
}

// Inline `cid:` images (attachmentUtils hydrateInlineImages): each asked index's bytes (base64) by
// Content-ID, from the engine's inline images. One not on the phone yet is read through the shell's
// `mvpart:` scheme, which downloads it; null when it cannot be had now.
async function inlineParts({accountId,mailbox,uid,attachmentIndices=[]}){
  const p={accountId,folder:mailbox,uid:Number(uid)};
  const [{attachments=[]},{images={},pending={}}]=await Promise.all([rpc('mobile.message.body',p),rpc('mobile.message.inlineImages',p)]);
  return Promise.all(attachmentIndices.map(async i=>{
    const cid=bareContentId(attachments[i]?.contentId);
    const url=images[cid]??partUrl(pending[cid]);
    if(!url)return null;
    if(url.startsWith('data:'))return url.slice(url.indexOf(',')+1);
    try{
      const r=await fetch(url);
      if(!r.ok)return null;
      const bytes=new Uint8Array(await r.arrayBuffer());
      let bin='';
      for(let k=0;k<bytes.length;k+=0x8000)bin+=String.fromCharCode(...bytes.subarray(k,k+0x8000));
      return btoa(bin);
    }catch{return null}
  }));
}

// Each account's Sent headers (first page) for `sentEmails`: the desktop list threads INBOX
// with them (getChatEmails). An account with no Sent folder adds none.
export async function sentHeaders(accounts,accountMailboxes){
  const pages=await Promise.all(accounts.map(async account=>{
    const folder=findSentMailboxPath(accountMailboxes[account.id],account.sentFolderOverride||null);
    if(!folder)return [];
    const {rows}=await rpc('mobile.messages.page',{accountId:account.id,folder,cursor:null,limit:200});
    return rows.map(row=>({...header(row,account,folder),_fromSentFolder:true}));
  }));
  return pages.flat();
}

// The rest of the conversations of a view's rows: the list threads them. Without them each row stands alone.
async function conversationsOf(rows){
  const messages={};
  for(const r of rows)((messages[r._accountId]??={})[r._mailbox]??=[]).push(r.uid);
  const owners=new Map(rows.map(r=>[r._accountId,{id:r._accountId,email:r._accountEmail}]));
  let reply;
  try{reply=await rpc('mobile.views.conversations',{messages})}catch{/* the rows are what was asked for */}
  return (reply?.rows||[]).filter(r=>!hidden.has(rowId(r.accountId,r.folder,r.uid))).map(r=>header(r,owners.get(r.accountId),r.folder));
}

// The engine rejects desktop-only fields. Project each request before it
// crosses the bridge. In particular never forward a desktop account object.
// The shared view store expects one result set. Follow the engine's per-account
// cursors before publishing, keeping the original location even for equal UIDs.
// Whole engine pages: `cursor` names what comes after them.
async function evaluateView({accounts=[],viewId,def,limit,members,folder,onlyUnread,cursor}){
  // Match the desktop window. Only an explicit Select All needs every ID.
  const windowSize=members?Infinity:(limit??500);
  const addresses=new Map(accounts.map(a=>[a.accountId,a.address]));
  // `folder`: a sidebar row's targets under the view, {accountId: path}.
  const request={...(viewId?{viewId}:{def}),...(folder?{folder}:{}),...(onlyUnread?{onlyUnread}:{}),...(cursor?{cursor}:{})};
  // What waits for its Undo to end, on this page or a later one: the engine leaves it out of the
  // rows and the total. The rest of a delete made while it answers is left out below.
  const held=waitingByFolder();
  if(held)request.waiting=held;
  const rows=[];
  let page,waiting=0;
  do {
    page=await rpc('mobile.views.evaluate',{...request});
    if(!page.available)return page;
    for(const row of page.rows){
      const {accountId,folder}=row;
      if(hidden.has(rowId(accountId,folder,row.uid))){waiting++;continue}
      rows.push(members?{...row,mailbox:folder}:header(row,{id:accountId,email:addresses.get(accountId)},folder));
    }
    if(page.cursor && JSON.stringify(page.cursor)===JSON.stringify(request.cursor))
      throw new Error('View cursor did not advance');
    request.cursor=page.cursor;
  }while(page.cursor && rows.length<windowSize);
  // The editor's preview wants the first few and never the page after them.
  if(!viewId && limit)rows.splice(limit);
  const reply={available:true,total:page.total-waiting,cursor:page.cursor??null,[members?'members':'rows']:rows};
  if(!members&&viewId&&rows.length)reply.threadRows=await conversationsOf(rows);
  return reply;
}

// ── The phone bridge ────────────────────────────────────────────────────────
// The desktop UI calls the desktop daemon's methods (`src-daemon/methods.json`); on the phone each
// one is answered by the engine (`src-mobile-engine/methods.json`) through `PHONE`, or is listed in
// `DESKTOP_ONLY` (no phone counterpart by design) or `MISSING` (the phone has none yet: the call
// rejects with UNSUPPORTED). `bridgeCoverage.test.js` fails when a desktop method is in none of
// them, or a mapping names an engine method that does not exist: a new method decides its phone
// path when it is added.
//
// A `PHONE` entry: `{}` forwards to `mobile.<camelCase name>` without the desktop's account
// objects; `{to, params, reply}` reshapes the call (each optional); a function answers it itself.
// A row is {accountId, mailbox, uid} on desktop and {accountId, folder, uid} in the engine.
const strip=({accounts,account,ownAddresses,...data})=>data;
const unsent=async id=>(await rpc('mobile.outbox.list')).find(r=>r.id===id);
// An outbox row as the daemon's `scheduled.list` rows: the time as a wall clock and its zone, the
// recipients and subject in an envelope. `fireAt` is what that clock says, or the launch pass moves it.
async function scheduledRow(r){
  // Not at the top: the catalog's settings store reads through this module.
  const {t}=await import('../i18n');
  const tz=Intl.DateTimeFormat().resolvedOptions().timeZone;
  const localTime=wallClockAt(r.scheduledMs||r.notBeforeMs||Date.now(),tz);
  return {...r,status:r.state,tz,localTime,fireAt:zonedTimeToEpoch(localTime,tz),envelope:JSON.stringify({to:r.to||'',subject:r.subject||''}),
    lastError:r.lastError&&t(notSent(r))};
}
/** Why an outbox row is still here, as a catalog key. Its code says more only when the server refused the sign-in or
 *  a recipient, or was not reached. */
export const notSent=r=>r.lastError==='RECIPIENT_REFUSED'?'errors.E_RECIPIENT_REFUSED':['AUTH_FAILED','NEEDS_AUTH','HOST_UNREACHABLE','TLS_FAILED','TIMEOUT'].includes(r.lastError)?errorKey(r.lastError):'mobile.outbox.state.failed';
const item=i=>({accountId:i.accountId,folder:i.folder??i.mailbox,uid:i.uid});
const field=k=>r=>r?.[k];
const net=reply=>({to:'mobile.netActivity.list',params:p=>({...p}),reply});
const same={};
const followSeen=async p=>(p.seen===false?{id:p.id}:rpc('mobile.followup.seen',{id:p.id}));
async function createPerson({displayName,emails=[],...rest}){
  const made=await rpc('mobile.people.create',{displayName,emails});
  // The engine takes the name and addresses on create, the rest as an edit.
  if(!Object.keys(rest).length)return made.person;
  return (await rpc('mobile.people.update',{id:made.id,patch:rest})).person;
}
async function readBody(p){
  return {email:await body(p.accountId||p.account?.id,p.mailbox||'INBOX',p.uid)};
}
async function testAccount(p){
  const result=await rpc('mobile.accounts.test',connection(p.account));
  if(!result.ok)throw refusal(result);
  return {success:true};
}
async function mailboxes(p){
  const {folders}=await rpc('mobile.folders.list',{accountId:p.accountId||p.account?.id});
  return {mailboxes:folders};
}
const unsupported=method=>new DaemonError('Unavailable on mobile: '+method,'UNSUPPORTED');
const engineAccounts=async()=>(await rpc('mobile.accounts.list',{})).accounts;
const engineAccount=async id=>(await engineAccounts()).find(a=>a.id===id)||null;
// The desktop record: the engine's account with its Sent folder pick (account settings `sentFolder`).
export async function deskAccount(a){
  const {sentFolder}=await rpc('mobile.accountSettings.get',{accountId:a.id});
  return sentFolder?{...phoneAccount(a),sentFolderOverride:sentFolder}:phoneAccount(a);
}
const saved=account=>({accounts:[account],accepted:[account.id],skipped:{},version:0,credentialVersion:0,hostChanged:false});
// The engine's account edit with the account's own servers: what a new password signs in with.
const serverForm=a=>({imapHost:a.imapHost,imapPort:a.imapPort,security:a.security,smtpHost:a.smtpHost,smtpPort:a.smtpPort,smtpSecurity:a.smtpSecurity});
const accountIdOf=async email=>(await engineAccounts()).find(a=>a.email.toLowerCase()===String(email||'').toLowerCase())?.id;
// The Sent folder patch and a new password have engine paths; the rest of the desktop record lives
// in the engine's accounts table.
async function saveAccount({patch}){
  const fields=patch?.fields||{};
  const keys=Object.keys(fields);
  if(!patch||patch.unset)throw unsupported('accounts.save');
  if(keys.length===1&&keys[0]==='password'){
    const r=await rpc('mobile.accounts.update',{accountId:patch.id,password:fields.password,...serverForm(await engineAccount(patch.id))});
    if(!r.ok)throw new DaemonError(r.code==='AUTH_FAILED'?'errors.conn.problem.serverRejectedEmailAddressPassword':'errors.conn.couldConnectMailServerCheck',r.code);
    return saved(await deskAccount(r.account));
  }
  if(keys.some(k=>k!=='sentFolderOverride'))throw unsupported('accounts.save');
  if('sentFolderOverride' in fields)await rpc('mobile.accountSettings.set',{accountId:patch.id,values:{sentFolder:fields.sentFolderOverride}});
  return saved(await deskAccount(await engineAccount(patch.id)));
}
// changeServer's IMAP form. The engine probes before it saves, as the daemon's workflow does. It
// changes a password IMAP account's servers only: a JMAP session (changeJmapServer) or any other
// field is not the phone's to change here.
const SERVER_FIELDS=['imapHost','imapPort','imapSecurity','smtpHost','smtpPort','password','updatedAt'];
async function updateAccount({id,fields={},unset}){
  if(unset?.length||Object.keys(fields).some(k=>!SERVER_FIELDS.includes(k)))throw unsupported('accounts.update');
  const before=await engineAccount(id);
  const samePort=before?.smtpSecurity&&Number(before.smtpPort)===Number(fields.smtpPort);
  const r=await rpc('mobile.accounts.update',{accountId:id,password:fields.password??'',imapHost:fields.imapHost,imapPort:fields.imapPort,
    security:fields.imapSecurity,smtpHost:fields.smtpHost,smtpPort:fields.smtpPort,smtpSecurity:samePort?before.smtpSecurity:Number(fields.smtpPort)===465?'ssl':'starttls'});
  if(!r.ok){
    // The server that refused: changeServer names it IMAP's or SMTP's by its host and port.
    const smtp=r.code==='SMTP_FAILED';
    return {ok:false,stage:'probe',error:'errors.conn.couldReachMailServerCheck',errorCode:r.code??null,
      host:(smtp?fields.smtpHost:fields.imapHost)??null,port:Number(smtp?fields.smtpPort:fields.imapPort)||null};
  }
  return {ok:true,account:await deskAccount(r.account),connectionCheck:null,hostChanged:before?.imapHost!==r.account.imapHost,version:0,credentialVersion:0};
}
// Aliases are the account settings `aliases` ({address, name}) and `dismissedAliases` (lowercased
// addresses discovery never offers again; core `aliases::list`'s rules).
const aliasKey=a=>String(a||'').trim().toLowerCase();
const banned=/[\s@<>()[\],;:"]/;
function validAddress(address){
  const at=address.indexOf('@');
  const local=address.slice(0,at),domain=address.slice(at+1);
  return at>0&&!banned.test(local)&&!banned.test(domain)&&domain.length>=3&&domain.slice(1,-1).includes('.');
}
const aliasSettings=accountId=>rpc('mobile.accountSettings.get',{accountId});
async function addAlias(p){
  const address=String(p.address||'').trim();
  const {aliases,dismissedAliases=[]}=await aliasSettings(p.accountId);
  const reason=!validAddress(address)?'invalid':aliasKey(address)===aliasKey(p.loginEmail)?'login'
    :aliases.some(a=>aliasKey(a.address)===aliasKey(address))?'duplicate':null;
  if(reason)return {ok:false,reason};
  const name=String(p.name||'').trim();
  const alias={address,name,source:p.source==='detected'||p.source==='provider'?p.source:'manual'};
  // Added by hand, an address is no longer turned down.
  const stored=await rpc('mobile.accountSettings.set',{accountId:p.accountId,values:{aliases:[...aliases,alias],
    dismissedAliases:dismissedAliases.filter(d=>aliasKey(d)!==aliasKey(address))}});
  return {ok:true,alias,aliases:stored.aliases,dismissed:stored.dismissedAliases};
}
// Removed for good: it is turned down too, so a lookup never brings it back.
async function removeAlias(p){
  const {aliases,dismissedAliases=[],sendAs}=await aliasSettings(p.accountId);
  const key=aliasKey(p.address);
  const cleared=!!sendAs&&aliasKey(sendAs)===key;
  const dismissed=key&&!dismissedAliases.some(d=>aliasKey(d)===key)?[...dismissedAliases,key]:dismissedAliases;
  const saved=await rpc('mobile.accountSettings.set',{accountId:p.accountId,
    values:{aliases:aliases.filter(a=>aliasKey(a.address)!==key),dismissedAliases:dismissed,...(cleared?{sendAs:null}:{})}});
  return {aliases:saved.aliases,dismissed:saved.dismissedAliases,defaultFromCleared:cleared};
}
async function folderStatus(p){
  if(p.op==='invalidate')return {invalidated:true};
  const {folders}=await rpc('mobile.folders.list',{accountId:p.accountId});
  return {rows:folders.map(f=>({path:f.path,messages:f.total,unseen:f.unseen,uidNext:null,uidValidity:null}))};
}
// Follow-ups due per account (core unread_counts `due_followups`): each counts as unread mail.
function dueFollowUps(rows=[]){
  const out={};
  for(const r of rows){
    if(r?.state!=='due'||!r.sentMailbox||!Number.isInteger(r.sentUid)||r.seen||!r.accountId)continue;
    out[r.accountId]=(out[r.accountId]||0)+1;
  }
  return out;
}
const bump=(counts,id,delta)=>{counts[id]=Math.max(0,(Number(counts[id])||0)+delta)};
// The daemon's ops (core unread_counts `reduce_unread`): `shift` and `followUps` move the baseline
// by the change they carry; every recount is each account's Inbox unread from the engine (which
// applies what the desktop's projection does) plus its due follow-ups. Laid out as the daemon's
// presentation rows.
async function unreadCounts({op,baseline={},presentation={},projection,entries=[],sign=0,mode,before=[],after=[]}){
  const accounts=presentation.accounts||[];
  const counts={...baseline};
  if(op==='shift'){
    for(const e of entries){
      if(!e?.accountId||e.mailbox!=='INBOX')continue;
      if(mode==='unreadOnly'&&e.row?.flags?.includes('\\Seen'))continue;
      bump(counts,e.accountId,Number(sign)||0);
    }
  }else if(op==='followUps'){
    const known=new Set(before.map(r=>r?.id));
    const old=dueFollowUps([...before,...after.filter(r=>r?.id&&!known.has(r.id)&&r.announced)]),now=dueFollowUps(after);
    for(const id of new Set([...Object.keys(old),...Object.keys(now)]))bump(counts,id,(now[id]||0)-(old[id]||0));
  }else{
    const due=dueFollowUps(projection?.followUps);
    await Promise.all(accounts.map(async a=>{
      const {folders}=await rpc('mobile.folders.list',{accountId:a.id});
      counts[a.id]=(folders.find(f=>f.path.toUpperCase()==='INBOX')?.unseen||0)+(due[a.id]||0);
    }));
  }
  const order=presentation.accountOrder||[];
  const at=a=>(order.indexOf(a.id)+1||Infinity);
  const rows=[...accounts].sort((x,y)=>at(x)-at(y)).filter(a=>!presentation.hiddenAccounts?.[a.id])
    .map(a=>({id:a.id,label:presentation.displayNames?.[a.id]||a.name||a.email||'',unread:counts[a.id]||0}));
  return {counts,rows,total:rows.reduce((n,r)=>n+r.unread,0),wrote:true};
}
async function deletedList(){
  const rows=[];
  let after=null;
  do {
    const page=await rpc('mobile.deleted.list',after?{after}:{});
    rows.push(...page.rows);
    after=page.next;
  }while(after);
  return rows.map(d=>{
    if(!d.row||typeof d.row!=='object')return d;
    const row={...d.row};
    delete row.uidNextAtDelete;
    return {...d,row};
  });
}
// The engine moves to its Snoozed folder itself (or snoozes in place where the server has none), so the desktop takes its no-folder branch and
// snooze.create carries the message where it is; the answer is the engine's row (its id undoes it).
async function snoozeCreate(p){
  if(p.uid==null)throw new DaemonError('snooze needs the message uid','INVALID');
  const {rows=[]}=await rpc('mobile.snooze.create',{accountId:p.accountId,folder:p.mailbox,uids:[p.uid],wakeAt:p.wakeAt});
  if(!rows.length)throw new DaemonError('The message was not snoozed','INVALID');
  return rows[0];
}
// `confirmed`: the desktop UI's record of the user's review of this endpoint (its preview's
// confirm, `aiSettings.endpointConsented`), which the engine needs before mail goes there.
async function aiGenerate({provider,prompt,system,maxTokens,accountIds,noMailContent}){
  // The engine only has the endpoint: a request reviewed as "this device" must not go there.
  if(provider&&provider.type!=='endpoint')throw new DaemonError('E_NO_ON_DEVICE_MODEL','E_NO_ON_DEVICE_MODEL');
  // A just-edited endpoint URL reaches the engine first: the review is of that one.
  await flushSafeStorage().catch(()=>{});
  const {useSettingsStore}=await import('../stores/settingsStore');
  const confirmed=!!useSettingsStore.getState().aiSettings?.endpointConsented;
  const r=await rpc('mobile.ai.generate',{prompt,system,maxTokens,accountIds,noMailContent,...(confirmed?{confirmed}:{})});
  if(!r.ok)throw new DaemonError(r.code,r.code);
  return {text:r.text};
}
// Auto tags: a refusal comes as an answer, `{ok:false, code}` (aiErrorText in aiClient.js words it).
function unlessRefused(r){
  if(r?.ok===false)throw new DaemonError(r.code,r.code);
  return r;
}
// The engine builds the Insights model on each query, so a build is ready at once.
const insightsCoverage=()=>({status:'ready',updatedAt:Date.now(),folders:[],errors:[]});
async function insightsBuild({buildId}){
  const {emit}=await import('@tauri-apps/api/event');
  await emit('insights-build-progress',{buildId,finished:true,ok:true,loaded:0,coverage:insightsCoverage()});
  return {ok:true,buildId};
}
// Downloadable fonts: the engine downloads them, and its frames reach the page as the daemon's.
let fontFrames=false;
async function fontDownload(params){
  if(!fontFrames){
    fontFrames=true;
    const {emit}=await import('@tauri-apps/api/event');
    listen('mobile.fonts.download',frame=>{void emit('font-download',frame)});
  }
  return rpc('mobile.fonts.download',params);
}
async function unsubscribeList(key,accountId){
  const rows=(await rpc('mobile.unsubscribe.list',{}))[key];
  return accountId?rows.filter(r=>r.accountId===accountId):rows;
}
// Contacts > Export, through `attachment_export_start` (preview/shell.js): the engine writes the
// vCard file, the share sheet takes it, and the job ends in the frame runAttachmentExport waits for.
async function exportVcf({jobId,ids}){
  const file=await rpc('mobile.people.exportVcf',ids?{ids}:{});
  await shareFile({path:file.path,name:file.name,mime:file.mime});
  const {emit}=await import('@tauri-apps/api/event');
  await emit('attachment-export-progress',{jobId,finished:true,result:{file:file.name,count:file.count}});
  return {jobId};
}
// A flag change from the desktop's flag workflow (the reader's, a thread's and a bubble's buttons,
// and their Undo) is an engine action, which the engine journals and sends for every account kind.
// `skipped` stays empty: on desktop it means "nothing owed", and a uid the engine has no row for is
// left out of `done` instead, so the workflow says it did not change.
const FLAG_KINDS={'\\Seen':{add:'seen',remove:'unseen'},'\\Flagged':{add:'flag',remove:'unflag'}};
async function setFlags({account,mailbox,uid,uids=[uid],flags=[],action='add'}){
  const kinds=flags.map(f=>FLAG_KINDS[f]?.[action]);
  if(!kinds.length||kinds.includes(undefined))throw unsupported(`flag ${flags} ${action}`);
  const missing=new Set();
  for(const kind of kinds)for(let i=0;i<uids.length;i+=MAX_APPLY){
    const r=await rpc('mobile.actions.apply',{accountId:account.id,folder:mailbox,uids:uids.slice(i,i+MAX_APPLY),kind});
    for(const u of r.skipped||[])missing.add(u);
  }
  const done=uids.filter(u=>!missing.has(u));
  if(!done.length)throw new DaemonError('errors.flagNotConfirmed','GONE');
  return {success:true,done,skipped:[]};
}
// Archive: the engine keeps the message's whole .eml in the app's own storage (`mobile.archive.*`),
// the phone's vault. In steps, so the progress moves and Cancel stops between two.
const ARCHIVE_STEP=10;
let archiveRun=0;
async function archiveEmails({accountId,mailbox,uids}){
  const run=++archiveRun;
  const {emit}=await import('@tauri-apps/api/event');
  let completed=0;
  const gone=[],queued=[];
  for(let i=0;i<uids.length&&run===archiveRun;i+=ARCHIVE_STEP){
    const {archived,failed,queued:later=[]}=await rpc('mobile.archive.add',{accountId,folder:mailbox,uids:uids.slice(i,i+ARCHIVE_STEP)});
    completed+=archived.length;
    // `failed` is what the server no longer has; what it did not answer for, the engine queues.
    gone.push(...failed.map(f=>f.uid));
    queued.push(...later);
    await emit('archive-progress',{operation:'archive',accountId,mailbox,completed,errors:0,lastUid:archived.at(-1)??null}).catch(()=>{});
  }
  return {completed,errors:0,gone,queued};
}
const unarchive={to:'mobile.archive.remove',params:p=>({accountId:p.accountId,folder:p.mailbox,uids:(p.uids??[p.uid]).map(Number)})};
// The phone's rows and their custody come with its lists (workspace.js): unknown here, so the
// desktop's readers keep what the store holds.
const heldByList=async()=>null;
export const PHONE={
  'archive_emails':archiveEmails,
  'cancel_archive':async()=>{archiveRun++;return {success:true}},
  'maildir_delete':unarchive,
  'maildir_delete_many':unarchive,
  'vault_uid_sets':{to:'mobile.archive.list',params:p=>({accountId:p.accountId,folder:p.mailbox}),reply:r=>({saved:r.uids,archived:r.uids})},
  'vault_light_rows':heldByList,
  'local_index_read':heldByList,
  'maildir_repair_generation':heldByList,
  'imap_set_flags':setFlags,
  'imap_set_flags_batch':setFlags,
  // Settings by QR code (services/workflows/copySettings.js). A refusal is core's E_ text.
  'transfer.settings_qr':{to:'mobile.transfer.settingsQr',reply:settingsReply},
  'transfer.settings_open':{to:'mobile.transfer.settingsOpen',reply:r=>settingsReply(r).bundle},
  'transfer.apply_config':{to:'mobile.transfer.applyConfig'},
  'views.list':{params:()=>({}),reply:field('views')},
  'views.save':{params:p=>({view:p.view}),reply:field('view')},
  'views.counts':async p=>{
    const {counts={},unread={}}=await rpc('mobile.views.counts',{});
    if(!p.unread)return counts;
    return Object.fromEntries(Object.entries(counts).map(([id,total])=>[id,{total,unread:unread[id]??0}]));
  },
  'views.hidden_members':async p=>{
    const viewIds=p.viewIds??(await daemonCall('views.list')).map(view=>view.id);
    const {viewIdsByAccount,viewIdsByMailbox}=p;
    return rpc('mobile.views.setHidden',{viewIds,...(viewIdsByAccount&&{viewIdsByAccount}),...(viewIdsByMailbox&&{viewIdsByMailbox})});
  },
  'views.evaluate':evaluateView,
  'views.holding':{params:p=>({accountId:p.accountId,folder:p.mailbox,uid:p.uid})},
  // The phone holds no attachment text: `withAttachments` asks nothing more.
  'views.keywords':{params:p=>({accountId:p.accountId,folder:p.mailbox,uid:p.uid})},
  // Read source and Export .eml: the archived file, or the server's copy of a message not archived.
  'maildir_read_raw_source':{to:'mobile.message.raw',params:item,reply:field('b64')},
  'views.keyword_detail':same,
  'views.delete':same,
  'views.reorder':same,
  // `accounts` here is the view's account ids, which the engine filters by.
  'views.suggest_senders':{params:p=>({...p}),reply:field('senders')},
  'views.suggest_terms':{params:p=>({...p}),reply:field('terms')},
  'message.verify_sender':{params:p=>({...p})},
  // A card in the daemon's words: a copy names its `mailbox`, the date is Unix seconds.
  'notes.list':{params:()=>({}),reply:r=>({cards:(r?.cards||[]).map(({row,dateMs,copies=[],...card})=>
    ({...card,date:Math.floor(dateMs/1000),copies:copies.map(({folder,...copy})=>({...copy,mailbox:folder}))}))})},
  'notes.set_done':{params:p=>({items:p.copies.map(item),done:p.done})},
  'people.list':async p=>{
    const {people,total}=await rpc('mobile.people.list',{query:p.query||undefined,vipOnly:!!p.vipOnly,sort:p.sort,limit:p.limit,offset:p.offset||0});
    return {items:people,total,indexReady:true};
  },
  'people.get':{reply:field('person')},
  'people.create':createPerson,
  'people.update':{reply:field('person')},
  'people.delete':same,
  // The rest of the people family: the engine's handlers take the daemon's params and answer its shapes.
  'people.contacts.names':same,
  'people.contacts.search':same,
  'people.import_vcf':same,
  'people.journal':same,
  'people.merge':same,
  'people.merge_preview':same,
  'people.messages':same,
  'people.owners':same,
  'people.proposals':same,
  'people.review.accept':same,
  'people.review.dismiss':same,
  'people.review.list':same,
  'people.senders':same,
  'people.split':same,
  'people.stats':same,
  'people.undo':same,
  'scheduled.list':async()=>{
    const rows=await rpc('mobile.outbox.list');
    // Not one on its way at once: it leaves in a moment. One an attempt has failed is still here.
    return Promise.all(rows.filter(r=>r.scheduledMs||r.lastError||r.state==='failed'||r.state==='uncertain').map(scheduledRow));
  },
  'scheduled.cancel':{to:'mobile.outbox.discard',params:p=>({id:p.id})},
  'tags.list':{reply:field('tags')},
  'tags.delete':same,
  'tags.assign':{params:p=>({tagId:p.tagId,items:p.items.map(item)})},
  'tags.unassign':{params:p=>({tagId:p.tagId,items:p.items.map(item)})},
  'tags.for_messages':{params:p=>({items:p.items.map(item)})},
  'fields.list':{reply:field('fields')},
  'fields.save':{reply:field('field')},
  'fields.set':{params:p=>({...strip(p),item:item(p.item)})},
  'fields.values':{params:p=>({...strip(p),items:p.items.map(item)})},
  'fields.delete':same,
  'fields.copy':{reply:field('fields')},
  'fields.reorder':same,
  'fields.option_usage':{reply:field('usage')},
  'auto_tags.list':{reply:field('rules')},
  'auto_tags.create':{reply:field('rule')},
  'auto_tags.update':{reply:field('rule')},
  'auto_tags.delete':same,
  'auto_tags.preview':{params:({provider,...p})=>strip(p),reply:unlessRefused},
  // Queued: the engine's worker reports it in `mobile.autoTags.progress`.
  'auto_tags.backfill':{params:({provider,...p})=>strip(p),reply:r=>({...unlessRefused(r),done:false})},
  'auto_tags.undo_backfill':same,
  'follow_up.list':{to:'mobile.followup.list',params:()=>({}),reply:field('items')},
  'follow_up.dismiss':{to:'mobile.followup.dismiss',params:p=>({id:p.id})},
  'follow_up.mark_seen':followSeen,
  // The engine marks every reminder it lists as announced.
  'follow_up.mark_announced':async()=>null,
  // `account` is a filter here, not a desktop account object.
  'net.activity':net(r=>({events:r.events})),
  'net.geo':net(r=>({countries:r.countries})),
  'net.summary':net(r=>r.summary),
  'net.retention':net(r=>({retention:r.retention})),
  'net.set_retention':{to:'mobile.netActivity.setRetention',params:p=>({retention:p.retention})},
  'lifecycle.sync':same,
  'lifecycle.dismiss':same,
  'lifecycle.mark_seen':same,
  'lifecycle.deliver_tip':same,
  'lifecycle.reset_tips':same,
  'drafts.discard':async p=>(await import('./compose')).discardDraft(p),
  'imap_get_email':readBody,
  'imap_get_email_light':readBody,
  'maildir_read_attachments':inlineParts,
  'imap_test_connection':testAccount,
  'smtp_test_connection':testAccount,
  'imap_get_mailboxes':mailboxes,
  // Among the mail on the phone, not on the server.
  'imap_find_message_id':{to:'mobile.messages.find',params:p=>({accountId:p.account.id,messageId:p.messageId}),
    reply:r=>({found:r.found.map(({folder,uid})=>({mailbox:folder,uid}))})},
  // The desktop's saved copy of a folder list: the engine is the phone's.
  'load_mailbox_cache':mailboxes,
  'save_mailbox_cache':async()=>null,
  'mailboxes.load':mailboxes,
  'accounts.list':async()=>({accounts:await Promise.all((await engineAccounts()).map(deskAccount)),version:0}),
  'accounts.get':async p=>{
    const account=await engineAccount(p.id);
    return {account:account&&await deskAccount(account),version:0};
  },
  'accounts.save':saveAccount,
  'accounts.update':updateAccount,
  // The daemon's lookup, then CREATE "Sent", under INBOX where the server takes no folder beside it.
  'imap_ensure_sent_mailbox':async({account})=>{
    const {folders}=await rpc('mobile.folders.list',{accountId:account.id});
    const found=(await import('../utils/sentFolder')).findSentMailboxPath(folders);
    if(found)return found;
    const make=parent=>rpc('mobile.folders.create',{accountId:account.id,name:'Sent',...(parent&&{parent})});
    return (await make().catch(()=>make('INBOX'))).path;
  },
  'aliases.list':async p=>{
    const {aliases,dismissedAliases=[]}=await aliasSettings(p.accountId);
    return {aliases,dismissed:dismissedAliases};
  },
  'aliases.add':addAlias,
  'aliases.remove':removeAlias,
  // The phone's drafts are not desktop-managed records: preview/compose saves and discards them.
  'drafts.list':async()=>({drafts:[],managed:[],missingBody:false}),
  // The engine answers the new time alone; the row in the folder is replaced by this reply.
  'scheduled.update':async p=>{
    const moved=await rpc('mobile.outbox.reschedule',{id:p.id,sendAtMs:p.fireAt});
    return scheduledRow(await unsent(p.id)||{...moved,scheduledMs:p.fireAt});
  },
  'scheduled.send_now':async p=>{
    const before=await unsent(p.id);
    if(!before)throw new DaemonError('No scheduled send '+p.id,'INVALID');
    await rpc('mobile.outbox.retry',{id:p.id});
    // Retried, it leaves the schedule (scheduledMs null): read it from the whole outbox. Gone
    // already (sent before the re-read), it answers as it was, sending.
    const row=await unsent(p.id);
    return scheduledRow(row||{...before,state:'sending'});
  },
  'folders.status':folderStatus,
  'counts.unread':unreadCounts,
  'deleted.list':deletedList,
  // The phone recovers to the server only, never into its archive (DeletedEmailsSettings
  // offers no "Recover locally" there).
  'deleted.recover':async p=>{
    if(p.target==='local')throw unsupported('deleted.recover local');
    const r=await rpc('mobile.deleted.recover',{ids:p.ids});
    return {recovered:r.queued.map(({id})=>({id})),failed:r.failed};
  },
  'deleted.discard':{params:p=>({ids:p.ids}),reply:r=>({discarded:r.removed})},
  'snooze.ensure_folder':async()=>null,
  'snooze.create':snoozeCreate,
  'people.contacts.top':{to:'mobile.contacts.top',params:p=>({accountId:p.accountId??null,limit:p.limit})},
  'tags.ensure':{to:'mobile.tags.create',params:p=>({name:p.name,color:p.color}),reply:field('tag')},
  'tags.rename':{to:'mobile.tags.update',params:p=>({id:p.id,name:p.name}),reply:()=>null},
  'tags.set_color':{to:'mobile.tags.update',params:p=>({id:p.id,color:p.color}),reply:()=>null},
  'insights.build':insightsBuild,
  'insights.status':async()=>({ok:true,state:'ready',loaded:0,coverage:insightsCoverage()}),
  'insights.aggregate':{to:'mobile.insights.query',params:p=>({query:p.query}),reply:result=>({ok:true,result})},
  'insights.messages':{params:p=>({query:p.query,selection:p.selection}),reply:messages=>({ok:true,messages})},
  'insights.release':async()=>({ok:true}),
  // Desktop answers the endpoint from the URL it is asked about; the phone has no local model.
  'ai.providers':async p=>{
    const available=!!p.endpointUrl?.trim();
    if(p.probe&&available)return [await rpc('mobile.ai.probe',{url:p.endpointUrl})];
    return [{provider:'endpoint',available,reason:available?'':'not configured'}];
  },
  'ai.set_endpoint_key':{to:'mobile.ai.setKey',params:p=>({key:p.key}),reply:()=>({stored:true})},
  // Data Usage's limits as the engine applies them. The phone has no download mode (`fetch`).
  'policy.accounts':{to:'mobile.dataUsage.get',params:()=>({}),reply:r=>({accounts:Object.fromEntries(r.accounts.map(a=>[a.accountId,{fetch:null,transfer:a.limits}]))})},
  'net.probe':async()=>({online:navigator.onLine}),
  // The engine finds the sender's newest list message itself.
  'unsubscribe':{to:'mobile.unsubscribe.run',params:p=>({accountId:p.accountId,address:p.sender})},
  'unsubscribe.senders':async p=>(await unsubscribeList('senders',p.accountId))
    .map(({folder,lastMs,...s})=>({...s,mailbox:folder,lastAt:lastMs==null?null:new Date(lastMs).toISOString()})),
  'unsubscribe.history':async p=>unsubscribeList('history',p.accountId),
  'logs.set_verbosity':{to:'mobile.prefs.set',params:p=>({logVerbosity:p.verbosity}),reply:()=>({ok:true})},
  'body.info':{to:'mobile.tracking.stats',params:()=>({}),reply:r=>({trackerPatterns:r.patterns})},
  'bimi_logo':async p=>{
    const accountId=await accountIdOf(p.accountEmail);
    if(!accountId)return {logo:null};
    return rpc('mobile.bimi.logo',{accountId,domain:p.domain,authenticationResults:p.authenticationResults??''});
  },
  'gravatar':async p=>{
    const accountId=await accountIdOf(p.email);
    return accountId?rpc('mobile.gravatar.get',{accountId}):{image:null};
  },
  'pgp.list_keys':{to:'mobile.pgp.listKeys',params:()=>({})},
  'pgp.import_key':{to:'mobile.pgp.importKey'},
  'pgp.remove_key':{to:'mobile.pgp.removeKey'},
  'smime.list':{params:()=>({})},
  'smime.check':same,
  'smime.import_identity':{to:'mobile.smime.importIdentity'},
  'smime.remove_identity':{to:'mobile.smime.removeIdentity'},
  'smime.import_contact':{to:'mobile.smime.importContact'},
  'smime.remove_contact':{to:'mobile.smime.removeContact'},
  'smime.trust_issuer':{to:'mobile.smime.trustIssuer'},
  'smime.distrust_issuer':{to:'mobile.smime.distrustIssuer'},
  'smime.set_prefs':{to:'mobile.smime.setPrefs'},
  'smime.withdrawn':same,
  // Thin engine handlers answering the daemon's shapes.
  'fonts.list':same,
  'fonts.read':same,
  'fonts.remove':same,
  'fonts.download':fontDownload,
  'body.scan':same,
  'body.classify_links':same,
  'body.verdicts':same,
  // The engine fills each row's snippet itself when it reads the body (src-mobile-engine body.rs).
  'body.previews':async()=>({previews:[]}),
  'dkim_key':same,
  // The picture's text (Apple Vision in the engine), and a message export's remote images (the
  // engine's guarded fetch, kept with the body cache): the daemon's own params and replies.
  'ocr_recognize_lines':same,
  'fetch_remote_asset':same,
  'dns_mail_health':same,
  'resolve_email_settings':same,
  'views.folders':same,
  'views.senders':same,
  'views.picker_members':same,
  // `accounts`: the account ids the typeahead is narrowed to.
  'search.suggest':{params:p=>({...p})},
  'scheduled.suggest_tz':same,
  'snooze.list':same,
  'snooze.cancel':same,
  'aliases.discover':same,
  'aliases.dismiss':{params:p=>({accountId:p.accountId,address:p.address})},
  // The phone runs no lookup of its own at launch: only one the user asks for.
  'aliases.refresh':async p=>(p.auto?{scheduled:false}:rpc('mobile.aliases.refresh',{accountId:p.accountId,loginEmail:p.loginEmail})),
  'ai.generate':aiGenerate,
  // The engine keeps every secret: the desktop's keychain read finds none and asks nothing.
  'credentials.get':async()=>({status:'empty',credentials:{}}),
  'people.export_vcf':exportVcf,
};

// Desktop methods the phone has no counterpart for by design, by name prefix: the desktop's own
// storage and window machinery, which the engine replaces with its own.
export const DESKTOP_ONLY=[
  /^abd\./,/^backup/,/^bulk/,/_bulk_delete$/,/^portable\./,/^render\./,/^snapshot\./,/^daemon\./,/^maildir_/,
  /^vault_/,/migrat(ion|ed)/,/^storage_format_/,/^storage_reclaim_space$/,/^custody/,/^(load|save|delete)_(email|mailbox)_cache/,
  /^load_email_cache/,/^clear_email_cache$/,/^list_cached_uids$/,/^local_index_/,/^graph_/,/^imap_/,/^smtp_/,/^oauth2_/,
  /^op_journal_/,/_pending_operation$/,/^folder_move\./,/^(export|import)_backup$/,/^mbox_/,/^import_mbox$/,
  /^export_mbox_all$/,/^mail_import_/,/^search_index_/,/^fonts\.installed$/,/^keychain\./,/^policy\.vault_mailboxes$/,/^pipeline\./,
  /^start_restore$/,/^cancel_restore$/,/^verify_archived_emails$/,
  /^header_cache_month_histogram$/,/^get_folder_mappings$/,/^(list|count|delete)_local_folder/,/^ping$/,
  // `mobile.actions.apply` takes a purged message's other copies itself.
  /^views\.copies$/,
  // preview/workspace.js replaces performSearch; the desktop UI switches transport through the
  // shell command `accounts_switch_transport`, never this daemon method.
  /^mail_search_(start|cancel)$/,/^accounts\.switch_transport$/,
  // Shown on the phone as "available on desktop" (SettingsPage desktop-notice pages, Storage,
  // download mode), or off there (the billing code watch,
  // the update dialog's release notes: the phone updates through its app store).
  /^classification\./,/^learning\./,/^cleanup\./,/^message\.signin_watch\./,
  /^app\.release_/,/^storage\.fetch_mode_changed$/,
  // No caller on the phone: only the ported services/transport.js routing table names them, or
  // nothing does (codeBubble.js, message.code's caller, is never imported).
  /^accounts\.(reorder|replace_all)$/,/^credentials\.(save|update)$/,/^insights_(begin_snapshot|read_page|release_snapshot)$/,
  /^llm\./,/^contacts_index\.get$/,/^follow_up\.create$/,/^net\.(report|status)$/,/^people\.suggest$/,
  /^snooze\.reschedule$/,/^sync\.watch_status$/,/^compose\.receipts\.remove_account$/,/^message\.code$/,
  // Compose, drafts and scheduled send: preview/compose.js (prepareMessage, checkCompose, submit, saveDraft).
  /^compose\.(check|reply_context|send|stage)$/,/^drafts\.save$/,/^scheduled\.create$/,
  // Accounts added and removed by workspace.js (mobile.accounts.add / remove, which drop the
  // secrets); accounts.put is desktop startup's accounts.json repair and the backup import.
  /^accounts\.(add|remove_local|put)$/,/^credentials\.delete$/,
  // Sync and its context: the engine syncs (workspace.js; useEmailScheduler and
  // usePipelineCoordinator are no-ops), and preview/storage.js keeps the settings.
  /^sync\./,/^settings\.(get|patch|replace)$/,
  // The desktop mail pipeline (no-op on the phone): body index, Graph id ledger, attachment prefetch.
  /^storage\.body_indexed_uids$/,/^load_graph_id_map$/,/^prefetch_attachments$/,
  // A desktop server delete's undo, and custody put-back: the phone deletes and undoes through
  // mobile.actions.* (workspace.js), and keeps no custody rows.
  /^messages\.(restore|put_back)$/,
  // Desktop notifications: the engine notifies natively.
  /^notify\.(arrival|decide)$/,
  // Attachments go one by one to the system viewer or share sheet (AttachmentBar -> preview/compose.js
  // handOff); Download All and a view's attachments, a folder of files, are not offered on the phone.
  /^cache_attachment$/,/^cached_attachment_path$/,/^export_attachments$/,/^views\.export_attachments$/,
  // Off on the phone in wave 4 (folderActivity.js); the phone has no legacy labels to migrate.
  /^folders\.activity$/,/^tags\.migrate_legacy$/,
  // Account transfer: Export shares the engine's file (ExportModal -> preview/shell.js shareTransfer);
  // Import and "Set up the mobile app" are not offered (the phone brings accounts in by QR code).
  /^transfer\.(export|decrypt|phone_qr)$/,
  // The desktop helper's delete queue: Settings > Daemon's pending actions say they are on desktop,
  // and the phone deletes through mobile.actions.* (workspace.js act), which keeps its own queue.
  /^delete_queue\./,
  // The Mac App Store build's purchases; the phone's are the engine's (preview/billing.js, mobile.premium.*).
  /^premium\./,
];

// Desktop methods the phone reaches but has no path for yet: the backlog. Each rejects with UNSUPPORTED.
export const MISSING=[
];

export const phonePath=method=>{
  if(Object.hasOwn(PHONE,method))return 'phone';
  if(MISSING.includes(method))return 'missing';
  if(DESKTOP_ONLY.some(re=>re.test(method)))return 'desktopOnly';
  return null;
};
const snake=method=>method.replace(/[A-Z]/g,c=>'_'+c.toLowerCase());
const camel=method=>method.replace(/_([a-z])/g,(_,c)=>c.toUpperCase());
export const engineMethod=(name,entry=PHONE[name])=>(typeof entry==='function'?null:entry.to||'mobile.'+camel(name));

export async function daemonCall(method, params={}){
  const name=Object.hasOwn(PHONE,method)?method:snake(method);
  const entry=PHONE[name];
  if(!entry)throw new DaemonError('Unavailable on mobile: '+method,'UNSUPPORTED');
  if(typeof entry==='function')return entry(params??{});
  const reply=await rpc(engineMethod(name,entry),(entry.params||strip)(params??{}));
  return entry.reply?entry.reply(reply):reply;
}
// The transport's send also carries desktop shell commands: the shell bridge answers those.
export async function send(command,args={}){
  if(Object.hasOwn(SHELL,command))return shellInvoke(command,args);
  return daemonCall(command,args);
}
