import { dirname, resolve, relative } from 'node:path';
import { patch } from './patch.mjs';

const hints = {
  en: 'Dark mail uses neutral text and backgrounds. Custom email colors override these defaults. You can switch individual messages to light.',
  de: 'Dunkle E-Mails verwenden neutrale Farben oder eigene E-Mail-Farben. Einzelne Nachrichten lassen sich hell anzeigen.',
  es: 'El correo oscuro usa colores neutros o los colores personalizados del correo. Puedes mostrar mensajes individuales en modo claro.',
  fr: 'Les e-mails sombres utilisent des couleurs neutres ou vos couleurs personnalisées. Chaque message peut passer en mode clair.',
  it: 'Le email scure usano colori neutri o personalizzati. Puoi visualizzare i singoli messaggi in modalità chiara.',
  'pt-BR':
    'Os e-mails escuros usam cores neutras ou personalizadas. Você pode ver cada mensagem no modo claro.',
  ja: 'ダーク表示のメールは中間色か指定したメールの色を使います。個別にライト表示に切り替えられます。',
  ko: '다크 모드에서는 무채색이나 사용자 지정 메일 색상을 사용합니다. 개별 메일을 밝게 볼 수 있습니다.',
  'zh-Hans': '深色邮件使用中性色或自定邮件颜色。你可以将单封邮件切换为浅色。',
};
export default {
  name: 'preview-platform',
  enforce: 'pre',
  resolveId(source, importer) {
    if (
      importer &&
      source.startsWith('.') &&
      resolve(dirname(importer), source.replace(/\.js$/, '')) === resolve('src/services/billingApi')
    )
      return resolve('prototypes/desktop/billing.js');
  },
  transform(code, id) {
    const file = relative(process.cwd(), id.split('?')[0]);
    if (file === 'src/services/bodyScan.js')
      return patch(code, file, [
        'return answer && holdOn ? { ...answer, holdKey, holding: !allowed } : answer;',
        `if(answer && holdOn && !allowed && answer.html.includes('alt="Studio swatch"')){
        return {...answer,holdKey,holding:true,html:answer.html.replace(/<img[^>]*alt="Studio swatch"[^>]*>/g,'')};
      }
      return answer && holdOn ? { ...answer, holdKey, holding: !allowed } : answer;`,
      ]);
    if (file === 'src/components/settings/BillingSettings.jsx')
      code = patch(
        code,
        file,
        [
          '<SettingsPageLayout ref={rootRef}>',
          `<SettingsPageLayout ref={rootRef}>
        <button type="button" className="lab-action" onClick={()=>window.dispatchEvent(new CustomEvent('demo-tests',{detail:'plans'}))}>Demo prices · Try purchases and restore</button>`,
        ],
        [
          'const handleSignIn = async (address = selectedEmail) => {',
          `const handleSignIn = async (address = selectedEmail) => { window.dispatchEvent(new CustomEvent('demo-tests',{detail:'plans'}));return;`,
        ],
      );
    if (file === 'src/components/settings/views/AiProvidersView.jsx')
      return patch(
        code,
        file,
        [
          '<SettingsPageLayout>',
          `<SettingsPageLayout>
       <button type="button" className="lab-action" onClick={()=>window.dispatchEvent(new CustomEvent('demo-tests',{detail:'ai'}))}>Try a sample rewrite · No provider is contacted</button>`,
        ],
        [
          /<input\s+type="password"[^>]+(?:=>[\s\S]*?)?\/>/,
          `<select aria-label={t('ai.settings.endpointKey')} className="settings-input" value={keyInput} onChange={event=>onKeyInput(event.target.value)}><option value="">Choose sample key</option><option value="demo">Demo key</option></select>`,
        ],
      );
    // The simulated system decides, not the one the browser runs on: a Linux browser previewing
    // Windows or an iPhone has text recognition.
    if (file === 'src/services/previewOcr.js')
      return patch(code, file, [
        "return /Macintosh|Mac OS X|Windows/i.test(ua || '');",
        "return ['ios', 'mac', 'windows'].includes(globalThis.__MV_MOBILE_OS__ || globalThis.__MV_PLATFORM__);",
      ]);
    // `?channel=store`: the app store sells Premium (store.js), as on a phone.
    if (file === 'src/utils/buildFlags.js')
      return patch(
        code,
        file,
        ['storeSells = () => ', 'storeSells = () => globalThis.__MV_STORE__ || '],
        // The gallery shows the free app's screens: only `?channel=store&gate=1` locks as a store build does.
        ['storeLocks = () => ', 'storeLocks = () => globalThis.__MV_GATE__ && '],
      );
    // Shortcut keys, the badge and Apple's AI model follow the simulated system.
    if (file === 'src/utils/shortcutParts.js')
      return patch(code, file, [
        /export const isMac = [^;]+;/,
        "export const isMac = () => globalThis.__MV_PLATFORM__ === 'mac';",
      ]);
    if (file === 'src/components/settings/WorkspaceSettings.jsx')
      code = patch(code, file, ['&& IS_LINUX', "&& globalThis.__MV_PLATFORM__==='linux'"]);
    if (file === 'src/components/settings/BehaviorSettings.jsx')
      code = patch(
        code,
        file,
        [/const isWindows = navigator[^;]+;/, "const isWindows=globalThis.__MV_PLATFORM__==='windows';"],
        [/const isMac = navigator[^;]+;/, "const isMac=globalThis.__MV_PLATFORM__==='mac';"],
        ['!IS_APPSTORE_BUILD &&', '!globalThis.__MV_STORE__ && !IS_APPSTORE_BUILD &&'],
        [
          'const checkForUpdatesNow = async () => {',
          "const checkForUpdatesNow = async () => { window.dispatchEvent(new CustomEvent('demo-tests',{detail:'check-update'}));return;",
        ],
      );
    if (file === 'src/components/SettingsPage.jsx')
      code = patch(code, file, [
        'const [subView, setSubView] = useState(null);',
        "const [subView, setSubView] = useState(initialSection==='config'?'config':null);",
      ]);
    if (file === 'src/components/Sidebar.jsx')
      return patch(code, file, [
        'const [showScheduled, setShowScheduled] = useState(false)',
        "const [showScheduled, setShowScheduled] = useState(()=>new URLSearchParams(location.search).get('action')==='scheduled')",
      ]);
    if (file === 'src/App.jsx') {
      code = patch(
        code,
        file,
        [
          'const [showAccountModal, setShowAccountModal] = useState(false)',
          "const [showAccountModal, setShowAccountModal] = useState(()=>new URLSearchParams(location.search).get('action')==='add')",
        ],
        // `?action=broken-compose`: compose's file is missing, as after an update under a running app.
        [
          "const ComposeModal = lazy(() => import(",
          "const ComposeModal = lazy(() => new URLSearchParams(location.search).get('action')==='broken-compose' ? Promise.reject(new Error('Failed to fetch dynamically imported module')) : import(",
        ],
        [
          '  useAppShortcuts({',
          `  const previewStarted = React.useRef(false);
  React.useEffect(()=>{
    if(!initialized || !accounts.length || previewStarted.current) return;
    previewStarted.current=true;
    const action=new URLSearchParams(location.search).get('action');
    if(action==='compose') openCompose({mode:'new'});
    if(action==='shortcuts') setShowShortcutsModal(true);
  },[initialized,accounts,openCompose]);
  useAppShortcuts({`,
        ],
      );
      if (!/import React[ ,]/.test(code)) code = "import React from 'react';\n" + code;
    }
    if (file === 'src/demo/tauri-path.js')
      return code + "\nexport async function downloadDir(){return 'browser-downloads';}";
    if (file === 'src/demo/backend.js')
      return patch(code, file, [
        'const seedAccountList = () => ACCOUNTS.map',
        "const seedAccountList = () => (globalThis.__MV_PROFILE__ === 'empty' ? [] : globalThis.__MV_PROFILE__ === 'free' ? ACCOUNTS.slice(0,1) : ACCOUNTS).map",
      ]);
    if (file === 'src/demo/runtime.js')
      return patch(
        code,
        file,
        [
          'JSON.stringify(ACCOUNTS)',
          "JSON.stringify(globalThis.__MV_PROFILE__==='empty'?[]:globalThis.__MV_PROFILE__==='free'?ACCOUNTS.slice(0,1):ACCOUNTS)",
          'all',
        ],
        [
          'DEMO_STORAGE_DB_NAME + (previewOnboarding',
          'DEMO_STORAGE_DB_NAME + globalThis.__MV_PROFILE_DB__ + (previewOnboarding',
        ],
        [
          'billingProfile: { ...settingsState.billingProfile,',
          'billingProfile: freshInstall.billingProfile || { ...settingsState.billingProfile,',
        ],
        ['freshInstall ? 24', "freshInstall ? (globalThis.__MV_PROFILE__ === 'migrated' ? 18 : 24)"],
      );
    if (file === 'src/demo/billingApi.js')
      return patch(code, file, [
        "return { customerId: 'demo-customer'",
        "return globalThis.__MV_BILLING__ || { customerId: 'demo-customer'",
      ]);
    // JSON is translated by Vite after pre transforms.
    const locale = file.match(/^src\/i18n\/locales\/(.+)\.json$/)?.[1];
    if (hints[locale])
      return patch(code, file, [
        /("settings.colors.emailThemeHint":\s*)"[^"\n]*"/,
        '$1' + JSON.stringify(hints[locale]),
      ]);
    if (!code.includes('import.meta.env.ARIA_PHONE')) return;
    if (file === 'src/App.jsx' || file === 'src/ui/workspace/screens.jsx' || file.startsWith('src/components/') || file.startsWith('src/ui/mail/')) {
      // The demo provides compose and Focus eligibility through its own
      // transport and billing profile. It has no mobile engine.
      if (file.endsWith('useComposeSend.js') || file.endsWith('FocusTimerButton.jsx')) return;
      return code
        .replace('if (!import.meta.env.ARIA_PHONE) return fileInputRef', 'if (true) return fileInputRef')
        .replace(
          'if (import.meta.env.ARIA_PHONE) {',
          file.endsWith('ExportModal.jsx') ? 'if (false) {' : 'if (import.meta.env.ARIA_PHONE) {',
        )
        .replaceAll('if (import.meta.env.ARIA_PHONE) return phoneFile', 'if (false) return phoneFile')
        .replaceAll('import.meta.env.ARIA_PHONE', 'globalThis.__MV_PHONE__');
    }
  },
};
