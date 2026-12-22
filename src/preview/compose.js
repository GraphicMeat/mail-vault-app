import {daemonCall,pickFiles,openFile,shareFile} from '../mobile/transport';
import {ensureAttachmentEvents,watchJob} from '../mobile/attachmentJobs';
import {zonedTimeToEpoch} from '../utils/scheduledTime';
import {flushSafeStorage} from './storage';

export async function pickAttachments(){
  const files=await pickFiles('files');
  if(files.some(f=>!f.handle))throw new Error('One or more attachments could not be opened.');
  return files.map(f=>({...f,filename:f.name,contentType:f.mime}));
}

export async function handOff({accountId,mailbox,uid},attachment,share){
  ensureAttachmentEvents();
  const key={accountId,folder:mailbox,uid,section:attachment.section};
  let file=await daemonCall('mobile.attachment.local',key);
  if(!file?.path){
    const {jobId}=await daemonCall('mobile.attachment.fetch',key);
    await new Promise((resolve,reject)=>{
      let stop;
      const timer=setTimeout(()=>{stop?.();reject(new Error('Attachment download timed out'))},90000);
      stop=watchJob(jobId,(kind,data)=>{
        if(kind==='progress')return;
        clearTimeout(timer);
        queueMicrotask(()=>stop?.());
        if(kind==='done')resolve();else reject(new Error(data.code||'Attachment unavailable'));
      });
    });
    file=await daemonCall('mobile.attachment.local',key);
  }
  if(!file?.path)throw new Error('Attachment unavailable');
  return (share?shareFile:openFile)({path:file.path,name:attachment.filename||'',mime:attachment.mime||''});
}

export async function prepareMessage({replyTo,mode,accountId},{isCurrent=()=>true}={}){
  const original=await daemonCall('mobile.compose.prepare',{accountId,mode,folder:replyTo._mailbox||replyTo.folder,uid:replyTo.uid});
  if(!isCurrent())throw new Error('compose.preparationUnavailable');
  const quote=document.createElement('blockquote');
  quote.textContent=original.quoteText||'';
  const quotedHtml=quote.textContent?quote.outerHTML:'';
  return {...original,accountId,bodyAvailable:true,quotedHtml,contextHtml:quotedHtml,bcc:'',
    to:original.to||'',cc:original.cc||'',inReplyTo:original.inReplyTo||'',references:original.references||''};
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

export function fields(snapshot,text){
  return {to:snapshot.to||'',cc:snapshot.cc||'',bcc:snapshot.bcc||'',subject:snapshot.subject||'',
    text,inReplyTo:snapshot.inReplyTo||'',references:snapshot.references||'',
    attachments:(snapshot.attachments||[]).map(a=>{
      if(!a.handle)throw new Error('Please reattach the file using the phone file picker.');
      return {handle:a.handle,name:a.filename||a.name,size:a.size,mime:a.contentType||a.mime};
    })};
}
export async function submit(snapshot,account){
  if(snapshot._editScheduledId)throw new Error('Use the mobile outbox to edit scheduled messages.');
  if(/<img\b/i.test(snapshot.body||''))throw new Error('Attach pictures as files on mobile.');
  const {htmlToText}=await import('../utils/editorHtml');
  const text=htmlToText(snapshot.body||'')+(snapshot._quotedHtml?'\n\n'+htmlToText(snapshot._quotedHtml):'');
  // The snapshot always holds the picker's draft; only an armed plan makes it a time to send at.
  const draft=snapshot._sendPlan?snapshot._scheduleDraft:null;
  const sendAtMs=draft?(draft.minutes?Date.now()+draft.minutes*60000:zonedTimeToEpoch(draft.localTime,draft.tz)):undefined;
  if(draft&&!(sendAtMs>Date.now()))throw new Error('scheduled.picker.pastTime');
  const result=await daemonCall('mobile.compose.send',{accountId:account.id,from:snapshot._fromAddress||account.email,
    ...fields(snapshot,text),sendAtMs,remindAfterDays:snapshot._remindDays||undefined,
    draftId:ids.get(snapshot._draftId)});
  ids.delete(snapshot._draftId);
  return result;
}
const ids=new Map();
export async function saveDraft({draftId,revision,accountId,fromAddress,snapshot}){
  const result=await daemonCall('mobile.drafts.save',{id:ids.get(draftId),accountId,from:fromAddress,...fields(snapshot,snapshot.text)});
  ids.set(draftId,result.id);
  return {draftId,revision,disposition:'saved',accountId};
}
export async function discardDraft({draftId}){
  const id=ids.get(draftId);
  if(id)await daemonCall('mobile.drafts.delete',{id});
  ids.delete(draftId);
  return {draftId,discarded:true,cleanup:'complete'};
}
