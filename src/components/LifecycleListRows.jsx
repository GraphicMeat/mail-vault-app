import React from 'react';
import { Sparkles } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { useMailStore } from '../stores/mailStore';
import { READER_CLOSED } from '../stores/slices/readerThread';
import { useSettingsStore } from '../stores/settingsStore';
import { useLifecycleStore, lifecycleInView, lifecycleSubjectKey, leaveLesson, collapseTips, tipThreadTarget, tipThreadMembers, topAccountId } from '../stores/lifecycleStore';
import { formatEmailDate } from '../utils/dateFormat';
import { listRowGround } from '../utils/listRowGround';
import { placeTips, listRowTime } from '../utils/tipPlacement';
import { LifecycleRowActions } from './LifecycleRowActions';
import { NoteSwipe } from './NoteSwipe';
import { CompactThreadCount, ThreadDisclosure } from './ThreadRow';

const NONE = [];
/** A lesson under its thread: its text steps in, its ground spans the list (listRowGround). */
export const MEMBER_PAD = { markedPad: 'pl-[38px]', restPad: 'pl-10' };

/**
 * Show a lifecycle row in the reader, in place of the email that was open. Another row than the
 * open one leaves the open lesson, which may ask first (`leaveLesson`).
 */
export function openLifecycleRow(shown) {
  // The lessons' thread opens at its oldest unread lesson, else its newest.
  const row = shown.threadIds ? tipThreadTarget(useLifecycleStore.getState().rows) || shown : shown;
  const go = () => {
    // The reader shows one thing: leave the selected email so the note replaces it.
    useMailStore.setState(READER_CLOSED);
    useLifecycleStore.getState().open(row.id);
  };
  if (useLifecycleStore.getState().openId === row.id) go();
  else leaveLesson(go);
}

/** Delete on a lifecycle row: the note, or every lesson of the lessons' thread. */
export function dismissLifecycleRow(row) {
  (row.threadIds || [row.id]).forEach((id) => useLifecycleStore.getState().dismiss(id));
}

/**
 * The view the notes from MailVault are drawn in (lifecycleStore `lifecycleInView`): the list's
 * mailbox, account and account group, and the account on top of the sidebar's list with its group.
 */
export function useLifecycleView() {
  const activeMailbox = useMailStore((s) => s.activeMailbox);
  const unifiedFolder = useMailStore((s) => s.unifiedFolder);
  const unifiedInbox = useMailStore((s) => s.unifiedInbox);
  const unifiedGroup = useMailStore((s) => s.unifiedGroup);
  const mailboxScope = useMailStore((s) => s.mailboxScope);
  const activeAccountId = useMailStore((s) => s.activeAccountId);
  const accounts = useMailStore((s) => s.accounts);
  const accountOrder = useSettingsStore((s) => s.accountOrder);
  const hiddenAccounts = useSettingsStore((s) => s.hiddenAccounts);
  const accountGroups = useSettingsStore((s) => s.accountGroups);
  const top = React.useMemo(() => topAccountId(accounts), [accounts, accountOrder, hiddenAccounts]);
  const topGroup = (top && accountGroups?.[top]) || null;
  return React.useMemo(() => ({ activeMailbox, unifiedFolder, unifiedInbox, unifiedGroup, mailboxScope, activeAccountId, topAccountId: top, topGroup }),
    [activeMailbox, unifiedFolder, unifiedInbox, unifiedGroup, mailboxScope, activeAccountId, top, topGroup]);
}

/**
 * The daily tips the inbox list draws among its mail, in the views the notes from MailVault show
 * in (All inboxes, the top account's INBOX): the delivered lessons as ONE row, their thread
 * (lifecycleStore `collapseTips`, "MailVault onboarding"), at the newest lesson's time.
 */
export function useListTips() {
  const rows = useLifecycleStore((s) => s.rows);
  const view = useLifecycleView();
  return React.useMemo(() => {
    const tips = collapseTips(lifecycleInView(view, rows)
      .filter((row) => row.kind === 'tip' && lifecycleSubjectKey(row)));
    return tips.length ? tips : NONE;
  }, [rows, view]);
}

/**
 * The daily tips older than every row the inbox list holds, drawn after its last row
 * (useListTipBands). `rows`: those tips; the rest: each row's LifecycleListRow props.
 */
export function LifecycleListTail({ rows, ...rowProps }) {
  return (
    <div data-testid="lifecycle-list-tail" className="overflow-x-clip">
      {rows.map(row => <LifecycleListRow key={row.id} row={row} {...rowProps} />)}
    </div>
  );
}

/**
 * A daily tip as a row of the inbox list, at its delivery time among the mail (EmailList places it,
 * utils/tipPlacement.js). It reads as a mail from MailVault: bold while unread, plain once read, and
 * it stays until Delete removes it. Its actions are the user's row actions (LifecycleRowActions),
 * narrowed to Mark as read and Delete; a swipe does the same two (NoteSwipe). It is NOT a row of the
 * list: no `.virtual-row` (the row actions find rows by it), no selection key, and a Delete key on it deletes the tip, never the email the list has selected. `height`: the list's row height;
 * `compact`: its two-line layout; `dense`: compact density; `threadSlot`: the rows keep a column for
 * a conversation's chevron (expandable threads), so the tip's text lines up with theirs.
 * The tip's mark sits where a mail row has its checkbox: a tip has nothing to tick.
 *
 * The lessons' thread ("MailVault onboarding") unfolds as a mail thread does in that column: its
 * chevron draws every lesson under it, oldest first, indented, each a row that opens its lesson.
 */
export function LifecycleListRow(props) {
  const rows = useLifecycleStore((s) => s.rows);
  const unfolded = useLifecycleStore((s) => s.tipsUnfolded) && !!props.threadSlot;
  const members = React.useMemo(() => tipThreadMembers(props.row, rows, unfolded), [props.row, rows, unfolded]);
  return (
    <>
      <LessonListRow {...props} unfolded={members.length > 0} />
      {members.map((member) => <LessonListRow key={member.id} {...props} row={member} member />)}
    </>
  );
}

function LessonListRow({ row, height, compact = true, dense = false, threadSlot = false, member = false, unfolded = false }) {
  const t = useT();
  const inThread = useLifecycleStore((s) => (row.threadIds || [row.id]).includes(s.openId));
  // An unfolded thread marks the open lesson's own row; the thread row only relates to it.
  const selected = inThread && !unfolded;
  const count = row.threadIds?.length || 1;
  const highlight = useSettingsStore((s) => s.emailRowHighlight);
  const unread = !row.seen;
  const subject = t(lifecycleSubjectKey(row));
  const from = t('lifecycle.from');
  const date = Number.isFinite(row.atMs) ? formatEmailDate(new Date(row.atMs).toISOString()) : '';
  const weight = unread ? 'font-semibold text-mail-text' : 'text-mail-text';
  const remove = () => dismissLifecycleRow(row);
  const onKeyDown = (event) => {
    // The app's Delete shortcut deletes the selected email: on a tip (its actions included),
    // Delete and Backspace are the tip's own.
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
      {threadSlot && (
        <div className="row-gutter-slot">
          {!member && count > 1 && <ThreadDisclosure expanded={unfolded} threadId={row.id} onToggleExpand={() => useLifecycleStore.getState().toggleTips()} />}
        </div>
      )}
      <div className="row-gutter-cell">
        <div className="row-gutter-check"><span className="w-4 h-4 grid place-items-center">{icon}</span></div>
        <div className="row-gutter-slot" />
      </div>
    </div>
  );
  // Its actions are the user's row actions for mail, narrowed to Mark as read and Delete.
  const markRead = () => useLifecycleStore.getState().markSeen(row.threadIds || [row.id]);
  const actions = (
    <LifecycleRowActions identity={row.id} unread={unread} onRead={markRead} onDelete={remove} display={compact ? 'icon-only' : undefined} />
  );
  return (
    <NoteSwipe onRemove={remove} onRead={unread ? markRead : undefined}
      data-testid={member ? 'lesson-thread-item' : 'lifecycle-list-row'} data-lifecycle-row="" data-unread={String(unread)} role="button" tabIndex={0}
      aria-label={`${from}: ${subject}`} aria-current={selected ? 'true' : undefined} draggable={false}
      onClick={() => openLifecycleRow(row)} onKeyDown={onKeyDown}
      style={{ height, paddingTop: compact ? 'var(--row-top)' : undefined }}
      className={`group relative flex px-4 border-b border-mail-border cursor-pointer select-none
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-mail-accent
        ${compact ? `row-compact${dense ? ' row-dense' : ''} items-start gap-2` : 'items-center gap-3'} ${listRowGround({ highlight, selected, related: inThread && unfolded, unread, ...(member && MEMBER_PAD) })}`}>
      {compact ? (
        <>
          {gutter}
          <div className={`flex-1 min-w-0 ${dense ? 'py-0.5' : 'py-1.5'}`}>
            <div className="flex items-center gap-1.5">
              <span className={`truncate min-w-0 text-xs ${weight}`}>{from}</span>
              <CompactThreadCount data-testid="lifecycle-thread-count" count={count} />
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
            {count > 1 && <span data-testid="lifecycle-thread-count" className="flex-shrink-0 min-w-[20px] h-5 px-1.5 bg-mail-text-muted/15 rounded-full text-mail-text-muted text-xs font-medium flex items-center justify-center">{count}</span>}
            <span className="ml-auto text-xs text-mail-text-muted whitespace-nowrap flex-shrink-0">{date}</span>
          </div>
        </>
      )}
      {actions}
    </NoteSwipe>
  );
}

// No daily tips placed in the list.
const NO_TIPS = Object.freeze({ byIndex: new Map(), tail: [] });
const monthOf = (ms) => { const d = new Date(ms); return d.getFullYear() * 12 + d.getMonth(); };

/**
 * The daily tips, drawn in the inbox list among the mail at the time each came (utils/
 * tipPlacement.js), in the slot of the first row not newer than it, above that row: the list's
 * rows keep their indices, so nothing that acts on rows (selection, ranges, swipes, the scrubber,
 * keyboard and bulk actions) can reach a tip, and no count includes one. Only in the plain time-
 * ordered list of an INBOX or All inboxes; grouped by sender, in the explorer, an open view or an
 * empty inbox they are pinned above the list instead (`pinTips`), and a search shows none.
 *
 * `tipBandPx(i)`: the height the tips add to row i's slot; `tipBandsAt(index, item)`: that slot's
 * tip rows (`monthHeaderHeight`: the height of a row's month header); `tail`: the tips older than
 * every loaded row, drawn after the list.
 */
export function useListTipBands({
  threadedDisplay, rowCount, unreadOnly, isExplorer, emailListGrouping, activeViewId, searchActive,
  showSkeleton, loading, viewLoading, hasMoreEmails, monthHeaders, monthHeaderHeight, rowHeight, isCompact, listDensity, threadMode,
}) {
  const allListTips = useListTips();
  // All inboxes opens 50 rows at a time: until the last, its list is cut short. So it is while an
  // account's first mail is still on its way.
  const cutShort = useMailStore(s => (s.unifiedInbox || s.activeMailbox === 'UNIFIED') && (!!s.loadingProgress || !!s.firstCheckPending));
  const openLifecycleId = useLifecycleStore(s => s.openId);
  const lifecycleRows = useLifecycleStore(s => s.rows);
  const threadSlot = threadMode === 'expandable' && !searchActive;
  // The lessons' thread unfolds only where the rows keep a chevron's column (LifecycleListRow).
  const unfolded = useLifecycleStore(s => s.tipsUnfolded) && threadSlot;
  const listTips = React.useMemo(() => (unreadOnly ? allListTips.filter(row => !row.seen || (row.threadIds || [row.id]).includes(openLifecycleId)) : allListTips),
    [allListTips, unreadOnly, openLifecycleId]);
  const tipsTimeOrdered = !isExplorer && emailListGrouping !== 'sender' && !activeViewId && !searchActive;
  const tipsInList = tipsTimeOrdered && rowCount > 0 && !(showSkeleton && loading) && !viewLoading;
  const pinTips = !tipsTimeOrdered || (rowCount === 0 && !loading);
  const tipPlacement = React.useMemo(
    () => (tipsInList && listTips.length ? placeTips(threadedDisplay, listTips, { complete: !hasMoreEmails && !cutShort }) : NO_TIPS),
    // `unfolded` and the rows: a new placement re-measures the list for the lessons drawn or folded.
    [tipsInList, listTips, threadedDisplay, hasMoreEmails, cutShort, unfolded, lifecycleRows],
  );
  const rowProps = { height: rowHeight, compact: isCompact, dense: listDensity === 'compact', threadSlot };
  // The rows a placed tip takes: its own, and an unfolded thread's lessons under it.
  const rowsOf = tips => (tips || []).reduce((n, row) => n + 1 + tipThreadMembers(row, lifecycleRows, unfolded).length, 0);
  const tipBandPx = i => rowsOf(tipPlacement.byIndex.get(i)) * rowHeight;
  // A slot's tips, split by the month header the row may carry: a tip of another month sits above
  // it, one of the row's own month under it. `offset`: where the row itself starts in the slot.
  const tipBandsAt = (index, item) => {
    const tips = tipPlacement.byIndex.get(index);
    const header = monthHeaders.has(index) ? monthHeaderHeight : 0;
    if (!tips) return null;
    const rowMonth = monthOf(listRowTime(item));
    const above = header ? tips.filter(row => monthOf(row.atMs) !== rowMonth) : tips;
    const below = header ? tips.filter(row => monthOf(row.atMs) === rowMonth) : [];
    const draw = rows => rows.map(row => <LifecycleListRow key={row.id} row={row} {...rowProps} />);
    return { above: draw(above), below: draw(below), offset: header + rowsOf(tips) * rowHeight };
  };
  const tail = tipsInList && tipPlacement.tail.length > 0 && !isExplorer && emailListGrouping !== 'sender' && (
    <LifecycleListTail rows={tipPlacement.tail} {...rowProps} />);
  return { pinTips, tipPlacement, tipBandPx, tipBandsAt, tail };
}
