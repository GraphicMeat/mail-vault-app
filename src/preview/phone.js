import React from 'react';
import {createRoot} from 'react-dom/client';
import {hydratePhone} from './storage';
import '../styles/index.css';
import './phone.css';

async function boot(){
  if(!window.__TAURI__?.core?.invoke)throw new Error('Open this preview in the MailVault mobile shell.');
  const saved=await hydratePhone();
  const {setLocale}=await import('../i18n/index.js');
  await setLocale(saved.language||navigator.language.split('-')[0]);
  await import('../services/workflows/bindStoreActions');
  const {connectPhone}=await import('./workspace');
  await connectPhone();
  const {default:App}=await import('../App.jsx');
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
  createRoot(document.getElementById('root')).render(React.createElement(AppErrorBoundary,null,React.createElement(App)));
  document.getElementById('splash')?.remove();
}
boot().catch(error=>{
  console.error('Phone startup failed',error);
  const splash=document.getElementById('splash');
  splash.classList.add('splash-stuck');
  splash.querySelector('h1').textContent=error.message||String(error);
  splash.querySelector('button')?.addEventListener('click',()=>location.reload());
});
