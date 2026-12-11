// The sample under a customization tip's option: one function from the
// option's `preview` kind (src/data/tips.js) to its sample. The folders draw
// Settings' own preview (settings/views/PreviewViews.jsx); the reading pane,
// the conversations, the colours and the list's look a small app window
// (MiniWorkspace); the buttons, swipes, marking read and undo send that window
// with the option playing in it, and the notifications and backups a small
// scene (TipScenes.jsx). All of them are filled with the person's own
// accounts, folders and newest messages, masked as the list masks them.
import React, { useMemo } from 'react';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { getAccountColor, getAccountInitial } from '../../utils/accountAvatar';
import { getRowParties } from '../../utils/emailParser';
import { displayText } from '../../utils/bidiText';
import { cleanPreviewText } from '../../utils/previewText';
import { isOutgoingMailboxName } from '../../utils/sentFolder';
import { castRows } from '../../hooks/useQuickActionSamples';
import { SAMPLE_SIDEBAR_DATA, SidebarLayoutPreview } from '../settings/views/PreviewViews';
import { PartyNames } from '../EmailRow';
import { Private } from '../privacy/Private';
import { MiniWorkspace } from './MiniWorkspace';
import { ActionsPlayground, BackupSample, MarkReadSample, NotificationSample, SoundPlay, SwipeSample, UndoSendSample } from './TipScenes';

// System folders by their special use, as the samples name and draw them.
const ROLES = { '\\Sent': ['sent', 'list.sent'], '\\Drafts': ['drafts', 'sidebar.drafts'], '\\Archive': ['archive', 'common.archive'] };
const isInbox = (box) => String(box?.path ?? '').toLowerCase() === 'inbox' || box?.specialUse === '\\Inbox';
// A server that names no special use still names its folders: Sent as the list reads it, Archive by its name.
const ARCHIVE_NAME_RE = /^(archive|archives|archiv|archivo|archivio|archief|arkiv|archiwum)$/i;
const leaf = (box) => String(box?.name || box?.path || '').split(/[/.]/).pop().trim();
const isSent = (box) => box?.specialUse === '\\Sent' || isOutgoingMailboxName(box?.path) || isOutgoingMailboxName(box?.name);
const isArchive = (box) => box?.specialUse === '\\Archive' || ARCHIVE_NAME_RE.test(leaf(box));
// The app window samples' folders (MiniWorkspace): the open account's Inbox, Sent and Archive, in
// that order, wherever they sit in a long folder list.
const WINDOW_FOLDERS = [['inbox', 'sidebar.inbox', isInbox], ['sent', 'list.sent', isSent], ['archive', 'common.archive', isArchive]];
// The newest messages the samples draw: the app window samples three, the list's and the buttons' five.
const NEWEST = 5;

/**
 * The person's own mail for the samples: their accounts (names and colours),
 * the open account's folders (`windowFolders`: its Inbox, Sent and Archive),
 * the inbox's newest messages (`messages`, the three newest masked like the
 * list in privacy mode; `emails`, the five newest rows themselves, for the
 * samples drawn by the list's own row). A part with nothing in it yet keeps the
 * sample, so a sample is never empty.
 */
export function useOwnPreviewData() {
  const accounts = useMailStore((s) => s.accounts);
  const mailboxes = useMailStore((s) => s.mailboxes);
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const accountColors = useSettingsStore((s) => s.accountColors);
  const displayNames = useSettingsStore((s) => s.displayNames);
  const hiddenAccounts = useSettingsStore((s) => s.hiddenAccounts);
  return useMemo(() => {
    const ordered = useSettingsStore.getState().getOrderedAccounts?.(accounts || []) || accounts || [];
    const own = ordered.filter((account) => !hiddenAccounts?.[account.id]).slice(0, 4).map((account) => {
      const name = displayNames?.[account.id] || account.name || account.email || '';
      return {
        id: account.id,
        name: <Private kind="name">{name}</Private>,
        initial: getAccountInitial(account, displayNames?.[account.id]).slice(0, 1),
        color: getAccountColor(accountColors || {}, account),
      };
    });
    const boxes = (mailboxes || []).filter((box) => box && !(box.flags || []).includes('\\Noselect'));
    const folders = [
      ...boxes.filter(isInbox).slice(0, 1).map(() => ({ id: 'inbox', key: 'sidebar.inbox' })),
      ...boxes.filter((box) => !isInbox(box)).map((box) => {
        const role = ROLES[box.specialUse];
        return role ? { id: role[0], key: role[1] } : { id: box.path, name: box.name || box.path };
      }),
    ].slice(0, 6);
    const windowFolders = WINDOW_FOLDERS.filter(([, , is]) => boxes.some(is)).map(([id, key]) => ({ id, key }));
    // The list is newest first already: its first rows are the newest.
    const emails = (sortedEmails || []).filter(Boolean).slice(0, NEWEST);
    const messages = emails.slice(0, 3).map((email, index) => {
      const snippet = cleanPreviewText(email.previewText || email.snippet);
      const date = email.date ? new Date(email.date) : null;
      return {
        id: `${index}-${email.uid}`,
        sender: React.createElement(PartyNames, { parties: getRowParties(email) }),
        subject: React.createElement(Private, { kind: 'text' }, displayText(email.subject, '(No subject)')),
        snippet: snippet ? React.createElement(Private, { kind: 'text' }, snippet) : undefined,
        date: date && !Number.isNaN(date.getTime()) ? date : undefined,
        unread: !email.flags?.includes('\\Seen'),
      };
    });
    return {
      accounts: own.length ? own : SAMPLE_SIDEBAR_DATA.accounts,
      folders: folders.length ? folders : SAMPLE_SIDEBAR_DATA.folders,
      windowFolders,
      messages: messages.length ? messages : SAMPLE_SIDEBAR_DATA.messages,
      emails: emails.length ? emails : castRows(own[0]?.id || 'sample').slice(0, NEWEST),
    };
  }, [accounts, mailboxes, sortedEmails, accountColors, displayNames, hiddenAccounts]);
}

/**
 * The sample of `value` for a tip setting, as its `kind` draws it. `disabled`:
 * the option is off now and is drawn as it would look. `ctx`: useTipContext.
 */
export function TipPreview({ kind, setting, value, disabled, data, ctx }) {
  // The app window as the person has it; each kind swaps in its option. A list beside the reader
  // is too narrow for one line, so it draws two-line rows, as the real list does under 480px.
  const beside = ctx.layoutMode !== 'two-column';
  const own = {
    data, layout: beside ? 'beside' : 'below', listStyle: beside ? 'compact' : ctx.emailListStyle,
    density: ctx.listDensity, previewLines: ctx.listPreviewLines,
  };
  switch (kind) {
    case 'sidebar':
      return <SidebarLayoutPreview accounts={disabled ? 'list' : ctx.accountsMode} folders={value} data={data} />;
    case 'pane':
      // Under the list the rows are one line each, as the stacked list draws them.
      return value === 'two-column'
        ? <MiniWorkspace {...own} layout="below" listStyle="default" />
        : <MiniWorkspace {...own} layout="beside" listStyle="compact" />;
    case 'thread':
      return <MiniWorkspace {...own} threadMode={value} />;
    case 'theme':
      return <MiniWorkspace {...own} theme={value} palette={ctx.palette} />;
    case 'palette':
      // Two to a row: a window that narrow stacks the reader under the list, as the app does.
      return <MiniWorkspace {...own} layout="below" listStyle="compact" theme={ctx.theme} palette={value} small />;
    case 'quickActions':
      return <ActionsPlayground data={data} ctx={ctx} preset={value} />;
    case 'swipe':
      return <SwipeSample data={data} ctx={ctx} setting={setting} value={value} />;
    case 'markRead':
      return <MarkReadSample data={data} ctx={ctx} value={value} />;
    case 'undoSend':
      return <UndoSendSample data={data} ctx={ctx} value={value} />;
    case 'notification':
      return <NotificationSample data={data} value={value} />;
    case 'sound':
      return <SoundPlay value={value} />;
    case 'backup':
      return <BackupSample data={data} value={value} />;
    case 'list':
      // The list is the subject: the list alone, the whole window wide, with the five newest.
      return <MiniWorkspace {...own} layout="list" rows={NEWEST}
        listStyle={setting === 'emailListStyle' ? value : ctx.emailListStyle}
        density={(setting === 'listDensity' ? value : ctx.listDensity) === 'compact' ? 'compact' : 'comfortable'}
        previewLines={setting === 'listPreviewLines' ? value : ctx.listPreviewLines} />;
    default:
      return null;
  }
}
