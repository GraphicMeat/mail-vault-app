// ── The phone's shell bridge ─────────────────────────────────────────────────────────────────
// The desktop UI calls the desktop shell's Tauri commands (src-tauri); the phone shell
// (src-tauri-mobile) has its own few. Each command desktop code invokes is answered here through
// `SHELL`, or is listed in `SHELL_DESKTOP_ONLY` (no phone counterpart by design) or `SHELL_MISSING`
// (none yet), the same way preview/transport.js bridges daemon methods. `shellCoverage.test.js`
// fails when an invoked command is in none of them, or a mapping names a command or engine method
// that does not exist.
//
// Desktop code reaches the shell three ways, all routed through `shellCall`:
// - the transport's `send` (services/transport.js is ported to preview/transport.js),
// - the live `window.__TAURI__.core.invoke` (`wrapGlobal`, from phone.js),
// - `import { invoke } from '@tauri-apps/api/core'` (the phone build points it at this module).
// `@tauri-apps/plugin-shell` is pointed here too, for its `open`.
// A command the registry does not answer goes to the shell unchanged: the phone's own
// (`daemon_rpc`, `mobile_*`, plugins) never touch it.
//
// A `SHELL` entry: `{to, params, reply}` (`to` a phone shell command or a `mobile.*` engine
// method; `params` and `reply` reshape, each optional), or a function answering it itself.
import { invoke as coreInvoke } from '@tauri-apps/api/core';
import { daemonCall as rpc, DaemonError, openFile, shareFile } from '../mobile/transport';
export * from '@tauri-apps/api/core';

const unsupported=command=>new DaemonError('Unavailable on mobile: '+command,'UNSUPPORTED');
// What the folder picker answers on the phone: an export's files go to the share sheet, which
// asks where. `attachment_export_start` ignores it.
export const SHARE_SHEET='share-sheet';

export const SHELL={
  'preview_notification_sound': async ({sound}) => (await import('../utils/mailChime')).playChime(sound),
  'read_logs':{to:'mobile.logs.get',params:p=>({lines:p.lines}),reply:r=>r.text},
  'clear_logs':{to:'mobile.logs.clear',params:()=>({}),reply:()=>null},
  // Settings > Data Usage. Graph and JMAP accounts are listed `measured: false`.
  'get_transfer_stats':{to:'mobile.dataUsage.get',params:()=>({}),reply:r=>({accounts:Object.fromEntries(r.accounts.map(
    ({accountId,today,week,month,year,measured,paused})=>[accountId,{today,week,month,year,measured,paused}]))})},
  'log_from_frontend':{to:'mobile_log',params:p=>({line:String(p.message??'')})},
  'mobile_default_mail_settings':{to:'mobile_default_mail_settings',params:()=>({})},
  'take_pending_mailto':{to:'mobile_mailto_take',params:()=>({})},
  'take_pending_activation':{to:'mobile_activation_take',params:()=>({})},
  'set_app_icon':{to:'mobile_app_icon',params:p=>({icon:p.icon})},
  // net.probe's answer: the engine has no probe of its own.
  'check_network_connectivity':async()=>navigator.onLine,
  'plugin:dialog|open':async p=>{
    if(p?.options?.directory)return SHARE_SHEET;
    throw unsupported('plugin:dialog|open');
  },
  // The export job's daemon method, on the phone bridge (`people.export_vcf` shares the file).
  'attachment_export_start':async p=>(await import('./transport')).daemonCall(p.method,p.params),
};

// Desktop shell commands the phone has no counterpart for by design, by name; what replaces each.
export const SHELL_DESKTOP_ONLY=[
  // Ported modules, never loaded on the phone: services/transport.js and daemonClient.js
  // (preview/transport.js), stores/safeStorage.js (preview/storage.js), hooks/useEmailScheduler.js
  // (preview/startup.js; the engine sets the badge itself).
  /^daemon_rpc$/,/^(read|write)_settings_json$/,/^set_(badge_count|tray_accounts)$/,
  // Windows, menus, tray, dock, zoom, quitting and the login item: one full-screen web view.
  // Behavior, the viewers, compose and Export show no pop-out on the phone.
  /^open_(auxiliary|compose|email)_window$/,/^apply_menu_labels$/,/^set_menu_bar_visible$/,/^quit_app$/,
  /^set_zoom_capture$/,/^zoom_window$/,/^redraw_titlebar$/,/^set_text_scale$/,/^autostart_state$/,/^daemon_channel_notify$/,
  // The default mail app is the phone's system setting, and there is no login item: Behavior
  // and Daemon show neither on the phone.
  /^mailto_(default_status|make_default)$/,/^set_autostart$/,
  // Blood is a second program in the Mac bundle; its switch is hidden where interface_state does not answer.
  /^interface_(state|choose)$/,
  // The phone updates through its app store; no DMG, no update track.
  /^check_for_updates_now$/,/^set_update_track$/,/^install_pending_update$/,/^check_running_from_dmg$/,
  // Desktop storage: no Maildir (initBasic and keychain.js skip it on the phone; the engine keeps the archive), no backup folder
  // (Backup is a desktop-notice page), no accounts.json fallback (the bridge's accounts.* answer).
  /^get_app_data_dir$/,/^vault_(inspect_folder|reset)$/,/^backup_/,/^records_(call|start)$/,/^list_mailboxes$/,/^accounts_fallback$/,
  // The engine keeps the secrets: the bridge answers credentials.get with none, so the shell's own
  // keychain read is never tried.
  /^get_credentials$/,
  // Files: no save panel, no Finder. Each attachment goes to the system viewer or share sheet
  // (AttachmentBar -> preview/compose.js handOff), a message export too (exportSaver ->
  // shareExport), the transfer file (ExportModal -> shareTransfer) and the contacts file
  // (attachment_export_start); accounts come in by QR code (Import is not offered). No drag out,
  // no drop in.
  /^save_attachment_to$/,/^open_file$/,/^open_with_dialog$/,/^show_in_folder$/,/^read_file_base64$/,
  /^plugin:drag\|start_drag$/,/^read_dropped_files$/,
  // The Connection tab signs in again and leaves Graph through `nativeReconnect` and
  // `nativeSwitchToImap` (workspace.js): the engine keeps the grants.
  /^accounts_switch_transport$/,
  // Native notifications and the launch hand-offs (notification taps, billing links): the
  // engine notifies natively and the phone shell takes taps (mobile_notification_take).
  /^send_notification$/,/^take_(notification_open|notification_deletes)$/,
  // Desktop features: the archive (& back up) & delete jobs with their backup drive (as the daemon's
  // abd.*), cleanup rules (a desktop-notice page), the Mac App Store build's purchase check
  // (the phone's is the engine's), the GitHub star unlock, the spell checker's OS dictionary.
  /^abd_/,/^cleanup_run_now$/,/^store_premium_refresh$/,/^github_/,/^spellcheck_status$/,
  // The phone's engine is the billing client (preview/billing.js, mobile.premium.*).
  /^get_client_info$/,
  // Help's anonymous log is the desktop's; the phone's log is Settings > Logs (read_logs).
  /^read_anonymous_logs$/,
];

// Desktop shell commands the phone reaches but does not answer yet: each rejects as the shell does.
export const SHELL_MISSING=[];

export const shellPath=command=>{
  if(Object.hasOwn(SHELL,command))return 'phone';
  if(SHELL_MISSING.includes(command))return 'missing';
  if(SHELL_DESKTOP_ONLY.some(re=>re.test(command)))return 'desktopOnly';
  return null;
};

/** Answer `command` from the registry; `native(command, args)` reaches the phone shell. */
export async function shellCall(command,args,native){
  const entry=Object.hasOwn(SHELL,command)?SHELL[command]:null;
  if(!entry)return native(command,args);
  if(typeof entry==='function')return entry(args??{});
  const params=(entry.params||(p=>p))(args??{});
  const reply=entry.to.startsWith('mobile.')?await rpc(entry.to,params):await native(entry.to,params);
  return entry.reply?entry.reply(reply):reply;
}

export const invoke=(command,args,options)=>shellCall(command,args,(c,a)=>coreInvoke(c,a,options));

/** `open` of `@tauri-apps/plugin-shell`, which the phone build points here: every link desktop code
 * opens leaves for the system browser through the phone shell, which has no shell plugin. */
export const open=url=>coreInvoke('mobile_open_url',{url});

/** Route the live `window.__TAURI__.core.invoke` through the registry. Its namespace is frozen:
 * the object is replaced, keeping the rest of core. */
export function wrapGlobal(w=window){
  const core=w.__TAURI__?.core;
  if(!core?.invoke||core.phoneShell)return;
  const native=core.invoke;
  w.__TAURI__.core={...core,phoneShell:true,invoke:(command,args,options)=>shellCall(command,args,(c,a)=>native(c,a,options))};
}

/** Settings > Accounts > Export on the phone: the engine seals the accounts into a file the share
 * sheet takes, gone again once the sheet answers. */
export async function shareTransfer({password,accountIds}){
  let path=null;
  try{
    const reply=await rpc('mobile.transfer.export',{password,accountIds});
    if(!reply?.ok)throw new DaemonError(reply?.code||'E_TRANSFER',reply?.code||'E_TRANSFER');
    path=reply.path;
    await shareFile({path,name:reply.name,mime:'application/octet-stream'});
    return reply;
  }finally{
    if(path)await rpc('mobile.transfer.discard',{path}).catch(()=>{});
  }
}

const EXPORT_TYPES={png:'image/png',html:'text/html',eml:'message/rfc822'};
/** A message export on the phone (exportSaver): the engine writes the file where the share sheet
 * (`share`) or the system viewer takes it from. PNG, HTML and an archived message's .eml, the formats desktop
 * exports; any other file (an attachment beside one, a picture of a mail) as it is: `mime` 'application/octet-stream'. */
export async function shareExport(file,share){
  const mime=file.mime||EXPORT_TYPES[String(file.name).split('.').pop().toLowerCase()]||'application/octet-stream';
  const written=await rpc('mobile.export.file',{name:file.name,mime,base64:file.base64});
  await (share?shareFile:openFile)(written);
  return written;
}
