// The small app window a customization tip draws under an option (tips 3, 4,
// 5 and 11): the person's accounts and folders, their list's newest messages
// drawn by the list's own row, and the first of them open in the reader, all
// read-only. The option drives one thing in it (where the reader sits, how a
// conversation shows, the rows' look, the colours); everything else is drawn
// as the person has it. Nothing in it is made up for a real message: a
// message with no text shows none, and a conversation is a real one or a
// tagged Example.
import React from 'react';
import { ChevronRight } from 'lucide-react';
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

const ROWS = 3;
// A conversation is looked for in this many of the list's newest rows: threading the whole list is
// the slow work the list itself defers.
const THREAD_WALK = 300;
// An unfolded conversation shows at most this many of its messages.
const MEMBERS = 4;
const NO_ACTIONS = {};
const noop = () => {};
const SHOWN_FOLDERS = ['inbox', 'sent', 'archive'];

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

// A conversation for a list with none: made up, tagged Example, never anyone's messages.
const ago = (hours) => new Date(Date.now() - hours * 36e5).toISOString();
function exampleConversation() {
  const subject = translate('tips.t1.sample.local');
  const reply = `Re: ${subject}`;
  // Oldest first, as a conversation holds them.
  return [
    { sender: 'Lena Ortiz', subject, date: ago(26) },
    { sender: 'Sam Patel', subject: reply, date: ago(5) },
    { sender: 'Lena Ortiz', subject: reply, date: ago(2) },
  ];
}

/** A real message or conversation, drawn by the list's own row in its anchor (the row is a virtual row). */
function RealRow({ height, selected, member, children }) {
  return (
    <div data-testid="mini-row" data-selected={String(selected)} data-example="false" className="bg-mail-surface flex-none"
      style={{ position: 'relative', height }}>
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

/** The reader with the first row's message open: an "Open email" line, then its subject, sender, date and first lines. */
function Reader({ open }) {
  const t = useT();
  return (
    <div data-testid="mini-reader" className="flex-1 min-w-0 min-h-0 p-1 flex">
      <div className="flex-1 min-w-0 rounded-lg ring-2 ring-inset ring-mail-accent px-3 py-2 overflow-hidden">
        <span data-testid="mini-open-label" className="inline-block mb-1.5 px-2 rounded-full bg-mail-accent-fill text-white text-[10.5px] leading-[18px] font-semibold">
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
        {open.snippet
          ? <p data-testid="mini-snippet" dir="auto" className="m-0 text-xs leading-relaxed text-mail-text line-clamp-4">{open.snippet}</p>
          : <p data-testid="mini-no-preview" className="m-0 text-xs text-mail-text-muted italic">{t('tips.noPreview')}</p>}
      </div>
    </div>
  );
}

// A real message as the reader heads it: masked as the list masks it, no text made up.
function openOf(email) {
  const snippet = cleanPreviewText(email.previewText || email.snippet);
  return {
    subject: React.createElement(Private, { kind: 'text' }, displayText(email.subject, '(No subject)')),
    sender: React.createElement(PartyNames, { parties: getRowParties(email) }),
    date: email.date ? formatDateTime(email.date) : '',
    snippet: snippet ? React.createElement(Private, { kind: 'text' }, snippet) : null,
  };
}

/**
 * The sample window. `data`: useOwnPreviewData's (accounts, folders, the three newest rows);
 * `layout`: 'beside' | 'below'; `listStyle`: 'compact' (two lines) | 'default' (one line);
 * `density`, `previewLines`: the rows' look; `threadMode`: draw the list's newest conversation
 * that way (none: the newest rows as they are); `threadSlot`: the rows keep the disclosure column
 * (the person's expandable list); `theme`, `palette`: the colours of this sample only, set on its
 * root as the palettes are (styles/palettes.css); `small`: a smaller window, for a grid.
 */
export function MiniWorkspace({ data, layout, listStyle, density, previewLines, threadMode = null, threadSlot = false, theme, palette, small = false }) {
  const t = useT();
  const activeAccountId = useMailStore((s) => s.activeAccountId);
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const unifiedInbox = useMailStore((s) => s.unifiedInbox);
  const accountColors = useSettingsStore((s) => s.accountColors);
  const threadSortOrder = useSettingsStore((s) => s.threadSortOrder);
  const compact = listStyle === 'compact';
  const height = listRowHeight(compact, previewLines, density);
  const look = { compact, dense: density === 'compact', previewLines, height };
  const Row = compact ? CompactEmailRow : EmailRow;
  const rowProps = {
    isChecked: false, onSelect: noop, onToggleSelection: noop, style: { height }, actions: NO_ACTIONS, preview: true,
    unifiedInbox, accountColors, isSaving: false, onStartSaving: noop, onStopSaving: noop,
    onRequestDelete: noop, onOpenMenu: noop, onCloseMenu: noop,
  };
  const message = (email, selected, { member = false, slot = threadSlot } = {}) => (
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
      .filter((email) => email && !thread?.emails.includes(email)).slice(0, ROWS - 1);
    const after = others.map((email) => message(email, false, { slot: expandable }));
    if (thread) {
      const ThreadComponent = compact ? CompactThreadRow : ThreadRow;
      const newestFirst = [...thread.emails].reverse().slice(0, MEMBERS);
      const members = threadSortOrder === 'newest-first' ? newestFirst : [...newestFirst].reverse();
      rows = threadMode === 'flat'
        ? newestFirst.map((email, index) => message(email, index === 0, { slot: false }))
        : [
          <RealRow key="thread" height={height} selected>
            <ThreadComponent rowId={`thread-${thread.threadId}`} thread={thread} isSelected onSelectThread={noop} onSetSelection={noop}
              anyChecked={false} style={{ height }} actions={NO_ACTIONS} isSaving={false} onStartSaving={noop} onStopSaving={noop}
              onRequestDelete={noop} onOpenMenu={noop} onCloseMenu={noop} expandable={expandable} expanded={expandable} onToggleExpand={noop} />
          </RealRow>,
          ...(expandable ? members.map((email) => message(email, false, { member: true, slot: true })) : []),
        ];
      rows.push(...after);
      open = openOf(thread.lastEmail);
    } else {
      const made = exampleConversation();
      const newestFirst = [...made].reverse();
      const members = threadSortOrder === 'newest-first' ? newestFirst : made;
      const names = 'Lena Ortiz, Sam Patel';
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
      rows.push(...after);
      const newest = made[made.length - 1];
      open = { subject: newest.subject, sender: newest.sender, date: formatDateTime(newest.date), snippet: null };
    }
  } else {
    const emails = data.emails.slice(0, ROWS);
    rows = emails.map((email, index) => message(email, index === 0));
    open = emails[0] ? openOf(emails[0]) : null;
  }

  const selectedAccount = data.accounts.find((account) => account.id === activeAccountId) ? activeAccountId : data.accounts[0]?.id;
  const shownFolders = data.folders.filter((folder) => SHOWN_FOLDERS.includes(folder.id));
  const folders = shownFolders.length ? shownFolders : [{ id: 'inbox', key: 'sidebar.inbox' }];
  const below = layout === 'below';
  const count = sortedEmails?.length || data.emails.length;

  return (
    <div data-testid="mini-workspace" data-layout={layout} data-theme={theme} data-palette={palette} inert=""
      className={`flex ${small ? 'h-[220px]' : 'h-[300px]'} rounded-[10px] border border-mail-border overflow-hidden bg-mail-bg text-mail-text text-xs text-left`}>
      <div data-testid="mini-sidebar" className={`${small ? 'w-[76px]' : 'w-[120px]'} flex-none flex flex-col gap-0.5 p-2 bg-mail-surface border-r border-mail-border overflow-hidden`}>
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
      <RowLookContext.Provider value={{ previewLines, density }}>
        <div className={`flex-1 min-w-0 flex ${below ? 'flex-col' : ''}`}>
          <div className={`flex flex-col min-w-0 overflow-hidden flex-none ${below ? 'max-h-[58%] border-b' : 'w-[48%] border-r'} border-mail-border`}>
            <div data-testid="mini-list-header" className="flex-none flex items-baseline gap-1.5 px-2.5 py-1.5 border-b border-mail-border bg-mail-surface font-semibold text-[12.5px]">
              {t('sidebar.inbox')}<small className="font-normal text-mail-text-muted">{count}</small>
            </div>
            {rows}
          </div>
          {open && <Reader open={open} />}
        </div>
      </RowLookContext.Provider>
    </div>
  );
}
