// Desktop's Graph to IMAP banner (components/GraphImapBanner.jsx) on the phone: one quiet row per
// Outlook or Hotmail account still on Microsoft Graph, under the issue row. Switch to IMAP runs the
// in-place switch (`mobile.accounts.switchTransport`: a sign-in with IMAP scopes, then the engine
// moves the account over and lists its mail again); Don't show again is kept per account on this
// phone (localStorage `mv-graph-imap-dismissed`, by account id).
import React, { useState } from 'react';
import { Info, X } from 'lucide-react';
import { Button } from '../components/ui/Button.jsx';
import { useT } from './i18n.js';
import { errorKey } from './errors.js';

const KEY = 'mv-graph-imap-dismissed';

function readDismissed() {
  try {
    const v = JSON.parse(window.localStorage.getItem(KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** The accounts the banner names: Microsoft accounts on Graph not dismissed. */
export function graphImapPending(accounts, dismissed) {
  return (Array.isArray(accounts) ? accounts : []).filter((a) => a && a.kind === 'graph' && a.provider === 'microsoft' && !dismissed?.[a.id]);
}

export default function GraphImapBanner({ accounts, onSwitch }) {
  const t = useT();
  const [dismissed, setDismissed] = useState(readDismissed);
  const [busy, setBusy] = useState(null);
  const [failed, setFailed] = useState(null); // { id, code }
  const pending = graphImapPending(accounts, dismissed);
  if (!pending.length) return null;

  const dismiss = (id) => {
    const next = { ...readDismissed(), [id]: true };
    try { window.localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* private mode: this session only */ }
    setDismissed(next);
  };
  const run = async (id) => {
    if (busy) return;
    setBusy(id);
    setFailed(null);
    try {
      const r = await onSwitch?.(id);
      if (r && !r.ok && r.code !== 'CANCELLED') setFailed({ id, code: r.code });
    } finally {
      setBusy(null);
    }
  };

  return pending.map((a) => (
    <div key={a.id} className="mv-issue mv-graph-imap" data-mv-graph-imap role="status">
      <Info size={20} className="mv-graph-imap__icon" aria-hidden="true" />
      <div className="mv-issue__text">
        <b dir="auto">{t('graphImapBanner.title', { email: a.email })}</b>
        <span>{t('graphImapBanner.body')}</span>
        {failed?.id === a.id && <span className="mv-graph-imap__error" role="alert">{t(errorKey(failed.code))}</span>}
      </div>
      <Button variant="accentTint" size="touch" className="mv-issue__fix" disabled={Boolean(busy)} aria-busy={busy === a.id || undefined} onClick={() => run(a.id)}>
        {t('graphImapBanner.switch')}
      </Button>
      <Button variant="ghost" size="touch" icon aria-label={t('graphImapBanner.dismiss')} onClick={() => dismiss(a.id)}>
        <X size={18} aria-hidden="true" />
      </Button>
    </div>
  ));
}
