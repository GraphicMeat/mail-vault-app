import { Lab } from './Lab';
import React, { useEffect, useRef, useState } from 'react';
import { useThemeStore } from '../../src/stores/themeStore';
import { useMailStore } from '../../src/stores/mailStore';
import { useSettingsStore } from '../../src/stores/settingsStore';
import { useLifecycleStore } from '../../src/stores/lifecycleStore';
import { watchAppIcon } from '../../src/utils/appIcon';
import { demoBackend } from '../../src/demo/runtime';
import { buildThreads } from '../../src/utils/emailParser';
import { WorkspaceZoom } from '../../src/components/ui/primitives.js';
import { t } from '../../src/i18n';
import './desktop.css';
import '../../src/ui/mail/index.css';

const query = new URLSearchParams(location.search);

// The native pipeline populates the active account's folder cache in the
// background. The browser has the same fixtures, but no background daemon.
export async function openSample(accountId) {
  const cached = JSON.parse(await demoBackend.invoke('load_mailbox_cache', { accountId }));
  const state = useMailStore.getState();
  if (!state.unifiedInbox || state.activeAccountId !== accountId) return;
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account?.demo) return;
  useMailStore.setState({
    mailboxes: cached.mailboxes,
    ...(account.password && state.connectionErrorType === 'passwordMissing'
      ? { connectionStatus: 'connected', connectionError: null, connectionErrorType: null }
      : {}),
  });
  await state.loadSentHeaders(accountId, { cacheOnly: true });
  if (query.get('thread') === 'mixed') {
    const second = state.accounts.find((a) => a.email === 'accounts@primecut.studio');
    if (second) await state.loadSentHeaders(second.id, { cacheOnly: true });
  }
  const ready = useMailStore.getState();
  // A lesson opened meanwhile stays: opening an email would close it.
  const { openId, peek, quizOpen } = useLifecycleStore.getState();
  if (openId || peek != null || quizOpen) return;
  if (ready.selectedThread || ready.selectedEmailId || !ready.unifiedInbox || query.has('page')) return;
  if (['migrated', 'regular', 'free'].includes(globalThis.__MV_PROFILE__) && !query.has('thread')) return;
  if (innerWidth < 780 && document.documentElement.dataset.fold !== 'open' && !query.has('thread')) return;
  const thread = [...buildThreads(ready.getChatEmails()).values()].find((t) =>
    t.emails.some((m) => m.threadId === (query.get('thread') || 'launch') && m._mailbox === 'INBOX'),
  );
  if (thread) ready.selectThread(thread);
}

export function DemoShell({ children }) {
  const theme = query.get('theme');
  const started = useRef(false);
  const [notice, setNotice] = useState('');
  const compose = useSettingsStore((s) => s.composeOpenMode);
  useEffect(() => watchAppIcon(useSettingsStore), []);
  useEffect(() => {
    let timer;
    const off = demoBackend.on('demo:state', ({ payload }) => {
      const notice = {
        'unsupported-network': 'Network access is off in this demo.',
        'external-link': 'External links stay closed in the demo.',
        send: 'Added to the demo Sent folder. Nothing was sent externally.',
      }[payload?.type];
      if (!notice) return;
      setNotice(notice);
      clearTimeout(timer);
      timer = setTimeout(() => setNotice(''), 4200);
    });
    return () => {
      off?.();
      clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.demoCompose = compose;
    // Keep a floating composer draggable in the single browser window.
    function drag(event) {
      if (compose !== 'window' || event.button !== 0 || event.target.closest('button,input,select,a')) return;
      const bar = event.target.closest('.compose-window [data-testid="compose-main"] > div:first-child');
      if (!bar) return;
      const panel = bar.closest('.compose-window');
      const bounds = panel.getBoundingClientRect();
      const scale = bounds.width / panel.offsetWidth;
      const [x, y = 0] = (panel.style.translate || '0px').split(' ').map(parseFloat);
      bar.setPointerCapture(event.pointerId);
      const move = (e) => {
        const dx = Math.max(-bounds.left, Math.min(innerWidth - bounds.right, e.clientX - event.clientX));
        const dy = Math.max(-bounds.top, Math.min(innerHeight - bounds.bottom, e.clientY - event.clientY));
        panel.style.translate = x + dx / scale + 'px ' + (y + dy / scale) + 'px';
      };
      bar.addEventListener('pointermove', move);
      bar.addEventListener('lostpointercapture', () => bar.removeEventListener('pointermove', move), {
        once: true,
      });
    }
    document.addEventListener('pointerdown', drag);
    return () => {
      document.removeEventListener('pointerdown', drag);
      delete document.documentElement.dataset.demoCompose;
    };
  }, [compose]);
  useEffect(() => {
    if (theme === 'light' || theme === 'dark') useThemeStore.getState().setTheme(theme);
    if (query.has('palette')) useThemeStore.getState().setPalette(query.get('palette'));
    const start = (s) => {
      // `?spam=1` opens the Junk folder of the account holding the sample spam.
      if (query.get('spam') === '1') {
        const account = s.accounts.find((a) => a.demo && a.password);
        if (started.current || !account || !s.sortedEmails.length) return;
        started.current = true;
        s.activateAccount(account.id, 'Junk').catch((error) => console.warn('Sample spam unavailable', error));
        return;
      }
      // `?older=1`: a folder whose mail is all older than a phone keeps (preview/workspace.js).
      if (query.get('older') === '1') {
        // Every load refills the list, so it is emptied each time.
        if (s.sortedEmails.length) useMailStore.setState({ emails: [], sortedEmails: [], olderOnServer: true });
        return;
      }
      // `?failing=1`: another account's password was refused (preview/workspace.js watchConnection).
      if (query.get('failing') === '1' && !Object.keys(s.failingAccounts).length) {
        const account = s.accounts.find((a) => a.email === 'accounts@primecut.studio');
        if (account && account.id !== s.activeAccountId)
          useMailStore.setState({
            failingAccounts: { [account.id]: { type: 'serverError', code: 'auth', held: true, at: 1, message: t('mobile.error.AUTH_FAILED') } },
          });
      }
      if (started.current || !s.unifiedInbox || !s.sortedEmails.length || s.activeMailbox !== 'UNIFIED')
        return;
      if (!s.accounts.some((a) => a.id === s.activeAccountId && a.demo && a.password)) return;
      started.current = true;
      openSample(s.activeAccountId).catch((error) => console.warn('Sample conversation unavailable', error));
    };
    start(useMailStore.getState());
    return useMailStore.subscribe(start);
  }, [theme]);
  return (
    <>
      <WorkspaceZoom />
      <Lab />
      {document.documentElement.dataset.shell === 'mobile' ? (
        children
      ) : (
        <div className="demo-app-wrap desk-workspace">{children}</div>
      )}
      {notice && (
        <div role="status" className="desk-status">
          {notice}
        </div>
      )}
    </>
  );
}
