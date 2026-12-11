import React from 'react';
import { Sparkles, Trash2 } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { useMailStore } from '../stores/mailStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useLifecycleStore, lifecycleInView, lifecycleSubjectKey, leaveLesson } from '../stores/lifecycleStore';
import { formatEmailDate } from '../utils/dateFormat';
import { listRowGround } from '../utils/listRowGround';

const NONE = [];

/**
 * Show a lifecycle row in the reader, in place of the email that was open. Another row than the
 * open one leaves the open lesson, which may ask first (`leaveLesson`).
 */
export function openLifecycleRow(row) {
  const go = () => {
    // The reader shows one thing: leave the selected email so the note replaces it.
    useMailStore.setState({ selectedEmailId: null, selectedEmail: null, selectedEmailSource: null, selectedThread: null });
    useLifecycleStore.getState().open(row.id);
  };
  if (useLifecycleStore.getState().openId === row.id) go();
  else leaveLesson(go);
}

/**
 * The daily tips the inbox list draws among its mail: the tip rows this app can show, in the views
 * the notes from MailVault show in (an account's INBOX, All inboxes), newest first.
 */
export function useListTips() {
  const rows = useLifecycleStore((s) => s.rows);
  const activeMailbox = useMailStore((s) => s.activeMailbox);
  const unifiedFolder = useMailStore((s) => s.unifiedFolder);
  const mailboxScope = useMailStore((s) => s.mailboxScope);
  return React.useMemo(() => {
    const tips = lifecycleInView({ activeMailbox, unifiedFolder, mailboxScope }, rows)
      .filter((row) => row.kind === 'tip' && lifecycleSubjectKey(row));
    return tips.length ? tips : NONE;
  }, [rows, activeMailbox, unifiedFolder, mailboxScope]);
}

/**
 * The daily tips older than every row the inbox list holds, drawn after its last row
 * (useListTipBands). `rows`: those tips; the rest: each row's LifecycleListRow props.
 */
export function LifecycleListTail({ rows, ...rowProps }) {
  return (
    <div data-testid="lifecycle-list-tail">
      {rows.map(row => <LifecycleListRow key={row.id} row={row} {...rowProps} />)}
    </div>
  );
}

/**
 * A daily tip as a row of the inbox list, at its delivery time among the mail (EmailList places it,
 * utils/tipPlacement.js). It reads as a mail from MailVault: bold while unread, plain once read, and
 * it stays until its own Delete removes it. It is NOT a row of the list: no `.virtual-row` (the
 * swipe and the row actions find rows by it), no selection key, nothing draggable, and a Delete key
 * on it deletes the tip, never the email the list has selected. `height`: the list's row height;
 * `compact`: its two-line layout; `dense`: compact density; `threadSlot`: the rows keep a column for
 * a conversation's chevron (expandable threads), so the tip's text lines up with theirs.
 * The tip's mark sits where a mail row has its checkbox: a tip has nothing to tick.
 */
export function LifecycleListRow({ row, height, compact = true, dense = false, threadSlot = false }) {
  const t = useT();
  const selected = useLifecycleStore((s) => s.openId === row.id);
  const highlight = useSettingsStore((s) => s.emailRowHighlight);
  const unread = !row.seen;
  const subject = t(lifecycleSubjectKey(row));
  const from = t('lifecycle.from');
  const date = Number.isFinite(row.atMs) ? formatEmailDate(new Date(row.atMs).toISOString()) : '';
  const weight = unread ? 'font-semibold text-mail-text' : 'text-mail-text';
  const remove = () => useLifecycleStore.getState().dismiss(row.id);
  const onKeyDown = (event) => {
    // The app's Delete shortcut deletes the selected email: on a tip (its own Delete button
    // included), Delete and Backspace are the tip's own.
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      remove();
      return;
    }
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openLifecycleRow(row); }
  };
  const icon = <Sparkles size={14} aria-hidden="true" className={unread ? 'text-mail-accent-text' : 'text-mail-text-muted'} />;
  // The list row's gutter (EmailRow's RowGutter), the mark in the checkbox's place.
  const gutter = (
    <div className={`row-gutter${compact ? ' row-gutter-stacked' : ''}`}>
      {threadSlot && <div className="row-gutter-slot" />}
      <div className="row-gutter-cell">
        <div className="row-gutter-check"><span className="w-4 h-4 grid place-items-center">{icon}</span></div>
        <div className="row-gutter-slot" />
      </div>
    </div>
  );
  // Its Delete shows on the row a pointer or the keyboard is on, where a mail row shows its buttons.
  const deleteButton = (
    <button type="button" data-testid="lifecycle-list-delete" aria-label={t('common.delete')} title={t('common.delete')}
      onClick={(event) => { event.stopPropagation(); remove(); }}
      className="absolute right-3 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 px-2 py-1 rounded-md border border-mail-border bg-mail-surface text-xs text-mail-text-muted shadow-sm
        opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 hover:text-mail-text hover:bg-mail-surface-hover
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent">
      <Trash2 size={13} aria-hidden="true" />{t('common.delete')}
    </button>
  );
  return (
    <div data-testid="lifecycle-list-row" data-lifecycle-row="" data-unread={String(unread)} role="button" tabIndex={0}
      aria-label={`${from}: ${subject}`} aria-current={selected ? 'true' : undefined} draggable={false}
      onDragStart={(event) => event.preventDefault()} onClick={() => openLifecycleRow(row)} onKeyDown={onKeyDown}
      style={{ height, paddingTop: compact ? 'var(--row-top)' : undefined }}
      className={`group relative flex px-4 border-b border-mail-border cursor-pointer select-none
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-mail-accent
        ${compact ? `row-compact${dense ? ' row-dense' : ''} items-start gap-2` : 'items-center gap-3'} ${listRowGround({ highlight, selected, related: false, unread })}`}>
      {compact ? (
        <>
          {gutter}
          <div className={`flex-1 min-w-0 ${dense ? 'py-0.5' : 'py-1.5'}`}>
            <div className="flex items-center gap-1.5">
              <span className={`truncate min-w-0 text-xs ${weight}`}>{from}</span>
              <span className="text-xs text-mail-text-muted whitespace-nowrap ml-auto">{date}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span data-testid="lifecycle-list-subject" dir="auto" className={`flex-1 min-w-0 truncate text-sm leading-snug ${weight}`}>{subject}</span>
            </div>
          </div>
        </>
      ) : (
        <>
          {gutter}
          <div className={`w-[32%] max-w-48 min-w-[80px] flex-shrink truncate ${weight}`}>{from}</div>
          <div className="flex-1 min-w-[120px] flex items-center gap-2">
            <span data-testid="lifecycle-list-subject" dir="auto" className={`flex-1 min-w-0 truncate ${weight}`}>{subject}</span>
            <span className="ml-auto text-xs text-mail-text-muted whitespace-nowrap flex-shrink-0">{date}</span>
          </div>
        </>
      )}
      {deleteButton}
    </div>
  );
}
