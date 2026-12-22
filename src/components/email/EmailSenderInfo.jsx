import React, { useState, useRef, useLayoutEffect, memo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { formatDateTime } from '../../utils/dateFormat';
import {
  ChevronDown,
  ChevronUp,
  Info,
  Code,
  RefreshCw,
  Wand2,
} from 'lucide-react';
import { SenderVerificationBadge } from './EmailHeaderComponent';
import { SenderInfoPopover } from './SenderInfoPopover';
import { getSenderName, hasDistinctSenderName } from '../../utils/emailParser';
import { t, useT  } from '../../i18n/index.js';
import { useNarrow } from '../../ui/workspace/useNarrow';
import { Private } from '../privacy/Private';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { BimiLogo } from './BimiLogo';
import { Avatar } from '../ui/Avatar';
import { useUnsubscribeStore, unsubscribeTarget } from '../../stores/unsubscribeStore';
import { formatRecipientLine } from '../../utils/recipientLine';

/**
 * Shared sender info component with two variants: single and thread.
 * Renders avatar, sender name, email, DKIM shield, insights button,
 * To/CC, timestamp, and "via" indicator in a unified layout.
 *
 * A message is a line in a list of messages, so a click on the row opens or
 * shuts it (`onToggle`) — in a thread that unfolds the message, in the single
 * viewer it unfolds the details. Writing back to the sender is the one thing
 * his ADDRESS does (`onReply`), wherever the header prints it: the `<addr>`
 * chip, the name line when the name IS the address, and the same address in
 * the Sender Details popover. The row handles its own clicks and stops them,
 * so a thread wrapper listening for the fold never sees one twice.
 */
export const EmailSenderInfo = memo(function EmailSenderInfo({
  email,
  variant = 'single',
  expanded,
  onToggle,
  onReply,
  showRaw,
  onToggleRaw,
  loadingRaw,
  showInsights,
  onToggleInsights,
  // The view builder's toggle, beside Insights. Only a reader that can host
  // the builder passes the handler; without it there is no button.
  showViewBuilder = false,
  onToggleViewBuilder,
  archivedEmailIds,
  // A reader with no actions (the compose pane's original): no Unsubscribe.
  readOnly = false,
}) {
  const t = useT();
  const pa = usePrivateAttr();
  const [moreOpen, setMoreOpen] = useState(false);
  // Single viewer: the chevron by the time IS the details toggle. A thread
  // row's chevron folds the message, so there the details wait behind More.
  const detailsOpen = variant === 'single' ? !!expanded : moreOpen;
  // Recipients fold to one line; the toggle shows only when they overflow it.
  // Each message opens folded: the viewer reuses this component across emails.
  const recipientsRef = useRef(null);
  const [recipientsOpen, setRecipientsOpen] = useState(false);
  const [recipientsOverflow, setRecipientsOverflow] = useState(false);
  const recipientsKey = `${email?._accountId ?? ''}:${email?._mailbox ?? ''}:${email?.uid ?? email?.id ?? ''}`;
  const [shownKey, setShownKey] = useState(recipientsKey);
  if (shownKey !== recipientsKey) {
    setShownKey(recipientsKey);
    setRecipientsOpen(false);
  }
  useLayoutEffect(() => {
    const el = recipientsRef.current;
    if (!el || recipientsOpen) return undefined;
    const measure = () => setRecipientsOverflow(el.scrollWidth > el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [recipientsOpen, email?.to, email?.cc]);
  // Sender Details popover (parity with chat view) — anchored to the clicked element
  const [detailsAnchor, setDetailsAnchor] = useState(null);
  const openDetails = (e) => {
    e.stopPropagation();
    setDetailsAnchor(e.currentTarget.getBoundingClientRect());
  };

  const senderName = getSenderName(email);
  const hasDistinctName = hasDistinctSenderName(email);
  // A phone-width reader names the sender and keeps the address behind a tap on the name, as
  // Apple Mail does: a long name and address side by side do not fit. Each message opens folded.
  const narrow = useNarrow();
  const [addressShown, setAddressShown] = useState(false);
  const [addressKey, setAddressKey] = useState(recipientsKey);
  if (addressKey !== recipientsKey) {
    setAddressKey(recipientsKey);
    setAddressShown(false);
  }
  const foldAddress = narrow && hasDistinctName;

  // Compose to the sender. Dragging over the address to copy it ends in a
  // click on it, same as on the row.
  const composeToSender = (e) => {
    e.stopPropagation();
    if (!window.getSelection?.()?.isCollapsed) return;
    onReply?.(e);
  };

  const onName = foldAddress
    ? (e) => { e.stopPropagation(); setAddressShown(shown => !shown); }
    : hasDistinctName ? openDetails : composeToSender;

  // No custody glyph here. The band directly above this line already states
  // where the message lives, in words, from the ROW's derivation
  // (EmailViewer — custodyRowFor). This line could only ever restate it from a
  // weaker one: `email` is the viewer's own fetched copy, which never carries
  // `.isArchived`, so the glyph fell back to `archivedEmailIds.has(uid)` — a
  // uid set — and printed "On the server · Not saved to your vault yet" under a
  // band reading "Saved in your vault". Two statements 40px apart, and the
  // small one was wrong. archivedEmailIds is still passed on to the popover,
  // which is the only custody statement on ITS surface.

  // Extract mailing list name from List-Id
  const listId = email?.listId || email?.headers?.['list-id'];
  let listName = null;
  if (listId) {
    const match = listId.match(/^"?([^"<]+)"?\s*</);
    if (match) listName = match[1].trim();
  }

  // ── Single / Thread variant: full inline layout ──
  return (
    <div
      data-testid="sender-header"
      className="email-sender-header flex items-start gap-3 px-3 py-2.5 cursor-pointer"
      onClick={(e) => {
        // Handled here either way: a thread wrapper folds the snippet line
        // below, and one click must not reach both.
        e.stopPropagation();
        // Dragging over the header to copy text ends in a click on this row.
        if (!window.getSelection?.()?.isCollapsed) return;
        onToggle?.();
      }}
    >
      {/* Avatar — click opens Sender Details (parity with chat view) */}
      <button
        type="button" aria-label={t('email.sender.senderDetails')}
        className="flex-shrink-0 cursor-pointer"
        onClick={openDetails}
        title={t('email.sender.senderDetails')}
      >
        <Avatar name={senderName} size={36} />
      </button>

      <div className="flex-1 min-w-0">
        <div className="email-sender-main flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {/* Sender name — click opens Sender Details (parity with chat
                view). With no display name this line IS the address, and
                nothing else on the header carries it, so it composes. */}
            <span
              data-testid={hasDistinctName ? undefined : 'sender-address'}
              className="text-sm font-semibold text-mail-text truncate cursor-pointer hover:underline"
              onClick={onName}
              aria-expanded={foldAddress ? addressShown : undefined}
              title={foldAddress ? undefined : hasDistinctName ? t('email.sender.senderDetails') : onReply ? t('emailActionBar.reply') : undefined}
            >
              <Private kind="name">{senderName}</Private>
            </span>

            {/* DKIM / verification badge */}
            <SenderVerificationBadge email={email} />
            <BimiLogo email={email} />

            {/* Sender email (only when name differs from address) — the
                compose target. */}
            {hasDistinctName && (!foldAddress || addressShown) && (
              <span
                data-testid="sender-address"
                className="text-xs text-mail-text-muted truncate cursor-pointer hover:underline"
                onClick={composeToSender}
                title={onReply ? t('emailActionBar.reply') : undefined}
              >
                &lt;<Private kind="email">{email.from.address}</Private>&gt;
              </span>
            )}

            {/* "via" mailing list indicator */}
            {listName && (
              <span className="text-xs text-mail-text-muted italic flex-shrink-0">
                {t('email.viaList', { listName })}
              </span>
            )}

            {/* Unsubscribe, like Gmail's: always here when the message
                offers one, whatever the action bar is configured to show.
                The shared flow asks before it acts. Not in a read-only
                copy, which only shows. */}
            {email?.listUnsubscribe && !readOnly && (
              <button
                type="button"
                data-testid="sender-unsubscribe"
                onClick={(e) => { e.stopPropagation(); useUnsubscribeStore.getState().request(unsubscribeTarget(email)); }}
                className="text-xs text-mail-text-muted hover:text-mail-text hover:underline flex-shrink-0"
              >
                {t('unsubscribe.action')}
              </button>
            )}

            {/* Insights button */}
            <button
              data-testid="sender-insights-toggle"
              onClick={(e) => { e.stopPropagation(); onToggleInsights?.(); }}
              className={`p-1.5 rounded transition-colors flex-shrink-0 ${showInsights ? 'text-mail-accent-text' : 'text-mail-text-muted hover:text-mail-text'}`}
              title={t('email.sender.senderInsights')} aria-label={t('email.sender.senderInsights')}
            >
              <Info size={12} />
            </button>

            {/* View builder: this email's words, into a saved view */}
            {onToggleViewBuilder && (
              <button
                type="button"
                data-testid="view-builder-toggle"
                aria-pressed={!!showViewBuilder}
                aria-expanded={!!showViewBuilder}
                onClick={(e) => { e.stopPropagation(); onToggleViewBuilder(); }}
                className={`p-1.5 rounded transition-colors flex-shrink-0 ${showViewBuilder ? 'text-mail-accent-text' : 'text-mail-text-muted hover:text-mail-text'}`}
                title={t('viewBuilder.open')} aria-label={t('viewBuilder.open')}
              >
                <Wand2 size={12} aria-hidden="true" />
              </button>
            )}
          </div>

          {/* Timestamp + expand chevron */}
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <span className="text-xs text-mail-text-muted">
              {email.date || email.internalDate ? formatDateTime(email.date || email.internalDate) : ''}
            </span>
            <button
              type="button"
              data-testid="header-toggle"
              aria-expanded={!!expanded}
              aria-label={expanded ? t('email.sender.hideDetails') : t('email.sender.showDetails')}
              title={expanded ? t('email.sender.hideDetails') : t('email.sender.showDetails')}
              onClick={(e) => { e.stopPropagation(); onToggle?.(); }}
              className="p-1.5 rounded text-mail-text-muted hover:text-mail-text transition-colors flex-shrink-0"
            >
              {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          </div>
        </div>

        {/* To/CC line, always: who sent it to whom is never behind the
            expand, in a thread row or the single viewer. Only the details
            (date, message-id, source) wait: behind the chevron in the single
            viewer, behind More in an open thread row. */}
        <div className="text-xs text-mail-text-muted mt-1">
          <div className="flex items-start gap-2">
            {/* A list longer than one line folds to it, ellipsis at the end,
                or sixty addresses push the message body off the screen. */}
            <div
              ref={recipientsRef}
              data-testid="recipient-lines"
              className={`min-w-0 flex-1 ${recipientsOpen ? '' : 'truncate'}`}
            >
              {t('email.header.to', { to: formatRecipientLine(email.to, pa) || t('settings.cleanup.unknown') })}
              {email.cc?.length > 0 && (
                <span className="ml-2">{t('email.header.cc', { cc: formatRecipientLine(email.cc, pa) })}</span>
              )}
            </div>
            {(recipientsOpen || recipientsOverflow) && (
              <button
                type="button"
                data-testid="recipients-toggle"
                aria-expanded={recipientsOpen}
                onClick={(e) => { e.stopPropagation(); setRecipientsOpen(!recipientsOpen); }}
                className="flex-shrink-0 text-mail-accent-text hover:underline"
              >
                {recipientsOpen ? t('email.header.showFewerRecipients') : t('email.header.showAllRecipients')}
              </button>
            )}
            {expanded && variant !== 'single' && (
              <button
                onClick={(e) => { e.stopPropagation(); setMoreOpen(!moreOpen); }}
                className="flex-shrink-0 text-mail-accent-text hover:underline"
              >
                {moreOpen ? t('email.sender.less') : t('email.sender.more')}
              </button>
            )}
          </div>

          {/* Extended details */}
          <AnimatePresence>
            {detailsOpen && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                className="mt-1 space-y-0.5 overflow-hidden"
              >
                <div>{t('email.header.date', { date: email.date ? formatDateTime(email.date) : t('settings.cleanup.unknown') })}</div>
                {email.messageId && <div className="break-all">{t('email.header.messageId', { messageId: email.messageId })}</div>}
                {email.replyTo?.length > 0 && (
                  <div>{t('email.header.replyTo', { replyTo: email.replyTo.map(r => pa(r.address || r, 'email')).join(', ') })}</div>
                )}
                <button
                  onClick={(e) => { e.stopPropagation(); onToggleRaw?.(); }}
                  disabled={loadingRaw}
                  className={`mt-2 flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors
                             ${showRaw
                               ? 'bg-mail-accent-fill text-white'
                               : 'bg-mail-surface hover:bg-mail-surface-hover text-mail-text-muted'}
                             disabled:opacity-50`}
                >
                  {loadingRaw ? (
                    <RefreshCw size={12} className="animate-spin" />
                  ) : (
                    <Code size={12} />
                  )}
                  {loadingRaw ? t('chat.bubble.loading') : showRaw ? t('email.sender.rendered') : t('email.sender.viewSource')}
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {detailsAnchor && (
        <SenderInfoPopover
          email={email}
          anchorRect={detailsAnchor}
          onClose={() => setDetailsAnchor(null)}
          onReply={onReply}
          archivedEmailIds={archivedEmailIds}
        />
      )}
    </div>
  );
});
