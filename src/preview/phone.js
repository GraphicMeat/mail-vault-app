import React from 'react';
import {createRoot} from 'react-dom/client';
import { daemonCall } from '../mobile/transport';
import {hydratePhone} from './storage';
import '../styles/index.css';
import '../ui/workspace/mobile-settings.css';
import '../ui/workspace/mobile-lessons.css';
import './phone.css';
import '../styles/fold.css';
import '../ui/mail/index.css';
import { watchCameraSide, watchLateSize, watchPhoneViewport } from './phoneViewport';
import { setDeviceModel, watchDuo } from '../mobile/duo';
import { watchTapHaptics } from '../mobile/haptics';
import { loadMobileLocale, pickLocale, t } from '../mobile/i18n';
import { watchSwipeBack, watchSystemBack } from './swipeBack';
import { watchLongPress } from './longPress';
import { watchDoubleClicks } from '../utils/doubleClickGuard';
import { watchOffscreenAnimations } from '../utils/offscreenAnimations';
import { watchTapFocus } from './tapFocus';
import { wrapGlobal } from './shell';

// Before any desktop module reads it: desktop shell commands answer through the phone's bridge.
wrapGlobal();

async function boot(){
  document.documentElement.dataset.phonePreview = '';
  watchLateSize(window, document.documentElement);
  watchDuo(window, document.documentElement);
  watchCameraSide(window, document.documentElement);
  watchPhoneViewport(window.visualViewport, document.documentElement);
  watchTapHaptics();
  watchSwipeBack();
  watchDoubleClicks();
  watchOffscreenAnimations();
  watchTapFocus();
  if (/Android/.test(navigator.userAgent)) watchSystemBack();
  else watchLongPress();
  if(!window.__TAURI__?.core?.invoke)throw new Error('MailVault could not connect to the mobile engine.');
  const log = payload => window.__TAURI__.core.invoke('mobile_log', {
    line: 'MV_MOBILE ' + JSON.stringify(payload),
  }).catch(() => {});
  // The model names the Duo (iPhone19,4); the screen size is only the fallback guess.
  window.__TAURI__.core.invoke('mobile_device_model').then(setDeviceModel, () => {});
  daemonCall('mobile.ping').then(ping => log({ ping }), () => log({ error: 'ping' }));
  const saved=await hydratePhone();
  const {setLocale}=await import('../i18n/index.js');
  await setLocale(saved.language||pickLocale(navigator.languages));
  await import('../services/workflows/bindStoreActions');
  const {connectPhone}=await import('./workspace');
  log({ startup: 'workspace' });
  await connectPhone();
  const {ShakeUndo,watchShake}=await import('./shake');
  watchShake();
  const {default:App}=await import('../App.jsx');
  const {installAlerts,AppAlerts}=await import('../components/ui/AppAlerts');
  installAlerts();
  const {AppErrorBoundary}=await import('../components/AppErrorBoundary');
  const {useThemeStore}=await import('../stores/themeStore');
  const {useSettingsStore}=await import('../stores/settingsStore');
  const {applyAppFont}=await import('../utils/appFont');
  useThemeStore.getState().initTheme();
  const apply=s=>{
    applyAppFont(s.appFont);
    document.documentElement.style.fontSize=16*(s.textScale||1)+'px';
  };
  apply(useSettingsStore.getState());
  useSettingsStore.subscribe((s,prev)=>{
    if(s.language!==prev.language)setLocale(s.language);
    if(s.appFont!==prev.appFont||s.textScale!==prev.textScale)apply(s);
  });
  // A build constant (vite.mobile.config.js): a shipping bundle has neither the branch nor the module.
  if(import.meta.env.MV_PERF_GATE==='1')import('./deviceHooks').then(m=>m.runDeviceHooks(new URLSearchParams(location.search),log)).catch(error=>log({error:String(error)}));
  createRoot(document.getElementById('root')).render(React.createElement(AppErrorBoundary,null,React.createElement(App),React.createElement(AppAlerts),React.createElement(ShakeUndo)));
}
boot().catch(async error=>{
  console.error('Phone startup failed',error);
  // The desktop catalog may be what failed; this one stands alone.
  await loadMobileLocale();
  const splash=document.getElementById('splash');
  splash.querySelector('button').hidden=false;
  splash.querySelector('button').textContent=t('chunkError.reload');
  splash.querySelector('h1').textContent=t('chunkError.startFailed');
});
