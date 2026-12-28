import React, { useEffect, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { SettingsPage } from './SettingsPage';
import { useUnsavedStore } from '../stores/unsavedStore';
import { UnsubscribeHost } from './UnsubscribeHost';
import { useSettingsStore } from '../stores/settingsStore';
import { useThemeStore } from '../stores/themeStore';
import { useMailStore } from '../stores/mailStore';
import { setLocale } from '../i18n/index.js';
import { saveRestoreDescriptor } from '../services/cacheManager';
import { useTagStore } from '../stores/tagStore';
import { useAutoTagStore } from '../stores/autoTagStore';
import { useFieldStore } from '../stores/fieldStore';
import { useNetActivityStore } from '../stores/netActivityStore';
import { pinQuickActionScope } from '../hooks/useQuickActionConfiguration';
import { startPrivacySync } from '../utils/privacy/privacySync';
import { PrivacyDictionaryHost } from './privacy/PrivacyDictionaryHost';

const token = new URLSearchParams(window.location.search).get('settings');

/// The window's own close button bypasses React: unsaved edits stop it here
/// and ask, and the answer closes it for real.
function holdUnsavedClose(event) {
  const unsaved = useUnsavedStore.getState();
  const closed = () => emit('settings-window-closed', { token });
  if (!unsaved.guard?.changes.length) { void closed(); return; }
  event.preventDefault();
  unsaved.leave(() => { void closed().finally(() => getCurrentWebviewWindow().destroy()); });
}
// Each window owns its own render epoch. Relaying it would bounce setLocale
// between windows after the asynchronous catalog import completes.
const plainState = state => Object.fromEntries(Object.entries(state).filter(([key, value]) => key !== 'localeEpoch' && typeof value !== 'function'));
const hydrated = store => store.persist?.hasHydrated?.() ? Promise.resolve() : new Promise(resolve => {
  const stop = store.persist?.onFinishHydration?.(() => { stop?.(); resolve(); });
  if (!stop) resolve();
});

export function SettingsWindow() {
  const [initial, setInitial] = useState(null);
  // Bumped by each page the main window asks for while this one is open: a fresh SettingsPage.
  const [visit, setVisit] = useState(0);
  const [error, setError] = useState('');

  // The size this window is left at is the size the next one opens at (useDetachedSettings,
  // app_windows.rs aux_frame). Written once a drag settles.
  useEffect(() => {
    const win = getCurrentWebviewWindow();
    if (typeof win?.onResized !== 'function') return undefined;
    let disposed = false;
    let timer;
    let stop;
    win.onResized(({ payload }) => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const scale = await win.scaleFactor();
          if (disposed || !payload?.width || !payload?.height) return;
          useSettingsStore.getState().setSettingsWindowSize({ width: payload.width / scale, height: payload.height / scale });
        } catch { /* window gone mid-resize */ }
      }, 300);
    }).then(fn => { if (disposed) fn(); else stop = fn; }).catch(() => {});
    return () => { disposed = true; clearTimeout(timer); stop?.(); };
  }, []);

  // Mask changes made in the main window reach this webview.
  useEffect(() => startPrivacySync(), []);

  useEffect(() => {
    let disposed = false;
    let unlisten;
    let unlistenOwner;
    let unlistenNavigate;
    let unclose;
    let unsubscribeSettings;
    let unsubscribeTheme;
    let unsubscribeMail;
    let suppressRelay = false;
    let ready = false;
    let scopeForwarded = false;
    // A page asked for before the payload settled replaces the payload's own.
    let navigated = null;
    const boot = async () => {
      // Settings asked for again with a page while this window is open: the page, after any
      // unsaved edits are settled.
      unlistenNavigate = await listen('settings-window-navigate', event => {
        if (disposed || event.payload?.token !== token || !event.payload.request) return;
        const request = event.payload.request;
        if (!ready) { navigated = request; return; }
        useUnsavedStore.getState().leave(() => { setInitial(request); setVisit(n => n + 1); });
      });
      unlistenOwner = await listen('settings-window-owner-change', event => {
        if (disposed || event.payload?.token !== token) return;
        // Taken before the payload settles: a folder switch right after
        // detaching must not be lost, nor overwritten by the payload's older one.
        if (event.payload.quickActionScope) {
          scopeForwarded = true;
          pinQuickActionScope(event.payload.quickActionScope);
        }
        if (!ready) return;
        suppressRelay = true;
        try {
          if (event.payload.settings) {
            useSettingsStore.setState(event.payload.settings);
            if (event.payload.settings.language) void setLocale(event.payload.settings.language);
          }
          if (event.payload.theme) {
            useThemeStore.setState(event.payload.theme);
            useThemeStore.getState().initTheme();
          }
          if (event.payload.accounts) useMailStore.setState({ accounts: event.payload.accounts,
            activeAccountId: event.payload.activeAccountId });
          if (event.payload.remoteImages) useNetActivityStore.setState({ remoteImages: event.payload.remoteImages });
        } finally { suppressRelay = false; }
      });
      unlisten = await listen('settings-window-payload', async event => {
        if (disposed || event.payload?.token !== token) return;
        const payload = event.payload;
        // Quick actions edit the view the main window shows, not this window's INBOX.
        if (payload.quickActionScope && !scopeForwarded) pinQuickActionScope(payload.quickActionScope);
        await Promise.all([hydrated(useSettingsStore), hydrated(useThemeStore)]);
        if (disposed) return;
        useMailStore.setState({ accounts: payload.accounts, activeAccountId: payload.activeAccountId, mailboxes: payload.mailboxes || [] });
        Object.entries(payload.accountMailboxes || {}).forEach(([accountId, mailboxes]) => {
          if (mailboxes?.length) saveRestoreDescriptor({ accountId, mailbox: 'INBOX', viewMode: 'live', mailboxes });
        });
        useSettingsStore.setState(payload.settings);
        // The main window renders the mail, so it holds the remote-image count.
        if (payload.remoteImages) useNetActivityStore.setState({ remoteImages: payload.remoteImages });
        useThemeStore.setState(payload.theme);
        useThemeStore.getState().initTheme();
        await setLocale(payload.settings.language || 'en');
        await Promise.allSettled([
          useTagStore.getState().loadTags(),
          useAutoTagStore.getState().loadRules(),
          ...(payload.accounts || []).map(account => useFieldStore.getState().loadFields(account.id)),
        ]);
        if (disposed) return;
        setInitial(navigated || payload.request || {});
        ready = true;
        unsubscribeSettings = useSettingsStore.subscribe((state, previous) => {
          if (suppressRelay) return;
          const changed = Object.fromEntries(Object.entries(plainState(state)).filter(([key, value]) => value !== previous[key]));
          if (Object.keys(changed).length) void emit('settings-window-change', { token, settings: changed });
        });
        unsubscribeTheme = useThemeStore.subscribe((state, previous) => {
          if (suppressRelay) return;
          if (state.theme !== previous.theme || state.themeMode !== previous.themeMode || state.palette !== previous.palette || state.customPalette !== previous.customPalette) {
            void emit('settings-window-change', { token, theme: { theme: state.theme, themeMode: state.themeMode, palette: state.palette, customPalette: state.customPalette } });
          }
        });
        unsubscribeMail = useMailStore.subscribe((state, previous) => {
          if (suppressRelay) return;
          if (state.accounts !== previous.accounts) void emit('settings-window-change', { token, accounts: state.accounts });
        });
      });
      unclose = await getCurrentWebviewWindow().onCloseRequested(holdUnsavedClose);
      if (!disposed) await emit('settings-window-ready', { token, label: getCurrentWebviewWindow().label });
    };
    void boot().catch(cause => setError(cause?.message || String(cause)));
    return () => { disposed = true; unlisten?.(); unlistenOwner?.(); unlistenNavigate?.(); unclose?.(); unsubscribeSettings?.(); unsubscribeTheme?.(); unsubscribeMail?.(); };
  }, []);

  if (error) return <p role="alert" className="p-4 text-mail-danger">{error}</p>;
  if (!initial) return <div className="h-screen bg-mail-bg" aria-busy="true" />;
  const close = () => { void emit('settings-window-closed', { token }).finally(() => getCurrentWebviewWindow().destroy()); };
  const handoff = action => { void emit('settings-window-action', { token, action }).finally(close); };
  // Settings > Unsubscribe asks from this window too; App.jsx's host is not here.
  return <>
    <SettingsPage key={visit} initialTab={initial.tab} initialAccountId={initial.accountId} initialSection={initial.section} initialPeek={!!initial.peek}
      initialSessionAdvanced={!!initial.sessionAdvanced} initialLabelKey={initial.labelKey}
      onClose={close}
      onAddAccount={() => handoff('add-account')}
      /* Phone set-up, export and import run in the main window only (components/transfer/ explains why). */
      onSetupPhone={() => handoff('setup-phone')}
      onShowSettingsCode={() => handoff('show-settings-code')}
      onScanSettingsCode={() => handoff('scan-settings-code')}
      onExportAccounts={() => handoff('export-accounts')}
      onImportAccounts={() => handoff('import-accounts')}
      onReportBug={() => handoff('report-bug')}
      /* The reader is in the main window: a lesson or the quiz opens there. */
      onLessonAction={action => handoff(action)} />
    <UnsubscribeHost />
    {/* Cleanup's message preview masks names from this window's own dictionary. */}
    <PrivacyDictionaryHost />
  </>;
}
