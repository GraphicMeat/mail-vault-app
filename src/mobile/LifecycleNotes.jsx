// Desktop's notes from MailVault about Premium (LifecyclePinnedRows, LifecycleMessageView), pinned
// above an inbox on the phone. The engine decides what is due (`mobile.lifecycle.sync`, core's
// lifecycle rules over the phone's own facts; lifecycle.rs) and remembers what was read or
// dismissed. Asked when the list mounts, when Premium or the switch changes, and when the app comes
// back to the front.
//
// A row opens the note in a sheet: what Premium adds on the phone (Features, the paywall's own
// list) and Upgrade, which opens the store paywall. Never a web price or a web link (store rules).
// Not mail: no list action reaches a note; its only actions are open and dismiss. An unknown kind
// (a newer engine) is not shown, never rendered as a raw key.
import React, { useEffect } from 'react';
import { create } from 'zustand';
import { Sparkles, X } from 'lucide-react';
import { daemonCall } from './transport.js';
import { useMobileStore } from './store.js';
import { openPaywall, usePremium } from './premium.js';
import { formatEmailDate } from './format.js';
import { useT } from './i18n.js';
import Sheet from './Sheet.jsx';
import { useBackLayer } from './backStack.js';
import Features from './billing/Features.jsx';
import { Button } from '../components/ui/Button.jsx';

const SUBJECTS = {
  'trial-ending': 'lifecycle.trialEnding.subject',
  'checkout-left': 'lifecycle.checkoutLeft.subject',
  'plan-ended': 'lifecycle.planEnded.subject',
  'free-nudge': 'lifecycle.freeNudge.subject',
};

export const useLifecycle = create((set, get) => ({
  rows: [],
  openId: null,
  async sync() {
    try {
      const res = await daemonCall('mobile.lifecycle.sync', {});
      const rows = Array.isArray(res?.rows) ? res.rows.filter((r) => SUBJECTS[r.kind]) : [];
      set({ rows, openId: rows.some((r) => r.id === get().openId) ? get().openId : null });
    } catch { /* no engine answer: keep what is shown */ }
  },
  open(id) {
    const row = get().rows.find((r) => r.id === id);
    if (!row) return;
    set({ openId: id, rows: get().rows.map((r) => (r.id === id ? { ...r, seen: true } : r)) });
    if (!row.seen) daemonCall('mobile.lifecycle.markSeen', { id }).catch(() => {});
  },
  close() { set({ openId: null }); },
  dismiss(id) {
    set({ rows: get().rows.filter((r) => r.id !== id), openId: get().openId === id ? null : get().openId });
    daemonCall('mobile.lifecycle.dismiss', { id }).catch(() => {});
  },
}));

const closeNote = () => useLifecycle.getState().close();

function Note({ row, onClose }) {
  const t = useT();
  const subject = t(SUBJECTS[row.kind]);
  return (
    <Sheet kind="sheet" label={subject} onClose={onClose}>
      <div className="mv-lifecycle__note" data-mv-lifecycle-note={row.kind}>
        <div className="mv-sheet__grip" aria-hidden="true" />
        <p className="mv-lifecycle__from">{t('lifecycle.from')} · {formatEmailDate(row.atMs)}</p>
        <h2 className="mv-sheet__title" dir="auto">{subject}</h2>
        <p className="mv-premium__lead">{t('mobile.premium.heading')}</p>
        <Features />
        <div className="mv-lifecycle__actions">
          <Button variant="secondary" size="touch" onClick={() => { useLifecycle.getState().dismiss(row.id); onClose(); }}>{t('lifecycle.dismiss')}</Button>
          <Button variant="primary" size="touch" onClick={() => { onClose(); openPaywall(); }}>{t('common.upgrade')}</Button>
        </div>
      </div>
    </Sheet>
  );
}

/** The notes pinned above an inbox (App.jsx shows it on INBOX and All Inboxes). */
export default function LifecycleNotes() {
  const t = useT();
  const rows = useLifecycle((s) => s.rows);
  const openId = useLifecycle((s) => s.openId);
  const premium = usePremium();
  const enabled = useMobileStore((s) => s.prefs.lifecycleMessages !== false);
  useEffect(() => {
    const sync = () => useLifecycle.getState().sync();
    sync();
    const onVisible = () => { if (document.visibilityState === 'visible') sync(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [premium, enabled]);
  const open = rows.find((r) => r.id === openId);
  useBackLayer(Boolean(open), closeNote);
  if (rows.length === 0) return null;
  return (
    <>
      <ul className="mv-drafts__list mv-drafts__list--inline mv-lifecycle" aria-label={t('lifecycle.listTitle')} data-mv-lifecycle>
        {rows.map((row) => {
          const subject = t(SUBJECTS[row.kind]);
          return (
            <li key={row.id} className="mv-drafts__item" data-mv-lifecycle-row={row.id} data-unread={row.seen ? undefined : ''}>
              <button type="button" className="mv-drafts__open" aria-label={`${t('lifecycle.from')}: ${subject}`} onClick={() => useLifecycle.getState().open(row.id)}>
                <span className="mv-drafts__top">
                  <span className="mv-lifecycle__who">
                    <Sparkles size={14} aria-hidden="true" />
                    {t('lifecycle.from')}
                  </span>
                  <span className="mv-drafts__when">{formatEmailDate(row.atMs)}</span>
                </span>
                <span className="mv-drafts__subject" dir="auto">{subject}</span>
              </button>
              <Button variant="ghost" size="touch" icon aria-label={t('lifecycle.dismiss')} onClick={() => useLifecycle.getState().dismiss(row.id)}>
                <X size={18} aria-hidden="true" />
              </Button>
            </li>
          );
        })}
      </ul>
      {open && <Note row={open} onClose={closeNote} />}
    </>
  );
}
