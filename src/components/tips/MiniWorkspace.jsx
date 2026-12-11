// The small app window a customization tip draws under an option: the
// person's accounts and folders, their list's newest messages drawn by the
// list's own row, and the first of them open in the reader. The option drives
// one thing in it (where the reader sits, how a conversation shows, the rows'
// look, the colours); everything else is drawn as the person has it. Nothing
// in it is made up for a real message: a message with no text shows none, and
// a conversation is a real one or a tagged Example.
//
// The window is as tall as what it lists: every row whole and the open email
// under or beside them, never a row cut at the bottom. MiniWindow is the frame
// alone, for the samples that draw rows of their own (TipScenes.jsx).
//
// Tip 2 lays the folders out as each of its options does (`sidebarFolders`):
// Tabs as the list's chip row above the rows, List under every account, Tree
// under the open account in the account list.
//
// `focus` outlines the part of the window the option changes, with a small
// "Changes here" label (FocusRing): the folders, the reader, the
// conversation's rows, the list or one row. Nothing else is outlined, the open
// email included, so the eye goes to what the option changes.
import React from 'react';
import { Archive, ChevronDown, ChevronRight, ChevronsUpDown, FileText, Folder, Inbox, MoreHorizontal, Send } from 'lucide-react';
import '../../styles/folder-tabs.css';
import { useT, t as translate } from '../../i18n/index.js';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { buildThreads, getRowParties } from '../../utils/emailParser';
import { displayText } from '../../utils/bidiText';
import { cleanPreviewText } from '../../utils/previewText';
import { formatDateTime, formatEmailDate } from '../../utils/dateFormat';
import { listRowGround } from '../../utils/listRowGround';
import { CompactEmailRow, EmailRow, PartyNames, RowGutter, RowLookContext, listRowHeight } from '../EmailRow';
import { CompactThreadRow, ThreadRow } from '../ThreadRow';
import { Private } from '../privacy/Private';
import { SAMPLE_FICTION, fold, senderOf, subjectOf } from './ArchiveVaultTip';

const ROWS = 3;

const LABEL_AT = { top: 'top-1', bottom: 'bottom-1', above: 'bottom-full mb-1.5' };

/** A conversation's rows held together, outlined when they are what the option changes (tip 4). */
function ConversationRows({ focus, children }) {
  return (
    <div data-testid="mini-conversation" className="relative flex-none flex flex-col">
      {children}
      {focus && <FocusRing part="rows" at="above" />}
    </div>
  );
}
// How many rows a list of rows and conversation groups holds.
const rowCountOf = (rows) => rows.reduce((n, row) => n + (row?.type === ConversationRows ? React.Children.count(row.props.children) : 1), 0);
// A conversation is looked for in this many of the list's newest rows: threading the whole list is
// the slow work the list itself defers.
const THREAD_WALK = 300;
// An unfolded conversation shows at most this many of its messages.
const MEMBERS = 4;
const NO_ACTIONS = {};
const noop = () => {};

/** The list header's height: the window's height is the header, the rows and the reader, added up. */
export const MINI_HEADER_PX = 30;
/** The folder chip row's height (styles/folder-tabs.css: 28px chips, 6px around them, the border). */
export const MINI_TABS_PX = 41;
// The chips the Tabs sample shows before its "More folders" button: as many as fit a sample list.
const CHIPS = 2;
const FOLDER_ICONS = { inbox: Inbox, sent: Send, drafts: FileText, archive: Archive };
// Tip 2's sidebar rows, in px: the window is made tall enough for all of them (folderSidebarPx).
const SIDE = { pad: 8, gap: 2, account: 24, folder: 20, heading: 20, switcher: 28 };
// The room the "Changes here" label takes at the foot of an outlined sidebar.
const FOCUS_LABEL_PX = 22;
// The window's own border, top and bottom.
const FRAME_PX = 2;
// The open email: beside the list it is at least this tall, under it this tall.
export const MINI_READER_PX = { beside: 200, below: 150, small: 110 };

// The list's newest conversation of two or more, per list array: every option card asks for it.
const conversations = new WeakMap();
function newestConversation(rows) {
  if (!rows) return null;
  if (conversations.has(rows)) return conversations.get(rows);
  let newest = null;
  for (const thread of buildThreads(rows.slice(0, THREAD_WALK).filter(Boolean)).values()) {
    if (thread.messageCount >= 2 && (!newest || thread.lastDate > newest.lastDate)) newest = thread;
  }
  conversations.set(rows, newest);
  return newest;
}

// A conversation for a list with none: made up from tip 1's cast, tagged Example, never anyone's
// messages, and never a name or a subject a row shown beside it has (a real mailbox can hold them).
const ago = (hours) => new Date(Date.now() - hours * 36e5).toISOString();
const bare = (subject) => fold(subject).replace(/^re:\s*/, '');
function exampleConversation(shown) {
  const senders = new Set(shown.map(senderOf));
  const subjects = new Set(shown.map((email) => bare(subjectOf(email))));
  const names = SAMPLE_FICTION.map(([sender]) => sender).filter((sender) => !senders.has(fold(sender)));
  const subject = SAMPLE_FICTION.map(([, key]) => translate(key))
    .find((text) => !/^re:/i.test(text) && !subjects.has(bare(text))) || translate(SAMPLE_FICTION[0][1]);
  const [first = SAMPLE_FICTION[0][0], second = SAMPLE_FICTION[1][0]] = names;
  const reply = `Re: ${subject}`;
  // Oldest first, as a conversation holds them.
  return {
    names: `${first}, ${second}`,
    messages: [
      { sender: first, subject, date: ago(26) },
      { sender: second, subject: reply, date: ago(5) },
      { sender: first, subject: reply, date: ago(2) },
    ],
  };
}

/**
 * The outline on the part of a sample the option changes, with its "Changes here" label (`at`:
 * 'top' or 'bottom' right inside it, or 'above' it: in the list's header, for rows at the top of
 * the list). Drawn over its parent, which is `relative`; it takes no room and no clicks.
 */
export function FocusRing({ part, at = 'top' }) {
  const t = useT();
  return (
    <span data-testid="mini-focus" data-part={part} aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-[3] rounded-[inherit] ring-2 ring-inset ring-mail-accent">
      <span className={`absolute right-1 ${LABEL_AT[at]} px-1.5 rounded-full bg-mail-accent-fill text-white text-[10px] leading-4 font-semibold whitespace-nowrap shadow-sm`}>
        {t('tips.changesHere')}
      </span>
    </span>
  );
}

/** A real message or conversation, drawn by the list's own row in its anchor (the row is a virtual row). */
export function RealRow({ height, selected, member, children, ...rest }) {
  return (
    <div data-testid="mini-row" data-selected={String(selected)} data-example="false" className="bg-mail-surface flex-none"
      style={{ position: 'relative', height }} {...rest}>
      {member ? <div data-testid="thread-member-row" className="thread-member">{children}</div> : children}
    </div>
  );
}

/**
 * A made-up message or conversation in the list row's own frame (the shape tip 1's Example rows
 * take): no custody chip, no click, read out as an example. `count`: a conversation row's count.
 */
function ExampleRow({ look, sender, subject, date, count, selected, threadSlot, disclosure, member }) {
  const t = useT();
  const highlight = useSettingsStore((s) => s.emailRowHighlight);
  const { compact, dense, previewLines, height } = look;
  const ground = listRowGround({ highlight, selected, related: false, unread: false });
  const tag = (
    <span className="flex-none px-1.5 rounded-full border border-mail-border-strong text-[10.5px] leading-4 font-semibold text-mail-text-muted">
      {t('tips.t1.example')}
    </span>
  );
  const badge = count ? (
    <span data-testid="mini-count" className="flex-shrink-0 min-w-[16px] h-4 px-1 bg-mail-text-muted/15 rounded-full text-mail-text-muted text-[10px] font-medium flex items-center justify-center">
      {count}
    </span>
  ) : null;
  const chevron = disclosure ? (
    <span className="w-5 h-5 flex items-center justify-center text-mail-text-muted">
      <ChevronRight size={14} className={disclosure === 'open' ? 'rotate-90' : ''} />
    </span>
  ) : null;
  const gutter = <RowGutter stacked={compact || previewLines > 0} threadSlot={threadSlot} disclosure={chevron} checked={false} onToggle={noop} state={null} />;
  const row = compact ? (
    <div className={`virtual-row row-compact row-top${dense ? ' row-dense' : ''} group relative flex gap-2 px-4 border-b border-mail-border ${ground}`} style={{ height }}>
      {gutter}
      <div className={`flex-1 min-w-0 ${dense ? 'py-0.5' : 'py-1.5'}`}>
        <div className="flex items-center gap-1.5">
          <span data-testid="row-sender" className="truncate min-w-0 text-xs text-mail-text">{sender}</span>{badge}{tag}
          <span className="text-xs text-mail-text-muted whitespace-nowrap ml-auto">{formatEmailDate(date)}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span data-testid="row-subject" className="flex-1 min-w-0 truncate text-sm leading-snug text-mail-text">{subject}</span>
        </div>
      </div>
    </div>
  ) : (
    <div className={`virtual-row group relative flex ${previewLines > 0 ? 'row-top' : 'items-center'}${dense ? ' row-dense' : ''} gap-3 px-4 border-b border-mail-border ${ground}`} style={{ height }}>
      {gutter}
      <div className="w-[32%] max-w-48 min-w-[80px] flex-shrink flex items-center gap-1.5 text-mail-text">
        <span data-testid="row-sender" className="truncate min-w-0">{sender}</span>{tag}
      </div>
      <div className="flex-1 min-w-[120px] flex items-center gap-2">
        <span data-testid="row-subject" className="flex-1 min-w-0 truncate text-mail-text">{subject}</span>{badge}
        <span className="ml-auto text-xs text-mail-text-muted whitespace-nowrap flex-shrink-0">{formatEmailDate(date)}</span>
      </div>
    </div>
  );
  return (
    <div data-testid="mini-row" data-selected={String(selected)} data-example="true" role="img"
      aria-label={t('tips.t1.exampleLabel', { sender, subject })} className="bg-mail-surface flex-none"
      style={{ position: 'relative', height }}>
      {member ? <div data-testid="thread-member-row" className="thread-member">{row}</div> : row}
    </div>
  );
}

/**
 * The reader with a message open: an "Open email" line, then its subject, sender, date and first
 * lines. `toolbar`: the reader's buttons above them; `height`: the reader's height; `lines`: how
 * many lines of text show; `focus`: the reader is what the option changes (outlined).
 */
export function Reader({ open, toolbar = null, height, lines = 4, focus = false, children, ...rest }) {
  const t = useT();
  return (
    <div data-testid="mini-reader" className="flex-1 min-w-0 min-h-0 p-1 flex" style={{ height }} {...rest}>
      <div className="relative flex-1 min-w-0 rounded-lg px-3 py-2 overflow-hidden">
        {focus && <FocusRing part="reader" />}
        {toolbar}
        <span data-testid="mini-open-label" className="inline-block mb-1.5 px-2 rounded-full bg-mail-surface-hover text-mail-text-muted text-[10.5px] leading-[18px] font-semibold">
          {t('tips.openEmail')}
        </span>
        <h4 data-testid="mini-subject" dir="auto" className="m-0 mb-0.5 text-[13.5px] leading-snug font-semibold text-mail-text line-clamp-2">
          {open.subject}
        </h4>
        <div className="mb-2 text-[11px] text-mail-text-muted flex flex-wrap gap-x-1.5">
          <span data-testid="mini-sender" className="truncate min-w-0" dir="auto">{open.sender}</span>
          <span aria-hidden="true">·</span>
          <span data-testid="mini-date">{open.date}</span>
        </div>
        {children}
        {open.snippet
          ? <p data-testid="mini-snippet" dir="auto" className="m-0 text-xs leading-relaxed text-mail-text" style={{ display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: lines, overflow: 'hidden' }}>{open.snippet}</p>
          : <p data-testid="mini-no-preview" className="m-0 text-xs text-mail-text-muted italic">{t('tips.noPreview')}</p>}
      </div>
    </div>
  );
}

// A real message as the reader heads it: masked as the list masks it, no text made up.
export function openOf(email) {
  const snippet = cleanPreviewText(email.previewText || email.snippet);
  return {
    subject: React.createElement(Private, { kind: 'text' }, displayText(email.subject, '(No subject)')),
    sender: React.createElement(PartyNames, { parties: getRowParties(email) }),
    date: email.date ? formatDateTime(email.date) : '',
    snippet: snippet ? React.createElement(Private, { kind: 'text' }, snippet) : null,
  };
}

/** The props the list's own row takes in a sample: nothing it does reaches a message. */
export function sampleRowProps(height, extra = {}) {
  return {
    isChecked: false, onSelect: noop, onToggleSelection: noop, style: { height }, actions: NO_ACTIONS, preview: true,
    isSaving: false, onStartSaving: noop, onStopSaving: noop, onRequestDelete: noop, onOpenMenu: noop, onCloseMenu: noop,
    ...extra,
  };
}

/** The rows' look in a sample: two lines or one, density and preview lines, and the row height they make. */
export function rowLook(listStyle, density, previewLines) {
  const compact = listStyle === 'compact';
  return { compact, dense: density === 'compact', density, previewLines, height: listRowHeight(compact, previewLines, density) };
}

/** How tall the reader is for a layout: beside the list it fills the window, under it a fixed height. */
const readerHeight = (layout, small, own) => own ?? (layout === 'below' ? (small ? MINI_READER_PX.small : MINI_READER_PX.below) : MINI_READER_PX.beside);

const folderName = (t, folder) => (folder.key ? t(folder.key) : folder.name);

/** The rows FolderSidebar draws for a mode, as heights. */
function sidebarRows(data, mode, switcher) {
  const accounts = Array(data.accounts.length).fill(SIDE.account);
  const folders = Array((data.folders || []).length).fill(SIDE.folder);
  if (switcher) return [SIDE.switcher, ...(mode === 'tabs' ? [] : [SIDE.heading, ...folders])];
  if (mode === 'tree') return [...accounts, ...(data.accounts.length ? folders : [])];
  if (mode === 'tabs') return accounts;
  return [SIDE.heading, ...accounts, SIDE.heading, ...folders];
}

/** How tall tip 2's sidebar is: its rows, the gaps between them and its padding. */
function folderSidebarPx(data, mode, switcher) {
  const rows = sidebarRows(data, mode, switcher);
  return rows.reduce((sum, px) => sum + px, 0) + Math.max(0, rows.length - 1) * SIDE.gap + 2 * SIDE.pad;
}

/** An account as the sidebar draws it: its colour and initial, its name; `chevron`: 'open' | 'closed' in the tree. */
function MiniAccount({ account, on, chevron = null }) {
  const Chevron = chevron === 'open' ? ChevronDown : ChevronRight;
  return (
    <div data-testid="mini-account" data-selected={String(on)} data-open={chevron ? String(chevron === 'open') : undefined}
      className={`flex-none flex items-center gap-1.5 px-1.5 rounded-md min-w-0 ${on ? 'bg-mail-accent-tint text-mail-accent-text' : 'text-mail-text'}`}
      style={{ height: SIDE.account }}>
      {chevron && <Chevron size={11} aria-hidden="true" className="flex-none -mr-0.5 text-mail-text-muted" />}
      <span aria-hidden="true" className="flex-none w-4 h-4 rounded-full grid place-items-center text-white text-[9px] font-bold"
        style={{ background: account.color }}>{account.initial}</span>
      <span className="truncate min-w-0">{account.name}</span>
    </div>
  );
}

/** A folder row: its icon and name, Inbox the open one; `indent`: under its account, as the tree draws it. */
function MiniFolder({ folder, indent = false }) {
  const t = useT();
  const Icon = FOLDER_ICONS[folder.id] || Folder;
  return (
    <div data-testid="mini-folder" data-indent={String(indent)}
      className={`flex-none flex items-center gap-1.5 rounded-md min-w-0 ${indent ? 'pl-6 pr-2' : 'px-2'} ${folder.id === 'inbox' ? 'bg-mail-surface-hover text-mail-text' : 'text-mail-text-muted'}`}
      style={{ height: SIDE.folder }}>
      <Icon size={12} aria-hidden="true" className="flex-none" />
      <span className="truncate min-w-0">{folderName(t, folder)}</span>
    </div>
  );
}

/**
 * Tip 2's sidebar, laid out as its option: `mode` 'tabs' (the accounts only; the folders are the
 * list's chips), 'shared' (every account, then the open account's folders) or 'tree' (each
 * account folded but the open one, its folders indented under it). `switcher`: one account picked
 * from a menu instead of the list, as the person may have it.
 */
function FolderSidebar({ data, mode, switcher, selectedAccount, focus = false }) {
  const t = useT();
  const heading = (key) => (
    <div className="flex-none flex items-end px-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-mail-text-muted"
      style={{ height: SIDE.heading }}>{t(key)}</div>
  );
  const open = data.accounts.find((account) => account.id === selectedAccount) || data.accounts[0];
  const folders = data.folders || [];
  let body;
  if (switcher) {
    body = (
      <>
        <div data-testid="mini-switcher" className="flex-none flex items-center gap-1.5 px-1.5 rounded-md border border-mail-border min-w-0"
          style={{ height: SIDE.switcher }}>
          <span aria-hidden="true" className="flex-none w-4 h-4 rounded-full grid place-items-center text-white text-[9px] font-bold"
            style={{ background: open?.color }}>{open?.initial}</span>
          <span className="truncate min-w-0 flex-1">{open?.name}</span>
          <ChevronsUpDown size={11} aria-hidden="true" className="flex-none text-mail-text-muted" />
        </div>
        {mode !== 'tabs' && <>{heading('sidebar.folders')}{folders.map((folder) => <MiniFolder key={folder.id} folder={folder} />)}</>}
      </>
    );
  } else if (mode === 'tree') {
    body = data.accounts.map((account) => {
      const on = account.id === open?.id;
      return (
        <React.Fragment key={account.id}>
          <MiniAccount account={account} on={on} chevron={on ? 'open' : 'closed'} />
          {on && folders.map((folder) => <MiniFolder key={folder.id} folder={folder} indent />)}
        </React.Fragment>
      );
    });
  } else if (mode === 'tabs') {
    body = data.accounts.map((account) => <MiniAccount key={account.id} account={account} on={account.id === open?.id} />);
  } else {
    body = (
      <>
        {heading('workspace.accounts')}
        {data.accounts.map((account) => <MiniAccount key={account.id} account={account} on={account.id === open?.id} />)}
        {heading('sidebar.folders')}
        {folders.map((folder) => <MiniFolder key={folder.id} folder={folder} />)}
      </>
    );
  }
  return (
    <div data-testid="mini-sidebar" data-folders={mode} data-accounts={switcher ? 'switcher' : 'list'} inert=""
      className="relative w-[136px] flex-none flex flex-col bg-mail-surface border-r border-mail-border overflow-hidden"
      // Focused, the "Changes here" label sits in its own room under the folders (the window reserves it).
      style={{ padding: SIDE.pad, paddingBottom: SIDE.pad + (focus ? FOCUS_LABEL_PX : 0), rowGap: SIDE.gap }}>
      {body}
      {focus && <FocusRing part="sidebar" at="bottom" />}
    </div>
  );
}

/**
 * The Tabs folder mode's chip row over the list (FolderTabs' look): Inbox on, as many chips as fit,
 * and the button that holds the rest, named "More folders" with how many there are.
 */
function FolderChips({ folders }) {
  const t = useT();
  const all = folders || [];
  const rest = Math.max(0, all.length - CHIPS);
  return (
    <div data-testid="mini-folder-tabs" className="folder-tabs flex-none overflow-hidden" style={{ height: MINI_TABS_PX }}>
      <div className="folder-tabs-scroll">
        {all.slice(0, CHIPS).map((folder) => {
          const Icon = FOLDER_ICONS[folder.id] || Folder;
          return (
            <span key={folder.id} className="folder-tab" aria-current={folder.id === 'inbox' ? 'true' : undefined}>
              <Icon size={14} aria-hidden="true" className="folder-tab-icon" />{folderName(t, folder)}
            </span>
          );
        })}
      </div>
      {rest > 0 ? (
        <span data-testid="mini-folder-more"
          className="flex-none inline-flex items-center gap-1 min-h-[28px] px-[11px] rounded-full border border-mail-border text-[12px] text-mail-text-muted whitespace-nowrap">
          <MoreHorizontal size={14} aria-hidden="true" className="flex-none" />{t('sidebar.moreFolders', { count: rest })}
        </span>
      ) : <span className="folder-tabs-more" aria-hidden="true"><MoreHorizontal size={16} /></span>}
    </div>
  );
}

/**
 * The window's frame. `data`: useOwnPreviewData's; `layout`: 'beside' | 'below' | 'list' (the
 * list alone, the whole window wide); `look`: rowLook's; `rowsPx`: the rows' heights added up
 * (the list is the header and exactly them); `count`: the number by the list's name; `reader`:
 * a render function given the reader's height (none for 'list'); `readerPx`: the reader's own
 * height; `live`: the window takes clicks (its sidebar never does), else it is inert; `overlay`:
 * drawn over the window (a toast); `theme`, `palette`: this window's colours; `small`: for a grid;
 * `sidebarFolders`: lay the folders out as that folder mode (FolderSidebar; none: the open account's
 * Inbox, Sent and Archive under it), `sidebarAccounts`: 'list' | 'switcher'.
 */
export function MiniWindow({ data, layout, look, rowsPx, count, children, reader, readerPx, theme, palette, small = false, live = false,
  overlay = null, sidebarFolders = null, sidebarAccounts = 'list', focus = null, noSidebar = false, ...rest }) {
  const t = useT();
  const activeAccountId = useMailStore((s) => s.activeAccountId);
  const chips = sidebarFolders === 'tabs';
  const listPx = MINI_HEADER_PX + (chips ? MINI_TABS_PX : 0) + rowsPx;
  const alone = layout === 'list';
  const below = layout === 'below';
  // Tip 2's sidebar is the subject: the window grows to show every account and folder in it.
  // Outlined, it has room at its foot for the "Changes here" label, clear of the last folder.
  const sidePx = !alone && sidebarFolders
    ? folderSidebarPx(data, sidebarFolders, sidebarAccounts === 'switcher') + (focus === 'sidebar' ? FOCUS_LABEL_PX : 0) : 0;
  let readerPx2 = alone ? 0 : readerHeight(layout, small, readerPx);
  if (below) readerPx2 = Math.max(readerPx2, sidePx - listPx);
  const inner = below ? listPx + readerPx2 : alone ? listPx : Math.max(listPx, readerPx2, sidePx);
  const selectedAccount = data.accounts.find((account) => account.id === activeAccountId) ? activeAccountId : data.accounts[0]?.id;
  const folders = data.windowFolders?.length ? data.windowFolders : [{ id: 'inbox', key: 'sidebar.inbox' }];
  return (
    <div data-testid="mini-workspace" data-layout={layout} data-theme={theme} data-palette={palette} inert={live ? undefined : ''}
      className="relative flex rounded-[10px] border border-mail-border overflow-hidden bg-mail-bg text-mail-text text-xs text-left"
      style={{ height: inner + FRAME_PX }} {...rest}>
      {!alone && sidebarFolders && (
        <FolderSidebar data={data} mode={sidebarFolders} switcher={sidebarAccounts === 'switcher'} selectedAccount={selectedAccount}
          focus={focus === 'sidebar'} />
      )}
      {!alone && !sidebarFolders && !noSidebar && (
        <div data-testid="mini-sidebar" inert=""
          className={`${small ? 'w-[76px]' : 'w-[120px]'} flex-none flex flex-col gap-0.5 p-2 bg-mail-surface border-r border-mail-border overflow-hidden`}>
          {data.accounts.map((account) => {
            const on = account.id === selectedAccount;
            return (
              <React.Fragment key={account.id}>
                <div data-testid="mini-account" data-selected={String(on)}
                  className={`flex items-center gap-1.5 px-1.5 py-1 rounded-md min-w-0 ${on ? 'bg-mail-accent-tint text-mail-accent-text' : 'text-mail-text'}`}>
                  <span aria-hidden="true" className="flex-none w-4 h-4 rounded-full grid place-items-center text-white text-[9px] font-bold"
                    style={{ background: account.color }}>{account.initial}</span>
                  <span className="truncate min-w-0">{account.name}</span>
                </div>
                {on && folders.map((folder) => (
                  <div key={folder.id} data-testid="mini-folder"
                    className={`px-2 py-0.5 rounded-md truncate ${folder.id === 'inbox' ? 'bg-mail-surface-hover text-mail-text' : 'text-mail-text-muted'}`}>
                    {folder.key ? t(folder.key) : folder.name}
                  </div>
                ))}
              </React.Fragment>
            );
          })}
        </div>
      )}
      <RowLookContext.Provider value={{ previewLines: look.previewLines, density: look.density }}>
        <div className={`flex-1 min-w-0 flex ${below || alone ? 'flex-col' : ''}`}>
          <div data-testid="mini-list" className={`relative flex flex-col min-w-0 overflow-hidden flex-none ${below ? 'border-b' : alone ? '' : `${chips ? 'w-[62%]' : 'w-[48%]'} border-r`} border-mail-border`}
            style={{ height: listPx }}>
            {/* The chips with the header over them: the folders' outline has its label in the header. */}
            <div className="relative flex-none flex flex-col">
              <div data-testid="mini-list-header" className="flex-none flex items-center gap-1.5 px-2.5 border-b border-mail-border bg-mail-surface font-semibold text-[12.5px]"
                style={{ height: MINI_HEADER_PX }}>
                {t('sidebar.inbox')}<small className="font-normal text-mail-text-muted">{count}</small>
              </div>
              {chips && <FolderChips folders={data.folders} />}
              {chips && focus === 'folders' && <FocusRing part="folders" />}
            </div>
            {children}
            {focus === 'list' && <FocusRing part="list" />}
          </div>
          {!alone && reader?.(below ? readerPx2 : inner)}
        </div>
      </RowLookContext.Provider>
      {overlay}
    </div>
  );
}

/**
 * The sample window. `data`: useOwnPreviewData's (accounts, folders, the newest rows); `layout`:
 * 'beside' | 'below' | 'list'; `listStyle`: 'compact' (two lines) | 'default' (one line);
 * `density`, `previewLines`: the rows' look; `rows`: how many of the newest show; `threadMode`:
 * draw the list's newest conversation that way (none: the newest rows as they are); `theme`,
 * `palette`: the colours of this sample only, set on its root as the palettes are
 * (styles/palettes.css); `small`: a smaller window, for a grid; `sidebarFolders`, `sidebarAccounts`:
 * the folders laid out as that mode (MiniWindow); `focus`: the part outlined as the one the option
 * changes ('folders' | 'sidebar' | 'reader' | 'rows', the conversation's | 'list'); `emails`: the
 * rows to list instead of the newest (tip 11's, the ones with the most text). The rows keep a
 * disclosure column only beside an expandable conversation.
 */
export function MiniWorkspace({ data, layout, listStyle, density, previewLines, rows: rowCount, threadMode = null, theme, palette, small = false,
  sidebarFolders = null, sidebarAccounts = 'list', focus = null, emails: listed = null }) {
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const unifiedInbox = useMailStore((s) => s.unifiedInbox);
  const accountColors = useSettingsStore((s) => s.accountColors);
  const threadSortOrder = useSettingsStore((s) => s.threadSortOrder);
  const look = rowLook(listStyle, density, previewLines);
  const { compact, height } = look;
  const shownRows = rowCount ?? (small ? ROWS - 1 : ROWS);
  const Row = compact ? CompactEmailRow : EmailRow;
  const rowProps = sampleRowProps(height, { unifiedInbox, accountColors });
  const message = (email, selected, { member = false, slot = false } = {}) => (
    <RealRow key={`m${email._accountId}|${email._mailbox}|${email.uid}`} height={height} selected={selected} member={member}>
      <Row rowId={email.uid} email={email} isSelected={selected} threadSlot={slot} {...rowProps} />
    </RealRow>
  );

  let rows;
  let open;
  if (threadMode) {
    const thread = newestConversation(sortedEmails);
    const expandable = threadMode === 'expandable';
    const others = (sortedEmails?.length ? sortedEmails : data.emails)
      .filter((email) => email && !thread?.emails.includes(email)).slice(0, shownRows - 1);
    const after = others.map((email) => message(email, false, { slot: expandable }));
    if (thread) {
      const ThreadComponent = compact ? CompactThreadRow : ThreadRow;
      const newestFirst = [...thread.emails].reverse().slice(0, MEMBERS);
      const members = threadSortOrder === 'newest-first' ? newestFirst : [...newestFirst].reverse();
      rows = threadMode === 'flat'
        ? newestFirst.map((email, index) => message(email, index === 0))
        : [
          <RealRow key="thread" height={height} selected>
            <ThreadComponent rowId={`thread-${thread.threadId}`} thread={thread} isSelected onSelectThread={noop} onSetSelection={noop}
              anyChecked={false} style={{ height }} actions={NO_ACTIONS} isSaving={false} onStartSaving={noop} onStopSaving={noop}
              onRequestDelete={noop} onOpenMenu={noop} onCloseMenu={noop} expandable={expandable} expanded={expandable} onToggleExpand={noop} />
          </RealRow>,
          ...(expandable ? members.map((email) => message(email, false, { member: true, slot: true })) : []),
        ];
      rows = [<ConversationRows key="conversation" focus={focus === 'rows'}>{rows}</ConversationRows>, ...after];
      open = openOf(thread.lastEmail);
    } else {
      const { names, messages: made } = exampleConversation(others);
      const newestFirst = [...made].reverse();
      const members = threadSortOrder === 'newest-first' ? newestFirst : made;
      const example = (m, i, extra) => (
        <ExampleRow key={`x${i}`} look={look} sender={m.sender} subject={m.subject} date={m.date} {...extra} />
      );
      rows = threadMode === 'flat'
        ? newestFirst.map((m, i) => example(m, i, { selected: i === 0, threadSlot: false }))
        : [
          example({ sender: names, subject: made[0].subject, date: made[2].date }, 't', {
            selected: true, count: made.length, threadSlot: expandable, disclosure: expandable ? 'open' : null,
          }),
          ...(expandable ? members.map((m, i) => example(m, i, { selected: false, threadSlot: true, member: true })) : []),
        ];
      rows = [<ConversationRows key="conversation" focus={focus === 'rows'}>{rows}</ConversationRows>, ...after];
      const newest = made[made.length - 1];
      open = { subject: newest.subject, sender: newest.sender, date: formatDateTime(newest.date), snippet: null };
    }
  } else {
    const emails = (listed || data.emails).slice(0, shownRows);
    rows = emails.map((email, index) => message(email, index === 0 && layout !== 'list'));
    open = emails[0] ? openOf(emails[0]) : null;
  }

  return (
    <MiniWindow data={data} layout={layout} look={look} rowsPx={rowCountOf(rows) * height} theme={theme} palette={palette} small={small}
      count={sortedEmails?.length || data.emails.length} sidebarFolders={sidebarFolders} sidebarAccounts={sidebarAccounts} focus={focus}
      reader={open ? (readerPx) => <Reader open={open} height={readerPx} lines={layout === 'below' ? 2 : 4} focus={focus === 'reader'} /> : null}>
      {rows}
    </MiniWindow>
  );
}
