import { deskText } from '../mail/translate.js';
import { SenderAlertIcon, getSenderAlertLevel } from '../../components/SenderAlertIcon';
import { LinkAlertIcon } from '../../components/LinkAlertIcon';
import { ReplyToAlertIcon, getThreadReplyToMismatch } from '../../components/ReplyToAlertIcon';
import { TrackerAlertIcon, getThreadTrackerInfo } from '../../components/TrackerAlertIcon';
import { getAlertsForEmails, getLinkAlertLevel } from '../../services/bodyScan';
import { createLongPress } from '../../mobile/gestures/recognizers';
import { haptic } from '../../mobile/haptics';
import { followFinger } from '../../components/quickActionsFinger';
import { runRowQuickAction } from '../../utils/rowActionRegistry';
import { SWIPE_ACTION_LABELS } from '../../components/SwipeBackdrop';
import { AccountBadge, AccountRowMarks, useAccountHover } from '../../components/AccountBadge';
import { BimiLogo } from '../../components/email/BimiLogo';
import { useSettingsStore, isTrackerBlockingActive } from '../../stores/settingsStore';
import React, { useState } from 'react';
import { Button, GridList, ToggleButton, Tooltip, TooltipTrigger } from 'react-aria-components';
import { SearchResultCell, resultHighlights } from './SearchResultCell';
import { MailCell } from '../../ui/aria/MailCell';
import { ListItem } from '../../ui/aria/IOSListItem';
import { AnimatePresence } from 'motion/react';
import { rowWindow, rowPosition } from './rowWindow';
import { useShiftSelect } from '../../hooks/emailList/useShiftSelect';
import { ChevronDown, ChevronRight, Cloud } from 'lucide-react';
import { threadRowMembers, getRowParties, getSenderName, partyNames } from '../../utils/emailParser';
import { isOutgoingRow } from '../../utils/sentFolder';
import { cleanPreviewText } from '../../utils/previewText';
import { TagChips } from '../../components/TagChips';
import { formatEmailDate, formatRowDateTime } from '../../utils/dateFormat';
import { usePrivateAttr, usePrivacyActive } from '../../hooks/usePrivacy';
import { useT } from '../../i18n';
import { describeMessageState, StateGlyph, useBackedUp } from '../../components/email/MessageStateIcon';
import { withArchivedState } from '../../utils/quickActionFacts';
import { useMailStore } from '../../stores/mailStore';
import { listRowHeight, useAskedPreview } from '../../components/EmailRow';
import '../../ui/aria/mail-grid.css';

export function EditButton({ active, onChange }) {
  const t = useT();
  return (
    <ToggleButton className="mail-toolbar-button ios-edit" isSelected={active} onChange={onChange}>
      {t(active ? 'common.done' : 'editor.link.edit')}
    </ToggleButton>
  );
}

function Storage({ email }) {
  const backedUp = useBackedUp(email);
  const serverKnown = useMailStore((s) => s.serverUids.complete);
  const archive = useMailStore((s) => s.archivedEmailIds);
  const state = describeMessageState(withArchivedState(email, useMailStore.getState(), archive), {
    backedUp,
    serverKnown,
  });
  return (
    <TooltipTrigger delay={300}>
      <Button className="ios-storage" data-testid="msg-state-icon" data-state={state.id} data-tone={state.tone} aria-label={state.label}>
        <StateGlyph state={state} size={15} />
      </Button>
      <Tooltip className="ios-tooltip">
        {state.label} · {state.detail}
      </Tooltip>
    </TooltipTrigger>
  );
}

function Cell({
  highlights,
  row,
  editing,
  shown,
  lines,
  index,
  header,
  trackpad,
  left,
  right,
  revealRow,
  expandable,
  expanded,
  expand,
  unifiedInbox,
  accountColors,
  renderActions,
  itemProps,
  position,
  showTime = false,
  sample = false,
}) {
  const { email, thread, members, sender, subject, id } = row;
  const Content = highlights ? SearchResultCell : MailCell;
  // No stored preview: ask for one, as the classic row does.
  const pa = usePrivateAttr();
  const asked = useAskedPreview(sample || highlights ? null : email, lines > 0 && !row.preview);
  const preview = row.preview || pa(asked);
  const senderAlert = getSenderAlertLevel(members);
  const linkLevel = getLinkAlertLevel(members);
  const trackerBlocking = useSettingsStore(isTrackerBlockingActive);
  const t = useT();
  const unread = thread
    ? members.some((m) => !m.flags?.includes('\\Seen'))
    : !email.flags?.includes('\\Seen');
  const starred = members.some((m) => m.flags?.includes('\\Flagged'));
  const deletable = members.filter((m) => m.source !== 'local-only' && !m.serverDeleted && !m.serverAbsent);
  const faceRef = React.useRef(null);
  const [point, setPoint] = useState(null);
  // Select mode unmounts the actions: the old point would open the wheel again on the way out.
  if (editing && point) setPoint(null);
  // The finger that opened the wheel, followed until it lifts.
  const finger = React.useRef(null);
  const interactive = !sample && !editing && !!renderActions;
  // Keep the grid item's React Aria press responder in charge of taps.
  // A nested press responder consumes normal pointer-up events.
  const hold = React.useMemo(
    () =>
      createLongPress({
        onFire: (position) => {
          const face = faceRef.current;
          if (!face) return;
          // Primary, or the row's own drag (motion ignores the rest) goes on under the wheel.
          face.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerType: 'touch', isPrimary: true }));
          setPoint(position);
          // The finger is still down: it picks a wedge by sliding to it, or nothing by coming back
          // to the centre (quickActionsFinger.js), which closes the wheel as Escape does.
          finger.current?.();
          finger.current = followFinger({
            ...position,
            onHot: () => haptic.selection(),
            onDismiss: () =>
              document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
          });
        },
      }),
    [],
  );
  React.useEffect(() => () => finger.current?.(), []);
  React.useEffect(() => hold.cancel, [hold, interactive]);
  const longPressProps = interactive
    ? {
        onPointerDown(e) {
          if (e.pointerType === 'touch' && e.isPrimary && !e.target.closest('button,input,a'))
            hold.down(e.clientX, e.clientY);
        },
        onPointerMove: (e) => hold.move(e.clientX, e.clientY),
        onPointerUp: hold.cancel,
        onPointerCancel: hold.cancel,
        onPointerLeave: hold.cancel,
      }
    : {};
  const actionFor = (action) => {
    if (!interactive || !SWIPE_ACTION_LABELS[action] || action === 'none') return null;
    if (action === 'delete' && !deletable.length) return null;
    return () => {
      revealRow(null);
      runRowQuickAction(faceRef.current, action === 'star' ? ['star', 'unstar'] : [action]);
    };
  };
  const hover = useAccountHover(email._accountId, !!(unifiedInbox && email._accountEmail));
  const isExpanded = thread && expanded?.has(thread.threadId);
  return (
    <ListItem
      {...itemProps?.(index)}
      style={position}
      aria-rowindex={position ? index + 1 : undefined}
      faceRef={faceRef}
      hover={{
        ...hover,
        ...longPressProps,
        onContextMenu: interactive
          ? (event) => {
              event.preventDefault();
              setPoint({ x: event.clientX, y: event.clientY });
            }
          : undefined,
      }}
      id={id}
      textValue={[
        sender,
        subject,
        preview,
        editing && thread
          ? deskText('{count} of {total} selected', { count: row.picked, total: thread.messageCount ?? members.length }) +
            '. ' +
            deskText('{count} shown', { count: t('common.emailCount', { count: members.length }) })
          : null,
      ]
        .filter(Boolean)
        .join('\n')}
      onRemove={actionFor(left)}
      trailingClass={'swipe-' + left}
      deleteLabel={left && t(SWIPE_ACTION_LABELS[left])}
      onLeading={actionFor(right)}
      leading={{ label: right && t(SWIPE_ACTION_LABELS[right]), className: 'swipe-' + right }}
      shown={shown}
      reveal={revealRow}
      header={header}
      trackpad={trackpad}
      data-testid={sample ? 'sample-email-row' : 'email-row'}
      data-uid={email.uid}
      data-index={index}
      data-current={row.current || undefined}
      data-related={row.related || undefined}
      data-member={row.member || undefined}
      data-thread-count={thread?.messageCount}
      data-partial={(editing && thread && row.picked > 0 && row.picked < members.length) || undefined}
      underlay={unifiedInbox && <AccountRowMarks enabled email={email} accountColors={accountColors} />}
    >
      <Content
        highlights={highlights}
        unread={unread}
        unreadLabel={t('workspace.unread')}
        account={
          <>
            {unifiedInbox && email._accountEmail && (
              <AccountBadge email={email} accountColors={accountColors} />
            )}
            <BimiLogo email={email} size={16} />
          </>
        }
        sender={sender}
        subject={subject}
        count={thread?.messageCount}
        picked={editing && thread ? row.picked : null}
        attachment={members.some((m) => m.hasAttachments || m.has_attachments)}
        date={row.time ?? ((email.date || email.internalDate) && (showTime ? formatRowDateTime : formatEmailDate)(new Date(email.date || email.internalDate)))}
        disclosure={
          expandable && thread && !editing ? (
            <Button
              className="ios-expand"
              data-testid="thread-expand"
              aria-expanded={isExpanded}
              aria-label={t(isExpanded ? 'thread.hideReplies' : 'thread.showReplies')}
              onPress={() => expand(thread.threadId)}
            >
              {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            </Button>
          ) : null
        }
        starred={starred}
        actions={
          <>
            {!sample && <TagChips email={members} />}
            {senderAlert && <SenderAlertIcon {...senderAlert} />}
            <ReplyToAlertIcon mismatch={getThreadReplyToMismatch(members)} />
            {linkLevel && (
              <LinkAlertIcon
                level={linkLevel}
                alerts={getAlertsForEmails(members, useMailStore.getState())}
              />
            )}
            <TrackerAlertIcon info={getThreadTrackerInfo(members)} blocked={trackerBlocking} />
            {sample ? <Cloud size={15} className="text-mail-server" /> : <Storage email={email} />}
            {!editing && renderActions?.(members, id, point)}
          </>
        }
        lines={lines}
        preview={preview}
      />
    </ListItem>
  );
}

// Use the inbox collection and cell without attaching any mail mutations.
export function MailSample({
  messages,
  singleLine,
  density,
  previewLines,
  checked,
  renderActions,
  highlight,
}) {
  const t = useT();
  const pa = usePrivateAttr();
  const savedLines = useSettingsStore((s) => s.listPreviewLines);
  const savedDensity = useSettingsStore((s) => s.listDensity);
  const savedStyle = useSettingsStore((s) => s.emailListStyle);
  const compact = singleLine == null ? savedStyle === 'compact' : !singleLine;
  const lines = previewLines ?? savedLines;
  const spacing = density ?? savedDensity;
  const height = listRowHeight(compact, lines, spacing);
  const rows = messages.map((message, index) => {
    const email = message.email || { flags: message.read ? ['\\Seen'] : [] };
    return {
      id: String(index),
      email,
      members: [email],
      time: message.time,
      sender: message.sender ?? pa(getSenderName(email), 'name'),
      subject: message.subject ?? pa(email.subject || '—'),
      preview:
        message.snippet ?? pa(cleanPreviewText(email.previewText || email.snippet || email.text || '')),
      current: !!highlight && index === 0,
    };
  });
  return (
    <GridList
      aria-label={t('workspace.messages')}
      className="ios-mail ios-sample"
      data-highlight={highlight}
      data-compact={compact || undefined}
      data-dense={spacing === 'compact' || undefined}
      data-lines={lines}
      style={{ '--row-height': height + 'px', '--lines': lines }}
      selectionMode={checked ? 'multiple' : 'none'}
      selectedKeys={checked ? rows.map((r) => r.id) : []}
      inert={renderActions ? undefined : ''}
    >
      {rows.map((row, index) => (
        <Cell key={row.id} sample row={row} index={index} lines={lines} renderActions={renderActions} />
      ))}
    </GridList>
  );
}

// React Aria owns the loaded collection for typeahead, keyboard ranges and screen readers;
// a shift-click range is ours (useShiftSelect).
export function MailGrid({
  searchQuery,
  rows,
  rowKey,
  selKey,
  selected,
  eligible,
  current,
  related,
  editing,
  select,
  openEmail,
  openThread,
  monthHeaders,
  monthHeaderAt,
  label,
  highlight,
  lines = 2,
  compact = true,
  dense = false,
  rowHeight = 84,
  virtualizer,
  tipBandsAt,
  ...actions
}) {
  const t = useT();
  const pa = usePrivateAttr();
  const masked = usePrivacyActive();
  const highlights = React.useMemo(() => resultHighlights(searchQuery, masked), [searchQuery, masked]);
  // formatEmailDate reads the current preferences at call time.
  useSettingsStore((s) => s.timeFormat);
  useSettingsStore((s) => s.dateFormat);
  useSettingsStore((s) => s.customDateFormat);
  const left = useSettingsStore((s) => s.swipeLeftAction);
  const right = useSettingsStore((s) => s.swipeRightAction);
  const [revealed, setRevealed] = useState(null);

  const membersOf = ({ thread, email }) => thread
    ? eligible
      ? thread.emails.map((m) => eligible.get(selKey(m))).filter(Boolean)
      : threadRowMembers(thread.emails)
    : [email];
  const shift = useShiftSelect({ rows, rowKey, membersOf: (index) => membersOf(rows[index]), selKey, selected, current, select });

  const Presence = virtualizer ? React.Fragment : AnimatePresence;
  const list = rowWindow(rows, virtualizer).map((slot) => {
    const { index } = slot;
    const item = rows[index];
    const thread = item.thread;
    const members = membersOf(item);
    const email = members.at(-1) ?? thread?.lastEmail;
    // In Sent and Drafts the sender is always you: name who it goes to.
    const own = isOutgoingRow(email, useMailStore.getState());
    const sent = own && !!(email.to?.length || email.cc?.length);
    const names = sent ? partyNames((thread?.emails ?? [email]).flatMap((m) => getRowParties(m, { outgoing: true }))) : [];
    const sender = sent
      ? `${t('email.original.to')} ${pa(names.slice(0, 2).join(', '), 'name')}${names.length > 2 ? ` +${names.length - 2}` : ''}`
      : own && email.to ? t('scheduled.row.noRecipient') : pa(getSenderName(email), 'name');
    const subject = pa(thread?.subject || email.subject || '—');
    const preview = pa(cleanPreviewText(email.previewText || email.snippet || email.text || ''));
    return {
      id: rowKey(index),
      index,
      position: rowPosition(slot),
      email,
      members,
      thread,
      sender,
      subject,
      preview,
      member: item.type === 'thread-member',
      current: members.some((m) => selKey(m) === current),
      related: !!related && members.some((m) => related.has(selKey(m))),
      // Over the members the row can select, so select-all never reads as partial.
      picked: thread && members.filter((m) => selected.has(selKey(m))).length,
      checked: members.some((m) => selected.has(selKey(m))),
    };
  });
  // Preserve React Aria's range anchor when the store reflects our selection.
  // Bulk commands and navigation may also replace the store selection.
  const [lastSelection, setLastSelection] = useState(null);
  const checkedIds = list.filter((row) => row.checked).map((row) => row.id);
  const selectedKeys =
    lastSelection?.size === checkedIds.length && checkedIds.every((id) => lastSelection.has(id))
      ? lastSelection
      : checkedIds;
  function changeSelection(keys) {
    if (keys === 'all' && eligible) {
      setLastSelection(null);
      select([...eligible.values()], true);
      return;
    }
    setLastSelection(keys);
    const added = [],
      removed = [];
    for (const row of list) {
      const checked = keys === 'all' || keys.has(row.id);
      if (checked === row.checked) continue;
      (checked ? added : removed).push(...row.members);
      shift.mark(row.index);
    }
    if (removed.length) select(removed, false);
    if (added.length) select(added, true);
  }
  function open(id) {
    if (revealed) {
      setRevealed(null);
      return;
    }
    const row = list.find((r) => r.id === id);
    if (row?.thread) openThread(row.thread);
    else if (row) openEmail(selKey(row.email), row.email);
  }
  return (
    <>
      <GridList
        className="ios-mail"
        data-highlight={highlight}
        data-compact={compact || undefined}
        data-dense={dense || undefined}
        data-lines={lines}
        aria-rowcount={rows.length}
        style={{ height: virtualizer?.getTotalSize(), '--row-height': rowHeight + 'px', '--lines': lines }}
        aria-label={label}
        selectionMode={editing ? 'multiple' : 'none'}
        selectedKeys={selectedKeys}
        onSelectionChange={changeSelection}
        onAction={editing ? undefined : open}
        {...shift.handlers}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setRevealed(null);
        }}
      >
        <Presence>
          {list.map((row) => {
            const index = row.index;
            const bands = tipBandsAt?.(index, rows[index]);
            return (
              <Cell
                highlights={highlights}
                lines={highlights ? 0 : lines}
                left={left}
                right={right}
                key={row.id}
                index={index}
                position={row.position}
                header={
                  <>
                    {bands?.above}
                    {monthHeaders.has(index) && monthHeaderAt(index)}
                    {bands?.below}
                  </>
                }
                row={row}
                editing={editing}
                shown={revealed === row.id}
                revealRow={setRevealed}

                selKey={selKey}
                {...actions}
              />
            );
          })}
        </Presence>
      </GridList>
    </>
  );
}
