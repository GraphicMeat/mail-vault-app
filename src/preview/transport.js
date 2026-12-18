import { findSentMailboxPath } from '../utils/sentFolder';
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
  if(!result.ok)throw new DaemonError(result.code,result.code);
  return {success:true};
}
async function mailboxes(p){
  const {folders}=await rpc('mobile.folders.list',{accountId:p.accountId||p.account?.id});
  return {mailboxes:folders};
}
export const PHONE={
  'views.list':{params:()=>({}),reply:field('views')},
  'views.save':{params:p=>({view:p.view}),reply:field('view')},
  'views.counts':async p=>{
    const {counts={},unread={}}=await rpc('mobile.views.counts',{});
    if(!p.unread)return counts;
    return Object.fromEntries(Object.entries(counts).map(([id,total])=>[id,{total,unread:unread[id]??0}]));
  },
  'views.hidden_members':async p=>{
    const viewIds=p.viewIds??(await daemonCall('views.list')).map(view=>view.id);
    return rpc('mobile.views.setHidden',{viewIds});
  },
  'views.evaluate':evaluateView,
  // The phone holds no attachment text: `withAttachments` asks nothing more.
  'views.keywords':{params:p=>({accountId:p.accountId,folder:p.mailbox,uid:p.uid})},
  'views.keyword_detail':same,
  'views.delete':same,
  'views.reorder':same,
  // `accounts` here is the view's account ids, which the engine filters by.
  'views.suggest_senders':{params:p=>({...p}),reply:field('senders')},
  'views.suggest_terms':{params:p=>({...p}),reply:field('terms')},
  'message.verify_sender':{params:p=>({...p})},
  'notes.list':{params:()=>({})},
  'notes.set_done':{params:p=>({items:p.copies.map(item),done:p.done})},
  'people.list':async p=>{
    const {people,total}=await rpc('mobile.people.list',{query:p.query||undefined,vipOnly:!!p.vipOnly,limit:p.limit,offset:p.offset||0});
    return {items:people,total,indexReady:true};
  },
  'people.get':{reply:field('person')},
  'people.create':createPerson,
  'people.update':{reply:field('person')},
  'people.delete':same,
  'scheduled.list':async()=>{
    const rows=await rpc('mobile.outbox.list');
    return rows.filter(r=>r.scheduledMs).map(r=>({...r,fireAt:r.scheduledMs,status:r.state}));
  },
  'scheduled.cancel':{to:'mobile.outbox.discard',params:p=>({id:p.id})},
  'scheduled.update':{to:'mobile.outbox.reschedule',params:p=>({id:p.id,sendAtMs:p.fireAt})},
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
  'auto_tags.preview':{params:({provider,...p})=>strip(p)},
  'auto_tags.backfill':{params:({provider,...p})=>strip(p)},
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
  'drafts.discard':async p=>(await import('./compose')).discardDraft(p),
  'imap_get_email':readBody,
  'imap_get_email_light':readBody,
  'imap_test_connection':testAccount,
  'smtp_test_connection':testAccount,
  'imap_get_mailboxes':mailboxes,
  'mailboxes.load':mailboxes,
};

// Desktop methods the phone has no counterpart for by design, by name prefix: the desktop's own
// storage, archive and window machinery, which the engine replaces with its own.
export const DESKTOP_ONLY=[
  /^abd\./,/^backup/,/^bulk/,/_bulk_delete$/,/^portable\./,/^render\./,/^snapshot\./,/^daemon\./,/^maildir_/,
  /^vault_/,/migration/,/^storage_format_/,/^storage_reclaim_space$/,/^custody/,/^(load|save|delete)_(email|mailbox)_cache/,
  /^load_email_cache/,/^clear_email_cache$/,/^list_cached_uids$/,/^local_index_/,/^graph_/,/^imap_/,/^smtp_/,/^oauth2_/,
  /^op_journal_/,/_pending_operation$/,/^folder_move\./,/^(export|import)_backup$/,/^mbox_/,/^import_mbox$/,
  /^export_mbox_all$/,/^mail_import_/,/^search_index_/,/^fonts\./,/^keychain\./,/^policy\./,/^pipeline\./,
  /^start_restore$/,/^cancel_restore$/,/^archive_emails$/,/^cancel_archive$/,/^verify_archived_emails$/,
  /^header_cache_month_histogram$/,/^get_folder_mappings$/,/^(list|count|delete)_local_folder/,/^ping$/,
];

// Desktop methods with no phone path yet: the backlog. Each rejects with UNSUPPORTED.
export const MISSING=[
  'accounts.add',
  'accounts.get',
  'accounts.list',
  'accounts.put',
  'accounts.remove_local',
  'accounts.reorder',
  'accounts.replace_all',
  'accounts.save',
  'accounts.switch_transport',
  'accounts.update',
  'ai.generate',
  'ai.providers',
  'ai.set_endpoint_key',
  'aliases.add',
  'aliases.discover',
  'aliases.dismiss',
  'aliases.list',
  'aliases.refresh',
  'aliases.remove',
  'app.release_commits',
  'app.release_notes',
  'bimi_logo',
  'body.classify_links',
  'body.info',
  'body.scan',
  'body.verdicts',
  'cache_attachment',
  'cached_attachment_path',
  'classification.cancel',
  'classification.override',
  'classification.reclassify_all',
  'classification.results',
  'classification.run',
  'classification.status',
  'classification.summary',
  'cleanup.preview',
  'cleanup.rules.get',
  'cleanup.run_now',
  'cleanup.status',
  'compose.check',
  'compose.receipts.remove_account',
  'compose.reply_context',
  'compose.send',
  'compose.stage',
  'contacts_index.get',
  'counts.unread',
  'credentials.delete',
  'credentials.get',
  'credentials.save',
  'credentials.update',
  'delete_queue.cancel',
  'delete_queue.list',
  'delete_queue.run',
  'delete_queue.submit',
  'deleted.discard',
  'deleted.list',
  'deleted.recover',
  'dkim_key',
  'dns_mail_health',
  'drafts.list',
  'drafts.save',
  'export_attachments',
  'fetch_remote_asset',
  'folders.activity',
  'folders.status',
  'follow_up.create',
  'gravatar',
  'insights.aggregate',
  'insights.build',
  'insights.messages',
  'insights.release',
  'insights.status',
  'insights_begin_snapshot',
  'insights_read_page',
  'insights_release_snapshot',
  'learning.delete_rule',
  'learning.export',
  'learning.import',
  'learning.record_correction',
  'learning.rules',
  'learning.save_rule',
  'learning.stats',
  'lifecycle.deliver_tip',
  'lifecycle.reset_tips',
  'llm.cancel_download',
  'llm.classify',
  'llm.delete_model',
  'llm.download',
  'llm.list_models',
  'llm.load',
  'llm.status',
  'llm.unload',
  'load_graph_id_map',
  'logs.set_verbosity',
  'mail_search_cancel',
  'mail_search_start',
  'message.code',
  'message.signin_watch.claim',
  'message.signin_watch.start',
  'message.signin_watch.status',
  'message.signin_watch.stop',
  'messages.put_back',
  'messages.restore',
  'net.probe',
  'net.report',
  'net.status',
  'notify.arrival',
  'notify.decide',
  'ocr_recognize_lines',
  'people.contacts.names',
  'people.contacts.search',
  'people.contacts.top',
  'people.export_vcf',
  'people.import_vcf',
  'people.journal',
  'people.merge',
  'people.merge_preview',
  'people.messages',
  'people.owners',
  'people.proposals',
  'people.review.accept',
  'people.review.dismiss',
  'people.review.list',
  'people.senders',
  'people.split',
  'people.stats',
  'people.suggest',
  'people.undo',
  'pgp.import_key',
  'pgp.list_keys',
  'pgp.remove_key',
  'prefetch_attachments',
  'resolve_email_settings',
  'scheduled.create',
  'scheduled.send_now',
  'scheduled.suggest_tz',
  'search.suggest',
  'settings.get',
  'settings.patch',
  'settings.replace',
  'snooze.cancel',
  'snooze.create',
  'snooze.ensure_folder',
  'snooze.list',
  'snooze.reschedule',
  'storage.body_indexed_uids',
  'storage.fetch_mode_changed',
  'sync.context',
  'sync.events',
  'sync.now',
  'sync.probe',
  'sync.refresh',
  'sync.refresh_status',
  'sync.status',
  'sync.unwatch',
  'sync.wait',
  'sync.watch',
  'sync.watch_status',
  'tags.ensure',
  'tags.migrate_legacy',
  'tags.rename',
  'tags.set_color',
  'transfer.apply_config',
  'transfer.decrypt',
  'transfer.export',
  'transfer.phone_qr',
  'unsubscribe',
  'unsubscribe.history',
  'unsubscribe.senders',
  'views.export_attachments',
  'views.folders',
  'views.picker_members',
  'views.senders',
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
export async function send(command,args={}){
  return daemonCall(command,args);
}
