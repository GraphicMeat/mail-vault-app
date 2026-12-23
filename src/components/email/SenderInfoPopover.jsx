import React, { useEffect, useRef, useMemo, memo } from 'react';
import { Popover } from '../ui/Popover';
import { Avatar } from '../ui/Avatar';
import { Info } from 'lucide-react';
import { SenderVerificationBadge } from './EmailHeaderComponent';
import { ConnectedStateIcon } from './MessageStateIcon';
import { useMailStore } from '../../stores/mailStore';
import { isRowArchived } from '../../utils/quickActionFacts';
import { getSenderName, hasDistinctSenderName } from '../../utils/emailParser';
import { useT } from '../../i18n/index.js';
import { Private } from '../privacy/Private';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { formatRecipientLine } from '../../utils/recipientLine';

/**
 * Portal-based sender info popover for chat view.
 * Displays full sender details when clicking avatar/name in chat bubbles.
 * Positioned relative to the anchor element, with viewport edge detection.
 */
export const SenderInfoPopover = memo(function SenderInfoPopover({
  email,
  anchorRect,
  onClose,
  onReply,
  archivedEmailIds,
}) {
  const t = useT();
  const pa = usePrivateAttr();
  const popoverRef = useRef(null);
  const previousFocusRef = useRef(null);

  const senderName = getSenderName(email);
  const hasDistinctName = hasDistinctSenderName(email);
  // The address prints here too, so it composes here too — same rule as the
  // header it was opened from. Surfaces that pass no `onReply` (chat view)
  // keep the plain text.
  const address = email?.from?.address || '';
  const composeToSender = () => { onReply?.(); onClose?.(); };

  // `email` is fetched fresh for its body (IMAP/Maildir/chat list), not
  // derived through the row pipeline, so it often carries no `.isArchived`.
  // Read it by the rule the reader's buttons use (isRowArchived): its own flag,
  // else the live keyed archivedEmailIds, which place it by its own account
  // and folder.
  const stateEmail = { ...email, isArchived: isRowArchived(email, useMailStore.getState(), archivedEmailIds) };

  // Extract mailing list name
  const listId = email?.listId || email?.headers?.['list-id'];
  let listName = null;
  if (listId) {
    const match = listId.match(/^"?([^"<]+)"?\s*</);
    if (match) listName = match[1].trim();
  }

  // Under the anchor, or ending right above it when the window has more room there: anchored by its
  // own edge, so no height is guessed. ui/Popover nudges it inside the window.
  const position = useMemo(() => {
    if (!anchorRect) return { top: 0, left: 0 };
    const GAP = 8;
    const ROOM = 200; // enough under the anchor to stay there
    const below = window.innerHeight - anchorRect.bottom;
    return {
      left: anchorRect.left,
      ...(below >= ROOM + GAP || below >= anchorRect.top
        ? { top: anchorRect.bottom + GAP }
        : { bottom: window.innerHeight - anchorRect.top + GAP }),
    };
  }, [anchorRect]);

  // A fold, a rotation or a resized window moves the anchor from under it.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const close = () => closeRef.current?.();
    window.addEventListener('resize', close);
    return () => window.removeEventListener('resize', close);
  }, []);

  // Focus trap: capture previous focus and focus popover on mount
  useEffect(() => {
    previousFocusRef.current = document.activeElement;
    popoverRef.current?.focus();
    return () => {
      previousFocusRef.current?.focus();
    };
  }, []);

  // Outside click and Escape both come from ui/Popover.
  return (
    <Popover
      open
      onClose={onClose}
      variant="panel"
      ref={popoverRef}
      tabIndex={-1}
      className="min-w-[240px] max-w-[320px] outline-none"
      style={position}
    >
        {/* Heading */}
        <div className="text-xs font-semibold text-mail-text mb-2">{t('email.senderPopover.senderDetails')}</div>

        {/* Avatar + sender name + email row */}
        <div className="flex items-center gap-2 mb-2">
          <Avatar name={senderName} size={32} tint={false} />
          <div className="min-w-0">
            {hasDistinctName && (
              <div className="text-sm font-semibold text-mail-text truncate">
                <Private kind="name">{senderName}</Private>
              </div>
            )}
            {address && onReply ? (
              <button
                type="button"
                data-testid="popover-address"
                onClick={composeToSender}
                title={t('emailActionBar.reply')}
                className={`block max-w-full truncate text-left hover:underline ${
                  hasDistinctName ? 'text-xs text-mail-text-muted' : 'text-sm font-semibold text-mail-text'}`}
              >
                <Private kind="name">{hasDistinctName ? address : senderName}</Private>
              </button>
            ) : (
              <div className={hasDistinctName ? 'text-xs text-mail-text-muted truncate' : 'text-sm font-semibold text-mail-text truncate'}>
                <Private kind="name">{hasDistinctName ? address : senderName}</Private>
              </div>
            )}
          </div>
        </div>

        {/* Storage icon + DKIM shield + insights row */}
        <div className="flex items-center gap-2 mb-2">
          <span className="flex-shrink-0">
            <ConnectedStateIcon email={stateEmail} size={12} />
          </span>
          <SenderVerificationBadge email={email} size={14} />
        </div>

        {/* To/CC */}
        <div className="text-xs text-mail-text-muted space-y-0.5">
          <div>
            {t('email.header.to', { to: formatRecipientLine(email.to, pa) || t('settings.cleanup.unknown') })}
          </div>
          {email.cc?.length > 0 && (
            <div>{t('email.header.cc', { cc: formatRecipientLine(email.cc, pa) })}</div>
          )}
        </div>

        {/* "via" mailing list indicator */}
        {listName && (
          <div className="text-xs text-mail-text-muted italic mt-1">
            {t('email.viaList', { listName })}
          </div>
        )}
    </Popover>
  );
});
