import {daemonCall,pickFiles,openFile,shareFile} from '../mobile/transport';
import {ensureAttachmentEvents,watchJob} from '../mobile/attachmentJobs';
import {zonedTimeToEpoch} from '../utils/scheduledTime';
import {replyWireHtml,splitWireHtml} from '../utils/quoteWire';
import {flushSafeStorage} from './storage';
import {t} from '../i18n';
import {RING_FILL_MS} from '../components/ui/ProgressRing';
import {useMailStore} from '../stores/mailStore';
import {useSettingsStore} from '../stores/settingsStore';

export async function pickAttachments(){
  const files=await pickFiles('files');
  if(files.some(f=>!f.handle))throw new Error('One or more attachments could not be opened.');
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
    original=await daemonCall('mobile.compose.prepare',{accountId:replyTo._accountId||accountId,mode,folder:replyTo._mailbox||replyTo.folder,uid:replyTo.uid});
    if(!isCurrent())throw new Error('compose.preparationUnavailable');
  }
  // A reply can go without the quote; a forward without the original's text would say nothing.
  if(original.quotePending&&mode==='forward')throw new Error('compose.preparationUnavailable');
  const html=original.quotePending?'':original.quote||'';
  const quotedHtml=html&&mode!=='forward'?`<blockquote>${html}</blockquote>`:html;
  return {...original,accountId,bodyAvailable:!original.quotePending,quotedHtml,contextHtml:html,bcc:'',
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
 *  a send; a draft is saved without it. */
async function withFiles(snapshot,draftId,{required}){
  const attachments=[];
  for(const a of snapshot.attachments||[]){
    const source=a.source||a._source;
    if(a.handle||!source){attachments.push(a);continue}
    const file=await partFile(draftId,source).catch(()=>null);
    if(file)attachments.push({...a,handle:file.handle,size:file.size});
    else if(required)throw new Error(t('errors.composeAttachmentUnavailable',{filename:a.filename||''}));
  }
  return {...snapshot,attachments};
}

export async function checkCompose(input,{isCurrent=()=>true}={}){
  await flushSafeStorage();
  if(!isCurrent())throw new Error('compose.preparationUnavailable');
  if(!input.accountId)return {kind:'invalid',key:'compose.noAccountSelected'};
  if(!input.to?.trim())return {kind:'invalid',key:'compose.pleaseEnterLeastOneRecipient'};
  if(input.sendPlan?.kind==='at'){
    const draft=input.scheduleDraft;
    if(!draft||!(zonedTimeToEpoch(draft.localTime,draft.tz)>Date.now()))return {kind:'invalid',key:'scheduled.picker.pastTime'};
    return {kind:'ready',route:{draft}};
  }
  if(input.sendPlan?.kind==='in'){
    const minutes=Number(input.sendPlan.minutes);
    if(!(minutes>0 && minutes<=1440))throw new Error('scheduled.picker.pastTime');
    return {kind:'ready',route:{draft:{minutes}}};
  }
  return {kind:'ready',route:{delay:null}};
}

// ponytail: a quote with pictures in it can be megabytes, written again on each autosave. Past this
// the draft keeps its text alone.
const MAX_HTML=1_000_000;
/** `html`: the body and quote as Compose has them, so a draft or a scheduled message reopens with its
 *  formatting and its quote. What goes out is `text`. */
export function fields(snapshot,text,html=''){
  return {to:snapshot.to||'',cc:snapshot.cc||'',bcc:snapshot.bcc||'',subject:snapshot.subject||'',
    text,html:html&&html.length<=MAX_HTML?html:undefined,inReplyTo:snapshot.inReplyTo||'',references:snapshot.references||'',
    attachments:(snapshot.attachments||[]).map(a=>{
      if(!a.handle)throw new Error('mobile.compose.error.reattach');
      return {handle:a.handle,name:a.filename||a.name,size:a.size,mime:a.contentType||a.mime};
    })};
}
export async function submit(snapshot,account){
  if(/<img\b/i.test(snapshot.body||''))throw new Error('mobile.compose.error.inlinePictures');
  const {htmlToText}=await import('../utils/editorHtml');
  const text=htmlToText(snapshot.body||'')+(snapshot._quotedHtml?'\n\n'+htmlToText(snapshot._quotedHtml):'');
  // The snapshot always holds the picker's draft; only an armed plan makes it a time to send at.
  const draft=snapshot._sendPlan?snapshot._scheduleDraft:null;
  // Settings > Behavior > Send Delay: the engine's outbox holds the message that long, so it goes
  // on time with the app closed too.
  const delay=draft?0:useSettingsStore.getState().sendDelay||0;
  const sendAtMs=draft?(draft.minutes?Date.now()+draft.minutes*60000:zonedTimeToEpoch(draft.localTime,draft.tz))
    :delay?Date.now()+delay*1000:undefined;
  if(draft&&!(sendAtMs>Date.now()))throw new Error('scheduled.picker.pastTime');
  const message={accountId:account.id,from:snapshot._fromAddress||account.email,
    ...fields(await withFiles(snapshot,snapshot._draftId,{required:true}),text,replyWireHtml(snapshot.body||'',snapshot._quotedHtml,snapshot._forward))};
  const result=await daemonCall('mobile.compose.send',{...message,sendAtMs,remindAfterDays:snapshot._remindDays||undefined,
    draftId:engineId(snapshot._draftId),replaces:snapshot._editScheduledId||undefined});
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
const engineId=id=>ids.get(id)??(String(id).startsWith('drf_')?id:undefined);
const escapeHtml=text=>text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
/** The engine's message fields as Compose opens them. */
export function composeData(d){
  const {body,quotedHtml,forward}=splitWireHtml(d.html||'');
  return {to:d.to,cc:d.cc,bcc:d.bcc,subject:d.subject,body:body||escapeHtml(d.text||'').replace(/\r?\n/g,'<br>'),
    ...(quotedHtml&&{_quotedHtml:quotedHtml,_contextHtml:quotedHtml,_forward:forward,...(forward&&{_showContext:true})}),
    inReplyTo:d.inReplyTo,references:d.references,
    attachments:(d.attachments||[]).map(a=>({...a,filename:a.name,contentType:a.mime})),
    _accountId:d.accountId,_fromAddress:d.from||''};
}
/** A scheduled message as Compose opens it for editing (desktop: `scheduledEmlToInitialData`). It
 *  stays scheduled as it is until the edit is sent or scheduled in its place (`replaces`). */
export async function scheduledData({id,accountId,localTime,tz}){
  const d=await daemonCall('mobile.outbox.get',{id});
  const data=composeData(d);
  return {...data,attachments:data.attachments.map(a=>({...a,isFromOriginal:true})),
    _baseline:{to:data.to,subject:data.subject,body:data.body},_remindDays:d.remindAfterDays||0,
    _scheduleDraft:{localTime,tz},_editScheduledId:id,_editScheduledRow:{accountId,localTime,tz}};
}
/** A saved draft as Compose opens it. */
export async function draftData(id){
  const d=await daemonCall('mobile.drafts.get',{id});
  // The compose it was written in, when that is still open: it comes forward.
  const draftId=[...ids].find(([,saved])=>saved===id)?.[0]??id;
  const revision=d.updatedMs||1;
  return {...composeData(d),_draftId:draftId,_draftAccountId:d.accountId,
    _draftRevision:revision,_draftAcceptedRevision:revision};
}
export async function saveDraft({draftId,revision,accountId,fromAddress,snapshot}){
  const result=await daemonCall('mobile.drafts.save',{id:engineId(draftId),accountId,from:fromAddress,...fields(await withFiles(snapshot,draftId,{required:false}),snapshot.text,snapshot.html)});
  ids.set(draftId,result.id);
  composeChanged();
  return {draftId,revision,disposition:'saved',accountId};
}
export async function discardDraft({draftId}){
  const id=engineId(draftId);
  if(id)await daemonCall('mobile.drafts.delete',{id});
  ids.delete(draftId);
  if(id)composeChanged();
  return {draftId,discarded:true,cleanup:'complete'};
}
