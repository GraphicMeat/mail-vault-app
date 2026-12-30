import { ThreadHeader, ThreadPick, ReaderLocation } from '../../ui/mail/Reader.jsx';
import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import { useMailStore } from '../../stores/mailStore';
import { useMessageListStore } from '../../stores/messageListStore';
import { useSelectionStore } from '../../stores/selectionStore';
import { useNarrow } from '../../ui/workspace/useNarrow.js';
import { useMeasuredVirtualizer } from '../../hooks/useMeasuredVirtualizer';
import { AnimatePresence } from 'framer-motion';
import { useChatBodyLoader, emailKey } from '../../hooks/useChatBodyLoader';
import * as db from '../../services/db';
import { resolveEmailLocation, selectionKey, inLocalFolder } from '../../stores/slices/unifiedHelpers';
import { isRowArchived } from '../../utils/quickActionFacts';
import { getQuoteFoldingScript, getSignatureFoldingScript } from '../../utils/iframeQuoteFolding';
import { ProtectionBadge, LockedNotice, isLockedMail } from './PgpStatus';
import { useSearchHighlight } from '../../hooks/useSearchHighlight';
import { useBodyPrivacy, usePrivacyFrameGate } from '../../hooks/useBodyPrivacy';
import { refuseWindowUnderPrivacy } from '../../utils/privacy/windowBlocked';
import { usePrivacySourceBlocked, usePrivateAttr } from '../../hooks/usePrivacy';
import { useCaptureSenderDetails } from '../../hooks/useCaptureSenderDetails';
import { Private } from '../privacy/Private';
import { SourceBlocked } from '../privacy/SourceBlocked';
import { useMailFonts } from '../../hooks/useMailFonts';
import { useFrameDocument } from '../../hooks/useFrameDocument';
import { splitQuotedContent } from '../../utils/quoteFolding';
import { splitSignature, hashSignature } from '../../utils/signatureFolding';
import { useSettingsStore, isTrackerBlockingActive } from '../../stores/settingsStore';
import { useThemeStore, selectTheme } from '../../stores/themeStore';
import { buildEmailIframeHtml, getEmailBodyContent, attachEmailIframeAutoSize, emailScriptNonce } from '../../utils/emailIframeTemplate';
import { attachImageGestures } from '../../utils/emailImageGestures';
import { getDarkReaderInlineScripts } from '../../utils/darkReaderInject';
import {
  Paperclip,
  Loader,
} from 'lucide-react';
import { getRealAttachments, rawText, replaceCidUrls } from '../../services/attachmentUtils';
import { SenderInsightsPanel } from '../SenderInsightsPanel';
import { ViewBuilderPanel } from './ViewBuilderPanel';
import { EmailSenderInfo } from './EmailSenderInfo';
import { EmailActionBar } from './EmailActionBar';
import { useKeepToggle } from './useKeepToggle';
import { TagChips } from '../TagChips';
import { FieldStrip } from '../FieldStrip';
import { useExportStore } from '../../stores/exportStore';
import { useViewBuilderStore } from '../../stores/viewBuilderStore';
import { AttachmentItem, DownloadAllButton } from './AttachmentBar';
import { DeleteConfirmModal } from '../DeleteConfirmModal';
import { useDeleteConfirmation, READER_CONFIRMING_ACTIONS } from '../../hooks/useDeleteConfirmation';
import { remoteAllowed, scanForFrame, scanHead, refusalHead, LINK_ALERT_STYLE } from '../../services/bodyScan';
import { ExternalContentBar } from './ExternalContentBar';
import { recordTrackerSummary, recordLinkAlert } from '../../services/rowVerdicts';
import { emailScopeKey } from '../../stores/slices/unifiedHelpers';
import { getSenderName, threadRowMembers } from '../../utils/emailParser';
import { LinkSafetyModal } from '../LinkSafetyModal';
import { LinkAlertIcon } from '../LinkAlertIcon';
import { getEmailColors } from '../../utils/mailChrome';
import { replyTarget } from '../../utils/replyTarget';
import { altBodyQuote, replySelection } from '../../utils/replySelection';
import { useAltBodyRenderer, useActiveBodyRenderer } from './bodyRendererRegistry';
import { useSearchStore } from '../../stores/searchStore';
import { useEmailLinks, useFrameLinks } from '../../hooks/useEmailLinks';
import { registerActiveReply, openCompose } from '../../utils/composeOpener';
import { QuickReplyChips } from './QuickReplyChips';
import { AiComposeActions } from '../ai/AiComposeActions';
import { accountIdsOf } from '../../services/aiClient';
import { boundedThreadText } from '../../utils/quickReplies';
import { describeReaderPurge, describeReaderDelete, describeVaultRemoval } from '../../utils/custodyCopy';
import { serverDeleteDispositionOf } from '../../utils/deleteDisposition';
import { MoveToFolderDropdown } from '../MoveToFolderDropdown';
import { applyFlagToKeys, purgeEverywhereReporting } from '../../services/workflows/messageMutations';
import { captureBulkScope } from '../../services/bulkSelection.js';
import { startThreadReadTimer, stopThreadReadTimer, forgetThreadReadTimer } from '../../services/workflows/threadReadTimer';
import { ConnectedStateIcon, isBackedUp } from './MessageStateIcon';
import { formatEmailDate } from '../../utils/dateFormat';
import { isOutgoingMailboxName } from '../../utils/sentFolder';
import { AddressText } from './AddressText';
import { useT } from '../../i18n/index.js';
import { ReadDelayProgress } from '../ReadDelayProgress';
import { formatRecipientLine } from '../../utils/recipientLine';

// ── Thread Email Item Content ────────────────────────────────────────────────

function ThreadEmailItemContent({ email, loadedEmail, isLoading, snippet = null, loadError, signatureDisplay, shouldShowSignature, effectiveTheme, selectionRef, readOnly = false }) {
  const t = useT();
  const pa = usePrivateAttr();
  const iframeRef = useRef(null);
  const plainBodyRef = useRef(null);
  // An alternative body renderer (the Blitz module) replaces the iframe when one
  // is registered and chosen; null keeps the iframe path exactly as before.
  const Alt = useAltBodyRenderer('thread');
  const altRef = useRef(null);
  const searchQuery = useSearchStore(s => (Alt && s.searchActive ? s.searchQuery : ''));
  // The same merged message useBodyPrivacy gets (its parties join the mask), kept stable.
  const altMessage = useMemo(() => (loadedEmail ? { ...email, ...loadedEmail } : email), [email, loadedEmail]);
  selectionRef.current = () => {
    const frame = iframeRef.current;
    if (frame?.contentDocument) return replySelection(frame.contentDocument.body, frame.contentWindow?.getSelection?.());
    // The selection lives in the main document, inside the alternative body's text layer.
    return altBodyQuote(altRef.current, document.getSelection(), plainBodyRef.current);
  };
  const [quotesExpanded, setQuotesExpanded] = useState(false);
  const [sigExpanded, setSigExpanded] = useState(false);
  const appTheme = useThemeStore(selectTheme);
  const palette = useThemeStore(s => s.palette);
  // The Custom palette's colours: an edit rebuilds the body as a palette switch would.
  const customKey = useThemeStore(s => (s.palette === 'custom' ? s.customPalette : null));
  const theme = effectiveTheme ?? appTheme;
  const isDark = theme === 'dark';
  const emailColors = getEmailColors(theme, palette);
  const privacyOn = usePrivacyFrameGate();

  const { newContent, quotedContent } = useMemo(
    () => splitQuotedContent(loadedEmail?.text || loadedEmail?.textBody || ''),
    [loadedEmail?.text, loadedEmail?.textBody]
  );

  // Split signature from the plain text content (after quote splitting)
  const { body: bodyWithoutSig, signature } = useMemo(
    () => splitSignature(newContent),
    [newContent]
  );

  // Determine if signature should be shown inline
  const showSigInline = signatureDisplay === 'always-show'
    || (signatureDisplay === 'smart' && shouldShowSignature);

  const scopeKey = emailScopeKey(email, useMailStore.getState());

  // The body asked of the daemon (services/bodyScan), stable per message so a
  // theme toggle never asks again. Strip beacons before anything renders them:
  // a thread view that skipped this would fire every pixel the reading pane
  // just blocked. Detection runs for everyone; only the swap to the cleaned
  // body is premium, so a free user's row still gets the glyph for a message
  // read right here. Nothing is framed until the answer is in.
  const threadBody = useMemo(
    () => (loadedEmail?.html ? getEmailBodyContent(replaceCidUrls(loadedEmail.html, loadedEmail.attachments)) : ''),
    [loadedEmail?.html, loadedEmail?.attachments],
  );
  // `loadedEmail` is the fetched body alone; the row is what carries the
  // account. A read-only copy (the compose pane) composes nothing from a
  // mailto: link: a second compose from inside this one is not what a click
  // there means.
  const { scan: bodyScan, onLink, onFrameClick, linkSafetyModal } = useEmailLinks(threadBody, {
    key: scopeKey, accountId: email?._accountId || loadedEmail?._accountId, composeDisabled: readOnly,
  });

  const { iframeContent, altBody, altIndicator, scanAlertLevel: threadScanAlert, trackerSummary } = useMemo(() => {
    if (!loadedEmail?.html || !bodyScan) return { iframeContent: '', altBody: '', altIndicator: '', scanAlertLevel: null, trackerSummary: null };
    const renderedBody = bodyScan.html;
    const indicatorStyle = bodyScan.alerts.length > 0 ? LINK_ALERT_STYLE : '';
    // Light baseline; DR inlined when dark so it runs during load —
    // no post-load injection race, no flash on theme toggle. One nonce per
    // render: only our DR + fold scripts carry it, so the mail's own script
    // is blocked by the frame's CSP.
    const nonce = emailScriptNonce();
    const extraHead = `${isDark ? getDarkReaderInlineScripts({ palette, nonce }) : ''}${scanHead(bodyScan)}`;
    const html = buildEmailIframeHtml({
      bodyHtml: renderedBody,
      themeTag: theme,
      extraHead,
      extraBody: `${getQuoteFoldingScript(nonce)}${getSignatureFoldingScript(signatureDisplay, nonce)}`,
      nonce,
      privacy: privacyOn,
    });
    return { iframeContent: html, altBody: renderedBody, altIndicator: indicatorStyle, scanAlertLevel: bodyScan.maxAlertLevel, trackerSummary: bodyScan.summary };
  }, [loadedEmail?.html, bodyScan, signatureDisplay, theme, palette, customKey, privacyOn]);

  // Privacy masking first: it must run on `load` before the search highlight.
  // The loaded body may carry no headers: the row's parties go in too (as ChatBubbleView merges).
  useBodyPrivacy(iframeRef, iframeContent, { message: loadedEmail ? { ...email, ...loadedEmail } : email });
  useFrameDocument(iframeRef, iframeContent, scopeKey);
  // The thread is a second reader of the same body — including for the search
  // highlight, or a hit opened in thread mode is marked nowhere.
  useSearchHighlight(iframeRef, iframeContent);
  useMailFonts(iframeRef);

  // The thread is a second reader of the same body: what it finds has to reach
  // the row, or the glyph means "you opened this in the reading pane".
  // A read-only copy (the compose pane) writes nothing back.
  useEffect(() => { if (!readOnly) recordTrackerSummary(scopeKey, trackerSummary); }, [trackerSummary, scopeKey, readOnly]);

  // Persist link alert outside render
  useEffect(() => {
    if (!readOnly && threadScanAlert && !email._linkAlert) {
      email._linkAlert = threadScanAlert;
      recordLinkAlert(scopeKey, threadScanAlert);
    }
  }, [threadScanAlert, scopeKey, readOnly]);

  useFrameLinks(iframeRef, iframeContent, onFrameClick);

  // Auto-resize iframe
  useEffect(() => {
    if (!iframeRef.current || !loadedEmail?.html) return;

    const iframe = iframeRef.current;
    const detachAutoSize = attachEmailIframeAutoSize(iframe, { minHeight: 100 });

    const onLoad = () => {
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document;
        if (doc) attachImageGestures(doc, () => loadedEmail?.attachments);
        // Dark Reader is inlined into the iframe HTML (see useMemo above);
        // runs during load, so no post-load injection is needed here.
      } catch (e) {}
    };

    iframe.addEventListener('load', onLoad);

    return () => {
      iframe.removeEventListener('load', onLoad);
      detachAutoSize();
    };
    // Theme is NOT a dep: DR is inlined into the iframe HTML (see useMemo),
    // so theme toggles don't need to tear down the load listener.
  // !!Alt: switching the renderer swaps the iframe in or out, and a fresh iframe needs its handlers.
  // So does the one that comes with the scan's answer.
  }, [loadedEmail?.html, readOnly, !!Alt, !!iframeContent]);

  // The search index's snippet stands in while the body downloads
  // (useChatBodyLoader); replies still wait for the real body.
  if (isLoading && snippet) {
    return (
      <div className="py-3 text-sm text-mail-text">
        <p data-testid="thread-body-loading" role="status" className="mb-2 text-xs text-mail-text-muted">
          {t('viewer.showingPreviewWhileDownloading')}
        </p>
        <p className="whitespace-pre-wrap"><Private kind="text">{snippet}</Private></p>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div role="status" aria-label={t('viewer.loadingMessage')} className="flex items-center justify-center py-8">
        <Loader size={20} className="animate-spin text-mail-accent-text" aria-hidden="true" />
      </div>
    );
  }

  // A failed load used to print the row's own subject/snippet in italics, which
  // is pixel-identical to a message whose body really is one line — the reader
  // has no way to tell "this is the mail" from "this never arrived".
  if (!loadedEmail) {
    return loadError ? (
      <div className="py-3 text-sm text-mail-text-muted" data-testid="thread-body-error">
        {t('email.thread.couldnTLoadMessageVault')}
      </div>
    ) : (
      <div className="py-3 text-sm text-mail-text-muted italic">
        <AddressText text={email.text || email.textBody || email.snippet || email.subject || 'No content available'} accountId={email?._accountId} readOnly={readOnly} />
      </div>
    );
  }

  if (isLockedMail(loadedEmail)) return <div className="mt-2"><LockedNotice email={loadedEmail} /></div>;

  return (
    <>
      <ProtectionBadge email={loadedEmail} />
      {loadedEmail.html && <ExternalContentBar scan={bodyScan} className="mt-2" />}
      {loadedEmail.html ? (
        <div
          className="rounded-lg overflow-hidden mt-2 max-w-full"
          style={{ backgroundColor: emailColors.background }}
        >
          {/* Blitz fetches images itself: an unscanned body is drawn with remote content off (remoteAllowed). */}
          {Alt ? (!bodyScan ? null : (
            <Alt
              ref={altRef} surface="thread" messageKey={scopeKey} bodyHtml={altBody} indicatorCss={altIndicator}
              plainText={loadedEmail.text || loadedEmail.textBody || ''} theme={{ dark: isDark, palette }}
              signatureDisplay={signatureDisplay} foldQuotes privacy={privacyOn}
              message={altMessage} searchQuery={searchQuery} accountId={email?._accountId}
              onLink={onLink}
              sizing="content" style={{ minHeight: 100 }} allowRemote={remoteAllowed(bodyScan)}
            />
          )) : !iframeContent ? null : (
            <iframe
              ref={iframeRef}
              srcDoc={iframeContent}
              className="w-full border-0"
              style={{ minHeight: '100px', display: 'block', maxWidth: '100%' }}
              sandbox="allow-same-origin allow-popups allow-scripts"
              title={`Email from ${pa(getSenderName(email), 'name')}`}
            />
          )}
        </div>
      ) : (
        <div
          ref={plainBodyRef}
          className="email-content email-plain-body whitespace-pre-wrap mt-2 text-sm break-words overflow-hidden rounded-lg"
          style={{
            backgroundColor: emailColors.background,
            color: emailColors.text,
          }}
        >
          <AddressText text={bodyWithoutSig || 'No content'} accountId={email?._accountId} readOnly={readOnly} />
          {signature && signatureDisplay !== 'always-hide' && (
            showSigInline
              ? (
                <div className="mt-2 text-mail-text-muted text-xs whitespace-pre-wrap opacity-60">
                  <AddressText text={signature} accountId={email?._accountId} readOnly={readOnly} />
                </div>
              )
              : (
                <>
                  <button
                    onClick={() => setSigExpanded(prev => !prev)}
                    className="block mt-2 text-xs text-mail-text-muted hover:text-mail-accent-text cursor-pointer select-none"
                  >
                    {sigExpanded ? '\u25BE Hide signature' : '\u25B8 Show signature'}
                  </button>
                  {sigExpanded && (
                    <div className="mt-1 text-mail-text-muted text-xs whitespace-pre-wrap opacity-60">
                      <AddressText text={signature} accountId={email?._accountId} readOnly={readOnly} />
                    </div>
                  )}
                </>
              )
          )}
          {quotedContent && (
            <>
              <button
                onClick={() => setQuotesExpanded(prev => !prev)}
                className="block mt-2 text-xs text-mail-text-muted hover:text-mail-accent-text bg-mail-surface border border-mail-border rounded px-2 py-0.5 cursor-pointer select-none"
              >
                {quotesExpanded ? '\u25BE Hide quoted text' : '\u22EF'}
              </button>
              {quotesExpanded && (
                <div className="mt-1 text-mail-text-muted border-l-2 border-mail-border pl-3">
                  <AddressText text={quotedContent} accountId={email?._accountId} readOnly={readOnly} />
                </div>
              )}
            </>
          )}
        </div>
      )}
      <LinkSafetyModal {...linkSafetyModal} />
    </>
  );
}

// ── Thread Email Item (one email in a thread conversation view) ──────────────

const ThreadEmailItem = React.memo(function ThreadEmailItem({ email, thread = null, threadEmails = [], bodiesMapRef, registerListener, archivedEmailIds, signatureDisplay, shouldShowSignature, onComposeReply, onDelete, onDeleteEverywhere, onArchive, onToggleRead, onToggleFlag, onActionStart, saving = false, expanded, onToggleMessage, compact = false, isNewest = false, threadId, readOnly = false, emailThemeDark, viewBuilderOpen = false, onToggleViewBuilderFor }) {
  const t = useT();
  const pa = usePrivateAttr();
  // Keeps the whole thread, anchored on this message (useKeepToggle.js).
  const keep = useKeepToggle({ email, thread });

  const [, forceUpdate] = useState(0);
  const [headerExpanded, setHeaderExpanded] = useState(false);
  const selectionRef = useRef(() => '');
  const [showRaw, setShowRaw] = useState(false);
  const sourceBlocked = usePrivacySourceBlocked();
  // A social capture opens this message's sender-details popover under its
  // header: the item's clip must let it hang out over a short message.
  const detailsCaptured = useCaptureSenderDetails(email);
  const [rawSource, setRawSource] = useState(null);
  const [rawError, setRawError] = useState(null);
  const [loadingRaw, setLoadingRaw] = useState(false);
  const [showInsights, setShowInsights] = useState(false);
  // The view builder shows on the thread's focused message only, while the
  // mode is on (viewBuilderStore); ThreadView decides which message that is.
  const showViewBuilder = !!viewBuilderOpen && !readOnly;
  const [emailThemeOverride, setEmailThemeOverride] = useState(null);
  const [showMoveDropdown, setShowMoveDropdown] = useState(false);
  const moveButtonRef = useRef(null);
  const appTheme = useThemeStore(selectTheme);
  const palette = useThemeStore(s => s.palette);
  const emailViewerTheme = useSettingsStore(s => s.emailViewerTheme);
  // The social export's app shot can ask for a mail theme over the reader's own.
  const captureMailTheme = useThemeStore(s => s.captureMailTheme);
  // Default: user preference ('light'|'dark') or follow app theme.
  // A host that owns the theme (the compose pane's toggle) passes it in.
  const defaultEmailTheme = typeof emailThemeDark === 'boolean'
    ? (emailThemeDark ? 'dark' : 'light')
    : emailViewerTheme === 'system' ? appTheme : emailViewerTheme;
  const effectiveTheme = captureMailTheme ?? emailThemeOverride ?? defaultEmailTheme;
  const emailDarkMode = effectiveTheme === 'dark';
  const key = emailKey(email);
  const onToggle = () => onToggleMessage(key, !expanded);
  const onToggleViewBuilder = () => onToggleViewBuilderFor(key);
  const trackerBlocking = useSettingsStore(isTrackerBlockingActive);
  const altRenderer = useActiveBodyRenderer();
  const scopeKey = emailScopeKey(email, useMailStore.getState());
  // Where this message actually lives. A thread mixes INBOX and Sent, so the
  // active view is not it — reading a UID from the wrong folder returns a
  // different message (raw source, attachments).
  const location = resolveEmailLocation(email, useMailStore.getState());
  const isArchived = isRowArchived(email, useMailStore.getState(), archivedEmailIds);

  // Register for body load notifications
  useEffect(() => {
    return registerListener(key, () => forceUpdate(n => n + 1));
  }, [key, registerListener]);

  // An expanded unread message is read on its own countdown, once per
  // expansion. Folding it stops the countdown and lets the next expansion
  // start another. An unmount (the virtualizer dropping the row, split view
  // picking another message) stops it too, and only a countdown it cut short
  // runs again on the redraw: one that already fired, or that a hand-set read
  // state cancelled, does not.
  // A read-only copy is not reading: it marks nothing, not even by forgetting.
  useEffect(() => {
    if (readOnly) return undefined;
    if (!expanded) {
      forgetThreadReadTimer(scopeKey);
      return undefined;
    }
    void startThreadReadTimer(threadId, email);
    return () => { if (stopThreadReadTimer(scopeKey)) forgetThreadReadTimer(scopeKey); };
  }, [expanded, scopeKey, threadId, readOnly]);

  const bodyEntry = bodiesMapRef.current.get(key);
  // A message handed over with its body (composeOriginalThread) shows it while
  // the loader has nothing better.
  const ownBody = email._bodyLoaded ? email : null;
  const loadedEmail = bodyEntry?.status === 'loaded' ? bodyEntry.email : ownBody;
  const isLoading = !loadedEmail && bodyEntry?.status === 'loading';
  const loadError = !loadedEmail && bodyEntry?.status === 'error';

  // The click, Reply, Reply All and Forward all quote this message; the body
  // is fetched first when the loader has not reached it yet.
  const compose = async (mode) => {
    const selectedHtml = mode === 'forward' ? '' : selectionRef.current();
    const store = useMailStore.getState();
    const target = await replyTarget(email, loadedEmail, store, selectedHtml);
    const threadContext = await Promise.all(threadEmails.map(message => {
      const loaded = bodiesMapRef.current.get(emailKey(message))?.email || null;
      return replyTarget(message, loaded, store);
    }));
    onComposeReply?.(mode, { ...target, _threadContext: threadContext });
  };

  // Both the header's "View Source" and the action bar's open the same panel.
  const toggleRawSource = async () => {
    if (showRaw) { setShowRaw(false); return; }
    if (!rawSource && !rawError && location) {
      setLoadingRaw(true);
      try {
        const { b64, error } = await db.getVerifiedRawSource(location.accountId, location.mailbox, email.uid, email);
        setRawSource(b64);
        setRawError(error);
      } catch (err) {
        console.error('[ThreadEmailItem] Failed to load raw source:', err);
        setRawError('Could not read this message from the vault.');
      } finally {
        setLoadingRaw(false);
      }
    }
    setShowRaw(true);
  };

  const realAttachments = loadedEmail ? getRealAttachments(loadedEmail.attachments, loadedEmail.html) : [];
  const isSentEmail = isOutgoingMailboxName(location?.mailbox) || email.flags?.includes('\\Sent');

  // Quick Replies (Phase 5): only under the newest message, and only what is
  // already loaded — no fetch just to build this. Same cache the reply
  // buttons below already read (bodiesMapRef), so a still-loading message
  // in the bunch simply contributes its header/snippet instead of a body. Asked for when used:
  // the older messages' bodies come in after this one is drawn.
  // `threadEmails` is in the user's chosen DISPLAY order (oldest- or
  // newest-first), so the whole list is handed over — `boundedThreadText`
  // (quickReplies.js) does its own date sort before bounding to the last few.
  const recentContext = isNewest
    ? () => threadEmails.map(message => bodiesMapRef.current.get(emailKey(message))?.email || message)
    : undefined;

  return (
    <div className={`border-b border-mail-border ${detailsCaptured ? '' : 'overflow-hidden'} ${expanded ? '' : 'hover:bg-mail-surface-hover'}`} style={{ contain: 'inline-size' }}>
      {/* Header — always visible. A click on the message opens or shuts it;
          only the sender's address replies to it. This handler is here for
          the snippet line below, which sits outside EmailSenderInfo — the
          header stops its own clicks. A click that ends a drag over the
          snippet is a copy, not a fold. */}
      <div data-testid="thread-email-header" onClick={() => { if (!window.getSelection?.()?.isCollapsed) return; onToggle(); }}>
        {compact && !expanded ? (
          <button type="button" onClick={e => { e.stopPropagation(); onToggle(); }} aria-expanded={false}
            className="w-full text-left px-3 py-2 flex items-center gap-3 hover:bg-mail-surface-hover">
            <ConnectedStateIcon email={email} size={14} />
            <span className="flex-1 min-w-0">
              <span className="flex justify-between gap-2"><span className="truncate text-sm font-semibold"><Private kind="name">{getSenderName(email)}</Private><span className="ml-2 text-xs font-normal text-mail-text-muted">{t('email.header.to', { to: formatRecipientLine(email.to, pa) || t('settings.cleanup.unknown') })}</span></span><span className="text-xs text-mail-text-muted shrink-0">{formatEmailDate(email.date || email.internalDate)}</span></span>
              <span className="block truncate text-xs text-mail-text-muted"><Private kind="text">{loadedEmail?.text?.substring(0, 200) || email.subject}</Private></span>
            </span>
          </button>
        ) : <EmailSenderInfo
          email={email}
          variant="thread"
          expanded={expanded}
          onToggle={onToggle}
          onReply={readOnly ? undefined : () => compose('reply')}
          readOnly={readOnly}
          showRaw={showRaw}
          onToggleRaw={toggleRawSource}
          loadingRaw={loadingRaw}
          showInsights={showInsights}
          onToggleInsights={() => setShowInsights(!showInsights)}
          showViewBuilder={showViewBuilder}
          onToggleViewBuilder={readOnly ? undefined : onToggleViewBuilder}
          archivedEmailIds={archivedEmailIds}
        />}
        {!expanded && !compact && (
          <p className="text-xs text-mail-text-muted truncate mt-0.5 pl-12 pb-1">
            <Private kind="text">{loadedEmail?.text?.substring(0, 200) || email.subject || ''}</Private>
          </p>
        )}
      </div>
      {!readOnly && <div className="reader-meta">
        {expanded && <ReaderLocation email={email} />}
        <TagChips email={email} />
        {expanded && <FieldStrip email={email} />}
      </div>}

      {/* Action bar — below sender info, above content */}
      {expanded && !readOnly && (
        <div className="px-3 pb-1">
          <EmailActionBar
            email={email}
            variant="thread"
            onKeep={keep.available ? keep.toggle : undefined}
            isKept={keep.kept}
            keepsThread
            onReply={() => compose('reply')}
            onReplyAll={() => compose('replyAll')}
            onForward={() => compose('forward')}
            onArchive={onArchive}
            onDelete={onDelete}
            onDeleteEverywhere={onDeleteEverywhere}
            onMove={() => setShowMoveDropdown(value => !value)}
            onToggleRead={onToggleRead}
            onToggleFlag={onToggleFlag}
            onExport={target => useExportStore.getState().openExport({ messages: [target] })}
            // The phone is one full-screen web view: no window of its own.
            onOpenInWindow={import.meta.env.ARIA_PHONE ? undefined : async () => {
              const invoke = window.__TAURI__?.core?.invoke;
              if (!invoke) return;
              if (refuseWindowUnderPrivacy()) return;
              const bodyEntry = bodiesMapRef.current.get(key);
              const loaded = bodyEntry?.email;
              const rawHtml = loaded?.html || '';
              if (!rawHtml) return;
              const bodyHtml = getEmailBodyContent(rawHtml);
              // Same body, second window — strip there too.
              const popupScan = await scanForFrame(bodyHtml, { key: scopeKey, blocking: trackerBlocking });
              const popupBody = popupScan.html;
              // The renderer owns the window under it (no iframe page, no Dark Reader).
              // An unscanned body is not handed to it (it would load every image):
              // it takes the file:// window below, whose CSP refuses remote images.
              if (altRenderer?.openWindow && popupScan.scanned) {
                void Promise.resolve(altRenderer.openWindow({ html: popupBody, dark: emailDarkMode, title: email.subject || 'Email' })).catch(() => {});
                return;
              }
              // file:// popup inherits no CSP; DR needs the meta's nonce to run.
              const popupNonce = emailScriptNonce();
              const popupHtml = buildEmailIframeHtml({
                bodyHtml: popupBody,
                themeTag: effectiveTheme,
                extraHead: `${emailDarkMode ? getDarkReaderInlineScripts({ palette, nonce: popupNonce, inline: true }) : ''}${refusalHead(popupScan)}`,
                nonce: popupNonce,
              });
              invoke('open_email_window', { html: popupHtml, title: email.subject || 'Email' });
            }}
            onViewSource={toggleRawSource}
            onToggleEmailTheme={() => setEmailThemeOverride(emailDarkMode ? 'light' : 'dark')}
            emailThemeDark={emailDarkMode}
            isArchived={isArchived}
            isRead={!!email.flags?.includes('\\Seen')}
            isLocalOnly={email.source === 'local-only'}
            isSentEmail={isSentEmail}
            singleRecipient={(email.to || []).length <= 1 && !(email.cc?.length > 0)}
            disabled={{ archive: saving, move: !location || email.source === 'local-only', toggleRead: !location || email.source === 'local-only', toggleFlag: !location || email.source === 'local-only' }}
            moveButtonRef={moveButtonRef}
            moveDropdownOpen={showMoveDropdown}
            onActionStart={onActionStart}
          />
          {showMoveDropdown && location && <MoveToFolderDropdown uids={[selectionKey(email, useMailStore.getState())]} accountId={location.accountId}
            currentMailbox={location.mailbox} anchorRect={moveButtonRef.current?.getBoundingClientRect()}
            returnFocusRef={moveButtonRef}
            onClose={() => setShowMoveDropdown(false)} />}
        </div>
      )}

      {/* Sender Insights and the view builder (thread email) */}
      <AnimatePresence>
        {showInsights && email?.from?.address && (
          <SenderInsightsPanel key="insights" senderEmail={email.from.address} email={email} />
        )}
        {showViewBuilder && (
          <ViewBuilderPanel
            key="view-builder"
            email={email}
            accountId={location?.accountId}
            mailbox={location?.mailbox}
            onClose={() => useViewBuilderStore.getState().setOpen(false)}
          />
        )}
      </AnimatePresence>

      {/* Expanded content */}
      {expanded && (
        <div className="px-3 pb-3 overflow-hidden" style={{ contain: 'inline-size' }}>
          {/* Body */}
          <div className="pl-9 overflow-hidden" style={{ contain: 'inline-size' }}>
            {showRaw && (rawSource || rawError) ? (
              sourceBlocked ? <SourceBlocked /> : (
                <pre className="text-xs font-mono text-mail-text bg-mail-surface rounded-lg p-4 overflow-x-auto whitespace-pre-wrap break-all" data-testid={rawError ? 'thread-raw-error' : undefined}>
                  {rawError || rawText(rawSource)}
                </pre>
              )
            ) : (
              <ThreadEmailItemContent email={email} loadedEmail={loadedEmail} isLoading={isLoading} snippet={bodyEntry?.snippet || null} loadError={loadError} signatureDisplay={signatureDisplay} shouldShowSignature={shouldShowSignature} effectiveTheme={effectiveTheme} selectionRef={selectionRef} readOnly={readOnly} />
            )}
          </div>

          {/* Quick Replies (Phase 5) — under the newest message only, never
              under an older one in the same thread. */}
          {isNewest && !showRaw && !readOnly && (
            <div className="pl-9">
              <QuickReplyChips email={email} suppressed={isSentEmail} contextMessages={recentContext} />
            </div>
          )}

          {/* Attachments */}
          {realAttachments.length > 0 && (
            <div className="mt-3 pl-9">
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-2 text-xs text-mail-text-muted">
                  <Paperclip size={12} />
                  <span>{t('common.attachmentCountCap', { count: realAttachments.length })}</span>
                </div>
                {realAttachments.length > 1 && (
                  <DownloadAllButton
                    attachments={realAttachments}
                    emailUid={email.uid}
                    accountId={location?.accountId}
                    mailbox={location?.mailbox}
                    subject={email.subject}
                  />
                )}
              </div>
              <div className="attachment-grid">
                {realAttachments.map((attachment, index) => (
                  <AttachmentItem
                    key={index}
                    listIndex={index}
                    attachment={attachment}
                    attachmentIndex={attachment._originalIndex}
                    emailUid={email.uid}
                    accountId={location?.accountId}
                    mailbox={location?.mailbox}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}

    </div>
  );
});

// ── Thread View (shows all emails in a thread) ──────────────────────────────

// `readOnly`: a reader with no actions (the compose pane's original). It folds
// and unfolds, and changes nothing: no action bar, quick replies, reply, tags,
// read timers, selection or reply shortcut. `emailThemeDark` pins the theme,
// `openEmailKey` names the message shown open (else the newest).
export function ThreadView({ thread, onComposeReply: composeReply, readOnly = false, emailThemeDark, openEmailKey }) {
  const t = useT();
  const archivedEmailIds = useMessageListStore(s => s.archivedEmailIds);
  const activeAccountId = useMailStore(s => s.activeAccountId);
  const saveEmailsLocally = useSelectionStore(s => s.saveEmailsLocally);
  const signatureDisplay = useSettingsStore(s => s.signatureDisplay);
  const threadSortOrder = useSettingsStore(s => s.threadSortOrder);
  const layoutSetting = useSettingsStore(s => s.threadReaderLayout) || 'timeline';
  // Split needs a reader's width; a compose pane gets the timeline.
  const [choice, setChoice] = useState(null);
  useEffect(() => { setChoice(null); }, [thread.threadId, thread.emails.length]);
  const choosing = !readOnly && choice != null && choice === thread.threadId;
  const readerLayout = readOnly || choosing ? 'timeline' : layoutSetting;
  const setReaderLayout = useSettingsStore(s => s.setThreadReaderLayout);
  const [expandedMessages, setExpandedMessages] = useState({});
  const [selectedMessage, setSelectedMessage] = useState(null);
  const [saving, setSaving] = useState(false);
  // One confirm for every message's Delete, Delete everywhere and Unarchive;
  // it hands focus back to the bar button that raised it.
  const deleteConfirmation = useDeleteConfirmation({ actions: READER_CONFIRMING_ACTIONS });
  const setPendingDelete = deleteConfirmation.request;
  // AI Compose actions (Phase 6): "Summarize thread" is the one action that
  // reads the whole conversation rather than a single draft or message, so
  // it lives at the thread level, not per-row. Read-only result — it never
  // sends or saves anything.
  const [aiSummary, setAiSummary] = useState(null);
  const scrollContainerRef = useRef(null);
  // The host hands a new function each render; the messages (memo) and the reply shortcut keep one.
  const latestCompose = useRef(composeReply);
  latestCompose.current = composeReply;
  const onComposeReply = useCallback((...args) => latestCompose.current?.(...args), []);
  const toggleMessage = useCallback((key, open) => setExpandedMessages(previous => ({ ...previous, [key]: open })), []);

  // One message, not the thread. The confirm reads as the reading pane's
  // (viewer.*): the message leaves the server; a vault copy stays.
  const requestDelete = useCallback((email) => {
    const state = useMailStore.getState();
    const location = resolveEmailLocation(email, state);
    const localOnly = email.source === 'local-only' || email._origin === 'local-only';
    setPendingDelete({
      desktopRows: [email],
      // Removing the only copy is not undoable — that one always asks.
      confirmOptional: !localOnly,
      executor: () => localOnly
        ? useMailStore.getState().removeLocalEmail(email.uid, location)
        : useMailStore.getState().deleteEmailFromServer(email.uid, { accountId: location?.accountId, mailboxOverride: location?.mailbox }),
      copy: {
        title: t('viewer.deleteEmail'),
        description: describeReaderDelete({
          localOnly,
          localFolder: inLocalFolder(email, state),
          archived: isRowArchived(email, state, archivedEmailIds),
          disposition: serverDeleteDispositionOf([location], state),
        }),
        confirmLabel: localOnly ? t('rowMenu.unarchive') : t('common.delete'),
      },
    });
  }, [archivedEmailIds, t]);

  const requestUnarchive = useCallback((email) => {
    const location = resolveEmailLocation(email, useMailStore.getState());
    setPendingDelete({
      desktopRows: [email],
      executor: () => useMailStore.getState().removeLocalEmail(email.uid, location),
      copy: describeVaultRemoval(email.source === 'local-only' || email._origin === 'local-only'),
    });
  }, [t]);

  const handleQuickArchive = useCallback(async (email) => {
    if (isRowArchived(email, useMailStore.getState(), archivedEmailIds)) {
      requestUnarchive(email);
      return;
    }
    if (saving) return;
    setSaving(true);
    try { await saveEmailsLocally([email]); }
    finally { setSaving(false); }
  }, [archivedEmailIds, requestUnarchive, saveEmailsLocally, saving]);

  const handleQuickRead = useCallback((email, desired) => {
    const key = selectionKey(email, useMailStore.getState());
    const read = typeof desired === 'boolean' ? desired : !email.flags?.includes('\\Seen');
    return applyFlagToKeys([key], '\\Seen', read);
  }, []);

  const handleQuickFlag = useCallback((email, desired) => {
    const key = selectionKey(email, useMailStore.getState());
    const flagged = typeof desired === 'boolean' ? desired : !email.flags?.includes('\\Flagged');
    return applyFlagToKeys([key], '\\Flagged', flagged);
  }, []);

  const requestDeleteEverywhere = useCallback((email) => {
    const state = useMailStore.getState();
    const location = resolveEmailLocation(email, state);
    if (!location) return;
    const localOnly = email.source === 'local-only' || email._origin === 'local-only';
    // Server view writes isArchived false on every row; the vault's keys still hold it.
    const archived = isRowArchived(email, state) || localOnly;
    const backup = isBackedUp({ ...email, _accountId: location.accountId, _mailbox: location.mailbox }, state) === true;
    const copy = describeReaderPurge({ server: !localOnly, vault: archived, backup }, 1);
    if (!copy) return;
    const key = selectionKey(email, state);
    const purgeScope = captureBulkScope([key], state, [email]);
    setPendingDelete({
      desktopRows: [email],
      everywhere: true,
      executor: () => purgeEverywhereReporting([key], { scope: purgeScope }),
      copy: { title: copy.title, description: copy.description, confirmLabel: copy.label },
    });
  }, []);

  const beginQuickAction = deleteConfirmation.onActionStart;

  // Sort emails by user preference (oldest-first or newest-first)
  const sortedEmails = useMemo(() =>
    [...thread.emails].sort((a, b) =>
      threadSortOrder === 'newest-first'
        ? new Date(b.date) - new Date(a.date)
        : new Date(a.date) - new Date(b.date)
    ),
    [thread.emails, threadSortOrder]
  );

  // Determine newest email by date (sort-order independent)
  const newestEmail = useMemo(() => thread.emails.reduce((newest, email) =>
    !newest || new Date(email.date) > new Date(newest.date) ? email : newest, null), [thread.emails]);
  const newestKey = newestEmail ? emailKey(newestEmail) : null;

  // The message shown open is the newest one the thread was opened on. Mail
  // that arrives while it is up joins folded, because an open unread message
  // marks itself read and nobody opened this one. An arrival that is already
  // read (the reply you just sent) still takes over, as does the newest once
  // the opened one has left the thread.
  // `anchor` is the message the caller asked to land on ("Go to mailbox"): it
  // wins on a thread's first paint and whenever it changes, so reusing this
  // mounted view for another thread, or another message of the same one,
  // lands on it too. A value that is no member of the thread opens the newest.
  const anchorKey = openEmailKey ?? null;
  const memberKey = key => (key && thread.emails.some(email => emailKey(email) === key) ? key : null);
  const [openedOn, setOpenedOn] = useState(() => ({
    threadId: thread.threadId,
    newestKey,
    anchor: anchorKey,
    key: memberKey(anchorKey) || newestKey,
  }));
  if (openedOn.threadId !== thread.threadId || openedOn.newestKey !== newestKey || openedOn.anchor !== anchorKey) {
    const threadChanged = openedOn.threadId !== thread.threadId;
    const anchored = memberKey(anchorKey);
    const arrivedRead = openedOn.newestKey !== newestKey
      && thread.emails.find(email => emailKey(email) === newestKey)?.flags?.includes('\\Seen');
    let key = openedOn.key;
    if (anchored && (threadChanged || openedOn.anchor !== anchorKey)) key = anchored;
    else if (threadChanged || arrivedRead) key = newestKey;
    setOpenedOn({ threadId: thread.threadId, newestKey, anchor: anchorKey, key });
  }
  const openKey = thread.emails.some(email => emailKey(email) === openedOn.key) ? openedOn.key : newestKey;

  const { bodiesMapRef, registerListener } = useChatBodyLoader(sortedEmails);

  // Smart mode: track seen signatures per sender to show only first occurrence
  const sigVisMap = useMemo(() => {
    if (signatureDisplay !== 'smart') return {};
    const seenBySender = {};
    const result = {};
    for (const email of sortedEmails) {
      const sender = email.from?.address || '';
      const body = bodiesMapRef.current?.get(emailKey(email));
      const text = body?.email?.text || body?.email?.textBody || '';
      const { signature } = splitSignature(text);
      const sigHash = hashSignature(signature);

      if (!seenBySender[sender]) seenBySender[sender] = new Set();

      if (!signature || !sigHash) {
        result[email.uid] = true;
      } else if (!seenBySender[sender].has(sigHash)) {
        seenBySender[sender].add(sigHash);
        result[email.uid] = true; // first occurrence — show
      } else {
        result[email.uid] = false; // duplicate — collapse
      }
    }
    return result;
  }, [sortedEmails, signatureDisplay]);

  const selectedEmail = sortedEmails.find(email => emailKey(email) === selectedMessage)
    || sortedEmails.find(email => emailKey(email) === openKey);
  // The view builder is one mode for the whole reader (viewBuilderStore), shown
  // on the focused message: the one picked, else the one the thread opened on.
  // A toggle on another message moves the focus there rather than closing.
  const viewBuilderOn = useViewBuilderStore(s => s.open);
  const focusedKey = selectedEmail ? emailKey(selectedEmail) : null;
  const toggleViewBuilderFor = useCallback((key) => {
    const builder = useViewBuilderStore.getState();
    if (builder.open && key === focusedKey) { builder.setOpen(false); return; }
    setSelectedMessage(key);
    builder.setOpen(true);
  }, [focusedKey]);
  useEffect(() => {
    if (readOnly || !selectedEmail) return undefined;
    // Synchronous answer: openActiveReply reads `false` as "not mine", and a
    // Promise is never false, so an async handler claimed every mode (App's
    // forward shortcut included) and then did nothing for the ones it skips.
    const reply = (mode) => {
      if (mode !== 'reply' && mode !== 'replyAll') return false;
      void (async () => {
        const store = useMailStore.getState();
        const target = await replyTarget(selectedEmail, bodiesMapRef.current.get(emailKey(selectedEmail))?.email || null, store);
        const context = await Promise.all(sortedEmails.map(message =>
          replyTarget(message, bodiesMapRef.current.get(emailKey(message))?.email || null, store)));
        onComposeReply?.(mode, { ...target, _threadContext: context });
      })();
      return true;
    };
    registerActiveReply(reply);
    return () => registerActiveReply(null);
  }, [selectedEmail, sortedEmails, bodiesMapRef, onComposeReply, readOnly]);
  const THREAD_ROW_HEIGHT = readerLayout === 'timeline' ? 72 : 56;
  // On a phone the header scrolls up with the messages (preview/phone.css): the whole reader
  // scrolls, not the list in it. Virtualized against the list, every message of the thread was
  // drawn at once, and a long one held up the page, an open foldable's mail list beside it too.
  const flows = useNarrow() && document.documentElement.dataset.shell === 'mobile';
  const readerRef = useRef(null);
  const [listTop, setListTop] = useState(0); // where the list starts in the reader's own scroll
  const touched = useRef(null);
  const placed = useRef({ top: 0, height: 0 }); // where the page last put itself, not the user
  const virtualizer = useMeasuredVirtualizer({
    scrollToFn: (offset, { adjustments = 0, behavior }, { scrollElement }) => {
      scrollElement?.scrollTo?.({ top: offset + adjustments, behavior });
      if (scrollElement) placed.current = { top: scrollElement.scrollTop, height: scrollElement.scrollHeight };
    },
    count: sortedEmails.length,
    getItemKey: index => emailKey(sortedEmails[index]),
    getScrollElement: () => (flows ? readerRef : scrollContainerRef).current,
    scrollMargin: flows ? listTop : 0,
    estimateSize: () => THREAD_ROW_HEIGHT,
    overscan: 8,
    measureElement: (el) => el?.getBoundingClientRect().height ?? THREAD_ROW_HEIGHT,
  });

  // Resolve by full message identity: different folders may reuse the same UID.
  const threadId = thread.threadId;
  // The picker replaces the timeline with much shorter rows under the same
  // message keys, so it needs its own measurements on entry and exit.
  const measurementLayout = choosing ? 'selection' : readerLayout;
  const virtualizerContextRef = useRef({ threadId: null, measurementLayout: null });
  useEffect(() => {
    setExpandedMessages({});
    setSelectedMessage(null);
    setAiSummary(null);
  }, [threadId]);
  useLayoutEffect(() => {
    const previous = virtualizerContextRef.current;
    const needsFullReset = previous.threadId !== threadId || previous.measurementLayout !== measurementLayout;
    previous.threadId = threadId;
    previous.measurementLayout = measurementLayout;

    // A layout switch changes the height of collapsed rows, and a different
    // thread may reuse keys for unrelated messages. Those transitions need a
    // complete reset. A reply refresh only adds/replaces one keyed item: the
    // virtualizer's cache already has the measured heights for every row that
    // stayed in the thread. Calling measure() there clears those heights, so
    // offscreen rows fall back to the 72px estimate and overlap at narrow
    // widths before their measurements are reported again.
    if (needsFullReset) {
      virtualizer.measure();
      virtualizer.getTotalSize();
      scrollContainerRef.current?.querySelectorAll('[data-index]').forEach(node => {
        virtualizer.measureElement(node);
      });
    }
    if (needsFullReset && !flows) touched.current = null;
  }, [threadId, threadSortOrder, measurementLayout, openKey, virtualizer, flows]);
  // The page goes to the open message. Again after each render, as rows are measured, bodies and
  // older messages come in, until the user touches it or scrolls it: a finger or a wheel on the
  // mail's own frame reaches this page as nothing but the scroll.
  const place = `${threadId} ${openKey} ${threadSortOrder}`;
  // Only what grows above the screen moves the page. The message being read starts above it too: an
  // image arriving further down in it, or its quote unfolding, threw the reader off their line.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, { scrollOffset }) =>
    item.end <= scrollOffset && touched.current === place;
  const opened = useRef({ place: null, index: -1, start: 0 });
  useLayoutEffect(() => {
    const scroller = (flows ? readerRef : scrollContainerRef).current;
    if (!scroller) return;
    if (flows) {
      const top = scrollContainerRef.current.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      if (Math.abs(top - listTop) >= 1) { setListTop(top); return; }
    }
    const index = sortedEmails.findIndex(email => emailKey(email) === openKey);
    const was = opened.current;
    const start = virtualizer.measurementsCache?.[index]?.start ?? 0;
    opened.current = { place, index, start };
    if (index < 0) return;
    if (touched.current === place) {
      // Older messages that came in above leave the reader on the line they are at.
      if (was.place === place && was.index >= 0 && was.index !== index && scroller.scrollTop >= was.start) {
        scroller.scrollTop += start - was.start;
      }
      return;
    }
    if (flows && (choosing || readerLayout === 'split')) return;
    // The first message opens with the header above it.
    const to = index > 0 ? virtualizer.getOffsetForIndex(index, 'start')?.[0] : 0;
    if (to === undefined) return;
    if (Math.abs(scroller.scrollTop - to) >= 1) scroller.scrollTop = to;
    placed.current = { top: scroller.scrollTop, height: scroller.scrollHeight };
  });
  const touch = () => { touched.current = place; };
  const scrolled = ({ target: reader }) => {
    if (reader !== (flows ? readerRef : scrollContainerRef).current) return;
    const { top, height } = placed.current;
    placed.current.height = reader.scrollHeight;
    // A page that changed its height moved itself; the browser's own correction is off below.
    if (height === reader.scrollHeight && Math.abs(reader.scrollTop - top) > 1) touch();
  };

  // Archive All acts on the part of the thread that lives in the folder on
  // screen — the same rule as the row's archive button (see threadRowMembers).
  // The Sent copies an INBOX list merges in are context, not members.
  const members = useMemo(() => threadRowMembers(thread.emails), [thread.emails]);
  const archiveRows = members.filter(e => !isRowArchived(e, useMailStore.getState(), archivedEmailIds));
  const allArchived = archiveRows.length === 0;

  const handleArchiveThread = async () => {
    setSaving(true);
    try {
      // Rows, not uids: each one names its own account and folder, which is
      // what a thread opened from All Inboxes needs to archive at all.
      if (archiveRows.length) await saveEmailsLocally(archiveRows);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div ref={readerRef} onPointerDownCapture={touch} onTouchStartCapture={touch} onWheelCapture={touch} onScroll={scrolled}
      style={flows ? { overflowAnchor: 'none' } : undefined}
      className="thread-reader flex-1 flex flex-col bg-mail-bg overflow-hidden min-h-0 min-w-0 h-full">
      {!readOnly && <ReadDelayProgress />}
      <ThreadHeader
        key={thread.threadId}
        thread={thread}
        rows={sortedEmails}
        readOnly={readOnly}
        choosing={choosing}
        choose={next => setChoice(next ? thread.threadId : null)}
        layout={readerLayout}
        setLayout={setReaderLayout}
        saving={saving}
        archiveRows={archiveRows}
        folderRows={members}
        save={allArchived ? null : handleArchiveThread}
        exportThread={() => useExportStore.getState().openExport({ messages: sortedEmails })}
      >
        {!readOnly && (
          <AiComposeActions
            actions={['summarize']}
            accountIds={accountIdsOf(sortedEmails, activeAccountId)}
            getThreadText={() => boundedThreadText(sortedEmails.map(message => bodiesMapRef.current.get(emailKey(message))?.email || message))}
            onResult={(_actionId, text) => setAiSummary(text)}
          />
        )}
      </ThreadHeader>
      {aiSummary && (
        <div data-testid="ai-summary-panel" className="mx-3 mt-2 rounded-lg border border-mail-border bg-mail-surface p-3 text-sm text-mail-text space-y-2">
          <p className="whitespace-pre-wrap">{aiSummary}</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setAiSummary(null)}
              className="px-2 py-1 text-xs rounded-md text-mail-text-muted hover:text-mail-text">
              {t('common.close')}
            </button>
            <button
              type="button"
              onClick={() => {
                openCompose({ mode: 'reply', replyTo: { ...selectedEmail, _threadContext: sortedEmails }, templateBody: aiSummary });
                setAiSummary(null);
              }}
              className="px-2 py-1 text-xs rounded-md border border-mail-border text-mail-text hover:bg-mail-surface-hover"
            >
              {t('ai.actions.useInReply')}
            </button>
          </div>
        </div>
      )}
      <div className={`thread-reader-content flex-1 min-h-0 min-w-0 ${readerLayout === 'split' ? 'thread-reader-split' : 'flex flex-col'}`}>
      {/* Thread emails — virtualized */}
      <div ref={scrollContainerRef} onScroll={scrolled} className="flex-1 overflow-y-auto overflow-x-hidden min-h-0 w-full" style={{ contain: 'inline-size' }}>
        <div style={{ height: virtualizer.getTotalSize() + 'px', position: 'relative', width: '100%' }}>
          {virtualizer.getVirtualItems().map((vr) => {
            const email = sortedEmails[vr.index];
            if (!email) return null;
            const isNewest = emailKey(email) === newestKey;
            return (
              <div
                key={vr.key}
                data-index={vr.index}
                data-email-key={emailKey(email)}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  width: '100%',
                  transform: `translateY(${vr.start - (flows ? listTop : 0)}px)`,
                }}
              >
                {choosing ? <ThreadPick email={email} /> : readerLayout === 'split' ? (
                  <button type="button" aria-pressed={emailKey(selectedEmail) === emailKey(email)}
                    onClick={() => { setSelectedMessage(emailKey(email)); setExpandedMessages(previous => ({ ...previous, [emailKey(email)]: true })); }}
                    className={`w-full h-14 text-left px-3 flex items-center gap-2 border-b border-mail-border ${emailKey(selectedEmail) === emailKey(email) ? 'bg-mail-accent-tint' : 'hover:bg-mail-surface-hover'}`}>
                    <ConnectedStateIcon email={email} size={14} />
                    <span className="flex-1 min-w-0"><span className="block truncate text-sm font-semibold"><Private kind="name">{getSenderName(email)}</Private></span><span className="block truncate text-xs text-mail-text-muted"><Private kind="text">{email.subject}</Private></span></span>
                    <span className="text-xs text-mail-text-muted shrink-0">{formatEmailDate(email.date || email.internalDate)}</span>
                  </button>
                ) : <ThreadEmailItem
                  thread={thread}
                  expanded={expandedMessages[emailKey(email)] ?? emailKey(email) === openKey}
                  onToggleMessage={toggleMessage}
                  threadId={threadId}
                  compact={readerLayout === 'compact'}
                  isNewest={isNewest}
                  email={email}
                  threadEmails={sortedEmails}
                  bodiesMapRef={bodiesMapRef}
                  registerListener={registerListener}
                  archivedEmailIds={archivedEmailIds}
                  signatureDisplay={signatureDisplay}
                  shouldShowSignature={sigVisMap[email.uid] !== false}
                  onComposeReply={onComposeReply}
                  onDelete={requestDelete}
                  onArchive={handleQuickArchive}
                  onDeleteEverywhere={requestDeleteEverywhere}
                  onToggleRead={handleQuickRead}
                  onToggleFlag={handleQuickFlag}
                  onActionStart={beginQuickAction}
                  saving={saving}
                  readOnly={readOnly}
                  emailThemeDark={emailThemeDark}
                  viewBuilderOpen={viewBuilderOn && emailKey(email) === focusedKey}
                  onToggleViewBuilderFor={toggleViewBuilderFor}
                />}
              </div>
            );
          })}
        </div>
      </div>

      {readerLayout === 'split' && selectedEmail && (
        <div className="min-w-0 min-h-0 overflow-auto border-mail-border thread-reader-detail">
          <ThreadEmailItem key={emailKey(selectedEmail)} email={selectedEmail} thread={thread} threadEmails={sortedEmails} expanded={expandedMessages[emailKey(selectedEmail)] ?? true}
            isNewest={emailKey(selectedEmail) === newestKey} threadId={threadId}
            onToggleMessage={toggleMessage}
            bodiesMapRef={bodiesMapRef} registerListener={registerListener} archivedEmailIds={archivedEmailIds}
            signatureDisplay={signatureDisplay} shouldShowSignature={sigVisMap[selectedEmail.uid] !== false}
            onComposeReply={onComposeReply} onDelete={requestDelete} onArchive={handleQuickArchive}
            onDeleteEverywhere={requestDeleteEverywhere}
            onToggleRead={handleQuickRead} onToggleFlag={handleQuickFlag} onActionStart={beginQuickAction} saving={saving}
            viewBuilderOpen={viewBuilderOn && !readOnly}
            onToggleViewBuilderFor={toggleViewBuilderFor} />
        </div>
      )}
      </div>
      {!readOnly && <DeleteConfirmModal {...deleteConfirmation.modalProps} />}
    </div>
  );
}
