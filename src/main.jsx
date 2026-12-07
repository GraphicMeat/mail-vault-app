import './e2eMotion';
import { watchAppIcon } from './utils/appIcon';
import React from 'react';
import { useBackupScheduler } from './hooks/useBackupScheduler';
import ReactDOM from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import { setLocale } from './i18n/index.js';
import { useSettingsStore } from './stores/settingsStore';
import './stores/settingsFollow';
// Plugs the workflows into the mail store's actions; before any action can run.
import './services/workflows/bindStoreActions';
import { wireConnectivityEvents, installNetMock } from './stores/connectivityStore';
import { watchTextAppearance } from './utils/appFont';
import { watchMenuBar, watchQuitShortcut } from './utils/menuBar';
import './styles/index.css';
import './features/blitz';
import { WindowCaption } from './components/WindowCaption';

const isComposeWindow = new URLSearchParams(window.location.search).has('compose');
const isOriginalWindow = new URLSearchParams(window.location.search).has('original');
const isSettingsWindow = new URLSearchParams(window.location.search).has('settings');
const isExportWindow = new URLSearchParams(window.location.search).has('export');
if (isSettingsWindow) document.body.dataset.auxiliaryWindow = 'settings';
const App = React.lazy(() => import('./App'));
const ComposeWindow = React.lazy(() => import('./components/ComposeWindow').then(m => ({ default: m.ComposeWindow })));
const OriginalMessageWindow = React.lazy(() => import('./components/OriginalMessageWindow').then(m => ({ default: m.OriginalMessageWindow })));
const SettingsWindow = React.lazy(() => import('./components/SettingsWindow').then(m => ({ default: m.SettingsWindow })));
const ExportWindow = React.lazy(() => import('./components/export/ExportWindow').then(m => ({ default: m.ExportWindow })));
const isAuxiliaryWindow = isComposeWindow || isOriginalWindow || isSettingsWindow || isExportWindow;

// Listen to the webview's path-monitor events. Cheap, and the only signal that
// arrives the instant the Wi-Fi drops rather than on the next 30s heartbeat.
if (!isAuxiliaryWindow) wireConnectivityEvents();

// Font and text size, in every window: each hydrates the same settings file,
// and the owner relays later changes (settings window, detached compose).
watchTextAppearance(useSettingsStore);
// Linux's menu bar, hidden or shown in every window (utils/menuBar.js).
watchMenuBar(useSettingsStore);
watchAppIcon(useSettingsStore);
watchQuitShortcut();

// Apply the persisted language once the store has hydrated — and NOT before.
//
// Settings persist through the daemon (`src/stores/safeStorage.js`), so `getItem`
// returns a Promise and hydration finishes after this module runs. Reading the
// language here would see the default `en`; worse, *publishing* it would call
// `setState`, and persist writes that through to `safeStorage` immediately.
// `ensureLoaded` then finds the key already cached and skips the disk copy
// entirely — dropping not just the language but every setting the user saved.
// An eager call here cost the seeded `listPaneSize` in a screenshot run before
// anyone noticed it was costing real users their whole settings file.
if (!isComposeWindow) useSettingsStore.persist?.onFinishHydration?.(() => {
  setLocale(useSettingsStore.getState().language || 'en').catch(() => {});
});
import { MAIL_DARK_BG, MAIL_DARK_TEXT } from './utils/mailChrome';

// A row can vanish at four layers — the sidecar cache, `emails`, the filters
// that produce `sortedEmails`, and the virtualizer's render window — and from
// the DOM all four look the same. Without a store handle an E2E failure can
// only report "the row isn't there", which is how a cross-account cache bug
// stayed open through several passes. Same compile-time gate as e2eMotion:
// `VITE_E2E` is a constant, so a normal build drops this entirely.
if (import.meta.env.VITE_E2E === '1') {
  // Mock connectivity object. Real network state cannot be driven from a test,
  // and pulling the runner's Wi-Fi would take the mock IMAP server with it, so
  // the suite pins the verdict here instead.
  installNetMock(window);
  import('./stores/mailStore').then(({ useMailStore }) => {
    window.__MAIL_STORE__ = useMailStore;
  });
  // Same reason, one layer over: a link alert is persisted per message, and
  // "the icon is gone" cannot tell a correctly-scoped map from an empty one.
  // The key shape is the assertion.
  import('./stores/settingsStore').then(({ useSettingsStore }) => {
    window.__SETTINGS_STORE__ = useSettingsStore;
  });
  // And one layer over again: a search result is the only row guaranteed not
  // to belong to the folder on screen, and the DOM cannot say which mailbox a
  // row claims. `_mailbox` on the result IS the assertion.
  // Accounts live in mailStore (useAccountStore is a thin wrapper over it), so
  // __MAIL_STORE__ already seeds the welcome-screen gate. What was missing is a
  // way to drive the language: switching it must load a catalog, which a plain
  // store write cannot do. A screenshot run needs exactly this handle.
  import('./i18n/index.js').then(({ setLocale, getLocale, t }) => {
    window.__I18N__ = { setLocale, getLocale, t };
  });
  // The language is a *persisted* setting read through async storage, so a run
  // that wants to know why the UI is English needs to see hydration itself —
  // not just the locale it ended up with.
  window.__SETTINGS_STORE__ = useSettingsStore;
  import('./stores/searchStore').then(({ useSearchStore }) => {
    window.__SEARCH_STORE__ = useSearchStore;
  });
  // Read-only diagnostics distinguish native inventory errors from worker
  // failures without exposing mail data or replacing application behavior.
  import('./stores/insightsStore').then(({ useInsightsStore }) => {
    window.__INSIGHTS_STATUS__ = () => {
      const { status, error, progress } = useInsightsStore.getState();
      return { status, error, progress: progress ? { loaded: progress.loaded, total: progress.total } : null };
    };
  });
  // Native scheduler controls/status only; no writable JavaScript engine.
  import('./services/backupScheduler').then(({ backupScheduler }) => {
    window.__BACKUP_SCHEDULER__ = Object.freeze({
      status: () => backupScheduler.status(),
      triggerManualBackup: id => backupScheduler.triggerManualBackup(id),
      stopAll: () => backupScheduler.stopAll(),
    });
  });
  // Below the stores: the two-process seam. `maildir_exists` and
  // `maildir_storage_stats` used to be answered by the daemon in a shape the
  // app read as a bare bool / camelCase struct, and a wrong shape looks exactly
  // like a wrong answer from the DOM. A spec that cannot see whether the daemon
  // was even routed in this run passes vacuously, so expose the routing state
  // together with the two reads that depend on it.
  // The header pipeline keeps its own copy of a mailbox's rows alive while the
  // body phase runs, and a memory reading cannot say whose bytes those are:
  // the store's list, the pipeline's copy and the parse that produced both look
  // identical from outside the process. The held count IS the attribution.
  import('./services/nativePipeline').then(({ snapshot, setNativeOnline, readNativeStatus }) => {
    window.__PIPELINES__ = () => snapshot();
    // A spec that asserts "this screen sent no body fetch" watches every native
    // call, and background body caching sends exactly that call. Pausing it (the
    // same offline report the app makes) is how such a window is attributed;
    // `activeSlots` above says when the in-flight ones have landed.
    window.__PIPELINE_CONTROL__ = {
      pauseAll: () => setNativeOnline(false).then(() => readNativeStatus()).catch(() => null),
      resumeAll: () => setNativeOnline(true).then(() => readNativeStatus()).catch(() => null),
    };
  });
  Promise.all([import('./services/transport.js'), import('./services/db')])
    .then(([transport, db]) => {
      window.__DB_PROBE__ = {
        daemonHealth: () => transport.getDaemonHealth(),
        isEmailSaved: (accountId, mailbox, uid) => db.isEmailSaved(accountId, mailbox, uid),
        storageUsage: () => db.getStorageUsage(),
      };
    });
  // The every-folder Message-ID sweep lost its viewer button, and opening a
  // readable vault copy never reaches the server fetch whose "gone" answer
  // starts it (selectEmail). The sweep, its durable stamp and the gold row it
  // paints still exist; this is the only way a spec can ask for one.
  import('./services/workflows/probeServerCopy').then(({ probeServerCopy }) => {
    window.__CUSTODY_PROBE__ = probeServerCopy;
  });
}

if (navigator.platform?.startsWith('Mac') || navigator.userAgent?.includes('Mac')) {
  document.documentElement.classList.add('platform-mac');
}
// Every app window draws into its title bar: on macOS the traffic lights float
// over the page's top row (titleBarStyle Overlay), on Windows the app draws its
// own caption strip (decorations:false). The main window puts them over the
// sidebar; pop-outs (app_windows.rs) over their header, marked
// data-window-titlebar. Linux keeps the native frame.
const isTauriWindow = !!window.__TAURI_INTERNALS__;
const isFramelessMain = isTauriWindow && !isAuxiliaryWindow;
const isWindowsFrameless = isTauriWindow && navigator.userAgent?.includes('Windows');
if (isTauriWindow) document.documentElement.classList.add('tauri-window');
if (isFramelessMain) document.documentElement.classList.add('main-window');
if (isWindowsFrameless) document.documentElement.classList.add('platform-win');

// tauri.conf.json sets dragDropEnabled:false so Finder drops reach the page as HTML5
// drag events — Tauri's native handler otherwise swallows them (tauri-runtime-wry
// returns true from its drag-drop handler, and wry then never lets WebKit see the drop).
// The cost: WebKit's default for a file dropped where no handler claimed it is to
// NAVIGATE the webview to that file. Refuse anything no drop zone accepted.
document.addEventListener('dragover', (e) => {
  if (e.defaultPrevented) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
});
document.addEventListener('drop', (e) => { if (!e.defaultPrevented) e.preventDefault(); });

// Debug: Log Tauri API availability at startup
console.log('=== MailVault Frontend Initializing ===');
console.log('[main.jsx] window.__TAURI__:', window.__TAURI__);
console.log('[main.jsx] window.__TAURI__.invoke:', window.__TAURI__?.invoke);
console.log('[main.jsx] All __TAURI__ keys:', window.__TAURI__ ? Object.keys(window.__TAURI__) : 'N/A');

// Dismiss splash screen — called from within React tree once something renders
function dismissSplash() {
  const splash = document.getElementById('splash');
  if (splash) {
    splash.classList.add('fade-out');
    setTimeout(() => splash.remove(), 300);
  }
}

// Error boundary to catch React rendering failures
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('[ErrorBoundary] React rendering failed:', error, errorInfo);
    this.setState({ stack: error?.stack || errorInfo?.componentStack || '' });
    dismissSplash();
  }

  render() {
    if (this.state.hasError) {
      return React.createElement('div', {
        style: {
          height: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: MAIL_DARK_BG,
          color: MAIL_DARK_TEXT,
          fontFamily: "'Instrument Sans', system-ui, sans-serif",
          padding: '2rem',
          textAlign: 'center'
        }
      },
        React.createElement('div', null,
          React.createElement('h1', {
            style: { fontSize: '1.5rem', fontWeight: 700, marginBottom: '1rem' }
          },
            React.createElement('span', { style: { color: '#6366f1' } }, 'Mail'),
            'Vault'
          ),
          React.createElement('p', {
            style: { color: '#71717a', marginBottom: '1rem' }
          }, 'Something went wrong. Please restart the app.'),
          React.createElement('p', {
            style: { color: '#71717a', fontSize: '0.75rem', fontFamily: 'monospace', maxWidth: '500px', wordBreak: 'break-word' }
          }, String(this.state.error)),
          this.state.stack && React.createElement('pre', {
            style: { color: '#52525b', fontSize: '0.65rem', fontFamily: 'monospace', maxWidth: '500px', wordBreak: 'break-word', whiteSpace: 'pre-wrap', textAlign: 'left', marginTop: '0.75rem', maxHeight: '200px', overflow: 'auto', background: '#18181b', padding: '0.75rem', borderRadius: '0.5rem' }
          }, this.state.stack),
          React.createElement('button', {
            onClick: () => window.location.reload(),
            style: {
              marginTop: '1rem',
              padding: '0.5rem 1.5rem',
              background: '#6366f1',
              color: 'white',
              border: 'none',
              borderRadius: '0.5rem',
              cursor: 'pointer',
              fontSize: '0.875rem'
            }
          }, 'Reload')
        )
      );
    }
    return this.props.children;
  }
}

// Component that dismisses splash once mounted (proves React rendered)
function SplashDismisser({ children }) {
  useBackupScheduler({ main: !isAuxiliaryWindow });
  React.useEffect(() => {
    dismissSplash();
  }, []);
  return children;
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {/* Outside the error boundary: a crashed page must still be movable and closable. */}
    {isWindowsFrameless && <WindowCaption />}
    <ErrorBoundary>
      {/* reducedMotion="user" makes every framer-motion animation in the app
          honour the OS "Reduce motion" setting — transforms and scales are
          dropped, opacity still crossfades. CSS-driven motion is handled by the
          matching @media block in styles/index.css. */}
      <MotionConfig reducedMotion="user">
        <SplashDismisser>
          <React.Suspense fallback={null}>{isComposeWindow ? <ComposeWindow /> : isOriginalWindow ? <OriginalMessageWindow />
            : isSettingsWindow ? <SettingsWindow /> : isExportWindow ? <ExportWindow /> : <App />}</React.Suspense>
        </SplashDismisser>
      </MotionConfig>
    </ErrorBoundary>
  </React.StrictMode>
);
