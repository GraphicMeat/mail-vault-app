import React, { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  Folder,
  Maximize2,
  Minimize2,
  Reply,
  Settings,
  PenSquare,
  Trash2,
  Check,
  ChevronLeft,
  Mail,
  MailOpen,
} from 'lucide-react';
import { useT } from '../../i18n';
import { getAccountCacheMailboxes } from '../../services/cacheManager';
import { useMailStore } from '../../stores/mailStore';
import { resolveSelection } from '../../stores/selectionRows';
import { selectionKey, resolveEmailLocation, inLocalFolder } from '../../stores/slices/unifiedHelpers';
import { replyTarget } from '../../utils/replyTarget';
import { selectableFolders } from '../../components/MoveToFolderDropdown';
import { RefreshIcon } from '../../components/RefreshIcon';
import { Sheet } from './Sheet';
import { ThreadPick } from './Reader.jsx';
import { deskText } from './translate.js';
import { Private } from '../../components/privacy/Private';

const keyOf = (row) => selectionKey(row, useMailStore.getState());
const place = (row) => resolveEmailLocation(row, useMailStore.getState());
const spansAccounts = (rows) => new Set(rows.map((row) => place(row)?.accountId)).size > 1;
const canMove = (row) =>
  place(row) &&
  !inLocalFolder(row, useMailStore.getState()) &&
  row.source !== 'local-only' &&
  row._origin !== 'local-only' &&
  !row.serverDeleted &&
  !row.serverAbsent;

export function SidebarIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      aria-hidden
    >
      <rect x="2" y="4" width="20" height="16" rx="3.5" />
      <path d="M9 4v16M5 8h1.3M5 11h1.3M5 14h1.3" />
    </svg>
  );
}

function Action({ label, icon: Icon, children, ...props }) {
  return (
    <button type="button" aria-label={label} title={label} {...props}>
      {Icon ? <Icon size={23} strokeWidth={1.8} aria-hidden /> : children}
    </button>
  );
}

function Folders({ rows, onBack, onClose }) {
  const t = useT();
  const [error, setError] = useState('');
  const [target, setTarget] = useState(null);
  const [busy, setBusy] = useState(false);
  const accountId = place(rows[0])?.accountId;
  const account = useMailStore((s) => s.accounts.find((a) => a.id === accountId));
  // The phone holds live folder trees for every account. Desktop can also
  // resolve a non-active account from its cached restore descriptor.
  const mailboxes = useMailStore(
    (s) =>
      s.accountMailboxes?.[accountId] ??
      (s.activeAccountId === accountId ? s.mailboxes : getAccountCacheMailboxes(accountId)),
  );
  const folders = useMemo(() => {
    const excluded = new Set(rows.map((row) => place(row)?.mailbox));
    return selectableFolders(mailboxes || []).filter((folder) => !excluded.has(folder.path));
  }, [rows, mailboxes]);
  async function move() {
    if (busy || !folders.some((folder) => folder.path === target)) return;
    setBusy(true);
    try {
      await useMailStore.getState().moveEmails(rows.map(keyOf), target);
      onClose();
    } catch (e) {
      setError(t('list.moveFailed', { err: e.message }));
      setBusy(false);
    }
  }
  return (
    <Sheet
      title={t('selection.moveFolder')}
      onClose={onClose}
      onBack={onBack}
      footer={
        <>
          <button onClick={onClose}>{t('common.cancel')}</button>
          <button
            className="desk-primary"
            disabled={busy || !folders.some((folder) => folder.path === target)}
            onClick={move}
          >
            {busy ? t('moveTo.moving') : t('selection.move') + ' · ' + rows.length}
          </button>
        </>
      }
    >
      <p className="duo-context">
        <Private kind="name">{account?.name || account?.email}</Private> ·{' '}
        {t('common.emailCount', { count: rows.length })}
      </p>
      {error && <p role="alert">{error}</p>}
      {folders.length === 0 && <p>{t('moveTo.noFoldersFound')}</p>}
      <div className="desk-group">
        {folders.map((folder) => (
          <button
            key={folder.path}
            className="desk-row"
            disabled={busy}
            aria-pressed={target === folder.path}
            onClick={() => setTarget(folder.path)}
          >
            <Folder size={19} />
            <span>{folder.trail.join(' / ')}</span>
            {target === folder.path && <Check size={18} />}
          </button>
        ))}
      </div>
    </Sheet>
  );
}

function TargetSheet({ action, rows, choose, dismiss }) {
  const t = useT();
  const [picked, setPicked] = useState([]);
  const [step, setStep] = useState('messages');
  const reply = action === 'reply';
  const moving = action === 'move';
  const mixed = moving && spansAccounts(picked);
  const all = picked.length === rows.length;
  const labels = { reply: t('emailActionBar.reply'), move: t('selection.move'), delete: t('common.delete') };
  if (step === 'folders')
    return <Folders rows={picked} onClose={dismiss} onBack={() => setStep('messages')} />;
  return (
    <Sheet
      title={labels[action]}
      onClose={dismiss}
      footer={
        !reply && (
          <>
            <button onClick={() => setPicked(all ? [] : rows)}>
              {t(all ? 'common.clear' : 'list.hideViewMailSelectAll')}
            </button>
            <button
              className="desk-primary"
              disabled={!picked.length || mixed}
              onClick={() => (moving ? setStep('folders') : choose(picked))}
            >
              {t('common.continue')} · {picked.length}
            </button>
          </>
        )
      }
    >
      <p className="duo-context" role="status">
        {deskText(
          mixed
            ? 'Choose emails from one account to move together.'
            : reply
              ? 'Choose the email to reply to.'
              : moving
                ? 'Select the emails to move.'
                : 'Select the emails to delete.',
        )}
      </p>
      <div className="duo-picks">
        {rows.map((email) => (
          <ThreadPick
            key={keyOf(email)}
            email={email}
            single={reply}
            picked={picked.includes(email)}
            onPick={(row, add) =>
              reply ? choose([row]) : setPicked(add ? [...picked, row] : picked.filter((r) => r !== row))
            }
          />
        ))}
      </div>
    </Sheet>
  );
}

// Split and full-screen use the same mounted reader. This preserves scroll
// position, the active search, expanded messages and in-progress selections.
export function DuoBar({
  onCompose,
  onOpenSettings,
  duoReply,
  splitMail,
  back,
  spinning,
  open,
  showFolders,
}) {
  const t = useT();
  const thread = useMailStore((s) => s.selectedThread);
  const message = useMailStore((s) => s.selectedEmail);
  const keys = useMailStore((s) => s.selectedEmailIds);
  const [wide, setWide] = useState(false);
  const [sheet, setSheet] = useState(null);
  const reading = !!(thread || message);
  const expanded = !!(wide && reading && splitMail);
  const selected = keys.size > 0;
  const rows = selected
    ? resolveSelection(keys, useMailStore.getState())
        .resolved.filter((r) => !r.keyOnly)
        .map((r) => r.email)
    : thread
      ? [...thread.emails].sort((a, b) => new Date(b.date) - new Date(a.date))
      : message
        ? [message]
        : [];
  const movable = rows.filter(canMove);
  const unread = rows.some((row) => !row.flags?.includes('\\Seen'));
  const close = () => setSheet(null);
  const full = reading && (expanded || !splitMail);
  const wasReading = useRef(false);
  useEffect(() => {
    if (!reading && wasReading.current) setWide(false);
    wasReading.current = reading;
  }, [reading]);
  useEffect(() => {
    close();
  }, [thread?.threadId, message?.uid]);
  const run = async (action, picked) => {
    const state = useMailStore.getState();
    if (action === 'reply') {
      close();
      // The quoted context needs every body; resolve each once, the reply target among them.
      const context = thread && (await Promise.all(rows.map((row) => replyTarget(row, null, state))));
      const email = context?.[rows.indexOf(picked[0])] ?? (await replyTarget(picked[0], null, state));
      duoReply(context ? { ...email, _threadContext: context } : email);
    } else if (action === 'delete') {
      // Use the ordinary selection review, including the vault and Sent
      // breakdown, rather than silently deleting an entire conversation.
      const ticked = !selected && thread;
      flushSync(() => {
        close();
        if (ticked) state.setSelection(picked.map(keyOf), picked);
      });
      const onCancel = ticked ? () => useMailStore.getState().clearSelection() : undefined;
      const handled = !window.dispatchEvent(
        new CustomEvent('mail:delete-' + (selected || thread ? 'selection' : 'message'), { cancelable: true, detail: { onCancel } }),
      );
      // No review opened: give back the empty selection the pick replaced.
      if (ticked && !handled) useMailStore.getState().clearSelection();
    } else setSheet({ action: 'folders', rows: picked });
  };
  function request(action) {
    const options = action === 'move' ? movable : rows;
    if (selected || rows.length === 1) run(action, options);
    else setSheet({ action, rows: options });
  }
  const backLabel = !splitMail ? t('common.back') : deskText(expanded ? 'Show message list' : 'Expand email');
  const actionCount = selected ? ' · ' + keys.size : '';
  return (
    <>
      <div className="duo-toolbar" data-fold-slot="strip" data-wide={expanded || undefined}>
        {!full && (
          <Action
            className="duo-folders"
            data-fold-slot="lead"
            icon={SidebarIcon}
            label={t('sidebar.folderTabs')}
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={showFolders}
          />
        )}
        <nav className="duo-rail" data-fold-slot="edge" aria-label={t('workspace.messages')}>
          {reading && (
            <Action
              icon={!splitMail ? ChevronLeft : expanded ? Minimize2 : Maximize2}
              label={backLabel}
              data-testid="duo-expand"
              data-nav-back={splitMail ? undefined : ''}
              onClick={() => (splitMail ? setWide(!expanded) : back())}
            />
          )}
          <div className="duo-lower">
            <div className="duo-group">
              {selected || reading ? (
                <>
                  <Action
                    icon={Trash2}
                    label={t('common.delete') + actionCount}
                    data-testid="duo-delete"
                    disabled={!rows.length || (selected && rows.length !== keys.size)}
                    onClick={() => request('delete')}
                  />
                  <Action
                    icon={Folder}
                    label={t('selection.moveFolder') + actionCount}
                    data-testid="duo-move"
                    disabled={
                      !movable.length ||
                      (selected && (spansAccounts(movable) || movable.length !== keys.size))
                    }
                    onClick={() => request('move')}
                  />
                  {selected ? (
                    <Action
                      icon={unread ? MailOpen : Mail}
                      label={t(unread ? 'rowMenu.markRead' : 'rowMenu.markUnread')}
                      onClick={() => {
                        const state = useMailStore.getState();
                        if (unread) state.markSelectedAsRead();
                        else state.markSelectedAsUnread();
                      }}
                    />
                  ) : (
                    <Action
                      icon={Reply}
                      label={t('emailActionBar.reply')}
                      data-testid="duo-reply"
                      onClick={() => request('reply')}
                    />
                  )}
                </>
              ) : (
                <>
                  <Action
                    label={t('sidebar.refreshEmails')}
                    onClick={() => useMailStore.getState().refreshCurrentView()}
                  >
                    <RefreshIcon spinning={spinning} />
                  </Action>
                  <Action icon={Settings} label={t('sidebar.settings')} onClick={() => onOpenSettings()} />
                </>
              )}
            </div>
            <Action
              icon={PenSquare}
              data-testid="duo-compose"
              label={t('sidebar.compose')}
              onClick={() => onCompose()}
            />
          </div>
        </nav>
      </div>
      {sheet &&
        (sheet.action === 'folders' ? (
          <Folders rows={sheet.rows} onClose={close} />
        ) : (
          <TargetSheet {...sheet} dismiss={close} choose={(picked) => run(sheet.action, picked)} />
        ))}
    </>
  );
}
