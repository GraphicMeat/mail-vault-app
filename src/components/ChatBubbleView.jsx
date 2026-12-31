import { Button } from './ui/Button';
import React, { memo, useMemo, useRef, useEffect, useLayoutEffect, useState, useCallback } from 'react';
import { useMailStore } from '../stores/mailStore';
import { useMessageListStore } from '../stores/messageListStore';
import { useAccountStore } from '../stores/accountStore';
import { useMeasuredVirtualizer } from '../hooks/useMeasuredVirtualizer';
import { motion, AnimatePresence } from 'framer-motion';
import {
  getAvatarColor,
  getInitials,
  correspondentName,
  getCleanMessageBody,
  formatMessageTime,
  formatDateSeparator,
  isDifferentDay,
  isFromUser
} from '../utils/emailParser';
import { useChatBodyLoader, emailKey } from '../hooks/useChatBodyLoader';
import { useBodyPrivacy, usePrivacyFrameGate } from '../hooks/useBodyPrivacy';
import { useFrameEffect } from '../hooks/useFrameEffect';
import { useMailFonts } from '../hooks/useMailFonts';
import { useFrameDocument } from '../hooks/useFrameDocument';
import { resolveEmailLocation, selectionKey, emailScopeKey, inLocalFolder } from '../stores/slices/unifiedHelpers';
import { isRowArchived } from '../utils/quickActionFacts';
import {
  ChevronLeft,
  Paperclip,
  Eye,
  Reply,
  ExternalLink,
  Loader,
} from 'lucide-react';
import { EmailActionBar } from './email/EmailActionBar';
import { SenderInfoPopover } from './email/SenderInfoPopover';
import { FullViewEmailModal } from './email/FullViewEmailModal';
import { AttachmentItem } from './EmailViewer';
import { DownloadAllButton } from './email/AttachmentBar';
import { getRealAttachments, replaceCidUrls } from '../services/attachmentUtils';
import { getQuoteFoldingScript, getSignatureFoldingScript } from '../utils/iframeQuoteFolding';
import { splitQuotedContent } from '../utils/quoteFolding';
import { splitSignature } from '../utils/signatureFolding';
import { useSettingsStore } from '../stores/settingsStore';
import { useThemeStore, selectTheme } from '../stores/themeStore';
import { LINK_ALERT_STYLE, refusalHead } from '../services/bodyScan';
import { ExternalContentBar } from './email/ExternalContentBar';
import { linkifyHtml } from '../utils/linkify';
import { recordTrackerSummary, recordLinkAlert } from '../services/rowVerdicts';
import { LinkSafetyModal } from './LinkSafetyModal';
import { LockedNotice, ProtectionBadge, isLockedMail } from './email/PgpStatus';
import { getEmailColors, getChatLinkColors } from '../utils/mailChrome';
import { MAIL_FRAME_RULES, disarmHeadTags, neutralizeEmailDarkScheme, keepImageProportions, emailScriptNonce, PRIVACY_FRAME_HEAD, PRIVACY_HTML_ATTR } from '../utils/emailIframeTemplate';
import { attachImageGestures } from '../utils/emailImageGestures';
import { useAltBodyRenderer } from './email/bodyRendererRegistry';
import { useEmailLinks, useFrameLinks } from '../hooks/useEmailLinks';
import { AddressText } from './email/AddressText';
import { TagChips } from './TagChips';
import { MoveToFolderDropdown } from './MoveToFolderDropdown';
import { DeleteConfirmModal } from './DeleteConfirmModal';
import { useDeleteConfirmation } from '../hooks/useDeleteConfirmation';
import { useExportStore } from '../stores/exportStore';
import { describeReaderPurge, describeReaderDelete, describeVaultRemoval } from '../utils/custodyCopy';
import { serverDeleteDispositionOf } from '../utils/deleteDisposition';
import { isOutgoingMailboxName } from '../utils/sentFolder';
import { isBackedUp as isEmailBackedUp } from './email/MessageStateIcon';
import { applyFlagToKeys, purgeEverywhereReporting } from '../services/workflows/messageMutations';
import { captureBulkScope } from '../services/bulkSelection.js';
import { startThreadReadTimer, cancelThreadReadTimers } from '../services/workflows/threadReadTimer';
import { subjectText } from '../i18n/subjectText';

// The bubble's own document: transparent, tinted per side, no Dark Reader.
// Exported so the alternative renderer and the parity harness draw this exact
// document (overview amendment A1).
// It carries the same CSP as buildEmailIframeHtml: script-src 'nonce-...' as
// the first head element, and the fold scripts carry that nonce. The mail's
// own script and inline handlers get no nonce and are blocked.
// `refusal`: what the frame must keep out (services/bodyScan refusalHead).
export function buildChatBubbleDocument({ bodyHtml, fromUser, theme, palette, indicatorStyle, privacy, signatureDisplay, nonce = emailScriptNonce(), refusal = '' }) {
  // srcDoc is an isolated document and cannot inherit the app's CSS
  // variables. Resolve the active palette here so light chat bubbles keep
  // readable text after an Appearance change.
  const textColor = fromUser ? '#ffffff' : getEmailColors(theme, palette).text;
  const chatLinks = getChatLinkColors(palette, theme);
  const linkColor = fromUser ? chatLinks.sent : chatLinks.received;
  const quoteColor = fromUser ? 'rgba(255,255,255,0.6)' : '#6b7280';
  const quoteBorder = fromUser ? 'rgba(255,255,255,0.3)' : '#d1d5db';
  return `
      <!DOCTYPE html>
      <html${privacy ? PRIVACY_HTML_ATTR : ''}>
        <head>
          <meta http-equiv="Content-Security-Policy" content="script-src 'nonce-${nonce}'">${MAIL_FRAME_RULES}${refusal}
          <meta charset="UTF-8">
          <base target="_blank">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <style>
            * { box-sizing: border-box; }
            html, body {
              margin: 0;
              padding: 8px;
              font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
              font-size: 14px;
              line-height: 1.5;
              word-wrap: break-word;
              overflow-wrap: break-word;
              background-color: transparent !important;
              color: ${textColor};
            }
            img {
              max-width: 100%;
              height: auto;
            }
            a {
              color: ${linkColor};
            }
            table {
              max-width: 100%;
              border-collapse: collapse;
            }
            pre, code {
              white-space: pre-wrap;
              word-wrap: break-word;
              max-width: 100%;
              overflow-x: auto;
            }
            blockquote {
              border-left: 3px solid ${quoteBorder};
              margin: 8px 0;
              padding-left: 12px;
              color: ${quoteColor};
            }
            ${indicatorStyle}
          </style>
          ${privacy ? PRIVACY_FRAME_HEAD : ''}
        </head>
        <body>${keepImageProportions(neutralizeEmailDarkScheme(disarmHeadTags(bodyHtml)))}${getQuoteFoldingScript(nonce)}${getSignatureFoldingScript(signatureDisplay, nonce)}</body>
      </html>
    `;
}

// The bubble's document is a light one on a transparent canvas. In dark mode the
// frame element inherits the app's dark scheme, and a browser paints an opaque
// white canvas under a frame whose scheme differs from its document's.
const FRAME_SCHEME = { colorScheme: 'light' };

// The iframe's own intrinsic width: an <iframe> with no width attribute is 300 CSS
// px wide, and `w-full` resolves against that.
export const BUBBLE_FRAME_WIDTH = 300;
// The Blitz body must size like the iframe in a shrink-to-fit bubble: the iframe is
// `w-full` with an intrinsic 300 px, so it makes the bubble's max-content at least
// 300 px (a longer sibling, such as an attachment name, makes it wider) and then fills
// whatever width the bubble ends up with. A fixed 300 px wrapper stayed narrow when a
// sibling widened the bubble. Here the wrapper fills the bubble (`w-full`, which is also
// the definite width BlitzBody's open gate measures: in the open state the wrapper
// carries only the class) and contributes nothing of its own to the bubble's intrinsic
// width (`contain: inline-size`, so the tiles' px-wide layer cannot pin the bubble
// wide). The 300 px comes from a zero-height strut instead: a width that is not a
// percentage contributes to max-content, and `max-width: 100%` clamps it once laid out,
// so a bubble capped narrower than 300 px (max-w-[80%]) still fits its parent.
const BUBBLE_FRAME_CLASS = 'w-full [contain:inline-size]';
const BUBBLE_STRUT_STYLE = { width: BUBBLE_FRAME_WIDTH, maxWidth: '100%', height: 0 };

export function ChatBubbleView({ correspondent, threadId, threadsMap, userEmail, onBack, onReply }) {
  const t = useT();
  const scrollRef = useRef(null);
  const stickToBottomRef = useRef(true);
  const [showOriginal, setShowOriginal] = useState(null); // email uid or null
  const [fullViewEmail, setFullViewEmail] = useState(null); // email to show in full view modal

  // Use pre-computed thread from parent (ChatViewWrapper) — no local buildThreads()
  const topic = useMemo(() => {
    if (threadsMap) {
      return threadsMap.get(threadId) || { subject: threadId, emails: [] };
    }
    return { subject: threadId, emails: [] };
  }, [threadsMap, threadId]);

  const { bodiesMapRef, registerListener } = useChatBodyLoader(topic.emails);

  // A conversation shows every message open at once, so each unread one in it
  // is read on the countdown an expanded thread message gets. Leaving the
  // conversation stops them. A rebuild of the same conversation (any mail from
  // this correspondent arriving or going) only starts the new arrivals: the
  // rest keep their countdown, or their hand-set state.
  useEffect(() => () => cancelThreadReadTimers(), [threadId]);
  useEffect(() => {
    for (const email of topic.emails) void startThreadReadTimer(threadId, email);
  }, [threadId, topic]);

  // Build a flattened display list with date separators interleaved
  const displayItems = useMemo(() => {
    const items = [];
    topic.emails.forEach((email, index) => {
      const prevEmail = index > 0 ? topic.emails[index - 1] : null;
      const date = email.date || email.internalDate;
      if (!prevEmail || isDifferentDay(prevEmail.date || prevEmail.internalDate, date)) {
        items.push({ type: 'date-separator', date, key: `sep-${date}` });
      }
      items.push({ type: 'message', email, key: emailKey(email) });
    });
    return items;
  }, [topic.emails]);

  const BUBBLE_ROW_HEIGHT = 96;
  const virtualizer = useMeasuredVirtualizer({
    count: displayItems.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => BUBBLE_ROW_HEIGHT,
    overscan: 5,
    measureElement: (el) => el?.getBoundingClientRect().height ?? BUBBLE_ROW_HEIGHT,
  });

  // Scroll to bottom on initial mount (threadId change = new thread opened)
  const initialScrollDoneRef = useRef(false);
  useEffect(() => {
    initialScrollDoneRef.current = false;
    stickToBottomRef.current = true;
    requestAnimationFrame(() => {
      if (displayItems.length > 0) {
        virtualizer.scrollToIndex(displayItems.length - 1, { align: 'end' });
      }
      initialScrollDoneRef.current = true;
    });
  }, [threadId]);

  // Keep scroll pinned to bottom as content loads (messages expanding),
  // until the user manually scrolls up via wheel/touch
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const checkUserScroll = () => {
      requestAnimationFrame(() => {
        const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        stickToBottomRef.current = distFromBottom < 40;
      });
    };

    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current && displayItems.length > 0) {
        virtualizer.scrollToIndex(displayItems.length - 1, { align: 'end' });
      }
    });

    el.addEventListener('wheel', checkUserScroll, { passive: true });
    el.addEventListener('touchmove', checkUserScroll, { passive: true });
    observer.observe(el);

    return () => {
      el.removeEventListener('wheel', checkUserScroll);
      el.removeEventListener('touchmove', checkUserScroll);
      observer.disconnect();
    };
  }, [threadId, displayItems.length]);

  const avatarColor = getAvatarColor(correspondent.email);
  const initials = getInitials(correspondent.name, correspondent.email);

  // Get the latest email for the default reply
  const latestEmail = topic.emails[topic.emails.length - 1];

  const handleReplyToEmail = (email, mode = 'reply') => {
    if (onReply) {
      onReply(email, mode);
    }
  };

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div data-tauri-drag-region className="flex items-center gap-2.5 px-4 py-[14px] border-b border-mail-border bg-mail-surface">
        <Button variant="ghost" icon size="xs" className="hover:bg-mail-border"
          data-nav-back="" aria-label={t('workspace.backTopics')} title={t('workspace.backTopics')} onClick={onBack}
        >
          <ChevronLeft size={18} className="text-mail-text-muted" />
        </Button>

        <div className="flex-1 min-w-0">
          <h2 className="text-sm font-semibold text-mail-text truncate leading-tight">
            <Private kind="text">{subjectText(topic.subject)}</Private>
          </h2>
          <p className="text-[11px] text-mail-text-muted truncate leading-tight">
            <Private kind="name">{correspondentName(correspondent)}</Private> &middot; {t('common.messageCount', { count: topic.emails.length })}
          </p>
        </div>
      </div>

      {/* Messages — virtualized */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-4">
        <div style={{ height: virtualizer.getTotalSize() + 'px', position: 'relative', width: '100%' }}>
          {virtualizer.getVirtualItems().map((vr) => {
            const item = displayItems[vr.index];
            if (!item) return null;

            if (item.type === 'date-separator') {
              return (
                <div
                  key={vr.key}
                  data-index={vr.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    width: '100%',
                    transform: `translateY(${vr.start}px)`,
                  }}
                >
                  <div className="flex items-center justify-center py-4">
                    <span className="px-3 py-1 bg-mail-bg border border-mail-border rounded-full text-xs text-mail-text-muted">
                      {formatDateSeparator(item.date)}
                    </span>
                  </div>
                </div>
              );
            }

            const email = item.email;
            const eKey = item.key;
            const fromUser = isFromUser(email, userEmail);

            return (
              <div
                key={vr.key}
                data-index={vr.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  width: '100%',
                  transform: `translateY(${vr.start}px)`,
                  paddingBottom: '12px',
                }}
              >
                <MessageBubble
                  email={email}
                  eKey={eKey}
                  fromUser={fromUser}
                  avatarColor={avatarColor}
                  initials={initials}
                  isOriginalVisible={showOriginal === eKey}
                  onToggleOriginal={() => setShowOriginal(
                    showOriginal === eKey ? null : eKey
                  )}
                  onReply={() => handleReplyToEmail(email)}
                  onReplyAll={() => handleReplyToEmail(email, 'replyAll')}
                  onForward={() => handleReplyToEmail(email, 'forward')}
                  onOpenFullView={() => {
                    const bodyEntry = bodiesMapRef.current?.get(eKey);
                    setFullViewEmail(bodyEntry?.email ? { ...email, ...bodyEntry.email } : email);
                  }}
                  bodiesMapRef={bodiesMapRef}
                  registerListener={registerListener}
                  scrollRef={scrollRef}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* Reply Footer */}
      <div className="px-4 py-3 border-t border-mail-border bg-mail-surface">
        <button
          className="w-full flex items-center justify-center gap-2 px-4 py-2.5
                    bg-mail-accent-fill hover:bg-mail-accent-hover text-white
                    rounded-lg font-medium transition-colors"
          onClick={() => handleReplyToEmail(latestEmail, 'reply')}
        >
          <Reply size={18} />
          {t('chat.bubble.reply')}
        </button>
      </div>

      {/* Full View Email Modal */}
      <AnimatePresence>
        {fullViewEmail && (
          <FullViewEmailModal
            email={fullViewEmail}
            onClose={() => setFullViewEmail(null)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

// The actions lie over the row, on top of the bubble (reader-chrome.css), so they take no part in
// its size. Where the bubble's top is scrolled out of the chat they come down to the chat's edge,
// as far as the bubble goes: the line under it has buttons of its own.
function useActionsInView(shown, rowRef, bubbleRef, scrollRef) {
  useLayoutEffect(() => {
    const row = rowRef.current;
    const scroller = scrollRef?.current;
    const bar = row?.querySelector('.email-action-chat');
    if (!shown || !bar || !scroller) return undefined;
    const place = () => {
      const box = row.getBoundingClientRect();
      // Boxes are measured as painted, lengths are not: the text size zooms the page.
      const zoom = row.offsetWidth ? box.width / row.offsetWidth : 1;
      const cut = scroller.getBoundingClientRect().top - (box.top - bar.offsetHeight * zoom);
      const most = bubbleRef.current.getBoundingClientRect().bottom - box.top;
      row.style.setProperty('--chat-actions-drop', `${Math.max(0, Math.min(cut, most)) / zoom}px`);
    };
    place();
    scroller.addEventListener('scroll', place, { passive: true });
    return () => scroller.removeEventListener('scroll', place);
  }, [shown, rowRef, bubbleRef, scrollRef]);
}

const MessageBubble = memo(function MessageBubble({ email, eKey, fromUser, avatarColor, initials, isOriginalVisible, onToggleOriginal, onReply, onReplyAll, onForward, onOpenFullView, bodiesMapRef, registerListener, scrollRef }) {
  const t = useT();
  const iframeRef = useRef(null);
  // The alternative renderer drawing this bubble's body, or null for the iframe.
  const Alt = useAltBodyRenderer('bubble');
  const [quotesExpanded, setQuotesExpanded] = useState(false);
  const [sigExpanded, setSigExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const touched = useRef(false);
  const [focused, setFocused] = useState(false);
  const menuOpenRef = useRef(false);
  const setQuickActionMenuOpen = useCallback(open => { menuOpenRef.current = open; }, []);
  // While the confirm is up the bubble keeps its hover bar, as for a menu.
  const deleteConfirmation = useDeleteConfirmation({ onOpenChange: setQuickActionMenuOpen });
  const pendingDelete = deleteConfirmation.pending;
  const setPendingConfirmation = deleteConfirmation.request;
  const [showMoveDropdown, setShowMoveDropdown] = useState(false);
  const moveButtonRef = useRef(null);
  const [senderPopover, setSenderPopover] = useState(null);
  const rowRef = useRef(null);
  const bubbleRef = useRef(null);
  const showActions = hovered || focused || !!pendingDelete || showMoveDropdown;
  useActionsInView(showActions, rowRef, bubbleRef, scrollRef);

  const archivedEmailIds = useMessageListStore(s => s.archivedEmailIds);
  const backedUpKeys = useMailStore(s => s.backedUpKeys);
  const backedUpScopes = useMailStore(s => s.backedUpScopes);
  const backupConfigured = useMailStore(s => s.backupConfigured);
  const signatureDisplay = useSettingsStore(s => s.signatureDisplay);
  const privacyOn = usePrivacyFrameGate();
  const theme = useThemeStore(selectTheme);
  const palette = useThemeStore(s => s.palette);
  // The Custom palette's colours: an edit rebuilds the body as a palette switch would.
  const customKey = useThemeStore(s => (s.palette === 'custom' ? s.customPalette : null));
  const activeAccountId = useAccountStore(s => s.activeAccountId);
  const activeMailbox = useAccountStore(s => s.activeMailbox);

  const mailState = useMailStore.getState();
  const emailLocation = resolveEmailLocation(email, mailState);
  const scopedEmail = emailLocation
    ? { ...email, _accountId: emailLocation.accountId, _mailbox: emailLocation.mailbox }
    : email;
  const emailSelectionKey = emailLocation ? selectionKey(scopedEmail, mailState) : null;
  const isArchived = isRowArchived(email, mailState, archivedEmailIds);
  const isLocalOnly = email.source === 'local-only' || email._origin === 'local-only';
  const isSentEmail = isOutgoingMailboxName(emailLocation?.mailbox) || fromUser || email.flags?.includes('\\Sent');
  const isRead = !!email.flags?.includes('\\Seen');
  const backupScan = { backedUpKeys, backedUpScopes, backupConfigured, activeAccountId, activeMailbox };
  const isBackedUp = isEmailBackedUp(scopedEmail, backupScan) === true;
  const purgeDescription = emailLocation && describeReaderPurge({
    server: !isLocalOnly, vault: isArchived || isLocalOnly, backup: isBackedUp,
  }, 1);

  const requestDelete = (target = email) => {
    const location = resolveEmailLocation(target, useMailStore.getState());
    if (!location) return;
    const explicitLocation = { accountId: location.accountId, mailbox: location.mailbox };
    const localOnly = target.source === 'local-only' || target._origin === 'local-only';
    setPendingConfirmation({
      desktopRows: [target],
      // A local-only copy is the only copy: removing it is not undoable, so it
      // keeps asking whatever the setting says.
      confirmOptional: !localOnly,
      executor: () => localOnly
        ? useMailStore.getState().removeLocalEmail(target.uid, explicitLocation)
        : useMailStore.getState().deleteEmailFromServer(target.uid, {
          accountId: explicitLocation.accountId, mailboxOverride: explicitLocation.mailbox,
        }),
      copy: {
        title: t('viewer.deleteEmail'),
        description: describeReaderDelete({
          localOnly, localFolder: inLocalFolder(target, useMailStore.getState()), archived: isRowArchived(target, useMailStore.getState(), archivedEmailIds),
          disposition: serverDeleteDispositionOf([location], useMailStore.getState()),
        }),
        confirmLabel: t('common.delete'),
      },
    });
  };
  const handleArchive = (target = email) => {
    const state = useMailStore.getState();
    const location = resolveEmailLocation(target, state);
    if (!location) return;
    const explicitLocation = { accountId: location.accountId, mailbox: location.mailbox };
    const targetArchived = isRowArchived(target, state, archivedEmailIds) || isArchived;
    if (targetArchived) {
      setPendingConfirmation({
        desktopRows: [target],
        executor: () => useMailStore.getState().removeLocalEmail(target.uid, explicitLocation),
        copy: describeVaultRemoval(target.source === 'local-only' || target._origin === 'local-only'),
      });
      return;
    }
    return state.saveEmailsLocally([{ ...target, _accountId: explicitLocation.accountId, _mailbox: explicitLocation.mailbox }]);
  };
  const requestDeleteEverywhere = (target = email) => {
    const state = useMailStore.getState();
    const location = resolveEmailLocation(target, state);
    if (!location) return;
    const scopedTarget = { ...target, _accountId: location.accountId, _mailbox: location.mailbox };
    const localOnly = target.source === 'local-only' || target._origin === 'local-only';
    const copy = describeReaderPurge({
      server: !localOnly,
      vault: isRowArchived(target, state, archivedEmailIds) || localOnly || isArchived,
      backup: isEmailBackedUp(scopedTarget, {
        backedUpKeys: state.backedUpKeys, backedUpScopes: state.backedUpScopes,
        backupConfigured: state.backupConfigured, activeAccountId: state.activeAccountId, activeMailbox: state.activeMailbox,
      }) === true,
    }, 1);
    if (!copy) return;
    const key = selectionKey(scopedTarget, state);
    const purgeScope = captureBulkScope([key], state, [scopedTarget]);
    setPendingConfirmation({
      desktopRows: [target],
      everywhere: true,
      executor: () => purgeEverywhereReporting([key], { scope: purgeScope }),
      copy: { title: copy.title, description: copy.description, confirmLabel: copy.label },
    });
  };
  const handleToggleRead = async (target, requestedRead) => {
    const state = useMailStore.getState();
    const location = resolveEmailLocation(target, state);
    if (!location) return;
    const scopedTarget = { ...target, _accountId: location.accountId, _mailbox: location.mailbox };
    const key = selectionKey(scopedTarget, state);
    const shouldRead = typeof requestedRead === 'boolean' ? requestedRead : !target.flags?.includes('\\Seen');
    return applyFlagToKeys([key], '\\Seen', shouldRead);
  };
  const handleMove = () => {
    if (!emailLocation) return;
    menuOpenRef.current = !showMoveDropdown;
    setShowMoveDropdown(open => !open);
  };
  const handleCloseMove = () => {
    menuOpenRef.current = false;
    setShowMoveDropdown(false);
  };
  const handleToggleFlag = (target, desired) => {
    const state = useMailStore.getState();
    const location = resolveEmailLocation(target, state);
    if (!location) return;
    return applyFlagToKeys([selectionKey({
      ...target, _accountId: location.accountId, _mailbox: location.mailbox,
    }, state)], '\\Flagged', typeof desired === 'boolean' ? desired : !target.flags?.includes('\\Flagged'));
  };

  // Subscribe to body load updates for this specific email
  const [, forceUpdate] = useState(0);
  useEffect(() => {
    if (!registerListener) return;
    return registerListener(eKey, () => forceUpdate(n => n + 1));
  }, [eKey, registerListener]);

  // Merge fetched body into header-only email
  const bodyEntry = bodiesMapRef?.current?.get(eKey);
  const mergedEmail = bodyEntry?.email ? { ...email, ...bodyEntry.email } : email;
  const isBodyLoading = bodyEntry?.status === 'loading';

  // For detecting if content was stripped (still needs getCleanMessageBody for comparison)
  const strippedBody = useMemo(() => getCleanMessageBody(mergedEmail), [mergedEmail]);

  // Split plain text into new content and quoted content
  const plainText = mergedEmail?.text || mergedEmail?.textBody || '';
  const { newContent: cleanBody, quotedContent } = useMemo(
    () => {
      if (!plainText && mergedEmail?.html) {
        // HTML-only email — quotes handled by iframe script, use stripped body
        return { newContent: strippedBody, quotedContent: '' };
      }
      return splitQuotedContent(plainText);
    },
    [plainText, mergedEmail?.html, strippedBody]
  );

  // Split signature from the clean body
  const { body: bodyWithoutSig, signature } = useMemo(
    () => splitSignature(cleanBody),
    [cleanBody]
  );

  const hasAttachments = mergedEmail.attachments?.length > 0 || mergedEmail.hasAttachments;
  const realAttachments = useMemo(
    () => mergedEmail.attachments ? getRealAttachments(mergedEmail.attachments, mergedEmail.html) : [],
    [mergedEmail.attachments, mergedEmail.html]
  );
  // Attachments are read by (account, mailbox, uid): the message's own account
  // and folder, not the active view's (All inboxes threads every account).
  const emailMailbox = emailLocation?.mailbox;
  const emailAccountId = emailLocation?.accountId ?? activeAccountId;
  const hasHtml = !!mergedEmail.html;
  const wasStripped = !hasHtml && strippedBody.length < (mergedEmail.text?.length || 0) * 0.8;

  // Check if we have displayable content
  const hasDisplayableContent = hasHtml || (cleanBody && cleanBody.trim().length > 0);

  // Handle double-click to open full view
  const handleDoubleClick = (e) => {
    // Don't trigger on text selection
    if (window.getSelection()?.toString()) return;
    // The iframe swallowed a double-click inside the mail body; a Blitz body is part of this DOM and would
    // let it bubble up here (on an image or blank space), so it is ignored the same way.
    if (e?.target?.closest?.('[data-renderer="blitz"]')) return;
    onOpenFullView?.();
  };

  // Handle open full view button click
  const handleOpenFullView = (e) => {
    e.stopPropagation();
    onOpenFullView?.();
  };

  // Build HTML content for iframe with theme-aware colors
  // Chat bubbles render the same body a third time: blocking has to hold here
  // too, or switching to Chat view undoes it. Scanned either way: the verdict
  // below paints the row's glyph, and a free user reading in chat view
  // deserves the same warning. Linkified here: this frame is built without
  // getEmailBodyContent.
  const chatScopeKey = emailScopeKey(email, useMailStore.getState());
  const chatBody = useMemo(
    () => (mergedEmail.html ? linkifyHtml(replaceCidUrls(mergedEmail.html, mergedEmail.attachments)) : ''),
    [mergedEmail.html, mergedEmail.attachments],
  );
  const { scan: chatScan, onLink, onFrameClick, linkSafetyModal } = useEmailLinks(chatBody, { key: chatScopeKey, accountId: mergedEmail?._accountId });

  const iframeContent = useMemo(() => {
    if (!mergedEmail.html || !chatScan) return '';
    const indicatorStyle = chatScan.alerts.length > 0 ? LINK_ALERT_STYLE : '';
    // Chat bubbles build their own document (transparent bg, per-bubble tint).
    const builtHtml = buildChatBubbleDocument({ bodyHtml: chatScan.html, fromUser, theme, palette, indicatorStyle, privacy: privacyOn, signatureDisplay, refusal: refusalHead(chatScan) });
    return { html: builtHtml, alertLevel: chatScan.maxAlertLevel, trackerSummary: chatScan.summary, scopeKey: chatScopeKey };
  }, [mergedEmail.html, chatScan, chatScopeKey, fromUser, signatureDisplay, theme, palette, customKey, privacyOn]);

  // iframeContent useMemo now returns { html, alertLevel } — extract for srcDoc and alert
  const iframeHtmlContent = iframeContent?.html || '';
  // One ref for both frames (original and cleaned): the hook follows whichever is mounted.
  useBodyPrivacy(iframeRef, iframeHtmlContent, { message: mergedEmail });
  useFrameDocument(iframeRef, iframeHtmlContent, chatScopeKey);
  // Blitz draws the very document the iframe gets (the privacy gate included: its
  // pre-pass releases it when privacy is inactive), always light, on a transparent canvas.
  // The alternative renderer fetches images itself: an unscanned body takes the
  // iframe, whose CSP refuses remote images.
  const altProps = Alt && iframeHtmlContent && chatScan?.scanned ? {
    surface: 'bubble', messageKey: iframeContent.scopeKey, documentHtml: iframeHtmlContent,
    plainText, theme: { dark: false, palette }, signatureDisplay, foldQuotes: true,
    privacy: privacyOn, message: mergedEmail, accountId: mergedEmail?._accountId,
    onLink,
    sizing: { collapsedMax: 400 },
    className: BUBBLE_FRAME_CLASS,
    allowRemote: !chatScan.holding,
  } : null;
  const chatScanAlert = iframeContent?.alertLevel || null;
  const chatTrackerSummary = iframeContent?.trackerSummary || null;

  // Third renderer of the same body, third chance to be the only view someone
  // reads a message in.
  useEffect(() => {
    recordTrackerSummary(iframeContent?.scopeKey, chatTrackerSummary);
  }, [chatTrackerSummary, iframeContent?.scopeKey]);

  // Persist link alert outside render
  useEffect(() => {
    if (chatScanAlert && !email._linkAlert) {
      email._linkAlert = chatScanAlert;
      recordLinkAlert(emailScopeKey(email, useMailStore.getState()), chatScanAlert);
    }
  }, [chatScanAlert, email.uid]);

  // Auto-resize iframe
  useEffect(() => {
    const handleMessage = (e) => {
      if (e.data?.type === 'iframe-resize' && e.data.height && iframeRef.current) {
        iframeRef.current.style.height = Math.min(e.data.height + 16, 400) + 'px';
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  useFrameLinks(iframeRef, iframeHtmlContent, onFrameClick);

  // The frame element is tracked by useFrameEffect: View Original and the
  // alternative body both mount a fresh iframe on the same html, and it needs
  // its handlers.
  useFrameEffect(iframeRef, (iframe) => {
    const resizeIframe = () => {
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document;
        if (doc && doc.body) {
          const height = Math.max(
            doc.body.scrollHeight,
            doc.body.offsetHeight,
            50
          );
          iframe.style.height = Math.min(height + 16, 400) + 'px';
        }
      } catch (e) {
        console.error('Failed to resize iframe:', e);
      }
    };

    iframe.onload = () => {
      resizeIframe();
      setTimeout(resizeIframe, 200);
      // Prevent native context menu and apply dark mode overrides
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document;
        if (doc) {
          doc.addEventListener('contextmenu', (e) => e.preventDefault());
          attachImageGestures(doc, () => mergedEmail?.attachments);
        }
      } catch (e) { /* iframe access error */ }
    };

    setTimeout(resizeIframe, 100);
  }, [mergedEmail.html]);

  // The mail's own Google Fonts, from the daemon. They change the text's
  // height after the load-time sizing above, so size once more.
  useMailFonts(iframeRef, () => {
    const body = iframeRef.current?.contentDocument?.body;
    if (body) iframeRef.current.style.height = Math.min(Math.max(body.scrollHeight, body.offsetHeight, 50) + 16, 400) + 'px';
  });

  return (
    <motion.div
      ref={rowRef}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      data-from-me={fromUser || undefined}
      className={`chat-row relative flex gap-2 ${fromUser ? 'flex-row-reverse' : 'flex-row'}`}
      /* A tap sends mouseenter and focus before its click: opening the bar then moves what is under the
         finger, and iOS drops the click. A tap opens it by its click instead. */
      onPointerDownCapture={event => { touched.current = event.pointerType === 'touch'; }}
      onMouseEnter={() => { if (!touched.current) setHovered(true); }}
      onClick={event => { if (touched.current && event.currentTarget.contains(event.target)) setHovered(true); }}
      onMouseLeave={() => setHovered(false)}
      /* A click focuses the bubble too, and its actions would then stay over the message above it. */
      onFocusCapture={event => {
        if (!touched.current && (event.target !== bubbleRef.current || event.target.matches(':focus-visible'))) setFocused(true);
      }}
      onBlurCapture={event => {
        if (!menuOpenRef.current && !event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      {/* Avatar (only for other person) */}
      {!fromUser && (
        <div
          className="w-8 h-8 rounded-full flex items-center justify-center text-white text-sm font-medium flex-shrink-0 mt-1 cursor-pointer"
          style={{ backgroundColor: avatarColor }}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            setSenderPopover({ rect, email });
          }}
        >
          {initials}
        </div>
      )}

      {/* Bubble */}
      <div className={`max-w-[80%] ${fromUser ? 'items-end' : 'items-start'}`}>
        {/* Hover action toolbar, over the row and out of its layout */}
        <AnimatePresence>
          {showActions && (
            <EmailActionBar
              email={email}
              variant="chat"
              onReply={() => onReply?.()}
              onReplyAll={() => onReplyAll?.()}
              onForward={() => onForward?.()}
              onArchive={handleArchive}
              onDelete={requestDelete}
              onDeleteEverywhere={purgeDescription ? requestDeleteEverywhere : null}
              onMove={handleMove}
              onToggleRead={handleToggleRead}
              onToggleFlag={handleToggleFlag}
              onExport={target => useExportStore.getState().openExport({ messages: [target] })}
              onOpenInWindow={() => onOpenFullView?.()}
              onViewSource={null}
              isArchived={isArchived}
              isRead={isRead}
              isLocalOnly={isLocalOnly}
              isSentEmail={isSentEmail}
              singleRecipient={false}
              disabled={{ archive: !emailLocation, delete: !emailLocation }}
              moveButtonRef={moveButtonRef}
              moveDropdownOpen={showMoveDropdown}
              onMenuOpenChange={setQuickActionMenuOpen}
            />
          )}
        </AnimatePresence>

        {showMoveDropdown && emailLocation && emailSelectionKey && (
          <MoveToFolderDropdown
            uids={[emailSelectionKey]}
            accountId={emailLocation.accountId}
            currentMailbox={emailLocation.mailbox}
            anchorRect={moveButtonRef.current?.getBoundingClientRect()}
            returnFocusRef={moveButtonRef}
            onMove={targetPath => useMailStore.getState().moveEmails([emailSelectionKey], targetPath)}
            onClose={handleCloseMove}
          />
        )}

        <div
          ref={bubbleRef}
          tabIndex={0}
          role="group"
          aria-label={t('chat.bubble.emailContent')}
          onDoubleClick={handleDoubleClick}
          className={`rounded-2xl overflow-hidden cursor-pointer ${
            fromUser
              ? 'chat-bubble-sent rounded-br-md'
              : 'chat-bubble-received rounded-bl-md'
          }`}
          title={t('chat.bubble.doubleClickOpenNewWindow')}
        >
          {/* Message Content */}
          {(mergedEmail.pgp || mergedEmail.smime) && !isLockedMail(mergedEmail) && <div className="bg-mail-surface px-3 pt-2 pb-0.5"><ProtectionBadge email={mergedEmail} /></div>}
          {isLockedMail(mergedEmail) ? <LockedNotice email={mergedEmail} /> : isOriginalVisible ? (
            <div className="px-4 py-2.5 space-y-2">
              <div className="text-xs opacity-70 font-medium pb-1 border-b border-current/20">
                {t('chat.bubble.originalMessage')}
              </div>
              {mergedEmail.html && <ExternalContentBar scan={chatScan} />}
              {mergedEmail.html ? (
                altProps ? (
                  <div><div aria-hidden="true" data-bubble-strut style={BUBBLE_STRUT_STYLE} /><Alt {...altProps} style={{ width: '100%', maxWidth: '100%', minHeight: 100 }} /></div>
                ) : !iframeHtmlContent ? null : (
                  <iframe
                    ref={iframeRef}
                    srcDoc={iframeHtmlContent}
                    className="w-full border-0 rounded"
                    style={{ ...FRAME_SCHEME, minHeight: '100px', maxHeight: '400px' }}
                    sandbox="allow-same-origin allow-popups allow-scripts"
                    title={t('chat.bubble.emailContent')}
                  />
                )
              ) : (
                <div className="whitespace-pre-wrap break-words text-sm">
                  <AddressText text={mergedEmail.text || mergedEmail.textBody || t('email.noContent')} accountId={mergedEmail?._accountId} />
                </div>
              )}
            </div>
          ) : hasHtml ? (
            <div className="overflow-hidden">
              <ExternalContentBar scan={chatScan} className="m-2" />
              {altProps ? (
                <div><div aria-hidden="true" data-bubble-strut style={BUBBLE_STRUT_STYLE} /><Alt {...altProps} style={{ width: '100%', maxWidth: '100%', minHeight: 50 }} /></div>
              ) : !iframeHtmlContent ? null : (
                <iframe
                  ref={iframeRef}
                  srcDoc={iframeHtmlContent}
                  className="w-full border-0"
                  style={{ ...FRAME_SCHEME, minHeight: '50px', maxHeight: '400px' }}
                  sandbox="allow-same-origin allow-popups allow-scripts"
                  title={t('chat.bubble.emailContent')}
                />
              )}
            </div>
          ) : hasDisplayableContent ? (
            <div className="px-4 py-2.5 whitespace-pre-wrap break-words text-sm">
              <AddressText text={bodyWithoutSig} accountId={mergedEmail?._accountId} />
              {signature && signatureDisplay !== 'always-hide' && (
                signatureDisplay === 'always-show' ? (
                  <div className={`mt-2 text-xs whitespace-pre-wrap opacity-60 ${
                    fromUser ? 'text-white/60' : 'text-mail-text-muted'
                  }`}>
                    <AddressText text={signature} accountId={mergedEmail?._accountId} />
                  </div>
                ) : (
                  <>
                    <button
                      onClick={(e) => { e.stopPropagation(); setSigExpanded(prev => !prev); }}
                      className={`block mt-2 text-xs cursor-pointer select-none ${
                        fromUser ? 'text-white/60 hover:text-white' : 'text-mail-text-muted hover:text-mail-accent-text'
                      }`}
                    >
                      {sigExpanded ? `\u25BE ${t('util.iframeQuoteFolding.hideSignature')}` : `\u25B8 ${t('util.iframeQuoteFolding.showSignature')}`}
                    </button>
                    {sigExpanded && (
                      <div className={`mt-1 text-xs whitespace-pre-wrap opacity-60 ${
                        fromUser ? 'text-white/60' : 'text-mail-text-muted'
                      }`}>
                        <AddressText text={signature} accountId={mergedEmail?._accountId} />
                      </div>
                    )}
                  </>
                )
              )}
              {quotedContent && (
                <>
                  <button
                    onClick={(e) => { e.stopPropagation(); setQuotesExpanded(prev => !prev); }}
                    className={`block mt-1 text-xs cursor-pointer select-none rounded px-2 py-0.5 border transition-colors ${
                      fromUser
                        ? 'text-white/70 hover:text-white bg-white/10 border-white/20'
                        : 'text-mail-text-muted hover:text-mail-accent-text bg-mail-surface border-mail-border'
                    }`}
                  >
                    {quotesExpanded ? `\u25BE ${t('util.iframeQuoteFolding.hideQuotedText')}` : '\u22EF'}
                  </button>
                  {quotesExpanded && (
                    <div className={`mt-1 border-l-2 pl-2 ${
                      fromUser ? 'text-white/60 border-white/30' : 'text-mail-text-muted border-mail-border'
                    }`}>
                      <AddressText text={quotedContent} accountId={mergedEmail?._accountId} />
                    </div>
                  )}
                </>
              )}
            </div>
          ) : isBodyLoading && bodyEntry?.snippet ? (
            // The search index's snippet stands in while the body downloads.
            <div className="px-4 py-3 flex flex-col gap-1">
              <span data-testid="chat-body-loading" role="status" className={`text-xs ${fromUser ? 'text-white/70' : 'text-mail-text-muted'}`}>
                {t('viewer.showingPreviewWhileDownloading')}
              </span>
              <p className="text-sm whitespace-pre-wrap"><Private kind="text">{bodyEntry.snippet}</Private></p>
            </div>
          ) : isBodyLoading ? (
            <div className="px-4 py-3 flex items-center gap-2">
              <Loader size={14} className={`animate-spin flex-shrink-0 ${fromUser ? 'text-white/70' : 'text-mail-text-muted'}`} />
              <span className={`text-sm ${fromUser ? 'text-white/70' : 'text-mail-text-muted'}`}>
                {t('chat.bubble.loading')}
              </span>
            </div>
          ) : (
            <div className="px-4 py-3 flex flex-col gap-2">
              <p className={`text-sm italic ${fromUser ? 'text-white/70' : 'text-mail-text-muted'}`}>
                <AddressText text={email.text || email.textBody || email.snippet || email.subject || t('email.noContent')} accountId={mergedEmail?._accountId} />
              </p>
              <button
                onClick={handleOpenFullView}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                  fromUser
                    ? 'bg-white/20 hover:bg-white/30 text-white'
                    : 'bg-mail-accent/10 hover:bg-mail-accent/20 text-mail-accent-text'
                }`}
              >
                <ExternalLink size={12} />
                {t('chat.bubble.openNewWindow')}
              </button>
            </div>
          )}

          {/* Attachments */}
          {hasAttachments && realAttachments.length > 0 && (
            <div className={`flex flex-col gap-1.5 px-3 py-2 border-t ${
              fromUser ? 'border-white/20' : 'border-mail-border'
            }`}>
              {realAttachments.length > 1 && (
                <div className="flex justify-end">
                  <DownloadAllButton
                    attachments={realAttachments}
                    emailUid={email.uid}
                    accountId={emailAccountId}
                    mailbox={emailMailbox}
                    subject={email.subject}
                  />
                </div>
              )}
              {realAttachments.map((att) => (
                <AttachmentItem
                  key={att._originalIndex}
                  attachment={att}
                  attachmentIndex={att._originalIndex}
                  emailUid={email.uid}
                  accountId={emailAccountId}
                  mailbox={emailMailbox}
                  compact
                />
              ))}
            </div>
          )}
          {hasAttachments && realAttachments.length === 0 && !mergedEmail.attachments && (
            <div className={`flex items-center gap-2 px-4 py-2 border-t ${
              fromUser ? 'border-white/20' : 'border-mail-border'
            }`}>
              <Paperclip size={14} className="opacity-70" />
              <span className="text-xs opacity-70">{t('chat.bubble.attachments')}</span>
            </div>
          )}
        </div>

        {/* Meta row */}
        <div className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-1 px-1 ${fromUser ? 'justify-end' : 'justify-start'}`}>
          <span className="text-[10px] text-mail-text-muted">
            {formatMessageTime(email.date || email.internalDate)}
          </span>
          <TagChips email={email} />

          {/* View original toggle (for text messages or to see full HTML) */}
          {(wasStripped || hasHtml) && (
            <button
              onClick={onToggleOriginal}
              className="flex items-center gap-1 text-[10px] text-mail-accent-text hover:underline"
            >
              <Eye size={10} />
              {isOriginalVisible ? tr('chat.bubble.showCleaned') : tr('chat.bubble.viewOriginal')}
            </button>
          )}

          {/* Open in new window button */}
          <button
            onClick={handleOpenFullView}
            className="flex items-center gap-1 text-[10px] text-mail-text-muted hover:text-mail-accent-text"
            title={t('chat.bubble.openNewWindow')}
            aria-label={t('chat.bubble.openNewWindow')}
          >
            <ExternalLink size={10} />
          </button>

          {/* Quick reply button */}
          <button
            onClick={onReply}
            aria-label={t('chat.bubble.reply')}
            title={t('chat.bubble.reply')}
            className="flex items-center gap-1 text-[10px] text-mail-text-muted hover:text-mail-accent-text"
          >
            <Reply size={10} />
          </button>
        </div>

      </div>

      {/* Spacer for user messages (to align with avatar space) */}
      {fromUser && <div className="w-8 flex-shrink-0" />}

      {/* Sender info popover */}
      {senderPopover && (
        <SenderInfoPopover
          email={senderPopover.email}
          anchorRect={senderPopover.rect}
          onClose={() => setSenderPopover(null)}
          archivedEmailIds={archivedEmailIds}
        />
      )}

      <LinkSafetyModal {...linkSafetyModal} />
      <DeleteConfirmModal {...deleteConfirmation.modalProps} />
    </motion.div>
  );
});

export { OriginalEmailModal } from './email/OriginalEmailModal';
import { t as tr, useT  } from '../i18n/index.js';
import { Private } from './privacy/Private';
