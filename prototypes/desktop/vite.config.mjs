import settingsDemo from './settingsDemo.mjs';
import platform from './platform.mjs';
import { resolve } from 'node:path';
import demo from '../../vite.demo.config.js';
import { pdfjsAssets } from '../../scripts/vite-pdfjs-assets.mjs';
import sidebar from './sidebar.mjs';
import reader from './reader.mjs';
import list from './list.mjs';
import search from './search.mjs';
import devices from './devices.mjs';
import duo from './duo.mjs';
import sounds from './sounds.mjs';
import prefsFix from './prefsFix.mjs';
import featureFix from './featureFix.mjs';
import accountsFix from './accountsFix.mjs';
import systemFix from './systemFix.mjs';
import mobileAccounts from './mobileAccounts.mjs';
import mobileStorage from './mobileStorage.mjs';
import { patch } from './patch.mjs';

const root = resolve('prototypes/desktop');
const local = (file) => resolve(root, file);
const workspace = {
  name: 'desktop-preview',
  enforce: 'pre',
  transform(code, id) {
    if (id.endsWith('/src/components/SettingsPage.jsx')) {
      // This browser session shares one viewport. Keep the form mounted
      // when expanding Settings, including unsaved edits and search focus.
      const start = code.indexOf("aria-label={t('settingsPage.detach')}");
      const end = code.indexOf('<Maximize2', start);
      if (start < 0 || end < 0) this.error('Settings window controls changed.');
      return (
        code.slice(0, start) +
        `aria-label="Toggle full size" title="Toggle full size"
        onClick={event => event.currentTarget.closest('.settings-window').toggleAttribute('data-maximized')}>
        ` +
        code.slice(end)
      );
    }
    if (!id.endsWith('/src/hooks/useSettingsWindow.js')) return;
    return patch(code, id, [
      'useReducer(transition, INITIAL_STATE)',
      `useReducer(transition, INITIAL_STATE, state => {
      const url = new URLSearchParams(location.search);
      const tab = url.get("settings");
      // "index": Settings opened at its list of pages, as its button opens it.
      return tab ? transition(state, {type:"open", tab: tab === "index" ? null : tab, section:url.get("section"),labelKey:url.get("label"),sessionAdvanced:url.get('tier')!=='regular'}) : state;
    })`,
    ]);
  },
  resolveId(source, importer) {
    if (importer === resolve('src/demo/main.jsx') && source === './DemoShell.jsx')
      return local('Desktop.jsx');
    if (importer === resolve('src/services/storeBilling.js') && source === '../mobile/transport')
      return local('store.js');
    if (importer === resolve('src/demo/runtime.js') && source === './backend.js') return local('backend.js');
    if (importer?.startsWith(resolve('src/demo') + '/') && source === './workspaceProfile.js')
      return local('profile.js');
  },
};
export default {
  ...demo,
  root,
  base: './',
  cacheDir: local('.cache'),
  plugins: [
    workspace,
    devices,
    list,
    reader,
    sidebar,
    search,
    settingsDemo,
    duo,
    sounds,
    prefsFix,
    featureFix,
    accountsFix,
    systemFix,
    mobileAccounts,
    mobileStorage,
    platform,
    ...demo.plugins,
    pdfjsAssets(),
  ],
  define: { ...demo.define, 'import.meta.env.ARIA_PHONE': 'false' },
  server: {
    host: '127.0.0.1',
    port: 5199,
    strictPort: true,
    fs: { allow: [process.cwd(), resolve('node_modules')] },
  },
  build: {
    ...demo.build,
    outDir: local('dist'),
    rollupOptions: { ...demo.build.rollupOptions, input: local('index.html') },
  },
};
