// One list row. Fixed height (ROW_HEIGHT) so the virtualizer positions rows from the estimate
// alone and never measures. Text goes through the same display helpers the desktop row uses.
// The row swipes (SwipeRow.jsx). What each side does is a preference: swiping right reveals the
// leading side (`swipeRightAction`, toggle read by default), swiping left the trailing side
// (`swipeLeftAction`, delete by default); `none` leaves that side still. `onSwipe(kind, row)` gets
// `seen`, `unseen`, `flag`, `unflag`, `delete` or `move`.
// A conversation's row (`threadCount` over 1, engine `threads.rs`) is its newest message's, with
// the number of messages beside the sender; it reads unread while any message is, and a swipe on
// it acts on every message (App.jsx, prefs.js `rowUids`).
// The row's look follows the preferences: `listPreviewLines` lines of the message's text under
// the subject (none at 0), `listDensity`'s padding, and its height (prefs.js `rowHeight`, which
// also scales with the text size). With `trackpadSwipeEnabled` off (desktop's swipe switch) the
// row does not swipe.
// The message's tags follow the subject on its line, as on desktop's row (TagChips.jsx).
// Flagged and attachment indicators are desktop's glyphs at 14px before the date (a filled star in
// the flag colour, a muted paperclip when the engine's row says `hasAttachments`), fixed boxes, so
// neither changes the row's height. A conversation's paperclip is its newest message's.
// While the list is selecting (selection/) the row shows a check, a tap ticks it and it neither
// swipes nor opens. Holding the row (`onHold(row, { x, y })`, 350ms) opens the quick action wheel (quickActions/RowWheel.jsx);
// moving, scrolling or a swipe cancels the hold (gestures/useLongPress.js).
// Deliberately not built on src/components/EmailRow: that pulls in the desktop stores.
// `RowFace` is what the row shows; Settings > Appearance > Layout draws its sample with it.
import React, { forwardRef, memo, useRef } from 'react';
import { ReviewCell, ReviewItem } from '../components/ui/primitives.js';
import { displayText } from '../utils/bidiText.js';
import { cleanPreviewText } from '../utils/previewText.js';
import { formatEmailDate } from './format.js';
import { t as translate, useT } from './i18n.js';
import SwipeRow from './SwipeRow.jsx';
import { accountColor } from './accountColor.js';
import { normalizeAccountRowMarks } from '../utils/accountRowMarks.js';
import { initialOf } from './AccountSwitcher.jsx';
import { EnvelopeIcon, TrashIcon, FlagIcon, MoveIcon, PaperclipIcon, SenderAlertIcon } from './icons.jsx';
import { useMobileStore } from './store.js';
import { swipeKind, rowHeight, PREF_DEFAULTS } from './prefs.js';
import { accountRowKey } from './messagePages.js';
import TagChips from './TagChips.jsx';
import { useLongPress } from './gestures/useLongPress.js';
import { selectionKey, useSelection } from './selection/selectionStore.js';
import { useMask } from './privacy.jsx';
import { AccountAvatar } from '../components/ui/AccountAvatar.jsx';
import { useAccountImage } from './accountImages.js';

/** Row height in px at the default preferences: three lines of text plus padding; well over the
 *  44px tap minimum. The row's own height is `rowHeight(prefs)`. */
export const ROW_HEIGHT = rowHeight(PREF_DEFAULTS);

function senderOf(row, t = translate) {
  return displayText(row.fromName, '') || displayText(row.fromAddress, '') || t('explorer.unknownSender');
}

/**
 * What a row shows, at `prefs`' density and preview lines: sender, conversation count, flag, paperclip, date,
 * subject (then `tags`), the message's text. `shown`: the row as it reads (a conversation's unread
 * and flag); `as`: the element (a button in the list, a plain box in a sample). The rest of the
 * props and the ref go to that element (SwipeRow drives the list's row through them).
 */
export const RowFace = forwardRef(function RowFace({ row, shown = row, prefs, account = null, tags = null, as: Face = 'button', ...rest }, ref) {
  const t = useT();
  // Privacy mode (privacy.jsx): the sender masked whole, the subject and preview where they name someone.
  const mask = useMask();
  const accountImage = useAccountImage(account);
  // Desktop's one-line message rows (`emailListStyle` `default`): the subject sits beside the
  // sender, and no text of the message follows.
  const single = prefs.emailListStyle === 'default';
  const previewLines = single ? 0 : [0, 1, 2, 3].includes(prefs.listPreviewLines) ? prefs.listPreviewLines : PREF_DEFAULTS.listPreviewLines;
  const line = (
    <span className="mv-row__line">
      <span className="mv-row__subject" dir="auto">{mask(displayText(row.subject, t('common.noSubject')))}</span>
      {tags}
    </span>
  );
  // Desktop's account marks, in All Inboxes (`account` set). The sidebar light needs a pointer.
  const marks = account ? normalizeAccountRowMarks(prefs.accountRowMarks, {}) : null;
  const color = account ? accountColor(account) : null;
  const sender = row.fromName || row.fromAddress ? mask(senderOf(row, t), 'name') : senderOf(row, t);
  const avatar = account && (
    <AccountAvatar className="mv-row__acct" role="img" aria-label={mask(account.email, 'email')} color={color}
      initial={initialOf(account)} image={accountImage} />
  );
  const alert = prefs.linkSafetyEnabled !== false && (row.senderAlert === 'red' || row.senderAlert === 'yellow') && (
    <span
      className={`mv-row__alert mv-row__alert--${row.senderAlert}`}
      data-mv-sender-alert={row.senderAlert}
      role="img"
      aria-label={row.senderAlert === 'red' ? t('alert.sender.senderImpersonationDetected') : t('alert.sender.suspiciousSenderName')}
    >
      <SenderAlertIcon size={14} />
    </span>
  );
  return (
    <Face
      {...rest}
      ref={ref}
      type={Face === 'button' ? 'button' : undefined}
      className={`mv-row${!shown.seen ? ' mv-row--unread' : ''}${prefs.listDensity === 'compact' ? ' mv-row--compact' : ''}${single ? ' mv-row--single' : ''}`}
    >
      {marks?.tint && <span className="mv-row__tint" style={{ '--row-account': color }} aria-hidden="true" />}
      {marks?.bar && <span className="mv-row__bar" style={{ backgroundColor: color }} aria-hidden="true" />}
      {ReviewCell ? (
        <span className="ios-mail" data-compact={!single || undefined} data-dense={prefs.listDensity === 'compact' || undefined}
          style={{ '--lines': previewLines }}>
          <ReviewCell unread={!shown.seen} unreadLabel={t('workspace.unread')} account={avatar}
            sender={sender} alert={alert} count={row.threadCount}
            attachment={row.hasAttachments && t('chat.topics.hasAttachments')}
            date={formatEmailDate(row.dateMs, undefined, prefs)}
            subject={mask(displayText(row.subject, t('common.noSubject')))}
            starred={shown.flagged && t('mobile.actions.flagged')} actions={tags}
            lines={previewLines} preview={mask(cleanPreviewText(row.snippet))} />
        </span>
      ) : <>
        <span className="mv-row__top">
          {avatar}
          <span className="mv-row__sender" dir="auto">{sender}</span>
          {alert}
          {single && line}
          {row.threadCount > 1 && (
            <span className="mv-row__count" data-mv-thread-count={row.threadCount} role="img" aria-label={t('email.thread.messagesInThread', { count: row.threadCount })}>
              {row.threadCount}
            </span>
          )}
          {shown.flagged && (
            <span className="mv-row__flag" role="img" aria-label={t('mobile.actions.flagged')}><FlagIcon filled size={14} /></span>
          )}
          {row.hasAttachments && (
            <span className="mv-row__attach" role="img" aria-label={t('chat.topics.hasAttachments')}><PaperclipIcon size={14} /></span>
          )}
          <span className="mv-row__date">{formatEmailDate(row.dateMs, undefined, prefs)}</span>
        </span>
        {!single && line}
        {previewLines > 0 && (
          <span
            className={previewLines > 1 ? 'mv-row__snippet mv-row__snippet--lines' : 'mv-row__snippet'}
            data-mv-preview-lines={previewLines}
            style={previewLines > 1 ? { WebkitLineClamp: previewLines } : undefined}
            dir="auto"
          >
            {mask(cleanPreviewText(row.snippet))}
          </span>
        )}
      </>}
    </Face>
  );
});

/** `account`: set in All Inboxes, where the row starts with desktop's account badge: the account's initial on its colour. */
function MessageRow({ row, index, start = 0, onOpen, onSwipe, onHold = null, initialSwipe = null, account = null, active = false }) {
  const t = useT();
  const slot = useRef(null);
  // Selecting (src/mobile/selection/): a tap ticks the row, it does not swipe or hold, and a check
  // shows before it. `place` is where the row lives (All Inboxes' rows name their own account).
  const selecting = useSelection((s) => s.active);
  const place = row ? useMobileStore.getState().placeOf(row) : null;
  const ticked = useSelection((s) => Boolean(row && s.items.has(selectionKey(place, row.uid))));
  useLongPress(slot, { enabled: Boolean(row && onHold && !selecting), onFire: (point) => onHold(row, point) });
  const swipes = useMobileStore((s) => s.prefs.trackpadSwipeEnabled !== false);
  const leadingAction = useMobileStore((s) => (swipes ? s.prefs.swipeRightAction : 'none'));
  const trailingAction = useMobileStore((s) => (swipes ? s.prefs.swipeLeftAction : 'none'));
  const prefs = useMobileStore((s) => s.prefs);
  // A folder's rows name neither; All Inboxes' and search's name both.
  const accountId = useMobileStore((s) => s.activeAccountId);
  const folder = useMobileStore((s) => s.activeFolder);
  const style = { height: `${rowHeight(prefs)}px`, transform: `translateY(${start}px)` };
  if (!row) {
    if (ReviewItem) return <ReviewItem index={index} style={style} />;
    return <div className="mv-row-slot mv-row--placeholder" data-index={index} data-loaded="0" style={style} aria-hidden="true" />;
  }
  // A conversation reads as its messages do: unread while any is, flagged while any is.
  const shown = row.threadCount > 1
    ? { ...row, seen: row.seen && !(row.threadUnread > 0), flagged: row.flagged || row.threadFlagged === true }
    : row;
  const onAction = (side) => {
    const kind = swipeKind(side === 'leading' ? leadingAction : trailingAction, shown);
    if (onSwipe && kind) onSwipe(kind, shown);
  };
  const spec = (action) => {
    switch (action) {
      case 'toggleRead':
        return {
          label: shown.seen ? t('mobile.actions.markUnread') : t('mobile.actions.markRead'),
          className: 'mv-swipe__act--read',
          // Desktop's glyphs show the state the message is in (quickActionIcon): open while read,
          // a filled star while starred.
          icon: <EnvelopeIcon open={shown.seen} />,
        };
      case 'delete':
        return { label: t('common.delete'), className: 'mv-swipe__act--delete', icon: <TrashIcon /> };
      case 'flag':
        return { label: shown.flagged ? t('mobile.actions.unflag') : t('mobile.actions.flag'), className: 'mv-swipe__act--flag', icon: <FlagIcon filled={shown.flagged} /> };
      case 'move':
        return { label: t('mobile.actions.move'), className: 'mv-swipe__act--move', icon: <MoveIcon /> };
      default:
        return null;
    }
  };
  const tags = <TagChips accountId={row.accountId || accountId} folder={row.folder || folder} uid={row.uid} />;
  const activate = () => selecting ? useSelection.getState().toggle({ row, place }) : onOpen(row, index);
  if (ReviewItem) return (
    <ReviewItem index={index} style={style} active={active} slot={slot} checked={selecting ? ticked : undefined}
      initialSwipe={initialSwipe} onAction={activate} onSwipe={onAction}
      leading={!selecting && onSwipe && spec(leadingAction)} trailing={!selecting && onSwipe && spec(trailingAction)}>
      <RowFace as="div" row={row} shown={shown} prefs={prefs} account={account} tags={tags} />
    </ReviewItem>
  );
  // `active`: the row of the message open beside the list (split layout, layout.js).
  return (
    <div
      ref={slot}
      className={selecting ? 'mv-row-slot mv-row-slot--selecting' : 'mv-row-slot'}
      data-index={index}
      data-loaded="1"
      data-mv-active={active ? '' : undefined}
      aria-current={active ? 'true' : undefined}
      style={style}
      onClick={activate}
    >
      {selecting && <span className="mv-row__check" data-checked={ticked || undefined} aria-hidden="true" />}
      <SwipeRow
        key={row.accountId ? accountRowKey(row.accountId, row.uid) : row.uid}
        initialOpen={initialSwipe}
        onAction={onAction}
        leading={selecting ? null : spec(leadingAction)}
        trailing={selecting ? null : spec(trailingAction)}
      >
        <RowFace row={row} shown={shown} prefs={prefs} account={account}
          {...(selecting ? { role: 'checkbox', 'aria-checked': ticked } : {})}
          tags={tags} />
      </SwipeRow>
    </div>
  );
}

export { senderOf };
export default memo(MessageRow);
