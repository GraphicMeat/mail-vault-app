import { daemonCall as rpc, DaemonError } from '../mobile/transport';
export { DaemonError };
export const DAEMON_OWNED = new Set();
export const isDaemonAvailable = async () => false;
export const getDaemonStatus = async () => ({running:false});
export const getDaemonHealth = () => ({alive:false});

export function phoneAccount(a){
  return {...a,name:a.displayName||a.email,imap:{host:a.imapHost,port:a.imapPort,secure:a.security==='ssl'},
    smtp:{host:a.smtpHost,port:a.smtpPort,secure:a.smtpSecurity==='ssl'}};
}
export function connection(a){
  if (a.jmapSessionUrl) return {
    kind: 'jmap', email: a.email, password: a.password,
    displayName: a.name || a.displayName, jmapUrl: a.jmapSessionUrl,
  };
  return {email:a.email,displayName:a.name||a.displayName,password:a.password,
    imapHost:a.imapHost||a.imap?.host,imapPort:Number(a.imapPort||a.imap?.port||993),
    smtpHost:a.smtpHost||a.smtp?.host,smtpPort:Number(a.smtpPort||a.smtp?.port||587),
    security:a.security||((a.imapSecure??a.imap?.secure)===false?'starttls':'ssl'),
    smtpSecurity:a.smtpSecurity||((a.smtpSecure??a.smtp?.secure)?'ssl':'starttls')};
}
export function header(row,account,folder){
  const flags=[];
  if(row.seen)flags.push('\\Seen');
  if(row.flagged)flags.push('\\Flagged');
  return {...row,_accountId:account.id,_accountEmail:account.email,_mailbox:folder,
    from:{name:row.fromName||'',address:row.fromAddress||''},date:new Date(row.dateMs).toISOString(),
    has_attachments:!!row.hasAttachments,flags,source:'server',previewText:row.snippet};
}
export async function body(accountId,folder,uid){
  const result=await rpc('mobile.message.body',{accountId,folder,uid:Number(uid)});
  if(result.gone)throw new DaemonError('Message is no longer available','GONE');
  return {...result,uid:Number(uid),_accountId:accountId,_mailbox:folder};
}

// The engine rejects desktop-only fields. Project each request before it
// crosses the bridge. In particular never forward a desktop account object.
// The shared view store expects one result set. Follow the engine's per-account
// cursors before publishing, keeping the original location even for equal UIDs.
async function evaluateView({accounts=[],viewId,def,limit,members}){
  // Match the desktop window. Only an explicit Select All needs every ID.
  const windowSize=members?Infinity:(limit??500);
  const addresses=new Map(accounts.map(a=>[a.accountId,a.address]));
  const request=viewId?{viewId}:{def};
  const rows=[];
  let page;
  do {
    page=await rpc('mobile.views.evaluate',{...request});
    if(!page.available)return page;
    for(const row of page.rows){
      const {accountId,folder}=row;
      rows.push(members?{...row,mailbox:folder}:header(row,{id:accountId,email:addresses.get(accountId)},folder));
      if(rows.length>=windowSize)break;
    }
    if(page.cursor && JSON.stringify(page.cursor)===JSON.stringify(request.cursor))
      throw new Error('View cursor did not advance');
    request.cursor=page.cursor;
  }while(page.cursor && rows.length<windowSize);
  return {available:true,total:page.total,[members?'members':'rows']:rows};
}

const compatible=/^(people\.(get|create|update|delete)|tags\.(list|create|delete|update|assign|unassign|forMessages)|fields\.(list|save|set|values|delete|copy|reorder|optionUsage)|views\.(delete|reorder|keywords|keywordDetail|setHidden|suggestSenders|suggestTerms)|autoTags\.(list|create|delete|update|preview|backfill|undoBackfill|status)|focus\.(get|start|stop)|logs\.(get|clear)|followup\.(list|seen|dismiss)|lifecycle\.(sync|dismiss|markSeen)|chat\.(people|topics)|insights\.(query|messages)|snooze\.create|unsubscribe\.(list|run)|tracking\.stats|explorer\.browse|search\.(status|rebuild))$/;
export async function daemonCall(method, params={}){
  const key=method.replace(/_([a-z])/g,(_,letter)=>letter.toUpperCase());
  if(key==='views.list')return (await rpc('mobile.views.list',{})).views;
  if(key==='views.save')return (await rpc('mobile.views.save',{view:params.view})).view;
  if(key==='views.counts'){
    const {counts={},unread={}}=await rpc('mobile.views.counts',{});
    if(!params.unread)return counts;
    return Object.fromEntries(Object.entries(counts).map(([id,total])=>[id,{total,unread:unread[id]??0}]));
  }
  if(key==='views.hiddenMembers'){
    const viewIds=params.viewIds??(await daemonCall('views.list')).map(view=>view.id);
    return rpc('mobile.views.setHidden',{viewIds});
  }
  if(key==='views.evaluate')return evaluateView(params);
  if(key==='notes.list')return rpc('mobile.notes.list');
  if(key==='people.list'){
    const {people,total}=await rpc('mobile.people.list',{query:params.query||undefined,vipOnly:!!params.vipOnly,limit:params.limit,offset:params.offset||0});
    return {items:people,total,indexReady:true};
  }
  if(key==='scheduled.list'){
    const rows=await rpc('mobile.outbox.list');
    return rows.filter(r=>r.scheduledMs).map(r=>({...r,fireAt:r.scheduledMs,status:r.state}));
  }
  if(key==='scheduled.cancel')return rpc('mobile.outbox.discard',{id:params.id});
  if(key==='scheduled.update')return rpc('mobile.outbox.reschedule',{id:params.id,sendAtMs:params.fireAt});
  if(compatible.test(key)){
    const {accounts,account,ownAddresses,...data}=params;
    return rpc('mobile.'+key,data);
  }
  throw new DaemonError('Unavailable on mobile: '+method,'UNSUPPORTED');
}
export async function send(command,args={}){
  const accountId=args.accountId||args.account?.id;
  if(command==='drafts.discard')return (await import('./compose')).discardDraft(args);
  if(command==='imap_get_email'||command==='imap_get_email_light')
    return {email:await body(accountId,args.mailbox||'INBOX',args.uid)};
  if(command==='imap_test_connection'||command==='smtp_test_connection'){
    const result=await rpc('mobile.accounts.test',connection(args.account));
    if(!result.ok)throw new DaemonError(result.code,result.code);
    return {success:true};
  }
  if(command==='imap_get_mailboxes'||command==='mailboxes.load'){
    const {folders}=await rpc('mobile.folders.list',{accountId});
    return {mailboxes:folders};
  }
  return daemonCall(command,args);
}
