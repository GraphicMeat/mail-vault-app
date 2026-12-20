import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  Cloud,
  CloudOff,
  Columns,
  Download,
  HardDrive,
  List,
  MessagesSquare,
  MoreHorizontal,
} from 'lucide-react';
import { useMailStore } from '../../stores/mailStore';
import { selectionKey, resolveEmailLocation, inLocalFolder } from '../../stores/slices/unifiedHelpers';
import { serverDeleteDispositionOf } from '../../utils/deleteDisposition';
import { deskText } from './translate.js';
import { t, useT } from '../../i18n/index.js';
import { formatEmailDate } from '../../utils/dateFormat';
import { getSenderName, buildThreads } from '../../utils/emailParser';
import { mergesSentIntoThreads } from '../../utils/sentFolder';
import { Private } from '../../components/privacy/Private';
import { ReaderHeaderTools } from '../../components/email/ReaderHeaderTools';
import { describeMessageState, useBackedUp } from '../../components/email/MessageStateIcon';
import { withArchivedState } from '../../utils/quickActionFacts';
import { displayText } from '../../utils/bidiText';
import { Sheet } from './Sheet';
import { listScope, useDeleteShortcut } from './VisibleMail';

function keyOf(row) {
  return selectionKey(row, useMailStore.getState());
}

// Keep confirmation on for permanent deletes and uncertain destinations.
export function canUndoDelete(rows) {
  if (!rows) return true;
  const state = useMailStore.getState();
  return (
    rows.length > 0 &&
    rows.every((row) => {
      if (row.source === 'local-only' || row._origin === 'local-only') return false;
      return (
        inLocalFolder(row, state) ||
        serverDeleteDispositionOf([resolveEmailLocation(row, state)], state) === 'trash'
      );
    })
  );
}
function folder(row) {
  const box = resolveEmailLocation(row, useMailStore.getState())?.mailbox;
  return box === 'INBOX' ? t('sidebar.inbox') : box === 'Sent' ? t('list.sent') : box;
}
function locations(rows) {
  const counts = new Map();
  for (const row of rows) {
    const where = folder(row);
    const local = row.source === 'local-only' || row._origin === 'local-only';
    const box = local ? (where || t('app.vault')) + ' (' + t('list.onlyCopy') + ')' : where;
    if (box) counts.set(box, (counts.get(box) || 0) + 1);
  }
  return Array.from(counts, ([box, n]) => deskText('{count} in {folder}', { count: n, folder: box })).join(
    ' · ',
  );
}
function breakdown(rows) {
  const state = useMailStore.getState();
  const accounts = new Map();
  for (const row of rows) {
    const accountId = resolveEmailLocation(row, state)?.accountId;
    const name = state.accounts.find((a) => a.id === accountId)?.email || row._accountEmail;
    if (!accounts.has(name)) accounts.set(name, []);
    accounts.get(name).push(row);
  }
  return Array.from(accounts, ([name, messages]) => (
    <div key={name || 'mailbox'}>
      {name && (
        <>
          <Private kind="email">{name}</Private> ·{' '}
        </>
      )}
      {locations(messages)}
    </div>
  ));
}

export function ReaderLocation({ email }) {
  const archived = useMailStore((s) => s.archivedEmailIds);
  const serverKnown = useMailStore((s) => s.serverUids.complete);
  const backedUp = useBackedUp(email);
  const shown = withArchivedState(email, useMailStore.getState(), archived);
  const { icon, tone, label, detail } = describeMessageState(shown, { backedUp, serverKnown });
  const Icon = icon === 'drive' ? HardDrive : icon === 'cloud' ? Cloud : CloudOff;
  return (
    <span className="reader-location" data-tone={tone} title={detail}>
      <Icon size={15} />
      {label}
    </span>
  );
}

export function ReaderReview({ pending, onClose, confirm }) {
  const t = useT();
  const { desktopRows: rows, copy } = pending;
  const description = useId();
  const [expanded, setExpanded] = useState(false);
  const thread = useMailStore((s) => s.selectedThread);
  const others = useMemo(() => {
    // Include untouched siblings from every affected conversation, even
    // for a row menu opened beside a different thread in the reader.
    const state = useMailStore.getState();
    const keys = new Set(rows.map(keyOf));
    const related = new Map((pending.desktopScope || []).map((row) => [keyOf(row), row]));
    const conversations = buildThreads(
      mergesSentIntoThreads(state) ? state.getChatEmails() : state.sortedEmails,
    );
    if (thread) conversations.set(thread.threadId, thread);
    for (const conversation of conversations.values()) {
      const { emails } = conversation;
      if (emails.some((m) => keys.has(keyOf(m)))) {
        for (const message of emails) related.set(keyOf(message), message);
      }
    }
    return [...related.values()].filter((message) => !keys.has(keyOf(message)));
  }, [rows, thread, pending.desktopScope]);
  return (
    <Sheet
      role="alertdialog"
      describedBy={description}
      title={copy.title}
      onClose={onClose}
      footer={
        <>
          <button type="button" data-initial-focus onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="desk-primary reader-confirm" onClick={confirm}>
            {copy.confirmLabel}
          </button>
        </>
      }
    >
      <div id={description} className="reader-review-summary">
        <h3>{t('common.emailCount', { count: rows.length })}</h3>
        {breakdown(rows)}
        {others.length > 0 && (
          <p>
            {deskText('Unchanged')} · {locations(others)}
          </p>
        )}
        <p dir="auto">{displayText(copy.description)}</p>
      </div>
      <div className="desk-group">
        {(expanded ? rows : rows.slice(0, 5)).map((email) => (
          <div key={keyOf(email)} className="reader-sheet-message">
            <strong>
              <Private kind="name">{getSenderName(email)}</Private>
            </strong>
            <time>{email.date && formatEmailDate(email.date)}</time>
            <p>
              {folder(email)} · <Private kind="text">{email.snippet || email.subject}</Private>
            </p>
          </div>
        ))}
      </div>
      {rows.length > 5 && (
        <button
          type="button"
          className="desk-row"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? deskText('Show fewer')
            : deskText('Review all') + ' · ' + t('common.emailCount', { count: rows.length })}
        </button>
      )}
    </Sheet>
  );
}

export function ThreadHeader({
  thread,
  rows,
  readOnly,
  choosing,
  choose,
  save,
  archiveRows,
  folderRows,
  saving,
  exportThread,
  layout,
  setLayout,
  children,
}) {
  const t = useT();
  const [tools, showTools] = useState(false);
  const keys = useMailStore((s) => s.selectedEmailIds);
  const setSelected = useMailStore((s) => s.setEmailsSelected);
  const checked = rows.filter((row) => keys.has(keyOf(row)));
  const all = checked.length === rows.length;
  const saved = folderRows.filter((row) => !archiveRows.includes(row));
  const context = rows.filter((row) => !folderRows.includes(row));
  const outside = keys.size - checked.length;
  const entry = useRef(null);
  const finish = (cancel = false) => {
    const before = entry.current;
    if (cancel && before && before.scope === listScope()) {
      useMailStore.getState().setSelection(before.keys, [], before.snapshots);
    }
    entry.current = null;
    choose(false);
  };
  const select = () => {
    if (choosing) return finish(true);
    const state = useMailStore.getState();
    entry.current = {
      scope: listScope(),
      keys: [...state.selectedEmailIds],
      snapshots: state.selectedEmailSnapshots,
    };
    choose(true);
  };
  useDeleteShortcut('thread', () => {
    if (!readOnly && !choosing) select();
  });
  useEffect(() => {
    if (!choosing) return;
    const cancel = (event) => {
      if (event.type === 'keydown' && event.key !== 'Escape') return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      finish(true);
    };
    window.addEventListener('keydown', cancel, true);
    window.addEventListener('mail:back', cancel);
    return () => {
      window.removeEventListener('keydown', cancel, true);
      window.removeEventListener('mail:back', cancel);
    };
  }, [choosing, choose]);
  return (
    <header className="reader-thread-heading" data-tauri-drag-region={readOnly ? undefined : 'deep'}>
      {!readOnly && (
        <div className="reader-thread-toolbar">
          <MessagesSquare size={18} />
          <span aria-live="polite">
            {choosing
              ? deskText('{count} of {total} selected', { count: checked.length, total: rows.length })
              : t('common.emailCount', { count: rows.length })}
          </span>
          {choosing && rows.length > 1 && (
            <button type="button" onClick={() => setSelected(rows, !all)}>
              {all ? t('common.clear') : t('list.hideViewMailSelectAll') + ' ' + rows.length}
            </button>
          )}
          <button
            type="button"
            aria-label={choosing ? deskText('Cancel thread selection') : deskText('Select emails in thread')}
            onClick={select}
          >
            {choosing ? t('common.cancel') : t('mobile.quickActions.select')}
          </button>
          {choosing && (
            <button type="button" onClick={() => finish()}>
              {t('common.done')}
            </button>
          )}
          {!choosing && (
            <>
              <button
                type="button"
                title={deskText('Thread options')}
                aria-label={deskText('Thread options')}
                aria-haspopup="dialog"
                onClick={() => showTools(true)}
              >
                <MoreHorizontal size={19} />
              </button>
              <ReaderHeaderTools keepThread={thread} />
            </>
          )}
        </div>
      )}
      <h1>
        <Private kind="text">{thread.subject}</Private>
      </h1>
      <p>{locations(rows)}</p>
      {choosing && outside > 0 && (
        <div className="reader-extra-selection">
          {deskText('Outside this thread')} · {t('common.selectedCount', { count: outside })}
          <button
            type="button"
            onClick={() => useMailStore.getState().setSelection(checked.map(keyOf), checked)}
          >
            {deskText('Keep only this thread')}
          </button>
        </div>
      )}
      {tools && (
        <Sheet title={deskText('Thread options')} onClose={() => showTools(false)}>
          <h3>{t('email.thread.layout')}</h3>
          <div className="desk-group">
            {[
              [MessagesSquare, 'timeline'],
              [List, 'compact'],
              [Columns, 'split'],
            ].map(([Icon, name]) => (
              <button
                type="button"
                className="desk-row"
                key={name}
                aria-pressed={layout === name}
                onClick={() => {
                  setLayout(name);
                  showTools(false);
                }}
              >
                <Icon size={18} /> {t(`email.thread.layout.${name}`)}
                {layout === name && <Check size={18} className="reader-tick" />}
              </button>
            ))}
          </div>
          <h3>{t('email.thread.messagesInThread', { count: rows.length })}</h3>
          <div className="desk-group">
            <button
              type="button"
              className="desk-row"
              onClick={() => {
                showTools(false);
                exportThread();
              }}
            >
              <Download size={18} />
              <span>
                {t('email.thread.exportThread')}
                <small>{locations(rows)}</small>
              </span>
            </button>
            {save && (
              <button
                type="button"
                className="desk-row"
                disabled={saving}
                onClick={() => {
                  showTools(false);
                  save();
                }}
              >
                <HardDrive size={18} />
                <span>
                  {t('common.archive')}
                  <small>{locations(archiveRows)}</small>
                </span>
              </button>
            )}
          </div>
          {!!saved.length && (
            <p>
              {deskText('Already saved')} · {locations(saved)}
            </p>
          )}
          {!!context.length && (
            <p>
              {deskText('Outside this folder')} · {locations(context)}
            </p>
          )}
        </Sheet>
      )}
      {!choosing && children}
    </header>
  );
}

// These checks feed the same account + folder + uid selection and bulk actions as the inbox.
export function ThreadPick({ email, picked, onPick, single = false }) {
  const selected = useMailStore((s) => s.selectedEmailIds.has(selectionKey(email, s)));
  const account = useMailStore((s) => {
    const id = resolveEmailLocation(email, s)?.accountId;
    if (!id || !s.selectedThread?.emails.some((r) => resolveEmailLocation(r, s)?.accountId !== id))
      return null;
    return s.accounts.find((a) => a.id === id);
  });
  const checked = picked ?? selected;
  const setSelected = useMailStore((s) => s.setEmailsSelected);
  return (
    <button
      type="button"
      className="reader-pick"
      aria-pressed={single ? undefined : checked}
      onClick={() => (onPick ? onPick(email, !checked) : setSelected([email], !checked))}
    >
      {!single && <span className="reader-check">{checked && <Check size={15} strokeWidth={3} />}</span>}
      <span className="reader-pick-copy">
        <span>
          <strong>
            <Private kind="name">{getSenderName(email)}</Private>
          </strong>
          <time>{formatEmailDate(email.date)}</time>
        </span>
        <span>
          <Private kind="text">{email.snippet || email.previewText || email.subject}</Private>
        </span>
        {account && (
          <small>
            <Private kind="name">{account.name || account.email}</Private>
          </small>
        )}
        <small>
          {folder(email)}
          <ReaderLocation email={email} />
        </small>
      </span>
    </button>
  );
}

// The desktop app owns the action list, eligibility checks and execution. Only
// the default inline layout changes. A custom menu or wheel keeps its own UI.
export function MessageTools({ email, descriptors, onActionStart, moveButtonRef, display, keepsThread }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const button = useRef(null);
  const main = document.documentElement.dataset.fold
    ? ['forward', 'star']
    : ['reply', 'replyAll', 'forward', 'star'];
  // Whole-thread bookmarks live with the thread header, outside "This email".
  const extras = descriptors.filter(
    (item) => !main.includes(item.action) && (!keepsThread || item.action !== 'keep'),
  );
  const invoke = async (event, item) => {
    event.stopPropagation();
    onActionStart?.(event, open ? button.current : event.currentTarget, item);
    setOpen(false);
    try {
      await item.onActivate(event);
    } catch (error) {
      useMailStore.setState({ error: error?.message || String(error) });
    }
  };
  const entry = (item, more) => (
    <button
      type="button"
      key={item.id}
      className={more ? 'desk-row' : 'reader-direct'}
      data-quick-action={item.action}
      data-destructive={!!item.isDestructive}
      title={item.label}
      aria-label={item.label}
      disabled={item.disabled}
      onClick={(e) => invoke(e, item)}
    >
      {(more || display !== 'text-only') && item.Icon && <item.Icon size={more ? 18 : 16} />}
      {(more || display !== 'icon-only') && <span>{item.label}</span>}
    </button>
  );
  return (
    <div className="reader-message-tools quick-actions">
      {descriptors.filter((item) => main.includes(item.action)).map((item) => entry(item, false))}
      {extras.length > 0 && (
        <button
          type="button"
          ref={(el) => {
            button.current = el;
            if (moveButtonRef) moveButtonRef.current = el;
          }}
          className="reader-direct"
          title={deskText('Actions for this email')}
          aria-label={deskText('Actions for this email')}
          aria-haspopup="dialog"
          aria-expanded={open || descriptors.some((item) => item.expanded)}
          onClick={() => setOpen(true)}
        >
          <MoreHorizontal size={19} />
        </button>
      )}
      {open && (
        <Sheet
          title={t('contacts.scope.email')}
          onClose={() => {
            setOpen(false);
            button.current?.focus();
          }}
        >
          <div className="reader-sheet-message">
            <strong>
              <Private kind="name">{getSenderName(email)}</Private>
            </strong>
            <time>{formatEmailDate(email.date)}</time>
            <p>
              <Private kind="text">{email.subject}</Private>
            </p>
          </div>
          {[false, true].map((danger) => {
            const group = extras.filter((item) => !!item.isDestructive === danger);
            return (
              group.length > 0 && (
                <div className="desk-group" key={String(danger)}>
                  {group.map((item) => entry(item, true))}
                </div>
              )
            );
          })}
        </Sheet>
      )}
    </div>
  );
}
