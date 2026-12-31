// The engine owns mobile preferences. Never copy account credentials or the
// desktop daemon's settings document into web storage.
import {emit} from '@tauri-apps/api/event';
import {daemonCall,requestNotificationPermission} from '../mobile/transport';
import {readAccountGroups} from '../mobile/accountGroups';
import {PREF_DEFAULTS,readSidebarPrefs} from '../mobile/prefs';
import {takeNotifyEdits} from '../stores/notifyEdits';
import {endpointIsOnDevice} from '../utils/aiEndpoint';

const stores = new Map();
let queue = Promise.resolve();
let writable = false;
let failure;
const settingsKey='mailvault-settings',themeKey='mailvault-theme';
const themeFields = ['theme', 'palette', 'customPalette'];

// Each account's send-as settings, kept in the engine's account settings (`aliases` with their
// source and own signature, `dismissedAliases`, `sendAs`): the desktop store's maps by account id.
const SENDING={aliases:'aliases',dismissedAliases:'dismissedAliases',sendAsAddresses:'sendAs'};
// How each account looks and signs, the same way. An account without one is not in the store's map;
// leaving the map clears the engine's (`null`, the display name's is blank: the address).
const LOOKS={signatures:'signature',displayNames:'displayName',accountColors:'color',accountImages:'image',hiddenAccounts:'hidden'};
// The user's choices in the shared settings store that the engine has no row for: one engine
// preference, `sharedSettings`, holds those that are not at their default. settingsKept.test.js
// fails until a new store key is placed here, mapped, or named as not the phone's.
export const SHARED_SETTINGS=['customCategories','notesHiddenAccounts','lastComposeIdentity','foldedAccounts','pinnedFolders',
  'defaultSignatureEnabled','undoSendEnabled','undoSendDelay','autoSaveDrafts','autoSaveInterval','spellcheckEnabled','composeContextVisible',
  'socialExport','listTimelineVisible','hideViewMailByMailbox','hideViewMailByAccount','explorerPaths','viewOverrides','viewNotifications','insightsPreferences',
  'dismissedQuickReplyThreads','threadReaderLayout','emailRowHighlight','viewsSectionCollapsed','viewFoldersOpen','recentSearchesCollapsed',
  'expandedFolders','listPaneSize','listPaneHeight','viewerPaneSize','searchOperatorsHintSeen','localMailLabels','localMailLabelAssignments',
  'keyboardShortcuts','keyboardShortcutsEnabled','tipMessages','tipsStartedAt','tipsDone','lessonLeaveAsked','linkAlerts','trackerAlerts',
  'transferHoverEnabled','bubblesLift','connectionAlertsShownAt'];
// Stores with a document of their own: bookmarks, privacy mode and the Focus session. Each is kept
// whole under its name, beside the shared settings. The unfinished compose windows
// (composeSession.js) are not: the engine saves the phone's drafts itself.
export const OTHER_STORES=['mailvault-keep','mailvault-privacy','mailvault-focus'];
const OWN_KEYS=new Set([...Object.keys(PREF_DEFAULTS),...SHARED_SETTINGS,'language','aiSettings','emailTemplates','notificationSettings','accountGroupList']);
/** Of settings coming from or going to another device (services/workflows/copySettings.js), those the
 * phone keeps, with a value it takes: the engine refuses a whole write for one it does not. */
export async function phoneSettings(settings){
  const out=Object.fromEntries(Object.entries(settings).filter(([key])=>OWN_KEYS.has(key)));
  const ai=out.aiSettings;
  // The phone's one provider is an endpoint, and one on the computer itself is not reached from here.
  if(ai&&(ai.provider!=='endpoint'||!ai.endpointUrl?.trim()||endpointIsOnDevice(ai.endpointUrl)))delete out.aiSettings;
  const sound=out.notificationSettings?.sound;
  const prefs=Object.fromEntries(Object.keys(PREF_DEFAULTS).filter(key=>key in out).map(key=>[key,out[key]]));
  const {refused=[]}=await daemonCall('mobile.prefs.check',{...prefs,...(sound?{mailChime:sound}:{})});
  for(const key of refused)delete out[key];
  if(refused.includes('mailChime')){
    const {sound:_sound,...rest}=out.notificationSettings;
    out.notificationSettings=rest;
  }
  return out;
}
// What `sharedSettings` holds, as last read or written: it is replaced whole on each write.
let shared={};
// An account's daily limits (Settings > Data Usage): the engine warns and pauses by its own row.
async function readLimits(){
  let reply=null;
  try{reply=await daemonCall('mobile.dataUsage.get')}catch(error){console.warn('[storage] data limits not read:',error?.message||error)}
  return Object.fromEntries((reply?.accounts||[]).map(({accountId,limits,typed})=>[accountId,limitsOf({...limits,...typed})]));
}
const limitsOf=l=>({capEnabled:l?.capEnabled===true,warnEnabled:l?.warnEnabled!==false,
  dailyDownLimitBytes:l?.dailyDownLimitBytes??null,dailyUpLimitBytes:l?.dailyUpLimitBytes??null});
const NOTIFY={enabled:'notify',folders:'notifyFolders',quietHours:'quietHours'};
// Fetch the notification rules with the account's sending identities. If one
// account disappears during startup, keep the others' settings intact.
async function readAccounts(){
  const out={aliases:{},dismissedAliases:{},sendAsAddresses:{},rules:{},...Object.fromEntries(Object.keys(LOOKS).map(k=>[k,{}]))};
  try {
    const accounts=(await daemonCall('mobile.accounts.list'))?.accounts||[];
    await Promise.all(accounts.map(async a=>{
      try {
        const s=await daemonCall('mobile.accountSettings.get',{accountId:a.id});
        if(!s)return;
        for(const [field,name] of Object.entries(SENDING))out[field][a.id]=s[name];
        for(const [field,name] of Object.entries(LOOKS)){
          // The engine names an account without a name after its address.
          if(s[name]&&!(name==='displayName'&&s[name]===a.email))out[field][a.id]=s[name];
        }
        out.rules[a.id]={
          enabled:s.notify!==false,
          folders:Array.isArray(s.notifyFolders)?s.notifyFolders:['INBOX'],
          quietHours:s.quietHours??null,
        };
      } catch (error) {
        console.warn('[storage] account settings not read:', error?.message || error);
      }
    }));
  } catch (error) {
    console.warn('[storage] accounts not read:', error?.message || error);
  }
  return out;
}

// Private history lives only in mobile.db. Skip unsafe or oversized entries
// before writing so one pasted query cannot prevent other preferences saving.
// Keep the history bounds aligned with settings.rs and the shared store.
const utf8 = new TextEncoder();
const filterTypes = new Set(['sender', 'folder', 'dateRange', 'hasAttachments']);
const historyText = value => typeof value === 'string' && value.trim() &&
  !/[\r\n\0]/.test(value) && value.length <= 4096 && utf8.encode(value).length <= 4096;
function filterRecord(entry) {
  return entry && filterTypes.has(entry.type) && historyText(entry.value) &&
    Number.isSafeInteger(entry.timestamp) && entry.timestamp >= 0 && Object.keys(entry).length === 3;
}
function boundedHistory(value, max, valid) {
  const entries = [];
  let bytes = 2; // JSON brackets
  if (Array.isArray(value)) for (const entry of value) {
    if (!valid(entry)) continue;
    bytes += utf8.encode(JSON.stringify(entry)).length + (entries.length ? 1 : 0);
    if (bytes > 512 * 1024) break;
    entries.push(entry);
    if (entries.length === max) break;
  }
  return entries;
}
function searchPrefs(state) {
  const number = (key, min, max) => Number.isInteger(state[key]) && state[key] >= min && state[key] <= max
    ? state[key] : PREF_DEFAULTS[key];
  const searchHistoryLimit = number('searchHistoryLimit', 20, 500);
  return {
    searchHistoryLimit,
    filterHistoryPeriodDays: number('filterHistoryPeriodDays', 30, 365),
    topFiltersLimit: number('topFiltersLimit', 1, 50),
    emailListGrouping: state.emailListGrouping === 'sender' ? 'sender' : PREF_DEFAULTS.emailListGrouping,
    searchHistory: boundedHistory(state.searchHistory, searchHistoryLimit, historyText),
    filterUsageHistory: boundedHistory(state.filterUsageHistory, 1000, filterRecord),
  };
}

/** After an import wrote settings: read them back into the settings and theme stores and the locale. */
export async function reloadPhoneSettings() {
  const { useSettingsStore } = await import('../stores/settingsStore');
  const { useThemeStore } = await import('../stores/themeStore');
  const { useKeepStore } = await import('../stores/keepStore');
  const { usePrivacyStore } = await import('../stores/privacyStore');
  const { useFocusStore } = await import('../stores/focusStore');
  const { setLocale } = await import('../i18n');
  const saved = await hydratePhone();
  await Promise.all([useSettingsStore, useThemeStore, useKeepStore, usePrivacyStore, useFocusStore].map(store => store.persist.rehydrate()));
  if (saved.language) await setLocale(saved.language);
}

export async function hydratePhone() {
  const [values,prefs,ai,{rules,...sendAs},transferLimits] = await Promise.all([daemonCall('mobile.settings.get'),daemonCall('mobile.prefs.get'),
    Promise.resolve(daemonCall('mobile.ai.status')).catch(()=>null),readAccounts(),readLimits()]);
  const settings = {onboardingComplete:values.onboardingComplete,...sendAs,transferLimits};
  // Desktop's Settings > AI: the phone's one provider, an endpoint. `endpointConsented` is the
  // engine's record of a review of this URL.
  const pref=key=>prefs[key]??PREF_DEFAULTS[key];
  settings.aiSettings={enabled:!!pref('aiEnabled'),provider:'endpoint',endpointUrl:pref('aiEndpointUrl'),endpointModel:pref('aiEndpointModel'),
    skipPreview:!!pref('aiSkipPreview'),endpointConsented:!!ai?.reviewed};
  settings.notificationSettings={
    enabled:values.notifications==='on',
    showPreview:values.notificationPreview!==false,
    // `notificationSound`: a background notification's sound, which the engine reads.
    sound:prefs.notificationSound===false?'none':pref('mailChime'),
    accounts:rules,
    importantSenders:Array.isArray(prefs.importantSenders)?prefs.importantSenders:[],
  };
  if(values.language)settings.language=values.language;
  const theme={};
  for(const key of Object.keys(PREF_DEFAULTS)){
    if(key in prefs && key!=='mailChime')(themeFields.includes(key)?theme:settings)[key]=prefs[key];
  }
  Object.assign(settings, searchPrefs(prefs));
  for(const key of SHARED_SETTINGS)if(prefs.sharedSettings&&key in prefs.sharedSettings)settings[key]=prefs.sharedSettings[key];
  shared=prefs.sharedSettings||{};
  for(const name of OTHER_STORES){
    if(shared[name])stores.set(name,JSON.stringify(shared[name]));
    else stores.delete(name);
  }
  // The engine keeps a template's name and text (a desktop import writes them); the store adds an id.
  settings.emailTemplates=(Array.isArray(prefs.templates)?prefs.templates:[]).map((t,i)=>({id:`template-${i}`,name:t?.name??'',body:t?.body??''}));
  // The desktop fresh-install preset hides Views. Respect the phone's own pick.
  settings.sidebarHidden=prefs.sidebarHidden??PREF_DEFAULTS.sidebarHidden;
  Object.assign(settings,readSidebarPrefs(prefs));
  const {list,members}=readAccountGroups(prefs);
  const attributes=field=>Object.fromEntries(list.filter(g=>g[field]).map(g=>[g.name.toLocaleLowerCase(),g[field]]));
  settings.accountGroups=members;
  settings.accountGroupList=list.map(g=>g.name);
  settings.accountGroupColors=attributes('color');
  settings.accountGroupIcons=attributes('icon');
  settings.collapsedAccountGroups=Object.fromEntries(list.filter(g=>g.collapsed).map(g=>[g.name,true]));
  // The engine's `theme` is the pick ('system' | 'light' | 'dark'): the theme store's `themeMode`.
  theme.themeMode=['system','light','dark'].includes(theme.theme)?theme.theme:'system';
  if(theme.themeMode==='system')theme.theme=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';
  stores.set(settingsKey,JSON.stringify({state:settings,version:23}));
  stores.set(themeKey,JSON.stringify({state:theme,version:0}));
  writable=true;
  return settings;
}

// The theme store draws `theme` and keeps the pick in `themeMode`; the engine stores the pick.
function enginePrefs(name,state){
  if(name===themeKey)return state.themeMode?{...state,theme:state.themeMode}:state;
  const list=(state.accountGroupList||[]).map(name=>{
    const key=name.toLocaleLowerCase();
    return {name,color:state.accountGroupColors?.[key],icon:state.accountGroupIcons?.[key],
      collapsed:!!state.collapsedAccountGroups?.[name]};
  });
  const ai=state.aiSettings||{};
  return {...state,
    ...(state.notificationSettings?.sound && {mailChime:state.notificationSettings.sound}),
    accountGroups:{list,members:state.accountGroups||{}},
    ...(state.emailTemplates && {templates:state.emailTemplates.map(({name,body})=>({name,body}))}),
    ...(state.aiSettings?{aiEnabled:!!ai.enabled,aiEndpointUrl:ai.endpointUrl??'',aiEndpointModel:ai.endpointModel??'',aiSkipPreview:!!ai.skipPreview}:{})};
}
// Patch only changed fields. In particular, re-sending a default folder list
// while changing quiet hours would drop the engine's other watched folders.
function accountWrites(before,after){
  const writes={};
  for(const [field,name] of Object.entries(SENDING)){
    if(!(field in before)||!(field in after))continue;
    for(const [id,value] of Object.entries(after[field]||{})){
      if(value!==undefined&&JSON.stringify(before[field]?.[id])!==JSON.stringify(value))(writes[id]??={})[name]=value;
    }
  }
  for(const [field,name] of Object.entries(LOOKS)){
    if(!(field in before)||!(field in after))continue;
    for(const id of new Set([...Object.keys(before[field]||{}),...Object.keys(after[field]||{})])){
      const value=after[field]?.[id]??(name==='displayName'?'':null);
      if(JSON.stringify(before[field]?.[id])!==JSON.stringify(value))(writes[id]??={})[name]=value;
    }
  }
  for(const [id,rule] of Object.entries(after.notificationSettings?.accounts||{})){
    // The store fills a rule the engine could not read with defaults, so a
    // diff cannot tell an edit from a default: send exactly the edited fields.
    const edited=takeNotifyEdits(id);
    const previous=before.notificationSettings?.accounts?.[id]??{};
    for(const [field,name] of Object.entries(NOTIFY)){
      const value=rule?.[field];
      if(value===undefined)continue;
      if(edited?!edited.has(field):JSON.stringify(previous[field])===JSON.stringify(value))continue;
      // The time field can briefly be blank while the user is editing it.
      if(field==='quietHours'&&value&&(!value.start||!value.end))continue;
      (writes[id]??={})[name]=value;
    }
  }
  return writes;
}
async function commit(name,rawBefore,rawAfter) {
  const before=enginePrefs(name,rawBefore),after=enginePrefs(name,rawAfter);
  const delta={};
  // One refused write must not drop the others: keep going, report the first.
  let failed;
  const write=async(method,params)=>{try{await daemonCall(method,params)}catch(error){failed??=error}};
  if(name===settingsKey){
    // The native notification renderer reads this separately from prefs.
    // Save privacy changes even if another preference or permission fails.
    const {showPreview,importantSenders}=after.notificationSettings||{};
    if(typeof showPreview==='boolean'&&showPreview!==before.notificationSettings?.showPreview){
      await write('mobile.settings.set',{notificationPreview:showPreview});
    }
    if(Array.isArray(importantSenders)&&JSON.stringify(importantSenders)!==JSON.stringify(before.notificationSettings?.importantSenders)){
      delta.importantSenders=importantSenders;
    }
  }
  // A preference never saved is missing from `before`: compare it with the store's own default, so
  // the first change of it is written and a default nobody touched is not.
  const store=name===themeKey
    ? (await import('../stores/themeStore')).useThemeStore
    : (await import('../stores/settingsStore')).useSettingsStore;
  const initial=store.getInitialState?.()??{};
  for(const key of Object.keys(PREF_DEFAULTS)){
    if(themeFields.includes(key)!==(name===themeKey)||!(key in after))continue;
    const known=key in before||key in initial;
    const old=key in before?before[key]:initial[key];
    if(known&&JSON.stringify(old)!==JSON.stringify(after[key]))delta[key]=after[key];
  }
  if(name===settingsKey){
    // Only what is not at its default, so a default the app changes later still reaches the phone.
    const chosen=state=>Object.fromEntries(SHARED_SETTINGS.filter(k=>k in state&&JSON.stringify(state[k])!==JSON.stringify(initial[k])).map(k=>[k,state[k]]));
    const next=chosen(rawAfter);
    if(JSON.stringify(chosen(rawBefore))!==JSON.stringify(next)){
      delta.sharedSettings=shared={...Object.fromEntries(OTHER_STORES.filter(k=>k in shared).map(k=>[k,shared[k]])),...next};
    }
  }
  if('mailChime' in delta)delta.notificationSound=delta.mailChime!=='none';
  const trimSearches = delta.searchHistoryLimit < before.searchHistoryLimit;
  if (name === settingsKey && ('searchHistory' in delta || 'filterUsageHistory' in delta || trimSearches)) {
    const next = searchPrefs(rawAfter);
    if ('searchHistory' in delta || trimSearches) delta.searchHistory = next.searchHistory;
    if ('filterUsageHistory' in delta) delta.filterUsageHistory = next.filterUsageHistory;
  }
  if(Object.keys(delta).length)await write('mobile.prefs.set',delta);
  if(name!==settingsKey){
    if(failed)throw failed;
    return;
  }
  const settings={};
  for(const key of ['language','onboardingComplete']){
    if(key in after && before[key]!==after[key])settings[key]=after[key];
  }
  const enabled=after.notificationSettings?.enabled;
  if(enabled!=null && enabled!==before.notificationSettings?.enabled){
    if(enabled && !(await requestNotificationPermission()).granted){
      const i18n=await import('../i18n');
      failed??=new Error(i18n.t('mobile.settings.notifyDenied'));
      store.getState().setNotificationEnabled(false);
    }else settings.notifications=enabled?'on':'off';
  }
  if(Object.keys(settings).length)await write('mobile.settings.set',settings);
  let limited=false;
  for(const [accountId,entry] of Object.entries(rawAfter.transferLimits||{})){
    const next=limitsOf(entry);
    if(JSON.stringify(limitsOf(rawBefore.transferLimits?.[accountId]))===JSON.stringify(next))continue;
    await write('mobile.dataUsage.set',{accountId,...next});
    limited=true;
  }
  // The page asks again what applies now (services/accountPolicy.js), as after the daemon's write.
  if(limited)await emit('settings-changed').catch(()=>{});
  for(const [accountId,values] of Object.entries(accountWrites(rawBefore,rawAfter)))await write('mobile.accountSettings.set',{accountId,values});
  if(failed)throw failed;
}
export const safeStorage={
  getItem:name=>stores.get(name)??null,
  setItem(name,value){
    const previous=stores.get(name);
    stores.set(name,value);
    if(!writable)return;
    let write;
    if(OTHER_STORES.includes(name)){
      if(previous===value)return;
      write=()=>daemonCall('mobile.prefs.set',{sharedSettings:shared={...shared,[name]:JSON.parse(value)}});
    }else if(previous&&[themeKey,settingsKey].includes(name)){
      write=()=>commit(name,JSON.parse(previous).state,JSON.parse(value).state);
    }else return;
    queue=queue.then(write).catch(error=>{
      failure=error;
      window.dispatchEvent(new CustomEvent('aria-phone-error',{detail:error.message}));
    });
  },
  removeItem:name=>stores.delete(name)
};
export const safeStorageWritable=()=>writable;
export function setSafeStorageWriteEnabled(on){writable=on}
export function registerPersistedStore(){return ()=>{}}
export async function flushSafeStorage(){await queue;if(failure){const error=failure;failure=null;throw error}}
