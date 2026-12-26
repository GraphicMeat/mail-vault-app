import React from 'react';
import ReactDOM from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import { bindDemoSettingsStore, bindDemoThemeStore, initializeDemoSession, installDemoGlobals } from './runtime.js';
import { demoLocaleFromLocation } from './locale.js';
import '../styles/index.css';
import './demo-shell.css';
import '../ui/workspace/mobile-settings.css';
import '../ui/workspace/mobile-lessons.css';
import '../preview/phone.css';
import '../styles/fold.css';
import '../ui/mail/index.css';
import { watchDuo } from '../mobile/duo.js';
import { watchDoubleClicks } from '../utils/doubleClickGuard.js';
import { installDeviceKeyboard } from './deviceKeyboard.js';

const query = new URLSearchParams(location.search);
if (query.get('layout') === 'phone') {
  document.documentElement.dataset.phonePreview = '';
}
// A device frame (mobile.html) passes the screen it stands for, as WebKit's window.screen reports
// it there. The demo then runs as the phone app does: the phone shell, no demo header, and the
// device profile (duo.js) reading that screen and the frame's size.
const screenSize = /^(\d+)x(\d+)$/.exec(query.get('screen') || '');
if (screenSize) {
  document.documentElement.dataset.shell = 'mobile';
  watchDuo({
    screen: { width: +screenSize[1], height: +screenSize[2] },
    get innerWidth() { return window.innerWidth; },
    get innerHeight() { return window.innerHeight; },
    addEventListener: (...args) => window.addEventListener(...args),
    removeEventListener: (...args) => window.removeEventListener(...args),
  }, document.documentElement);
  installDeviceKeyboard();
}

watchDoubleClicks();
const root = ReactDOM.createRoot(document.getElementById('root'));
initializeDemoSession()
  .then(() => {
    installDemoGlobals();
    // Both imports remain behind the hydration barrier. safeStorage captures
    // the Tauri invoke seam at module evaluation, so importing App or Shell
    // earlier would overwrite restored settings with the seed defaults.
    return Promise.all([import('../App.jsx'), import('./DemoShell.jsx'), import('../stores/settingsStore.js'), import('../stores/themeStore.js'), import('../services/workflows/bindStoreActions.js')]);
  })
  .then(async ([{ default: App }, { DemoShell }, { useSettingsStore }, { useThemeStore }]) => {
    const persist = useSettingsStore.persist;
    const themePersist = useThemeStore.persist;
    const awaitHydration = async candidate => {
      if (!candidate || candidate.hasHydrated?.()) return;
      await new Promise(resolve => {
        if (typeof candidate.onFinishHydration !== 'function') { resolve(); return; }
        candidate.onFinishHydration(() => resolve());
      });
    };
    await Promise.all([awaitHydration(persist), awaitHydration(themePersist)]);
    bindDemoSettingsStore(useSettingsStore);
    bindDemoThemeStore(useThemeStore);
    const { setLocale } = await import('../i18n/index.js');
    const explicitLocale = demoLocaleFromLocation();
    const persistedLocale = useSettingsStore.getState().language;
    await setLocale(explicitLocale || persistedLocale || 'en').catch(() => {});
    root.render(
      <React.StrictMode>
        <MotionConfig reducedMotion="user">
          {screenSize ? <App /> : <DemoShell><App /></DemoShell>}
        </MotionConfig>
      </React.StrictMode>,
    );
  })
  .catch(error => {
    // Storage is best effort; a failed IndexedDB must never leave a blank
    // demo. Globals are still installed before the fallback import.
    installDemoGlobals();
    import('../services/workflows/bindStoreActions.js')
      .then(() => import('../App.jsx'))
      .then(({ default: App }) => root.render(<App />)).catch(() => {});
    console.warn('[MailVault demo] bootstrap fallback', error);
  });
