import React, { useEffect, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { useMailStore } from '../stores/mailStore';
import { useSettingsStore } from '../stores/settingsStore';
import { errorKey } from '../mobile/errors';
import { Private } from './privacy/Private';
import { Dialog } from './ui/Dialog';
import { Button } from './ui/Button';
import { useT } from '../i18n/index.js';

// A refused sign-in heals only by hand: said as soon as the desktop's notice is. Any other failure is
// often a short drop: the account is checked once more, and named only when it is still failing.
const HELD_MS = 3000;
const CHECK_MS = 30_000;
const FAILING_MS = 120_000;
const ASK_EVERY_MS = 24 * 60 * 60 * 1000;

/** Tells when an account has failed long enough to say so. Time with the app away does not count. */
function Watch({ id, held, onReady }) {
  useEffect(() => {
    let timers = [];
    const follow = () => {
      timers.forEach(clearTimeout);
      timers = document.hidden ? [] : [
        setTimeout(() => onReady(id), held ? HELD_MS : FAILING_MS),
        ...held ? [] : [setTimeout(() => useMailStore.getState().refreshAllAccounts({ accountId: id }), CHECK_MS)],
      ];
    };
    follow();
    document.addEventListener('visibilitychange', follow);
    return () => {
      timers.forEach(clearTimeout);
      document.removeEventListener('visibilitychange', follow);
      onReady(id, false);
    };
  }, [id, held, onReady]);
  return null;
}

/**
 * The accounts that get no mail, why, and the way to fix each: a dialog once a day per account, and a
 * line above the mail for as long as it lasts. The phone's, where the sidebar and its connection
 * notice are out of sight; only there does `failingAccounts` carry the reason (watchConnection).
 *
 * `quiet`: a message is being written; the dialog waits.
 */
export function ConnectionAlert({ onOpenAccounts, quiet = false }) {
  const t = useT();
  const accounts = useMailStore(s => s.accounts);
  const failing = useMailStore(s => s.failingAccounts);
  const hidden = useSettingsStore(s => s.hiddenAccounts);
  const shownAt = useSettingsStore(s => s.connectionAlertsShownAt);
  const [ready, setReady] = useState({});
  const [asked, setAsked] = useState(false);
  const [trying, setTrying] = useState({}); // account id -> the report its Retry waits to see replaced
  const [refusal, setRefusal] = useState({}); // account id -> why its new sign-in did not work
  const [onReady] = useState(() => (id, on = true) => setReady(was => ({ ...was, [id]: on })));

  const problems = (accounts || []).flatMap(account => {
    const failure = failing?.[account.id];
    return failure?.type && failure.type !== 'offline' && !hidden?.[account.id] ? [{ account, ...failure }] : [];
  });
  const shown = problems.filter(p => ready[p.account.id]);
  const due = shown.filter(p => !(Date.now() - (shownAt?.[p.account.id] || 0) < ASK_EVERY_MS)).map(p => p.account.id);
  const open = shown.length > 0 && !quiet && (asked || due.length > 0);

  const close = () => {
    setAsked(false);
    setRefusal({});
    if (due.length) useSettingsStore.getState().markConnectionAlertsShown(due);
  };
  const retry = async ({ account, at }) => {
    setTrying(was => ({ ...was, [account.id]: at }));
    try {
      await useMailStore.getState().refreshAllAccounts({ accountId: account.id });
    } catch (error) {
      console.warn('[connection] retry failed:', error?.message || error);
      setTrying(was => ({ ...was, [account.id]: undefined }));
    }
  };
  const signIn = async ({ account, at }) => {
    setTrying(was => ({ ...was, [account.id]: at }));
    setRefusal(was => ({ ...was, [account.id]: null }));
    const result = await useMailStore.getState().nativeReconnect(account.id);
    setTrying(was => ({ ...was, [account.id]: undefined }));
    if (!result.ok && result.code !== 'CANCELLED') setRefusal(was => ({ ...was, [account.id]: t(errorKey(result.code)) }));
  };

  return (
    <>
      {problems.map(p => <Watch key={p.account.id} id={p.account.id} held={!!p.held} onReady={onReady} />)}
      {shown.length > 0 && (
        <div data-testid="connection-alert" role="status"
          className="flex items-center gap-3 px-4 py-2 bg-mail-warning/10 border-b border-mail-warning/30">
          <AlertCircle size={16} aria-hidden="true" className="text-mail-warning flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-sm text-mail-text font-medium">{t('connectionAlert.title')}</p>
            <p className="text-xs text-mail-text-muted truncate"><Private kind="email">{shown.map(p => p.account.email).join(', ')}</Private></p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => setAsked(true)}>{t('sidebar.details')}</Button>
        </div>
      )}
      <Dialog open={open} onClose={close} portal size="sm" title={t('connectionAlert.title')}>
        {shown.map(problem => {
          const { account, type, code, message, at } = problem;
          const busy = trying[account.id] !== undefined && trying[account.id] === at;
          const needsAccess = type === 'oauthExpired' || code === 'auth';
          const oauth = account.authType === 'oauth2';
          return (
            <div key={account.id} className="space-y-2">
              <p className="text-sm font-medium text-mail-text break-words"><Private kind="email">{account.email}</Private></p>
              <p role="status" className="text-sm text-mail-text-muted break-words">{refusal[account.id] || (code === 'auth' && oauth ? t(errorKey('NEEDS_AUTH')) : message)}</p>
              <div className="flex flex-wrap gap-2">
                {needsAccess && oauth && (
                  <Button variant="primary" size="sm" disabled={busy} onClick={() => signIn(problem)}>{t('sidebar.reconnect')}</Button>
                )}
                {needsAccess && !oauth && (
                  <Button variant="primary" size="sm" onClick={() => { close(); onOpenAccounts(account.id, 'connection'); }}>{t('sidebar.enterPassword')}</Button>
                )}
                {type !== 'oauthExpired' && (
                  <Button variant="secondary" size="sm" disabled={busy} onClick={() => retry(problem)}>{t('common.retry')}</Button>
                )}
              </div>
            </div>
          );
        })}
      </Dialog>
    </>
  );
}
