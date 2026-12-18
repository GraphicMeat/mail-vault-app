// The engine owns mobile preferences. Never copy account credentials or the
// desktop daemon's settings document into web storage.
import {daemonCall,requestNotificationPermission} from '../mobile/transport';
import {readAccountGroups} from '../mobile/accountGroups';
import {PREF_DEFAULTS} from '../mobile/prefs';

const stores = new Map();
let queue = Promise.resolve();
let writable = false;
let failure;
const settingsKey='mailvault-settings',themeKey='mailvault-theme';
const themeFields = ['theme', 'palette', 'customPalette'];

export async function hydratePhone() {
  const [values,prefs] = await Promise.all([daemonCall('mobile.settings.get'),daemonCall('mobile.prefs.get')]);
  const settings = {onboardingComplete:values.onboardingComplete,notificationSettings:{enabled:values.notifications==='on'}};
  if(values.language)settings.language=values.language;
  const theme={};
  for(const key of Object.keys(PREF_DEFAULTS)){
    if(key in prefs)(themeFields.includes(key)?theme:settings)[key]=prefs[key];
  }
  // The desktop fresh-install preset hides Views. Respect the phone's own pick.
  settings.sidebarHidden=prefs.sidebarHidden??PREF_DEFAULTS.sidebarHidden;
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
  return {...state,accountGroups:{list,members:state.accountGroups||{}}};
}
async function commit(name,rawBefore,rawAfter) {
  const before=enginePrefs(name,rawBefore),after=enginePrefs(name,rawAfter);
  const delta={};
  for(const key of Object.keys(PREF_DEFAULTS)){
    if(themeFields.includes(key)!==(name===themeKey)||!(key in after))continue;
    if(key in before && JSON.stringify(before[key])!==JSON.stringify(after[key]))delta[key]=after[key];
  }
  if(Object.keys(delta).length)await daemonCall('mobile.prefs.set',delta);
  if(name!==settingsKey)return;
  const settings={};
  for(const key of ['language','onboardingComplete']){
    if(key in after && before[key]!==after[key])settings[key]=after[key];
  }
  const enabled=after.notificationSettings?.enabled;
  if(enabled!=null && enabled!==before.notificationSettings?.enabled){
    if(enabled && !(await requestNotificationPermission()).granted)throw new Error('Notifications permission denied');
    settings.notifications=enabled?'on':'off';
  }
  if(Object.keys(settings).length)await daemonCall('mobile.settings.set',settings);
}
export const safeStorage={
  getItem:name=>stores.get(name)??null,
  setItem(name,value){
    const previous=stores.get(name);
    stores.set(name,value);
    if(!writable||!previous||![themeKey,settingsKey].includes(name))return;
    queue=queue.then(()=>commit(name,JSON.parse(previous).state,JSON.parse(value).state)).catch(error=>{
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
