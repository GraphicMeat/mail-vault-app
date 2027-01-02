import {daemonCall,pickFiles,openFile,shareFile} from '../mobile/transport';
import {ensureAttachmentEvents,watchJob} from '../mobile/attachmentJobs';
import {tooFarToSchedule,zonedTimeToEpoch} from '../utils/scheduledTime';
import {missingAttachment} from '../utils/missingAttachment';
import {replyWireHtml,splitWireHtml} from '../utils/quoteWire';
import {flushSafeStorage} from './storage';
import {t} from '../i18n';
import {dropPictureFiles,keepPictureFile,pictureFile,pictureName,restorePictures,shortenPictures} from '../utils/heavyData';
import {RING_FILL_MS} from '../components/ui/ProgressRing';
import {useMailStore} from '../stores/mailStore';
import {hasPremiumAccess,useSettingsStore} from '../stores/settingsStore';

/** `kind`: 'files' (the document picker) or 'photos' (the photo picker). */
export async function pickAttachments(kind){
  const files=await pickFiles(kind);
  if(files.some(f=>!f.handle))throw new Error(t('compose.pickFailed'));
  return files.map(f=>({...f,filename:f.name,contentType:f.mime}));
}

/** Longest a download may go without a word before it is given up. */
const SILENCE_MS=90000;
/** Downloads the part `key` names and waits for its end. `onProgress` gets the share arrived, 0 to 1. */
async function fetchPart(key,onProgress){
  ensureAttachmentEvents();
  const {jobId}=await daemonCall('mobile.attachment.fetch',key);
  await new Promise((resolve,reject)=>{
    let stop,timer;
    const wait=()=>{
      clearTimeout(timer);
      timer=setTimeout(()=>{stop?.();reject(new Error('Attachment download timed out'))},SILENCE_MS);
    };
    wait();
    stop=watchJob(jobId,(kind,data)=>{
      if(kind==='progress'){
        wait();
        if(data.total>0)onProgress?.(Math.min(1,data.received/data.total));
        return;
      }
      clearTimeout(timer);
      queueMicrotask(()=>stop?.());
      if(kind==='done')resolve();else reject(new Error(data.code||'Attachment unavailable'));
    });
  });
}
export async function handOff({accountId,mailbox,uid},attachment,share,onProgress){
  const key={accountId,folder:mailbox,uid,section:attachment.section};
  let file=await daemonCall('mobile.attachment.local',key);
  if(!file?.path){
    await fetchPart(key,onProgress);
    file=await daemonCall('mobile.attachment.local',key);
  }
  if(!file?.path)throw new Error('Attachment unavailable');
  if(onProgress){
    // The system viewer covers the row: the ring gets to the end first (50 ms for its first frame).
    onProgress(1);
    await new Promise(resolve=>setTimeout(resolve,RING_FILL_MS+50));
  }
  return (share?shareFile:openFile)({path:file.path,name:attachment.filename||'',mime:attachment.mime||''});
}

// The engine answers a prepare within 3 s; `quotePending` says the original's text was not there yet.
const PREPARE_TRIES=5;
export async function prepareMessage({replyTo,mode,accountId},{isCurrent=()=>true}={}){
  let original;
  for(let i=0;i<PREPARE_TRIES&&(!original||original.quotePending);i++){
    // `accountId` is who answers, which may be another of the user's accounts.
    original=await daemonCall('mobile.compose.prepare',{accountId:replyTo._accountId||accountId,mode,folder:replyTo._mailbox||replyTo.folder,uid:replyTo.uid,
      ...(replyTo._selectedQuoteHtml&&{selectedQuoteHtml:replyTo._selectedQuoteHtml})});
    if(!isCurrent())throw new Error('compose.preparationUnavailable');
  }
  // A reply can go without the quote; a forward without the original's text would say nothing.
  if(original.quotePending&&mode==='forward')throw new Error('compose.preparationUnavailable');
  const html=original.quotePending?'':original.quote||'';
  return {...original,accountId,bodyAvailable:!original.quotePending,quotedHtml:html,contextHtml:html,bcc:'',
    to:original.to||'',cc:original.cc||'',inReplyTo:original.inReplyTo||'',references:original.references||''};
}

// A forwarded part is listed by where it came from (`_source`), with no phone file. The engine
// copies the original's downloaded parts into outgoing files (prepare, forward); asked once per
// compose, since each answer is a new copy.
const forwarded=new Map();
async function partFile(draftId,{accountId,mailbox,uid,attachmentIndex}){
  const at={accountId,folder:mailbox,uid:Number(uid)};
  const key=JSON.stringify([draftId,at]);
  const known=forwarded.get(key)||{};
  forwarded.set(key,known);
  const section=(await daemonCall('mobile.message.body',at)).attachments?.[attachmentIndex]?.section;
  if(!section)return null;
  if(known[section])return known[section];
  const prepare=async()=>{
    const reply=await daemonCall('mobile.compose.prepare',{...at,mode:'forward'});
    for(const file of reply.attachments||[])known[file.section]??=file;
    return reply;
  };
  const {pending=[]}=await prepare();
  if(!known[section]&&pending.some(p=>p.section===section)){
    await fetchPart({...at,section});
    await prepare();
  }
  return known[section]||null;
}
/** `snapshot` with a phone file for each forwarded part. One that cannot be had is named and stops
 *  a send; a draft keeps where it came from (`unfetched`), and is asked for it again. */
async function withFiles(snapshot,draftId,{required}){
  const attachments=[],unfetched=[];
  for(const a of snapshot.attachments||[]){
    const source=a.source||a._source;
    if(a.handle||!source){attachments.push(a);continue}
    const file=await partFile(draftId,source).catch(()=>null);
    if(file)attachments.push({...a,handle:file.handle,size:file.size});
    else if(required)throw new Error(t('errors.composeAttachmentUnavailable',{filename:a.filename||''}));
    else unfetched.push({filename:a.filename,contentType:a.contentType,source});
  }
  return {...snapshot,attachments,unfetched};
}

export async function checkCompose(input,{isCurrent=()=>true}={}){
  await flushSafeStorage();
  if(!isCurrent())throw new Error('compose.preparationUnavailable');
  if(!input.accountId)return {kind:'invalid',key:'compose.noAccountSelected'};
  if(!input.to?.trim())return {kind:'invalid',key:'compose.pleaseEnterLeastOneRecipient'};
  const {attachmentReminder,billingProfile}=useSettingsStore.getState();
  // As the desktop's `compose.check`: a reply's subject is the original's.
  if(!input.sendAnyway&&attachmentReminder!==false&&hasPremiumAccess(billingProfile)
    &&missingAttachment({mode:input.forward||input.inReplyTo?'reply':input.mode,subject:input.subject,bodyText:input.authoredBodyText,attachmentCount:input.attachmentCount}))
    return {kind:'confirm_attachment'};
  if(input.sendPlan?.kind==='at'){
    const draft=input.scheduleDraft;
    if(!draft||!(zonedTimeToEpoch(draft.localTime,draft.tz)>Date.now()))return {kind:'invalid',key:'scheduled.picker.pastTime'};
    if(tooFarToSchedule(draft.localTime,draft.tz))return {kind:'invalid',key:'mobile.compose.error.SCHEDULE_TOO_FAR'};
    return {kind:'ready',route:{draft}};
  }
  if(input.sendPlan?.kind==='in'){
    const minutes=Number(input.sendPlan.minutes);
    if(!(minutes>0 && minutes<=1440))throw new Error('scheduled.picker.pastTime');
    return {kind:'ready',route:{draft:{minutes}}};
  }
  return {kind:'ready',route:{delay:null}};
}

// ── Pictures in the text ──
// Each is a file of the engine's, shown by its Content-ID, so a draft and a waiting message hold
// its handle and never its bytes.
const PICTURE_ID='@mailvault.inline';
const PICTURE=/(<img\b[^>]*?\ssrc=")(mv-picture:[0-9a-z-]+|data:image\/[\w.+-]+;base64,[A-Za-z0-9+/]+=*)("[^>]*>)/g;
const EXTENSION={jpeg:'jpg','svg+xml':'svg'};
async function addPicture(src,tag){
  const known=pictureFile(src);
  if(known)return known;
  const uri=restorePictures(`"${src}"`).slice(1,-1);
  const [,mime,content]=/^data:([^;,]+);base64,(.+)$/s.exec(uri)||[];
  if(!content)return null;
  const alt=new DOMParser().parseFromString(tag,'text/html').querySelector('img')?.alt||'';
  const type=mime.split('/')[1];
  const file=await daemonCall('mobile.compose.addPicture',{name:/\.[^.]+$/.test(alt)?alt:`picture.${EXTENSION[type]||type}`,mime,content});
  const entry={handle:file.handle,name:file.name,size:file.size,mime:file.mime,cid:crypto.randomUUID()+PICTURE_ID};
  keepPictureFile(src,entry);
  return entry;
}
/** `html` with its pictures by Content-ID, and their files. */
async function withPictureFiles(html){
  const short=shortenPictures(html||'');
  const files=new Map();
  for(const [tag,,src] of short.matchAll(PICTURE)){
    const file=files.get(src)||await addPicture(src,tag);
    if(file)files.set(src,file);
  }
  return {html:short.replace(PICTURE,(tag,before,src,after)=>files.has(src)?`${before}cid:${files.get(src).cid}${after}`:tag),files:[...files.values()]};
}
/** A picture file as the `data:` URI the editor shows. */
export async function readPicture({handle,mime}){
  return `data:${mime};base64,${(await daemonCall('mobile.compose.picture',{handle})).content}`;
}
/** The engine's message with the pictures of its text back in the text. */
async function withPicturesShown(d){
  let html=d.html||'';
  const files=[];
  for(const file of d.attachments||[]){
    if(!file.cid?.endsWith(PICTURE_ID)){files.push(file);continue}
    const uri=await readPicture(file).catch(()=>null);
    // Gone from the phone: its place in the text keeps its name, and Send says which it is.
    if(!uri)continue;
    keepPictureFile(pictureName(uri),file);
    html=html.replaceAll(`cid:${file.cid}`,()=>uri);
  }
  return {...d,html,attachments:files};
}
// Of the text alone: a quoted original may show pictures only its own message holds.
function lostPicture(html,files){
  const images=[...new DOMParser().parseFromString(splitWireHtml(html).body,'text/html').querySelectorAll(`img[src^="mv-picture:"],img[src^="cid:"][src$="${PICTURE_ID}"]`)];
  return images.find(img=>!files.some(file=>`cid:${file.cid}`===img.getAttribute('src')));
}

/** `html`: the body and quote as Compose has them: the formatted part of what goes out, and what a
 *  draft or a scheduled message reopens with. */
export function fields(snapshot,text,html=''){
  return {to:snapshot.to||'',cc:snapshot.cc||'',bcc:snapshot.bcc||'',subject:snapshot.subject||'',
    text,html:html||undefined,inReplyTo:snapshot.inReplyTo||'',references:snapshot.references||'',
    smime:snapshot._smime?.sign||snapshot._smime?.encrypt?snapshot._smime:snapshot.smime,
    attachments:(snapshot.attachments||[]).map(a=>{
      if(!a.handle)throw new Error('mobile.compose.error.reattach');
      return {handle:a.handle,name:a.filename||a.name,size:a.size,mime:a.contentType||a.mime,...(a.cid&&{cid:a.cid})};
    })};
}
// Codes with a text of their own (`mobile.compose.error.*`).
const SEND_ERRORS=new Set(['TOO_LARGE','ATTACHMENT_MISSING','INVALID','PREMIUM_REQUIRED','SCHEDULE_TOO_FAR']);
// `INVALID` stands for several refusals; two are none of the addresses' fault.
const sendErrorKey=({code,message='',data})=>code!=='INVALID'?'mobile.compose.error.'+code+(data?.limitBytes?'_LIMIT':'')
  :message.includes('send from')?'compose.noSendFromAddress'
  :message.includes('was sent')?'errors.E_SCHEDULED_NOT_EDITABLE':'mobile.compose.error.INVALID';
const withPictures=(message,files)=>({...message,attachments:[...message.attachments,...files]});
export async function submit(snapshot,account){
  const {htmlToText,inlineComposeSpacing}=await import('../utils/editorHtml');
  // A draft an older version saved holds the quote inside its blockquote.
  const quoted=snapshot._forward?snapshot._quotedHtml:(snapshot._quotedHtml||'').replace(/^<blockquote>([^]*)<\/blockquote>$/,'$1');
  const text=htmlToText(snapshot.body||'')+(quoted?'\n\n'+htmlToText(snapshot._forward?quoted:`<blockquote>${quoted}</blockquote>`):'');
  const wire=replyWireHtml(inlineComposeSpacing(shortenPictures(snapshot.body||'')),quoted,snapshot._forward);
  // The snapshot always holds the picker's draft; only an armed plan makes it a time to send at.
  const draft=snapshot._sendPlan?snapshot._scheduleDraft:null;
  // Settings > Behavior > Send Delay: the engine's outbox holds the message that long, so it goes
  // on time with the app closed too.
  const delay=draft?0:useSettingsStore.getState().sendDelay||0;
  const sendAtMs=draft?(draft.minutes?Date.now()+draft.minutes*60000:zonedTimeToEpoch(draft.localTime,draft.tz))
    :delay?Date.now()+delay*1000:undefined;
  if(draft&&!(sendAtMs>Date.now()))throw new Error('scheduled.picker.pastTime');
  const attached=await withFiles(snapshot,snapshot._draftId,{required:true});
  let message;
  const send=async()=>{
    const {html,files}=await withPictureFiles(wire);
    const lost=lostPicture(html,files);
    if(lost)throw new Error(t('errors.composeAttachmentUnavailable',{filename:lost.alt}));
    message={accountId:account.id,from:snapshot._fromAddress||account.email,...withPictures(fields(attached,text,html),files)};
    return daemonCall('mobile.compose.send',{...message,sendAtMs,remindAfterDays:snapshot._remindDays||undefined,
      draftId:engineId(snapshot._draftId),replaces:snapshot._editScheduledId||undefined});
  };
  const result=await send().catch(error=>{
    // A picture's file went with a draft that no longer had it: kept again, once.
    if(error?.code!=='ATTACHMENT_MISSING'||!dropPictureFiles(message.attachments.filter(a=>a.cid?.endsWith(PICTURE_ID)).map(a=>a.handle)))throw error;
    return send();
  }).catch(error=>{
    // The engine's refusals are English for the log: said in the app's words.
    throw SEND_ERRORS.has(error?.code)?new Error(t(sendErrorKey(error),{size:((error.data?.limitBytes??0)/1048576).toFixed(1).replace(/\.0$/,'')})):error;
  });
  ids.delete(snapshot._draftId);
  // The Undo offer ends when the message is due, however long handing it over took.
  if(delay)useMailStore.getState().holdSend({composeState:{initialData:snapshot},delay:Math.max(0,(sendAtMs-Date.now())/1000),
    takeBack:()=>takeBack(result.id,message,snapshot._remindDays)});
  composeChanged();
  return result;
}
/** Undo send: what Compose reopens, or null (said). The draft is saved first: the outbox lets go
 *  of the message's files with it, and a message nothing kept would be lost. `remindDays`: a draft
 *  holds no reminder, so Compose gets it from here. */
async function takeBack(id,message,remindDays){
  const say=key=>{window.dispatchEvent(new CustomEvent('aria-phone-error',{detail:t(key)}));return null};
  const draft=await daemonCall('mobile.drafts.save',message).catch(()=>null);
  if(!draft?.id)return say('mobile.undoSend.saveFailed');
  const {undone}=await daemonCall('mobile.outbox.undo',{id}).catch(()=>({undone:false}));
  if(!undone)await daemonCall('mobile.drafts.delete',{id:draft.id}).catch(()=>{});
  composeChanged();
  return undone?{initialData:{...await draftData(draft.id),...(remindDays&&{_remindDays:remindDays})}}:say('mobile.undoSend.tooLate');
}
const ids=new Map();
// The phone's Drafts folder and its outbox are read again (workspace.js).
const composeChanged=()=>window.dispatchEvent(new Event('aria-phone-compose'));
// The engine's id for a compose's draft: one reopened from Drafts has it already.
// One Compose named itself is the same draft after a restart, when `ids` is empty.
const engineId=id=>ids.get(id)??(String(id).startsWith('drf_')?id
  :/^[0-9a-f-]{36}$/.test(id)?`drf_${id.replaceAll('-','').slice(0,16)}`:undefined);
const escapeHtml=text=>text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
/** The engine's message fields as Compose opens them. */
export async function composeData(message){
  const d=await withPicturesShown(message);
  const {body,quotedHtml,forward}=splitWireHtml(d.html||'');
  return {to:d.to,cc:d.cc,bcc:d.bcc,subject:d.subject,body:body||escapeHtml(d.text||'').replace(/\r?\n/g,'<br>'),
    ...(quotedHtml&&{_quotedHtml:quotedHtml,_contextHtml:quotedHtml,_forward:forward,...(forward&&{_showContext:true})}),
    inReplyTo:d.inReplyTo,references:d.references,
    attachments:[...(d.attachments||[]).map(a=>({...a,filename:a.name,contentType:a.mime})),
      ...(d.unfetched||[]).map(({source,...a})=>({...a,_source:source}))],
    _accountId:d.accountId,_fromAddress:d.from||'',...(d.smime&&{_smime:d.smime})};
}
/** A scheduled message as Compose opens it for editing (desktop: `scheduledEmlToInitialData`). It
 *  stays scheduled as it is until the edit is sent or scheduled in its place (`replaces`). */
export async function scheduledData({id,accountId,localTime,tz}){
  const d=await daemonCall('mobile.outbox.get',{id});
  const data=await composeData(d);
  return {...data,attachments:data.attachments.map(a=>({...a,isFromOriginal:true})),
    _baseline:{to:data.to,cc:data.cc,bcc:data.bcc,subject:data.subject,body:data.body},_remindDays:d.remindAfterDays||0,
    _scheduleDraft:{localTime,tz},_editScheduledId:id,_editScheduledRow:{accountId,localTime,tz}};
}
/** A saved draft as Compose opens it. */
export async function draftData(id){
  const d=await daemonCall('mobile.drafts.get',{id});
  // The compose it was written in, when that is still open: it comes forward.
  const draftId=[...ids].find(([,saved])=>saved===id)?.[0]??id;
  const revision=d.updatedMs||1;
  return {...await composeData(d),_draftId:draftId,_draftAccountId:d.accountId,
    _draftRevision:revision,_draftAcceptedRevision:revision};
}
export async function saveDraft({draftId,revision,accountId,fromAddress,snapshot}){
  const attached=await withFiles(snapshot,draftId,{required:false});
  const save=async()=>{
    const {html,files}=await withPictureFiles(snapshot.html);
    return daemonCall('mobile.drafts.save',{id:engineId(draftId),accountId,from:fromAddress,...withPictures(fields(attached,snapshot.text,html),files),
      ...(attached.unfetched.length&&{unfetched:attached.unfetched})});
  };
  let result=await save();
  // A picture taken out and put back: its file went with the draft that did not have it.
  if(result.missing?.length&&dropPictureFiles(result.missing))result=await save();
  ids.set(draftId,result.id);
  composeChanged();
  const gone=attached.attachments.filter(a=>result.missing?.includes(a.handle)).map(a=>a.filename||a.name);
  return {draftId,revision,disposition:'saved',accountId,...(gone.length&&{omittedAttachments:gone})};
}
export async function discardDraft({draftId}){
  const id=engineId(draftId);
  if(id)await daemonCall('mobile.drafts.delete',{id});
  ids.delete(draftId);
  if(id)composeChanged();
  return {draftId,discarded:true,cleanup:'complete'};
}
