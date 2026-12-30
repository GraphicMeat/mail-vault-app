import { useDeleteShortcut } from '../ui/mail/VisibleMail.js';
import { captureBulkScope } from '../services/bulkSelection.js';
import { captureSelectionSnapshot } from '../services/headerIdentity.js';
import React, { memo, useState, useEffect, useRef, useMemo } from 'react';
import { useMailStore } from '../stores/mailStore';
import { useSelectionStore } from '../stores/selectionStore';
import { useMessageListStore } from '../stores/messageListStore';
import { useAccountStore } from '../stores/accountStore';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Paperclip,
  Download,
  HardDrive,
  CloudOff,
  Cloud,
  FileText,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';
import { getRealAttachments, rawText, replaceCidUrls } from '../services/attachmentUtils';
import * as db from '../services/db';
import { describeMessageState, isBackedUp, useBackedUp } from './email/MessageStateIcon';
import { custodyRowFor } from '../stores/slices/custody';
import { CustodyPutBack } from './email/CustodyPutBack';
import { useCustodyLanding } from '../hooks/useCustodyLanding';
import { useSearchHighlight } from '../hooks/useSearchHighlight';
import { useBodyPrivacy, usePrivacyFrameGate } from '../hooks/useBodyPrivacy';
import { useFrameEffect } from '../hooks/useFrameEffect';
import { refuseWindowUnderPrivacy } from '../utils/privacy/windowBlocked';
import { registerReaderWindow } from '../services/workflows/readerWindow';
import { usePrivacySourceBlocked } from '../hooks/usePrivacy';
import { Private } from './privacy/Private';
import { SourceBlocked } from './privacy/SourceBlocked';
import { useMailFonts } from '../hooks/useMailFonts';
import { useFrameDocument } from '../hooks/useFrameDocument';
import { MoveToFolderDropdown } from './MoveToFolderDropdown';
import { SenderInsightsPanel } from './SenderInsightsPanel';
import { ViewBuilderPanel } from './email/ViewBuilderPanel';
import { ThreadView } from './email/ThreadView';
import { EmailSenderInfo } from './email/EmailSenderInfo';
import { EmailActionBar } from './email/EmailActionBar';
import { useKeepToggle } from './email/useKeepToggle';
import { useExportStore } from '../stores/exportStore';
import { useViewBuilderStore } from '../stores/viewBuilderStore';
import { AttachmentItem, DownloadAllButton } from './email/AttachmentBar';
import { ReaderHeaderTools } from './email/ReaderHeaderTools';
import { useEmailLinks, useFrameLinks } from '../hooks/useEmailLinks';
import { LinkSafetyModal } from './LinkSafetyModal';
import { LinkAlertIcon } from './LinkAlertIcon';
import { SenderAlertIcon } from './SenderAlertIcon';
import { ReplyToAlertIcon } from './ReplyToAlertIcon';
import { TrackerAlertIcon } from './TrackerAlertIcon';
import { remoteAllowed, scanForFrame, scanHead, refusalHead, getCachedTrackers, getCachedAlerts, LINK_ALERT_STYLE } from '../services/bodyScan';
import { ExternalContentBar } from './email/ExternalContentBar';
import { recordTrackerSummary, recordLinkAlert } from '../services/rowVerdicts';
import { emailScopeKey, selectionKey, resolveEmailLocation, inLocalFolder, vaultHas } from '../stores/slices/unifiedHelpers';
import { openMessage } from '../stores/messageRows';
import { isRowArchived, withArchivedState } from '../utils/quickActionFacts';
import { viewportShift } from '../hooks/useViewportShift';
import { useSettingsStore } from '../stores/settingsStore';
import { useSearchStore } from '../stores/searchStore';
import { useAltBodyRenderer, useActiveBodyRenderer } from './email/bodyRendererRegistry';
import { useThemeStore, selectTheme } from '../stores/themeStore';
import { buildEmailIframeHtml, getEmailBodyContent, getContextMenuColors, attachEmailIframeAutoSize, emailScriptNonce } from '../utils/emailIframeTemplate';
import { getDarkReaderInlineScripts } from '../utils/darkReaderInject';
import { inlineImageAt, canOpenImage, openImageFromMail, saveImageFromMail } from '../utils/emailImages';
import { attachImageGestures } from '../utils/emailImageGestures';
import { getQuoteFoldingScript, getSignatureFoldingScript } from '../utils/iframeQuoteFolding';
import { ProtectionBadge, LockedNotice, isLockedMail } from './email/PgpStatus';
import { getEmailColors } from '../utils/mailChrome';
import { altBodyQuote, replySelection } from '../utils/replySelection';
import { registerActiveReply } from '../utils/composeOpener';
import { AddressText } from './email/AddressText';
import { ReadDelayProgress } from './ReadDelayProgress';
import { TagChips } from './TagChips';
import { FieldStrip } from './FieldStrip';
import { DeleteConfirmModal } from './DeleteConfirmModal';
import { useDeleteConfirmation, READER_CONFIRMING_ACTIONS } from '../hooks/useDeleteConfirmation';
import { describeReaderPurge, describeReaderDelete, describeVaultRemoval } from '../utils/custodyCopy';
import { deletesEverywhere } from '../utils/messageActions';
import { serverDeleteDispositionOf } from '../utils/deleteDisposition';
import { applyFlagToKeys } from '../services/workflows/messageMutations';
import { QuickReplyChips } from './email/QuickReplyChips';
import { AiComposeActions } from './ai/AiComposeActions';
import { accountIdsOf } from '../services/aiClient';
import { replyTarget } from '../utils/replyTarget';
import { htmlToText, textToHtml } from './RichTextEditor';
import { openCompose } from '../utils/composeOpener';
import { isOutgoingMailboxName } from '../utils/sentFolder';

// Re-export AttachmentItem for any external consumers
export { AttachmentItem } from './email/AttachmentBar';
import { t, tErr, useT  } from '../i18n/index.js';

// ── Single Email Viewer ─────────────────────────────────────────────────────

/// `showOpenInWindow`: a reader with no action bar of its own (Notes to Self)
/// puts "Open in new window" beside the close control.
/** A very long subject would fill a phone's screen: three lines there, the rest on a tap. */
function Subject({ text }) {
  const [open, setOpen] = useState(false);
  if (!import.meta.env.ARIA_PHONE) return <span className="min-w-0 break-words"><Private kind="text">{text}</Private></span>;
  return <button type="button" data-testid="reader-subject" aria-expanded={open} onClick={() => setOpen(!open)}
    className={`min-w-0 break-words text-left ${open ? '' : 'line-clamp-3'}`}><Private kind="text">{text}</Private></button>;
}

function EmailViewerComponent({ onComposeReply, onClose, showOpenInWindow = false }) {
  const t = useT();
  const navigationShortcuts = useSettingsStore(s => s.keyboardShortcuts);
  const shortcutsEnabled = useSettingsStore(s => s.keyboardShortcutsEnabled);
  const selectedEmail = useSelectionStore(s => s.selectedEmail);
  const keep = useKeepToggle({ email: selectedEmail });
  const selectedEmailSource = useSelectionStore(s => s.selectedEmailSource);
  const selectedThread = useSelectionStore(s => s.selectedThread);
  const threadFocusKey = useSelectionStore(s => s.threadFocusKey);
  // Only while a message is open: a folder switched mid-load leaves no spinner.
  const loadingEmail = useSelectionStore(s => s.loadingEmail && s.selectedEmailId != null);
  const savedEmailIds = useMessageListStore(s => s.savedEmailIds);
  const archivedEmailIds = useMessageListStore(s => s.archivedEmailIds);
  const saveEmailsLocally = useSelectionStore(s => s.saveEmailsLocally);
  const removeLocalEmail = useSelectionStore(s => s.removeLocalEmail);
  const exportEmail = useSelectionStore(s => s.exportEmail);
  const selectEmail = useSelectionStore(s => s.selectEmail);
  const deleteEmailFromServer = useSelectionStore(s => s.deleteEmailFromServer);
  const activeAccountId = useAccountStore(s => s.activeAccountId);
  const activeMailbox = useAccountStore(s => s.activeMailbox);
  // Only the archived wording depends on this now ("server copy not verified
  // yet" vs "also still on the server"). Gold is decided by custodySource,
  // which never asks a uid set — see stores/slices/custody.js.
  const serverKnown = useMailStore(s => s.serverUids.complete);

  const emailViewerTheme = useSettingsStore(s => s.emailViewerTheme);
  const signatureDisplay = useSettingsStore(s => s.signatureDisplay);
  const privacyOn = usePrivacyFrameGate();
  // An alternative body renderer (the Blitz module) replaces the iframe when one
  // is registered and chosen; null keeps the iframe path exactly as before.
  const AltBody = useAltBodyRenderer('reader');
  const altRenderer = useActiveBodyRenderer();
  const searchQueryForHighlight = useSearchStore(s => (s.searchActive ? s.searchQuery : ''));
  const appTheme = useThemeStore(selectTheme);
  const palette = useThemeStore(s => s.palette);
  // The Custom palette's colours: an edit rebuilds the body as a palette switch would.
  const customKey = useThemeStore(s => (s.palette === 'custom' ? s.customPalette : null));
  // The social export's app shot can ask for a mail theme over the reader's own.
  const captureMailTheme = useThemeStore(s => s.captureMailTheme);
  // Default email theme: user preference ('light'|'dark') or follow app theme.
  const theme = emailViewerTheme === 'system' ? appTheme : emailViewerTheme;
  const [headerExpanded, setHeaderExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [togglingRead, setTogglingRead] = useState(false);
  // The selection key of the message whose delete is on the wire. Only that
  // message's Delete waits: a refused delete retries for up to half a minute,
  // and the next message opened meanwhile is the user's to delete now.
  const [deleting, setDeleting] = useState(null);
  // Delete, Delete everywhere and Unarchive share one confirm, which hands
  // focus back to the bar button that raised it.
  const deleteConfirmation = useDeleteConfirmation({ actions: READER_CONFIRMING_ACTIONS });
  const setPendingDelete = deleteConfirmation.request;
  const [showRaw, setShowRaw] = useState(false);
  const sourceBlocked = usePrivacySourceBlocked();
  const [rawSource, setRawSource] = useState(null);
  const [rawError, setRawError] = useState(null);
  const [loadingRaw, setLoadingRaw] = useState(false);
  const rawRequest = useRef(0);
  const [showMoveDropdown, setShowMoveDropdown] = useState(false);
  const [showInsights, setShowInsights] = useState(false);
  // The view builder is a mode the person turned on, held outside the reader
  // (viewBuilderStore): it stays open from one email to the next (the panel
  // reloads its words per email), through this reader unmounting, and into a
  // thread. Closed only by its own close button or the toggle.
  const showViewBuilder = useViewBuilderStore(s => s.open);
  const toggleViewBuilder = useViewBuilderStore(s => s.toggle);
  const closeViewBuilder = () => useViewBuilderStore.getState().setOpen(false);
  // AI Compose actions (Phase 6): the viewer only ever hosts "Summarize
  // thread" — draft reply/shorten/tone/action items act on a draft, which
  // only Compose has. Read-only result: it never sends or saves anything.
  const [aiSummary, setAiSummary] = useState(null);
  // Per-email theme override. null = follow app theme; 'light'|'dark' = forced.
  const [emailThemeOverride, setEmailThemeOverride] = useState(null);
  const moveButtonRef = useRef(null);
  const iframeRef = useRef(null);
  const plainBodyRef = useRef(null);
  const altBodyRef = useRef(null);
  const selectedReplyHtml = () => {
    const frame = iframeRef.current;
    if (frame?.contentDocument) return replySelection(frame.contentDocument.body, frame.contentWindow?.getSelection?.());
    return altBodyQuote(altBodyRef.current, document.getSelection(), plainBodyRef.current);
  };
  // While the index snippet stands in for the body (`_bodyLoading`), a reply
  // or forward resolves the real body first (replyTarget), the way the row
  // menu's reply does: the snippet is never quoted or forwarded.
  // That can take as long as the download, so the reply and forward buttons
  // show the action bar's busy (disabled) state meanwhile, and a second click
  // or keypress starts nothing.
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const composeFrom = async (mode, email) => {
    if (email._bodyLoading) {
      if (composingRef.current) return;
      composingRef.current = true;
      setComposing(true);
      try {
        onComposeReply?.(mode, await replyTarget(email, null, useMailStore.getState()));
      } finally {
        composingRef.current = false;
        setComposing(false);
      }
      return;
    }
    onComposeReply?.(mode, mode === 'forward' ? email : { ...email, _selectedQuoteHtml: selectedReplyHtml() });
  };
  // Keyboard reply, reply all and forward (App's shortcuts) take the same path.
  useEffect(() => {
    if (selectedThread || !selectedEmail) return undefined;
    const reply = (mode) => {
      if (mode !== 'reply' && mode !== 'replyAll' && mode !== 'forward') return false;
      void composeFrom(mode, selectedEmail);
      return true;
    };
    registerActiveReply(reply);
    return () => registerActiveReply(null);
  }, [selectedThread, selectedEmail, onComposeReply]);

  const effectiveEmailTheme = captureMailTheme ?? emailThemeOverride ?? theme;
  const emailDarkMode = effectiveEmailTheme === 'dark';
  const emailColors = getEmailColors(effectiveEmailTheme, palette);

  const isCached = selectedEmail && vaultHas(savedEmailIds, selectedEmail, useMailStore.getState());
  const isArchived = !!selectedEmail && isRowArchived(selectedEmail, useMailStore.getState(), archivedEmailIds);
  const isLocalOnly = selectedEmailSource === 'local-only';
  const isRead = selectedEmail?.flags?.includes('\\Seen');
  // One custody statement per message — and it is the ROW's, not a second
  // opinion computed here.
  //
  // Two previous attempts each picked a different field on a different object
  // and each shipped the same contradiction: a green "Saved in your vault —
  // also still on the server" band over a gold "your only copy" row.
  // `selectedEmailSource` failed because selectEmail.js also writes
  // 'header-only' into it (a loading state in a provenance field);
  // `selectedEmail.source` failed because this component never holds the row —
  // its copy comes from the in-memory cache, the vault `.eml` or a server
  // fetch, and every vault read stamps `source: 'local'` on the way out, so
  // 'local-only' was unreachable here by construction.
  //
  // The third field would have failed too. Read the row the list derived.
  const insightsCustody = selectedEmail?._insightsReadOnly ? {
    isArchived: !!selectedEmail.isArchived,
    _origin: selectedEmail._origin,
    serverDeleted: selectedEmail.serverDeleted,
    serverAbsent: selectedEmail.serverAbsent,
  } : null;
  const custodyRow = useMailStore(s => insightsCustody ? null : custodyRowFor(selectedEmail, s));
  // The row, read by isRowArchived's rule: Server view writes isArchived false
  // on every row it lists while the keyed archived set holds it.
  const custodySubject = insightsCustody || withArchivedState(custodyRow, useMailStore.getState(), archivedEmailIds) || {
    isArchived: isArchived || !!selectedEmail?.isArchived,
    _origin: selectedEmail?._origin,
    serverDeleted: selectedEmail?.serverDeleted,
    serverAbsent: selectedEmail?.serverAbsent,
  };
  // The band used to omit `backedUp` entirely, so it defaulted false and could
  // never mention the drive — while ConnectedStateIcon in the sender line right
  // below it read the store and did. Same message, two statements, 40px apart.
  // Read the row, through the same key builder the rows use.
  const backedUp = useBackedUp(insightsCustody ? selectedEmail : custodyRow || selectedEmail);
  const custody = describeMessageState(custodySubject, { serverKnown: insightsCustody ? false : serverKnown, backedUp });
  // Reset view states when switching emails
  useEffect(() => {
    ++rawRequest.current;
    setShowRaw(false);
    setRawSource(null);
    setRawError(null);
    setLoadingRaw(false);
    setShowInsights(false);
    setEmailThemeOverride(null);
    setAiSummary(null);
    return () => { ++rawRequest.current; };
  }, [selectedEmail?.uid, selectedEmail?._accountId, selectedEmail?._mailbox, selectedEmail?.messageId]);

  // The header's "View Source" and the action bar's open the same panel, and
  // both used to read the vault file for this uid unverified — see
  // db.getVerifiedRawSource for why that hands over another message.
  const toggleRawSource = async () => {
    if (showRaw) { setShowRaw(false); return; }
    const request = ++rawRequest.current;
    if (!rawSource && !rawError) {
      setLoadingRaw(true);
      try {
        const { b64, error } = await db.getVerifiedRawSource(
          selectedEmail._accountId || activeAccountId,
          selectedEmail._mailbox || activeMailbox,
          selectedEmail.uid, selectedEmail);
        if (request !== rawRequest.current) return;
        setRawSource(b64);
        setRawError(error);
      } catch (err) {
        if (request !== rawRequest.current) return;
        console.error('[EmailViewer] Failed to load raw source:', err);
        setRawError(t('email.vaultReadFailed'));
      } finally {
        if (request === rawRequest.current) setLoadingRaw(false);
      }
    }
    if (request === rawRequest.current) setShowRaw(true);
  };

  const handleSave = async (target = selectedEmail) => {
    if (!target) return;
    setSaving(true);
    try {
      await saveEmailsLocally([target]);
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveLocal = (target = selectedEmail) => {
    if (!target) return;
    const location = resolveEmailLocation(target, useMailStore.getState());
    if (!location) return;
    setPendingDelete({
      desktopRows: [target],
      executor: () => removeLocalEmail(target.uid, location),
      copy: describeVaultRemoval(target.source === 'local-only' || target._origin === 'local-only'),
    });
  };

  const handleExport = async () => {
    if (!selectedEmail) return;
    const exported = await exportEmail(selectedEmail.uid, selectedEmail.subject);
    if (!exported) return;

    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { invoke } = window.__TAURI__.core;

      const destPath = await save({
        defaultPath: exported.filename,
        title: t('viewer.exportEmail'),
      });
      if (!destPath) return; // user cancelled

      await invoke('save_attachment_to', {
        filename: exported.filename,
        contentBase64: exported.rawBase64,
        destPath,
      });
    } catch (err) {
      console.error('[Export] Save As failed:', err);
    }
  };

  const handleToggleReadStatus = async (email = selectedEmail, desired) => {
    if (!email || togglingRead) return;
    setTogglingRead(true);
    try {
      const read = typeof desired === 'boolean' ? desired : !email.flags?.includes('\\Seen');
      await applyFlagToKeys([selectionKey(email, useMailStore.getState())], '\\Seen', read);
    } finally {
      setTogglingRead(false);
    }
  };

  // The open message's own selection key: a merged Sent copy, or a message
  // opened from a branch listing, is not the view's folder's — and a bare uid
  // there names another folder's message just as readily.
  const handleToggleFlag = (target = selectedEmail, desired) => {
    if (!target) return;
    const flagged = typeof desired === 'boolean' ? desired : !target.flags?.includes('\\Flagged');
    return applyFlagToKeys([selectionKey(target, useMailStore.getState())], '\\Flagged', flagged);
  };

  const handleDelete = (target = selectedEmail) => {
    if (!target || (deleting && deleting === selectionKey(target, useMailStore.getState()))) return;
    const location = resolveEmailLocation(target, useMailStore.getState());
    if (!location) return;
    setPendingDelete({
      desktopRows: [target],
      confirmOptional: true,
      executor: () => confirmDeleteEmail(target, location),
      copy: {
        title: t('viewer.deleteEmail'),
        description: describeReaderDelete({
          localFolder: inLocalFolder(target, useMailStore.getState()),
          archived: isRowArchived(target, useMailStore.getState(), archivedEmailIds),
          disposition: serverDeleteDispositionOf([location], useMailStore.getState()),
        }),
        confirmLabel: t('common.delete'),
      },
    });
  };

  useDeleteShortcut('message', () => {
    // Its row is enough: a delete never waits for the body.
    const open = openMessage(useMailStore.getState());
    if (!open) return false;
    if (open.source === 'local-only' || open._origin === 'local-only') {
      handleRemoveLocal(open);
    } else if (deletesEverywhere(useSettingsStore.getState().deleteAction, { localFolder: inLocalFolder(open, useMailStore.getState()) })) {
      handleDeleteEverywhere(open);
    } else {
      handleDelete(open);
    }
    return true;
  });

  const handleDeleteEverywhere = target => {
    if (!target) return;
    const state = useMailStore.getState();
    const location = resolveEmailLocation(target, state);
    if (!location) return;
    const originalSnapshot = captureSelectionSnapshot(target, location.accountId, location.mailbox);
    const localOnly = target.source === 'local-only' || target._origin === 'local-only';
    const archived = isRowArchived(target, state, archivedEmailIds) || localOnly;
    const backup = isBackedUp({ ...target, _accountId: location.accountId, _mailbox: location.mailbox }, state) === true;
    const copy = describeReaderPurge({ server: !localOnly, vault: archived, backup }, 1);
    if (!copy) return;
    const purgeKey = selectionKey(target, state);
    const purgeScope = captureBulkScope([purgeKey], state, [target]);
    setPendingDelete({
      desktopRows: [target],
      everywhere: true,
      copy: { title: copy.title, description: copy.description, confirmLabel: copy.label },
      executor: async () => {
        const current = useMailStore.getState();
        const previous = [...current.selectedEmailIds];
        const previousSnapshots = current.selectedEmailSnapshots;
        const key = selectionKey(target, current);
        current.setSelection([key], [], new Map([[key, originalSnapshot]]));
        try { await current.purgeSelectedEverywhere({ scope: purgeScope }); }
        finally {
          const selected = useMailStore.getState().selectedEmailIds;
          if (selected.size === 0) useMailStore.getState().setSelection(previous.filter(item => item !== key), [], previousSnapshots);
        }
      },
    });
  };

  const confirmDeleteEmail = async (target = selectedEmail, location = resolveEmailLocation(target, useMailStore.getState())) => {
    const originalSnapshot = location ? captureSelectionSnapshot(target, location.accountId, location.mailbox) : null;
    const deletingKey = selectionKey(target, useMailStore.getState());
    setDeleting(deletingKey);
    try {
      // A bare uid names a message only inside one folder of one account: in
      // a list that spans mailboxes it matches whichever row carries that
      // number first, which is another account's mail. Same rule as
      // ThreadView.requestDelete and the row menu.
      await deleteEmailFromServer(target.uid, { accountId: location?.accountId, mailboxOverride: location?.mailbox, originalSnapshot });
    } catch (err) {
      // Only the paths with nothing journalled still throw: a Graph delete and
      // a local-only row, which the workflow restores (deleteEmailFromServer's
      // restoreRow). An IMAP delete the server refuses no longer reaches here
      // at all — it stays queued and the row stays gone. Unreported, a restore
      // reads as "I deleted it and it came back on its own".
      console.error('[EmailViewer] delete failed:', err);
      useMailStore.setState({ error: t('list.deleteFailed', { err: err?.message || err }) });
    } finally {
      setDeleting(current => (current === deletingKey ? null : current));
    }
  };

  // Render email with theme-aware iframe (low-specificity body defaults;
  // inline email styles always win). Also sets color-scheme so emails with
  // `@media (prefers-color-scheme: dark)` honor the app theme, not the OS.
  // `accountId-mailbox-uid`, not the bare uid: the scan cache and the persisted
  // alert map are both shared across accounts and folders.
  const scopeKey = selectedEmail ? emailScopeKey(selectedEmail, useMailStore.getState()) : null;
  const selectedLocation = selectedEmail ? resolveEmailLocation(selectedEmail, useMailStore.getState()) : null;
  // The picker is for the message it was opened on, not the one a delete or a move opens next.
  useEffect(() => setShowMoveDropdown(false), [scopeKey]);
  const isSentEmail = !!selectedEmail && (isOutgoingMailboxName(selectedLocation?.mailbox) || selectedEmail.flags?.includes('\\Sent'));
  // The same handoff the row plays, at reading-pane scale: archive the message
  // you are reading and the band above it hands over while you watch, instead
  // of having quietly always said what it now says.
  const custodyLanded = useCustodyLanding(scopeKey, custody.tone);

  // The body the frame shows, asked of the daemon (services/bodyScan): stable
  // per message, so theme and Dark Reader are layered on top below and a
  // toggle never asks again. Tracker detection runs for everyone (the glyph
  // tells a free user their mail phoned home); only the SWAP to the cleaned
  // body is premium. Nothing is framed until the answer is in: the raw body
  // would fire the beacons blocking is about to strip.
  const readerBody = useMemo(
    () => (selectedEmail?.html ? getEmailBodyContent(replaceCidUrls(selectedEmail.html, selectedEmail.attachments)) : ''),
    [selectedEmail?.html, selectedEmail?.attachments],
  );
  // The click rule for links (compose, link-safety modal, open) is the
  // shared reader one, for the iframe and the alternative body alike.
  const { scan: bodyScan, trackerBlocking, onLink: onAltLink, onFrameClick, linkSafetyModal } = useEmailLinks(readerBody, { key: scopeKey, accountId: selectedEmail?._accountId });

  const { iframeContent, scanAlertLevel, trackerSummary, altBodyHtml, indicatorCss } = useMemo(() => {
    if (!selectedEmail?.html || !bodyScan) return { iframeContent: '', scanAlertLevel: null, trackerSummary: null, altBodyHtml: '', indicatorCss: '' };
    const renderedBody = bodyScan.html;
    const indicatorStyle = bodyScan.alerts.length > 0 ? LINK_ALERT_STYLE : '';
    // Light baseline always. When dark, Dark Reader is INLINED into the
    // iframe HTML (not injected post-load) so it runs during page load —
    // eliminates the load-event race and prevents a flash of light content
    // on theme toggle. srcDoc diff on theme change still forces reload.
    // One nonce for this render: the frame's CSP grants only scripts that carry
    // it (our DR + fold scripts), so the mail's own script never runs.
    const nonce = emailScriptNonce();
    const extraHead = `${emailDarkMode ? getDarkReaderInlineScripts({ palette, nonce }) : ''}${scanHead(bodyScan)}`;
    const html = buildEmailIframeHtml({
      bodyHtml: renderedBody,
      themeTag: effectiveEmailTheme,
      extraHead,
      extraBody: `${getQuoteFoldingScript(nonce)}${getSignatureFoldingScript(signatureDisplay, nonce)}`,
      nonce,
      privacy: privacyOn,
    });
    return { iframeContent: html, scanAlertLevel: bodyScan.maxAlertLevel, trackerSummary: bodyScan.summary, altBodyHtml: renderedBody, indicatorCss: indicatorStyle };
  }, [selectedEmail?.html, bodyScan, effectiveEmailTheme, palette, customKey, signatureDisplay, privacyOn]);

  // Privacy masking first: it must run on `load` before the search highlight.
  useBodyPrivacy(iframeRef, iframeContent, { message: selectedEmail });
  useFrameDocument(iframeRef, iframeContent, scopeKey);
  // Terms from the open search, painted into the body the results list opened.
  useSearchHighlight(iframeRef, iframeContent);
  // The Google Fonts the mail is written in, from the daemon.
  useMailFonts(iframeRef);

  // Persist link alert to store + settings (outside render, in useEffect)
  useEffect(() => {
    if (scanAlertLevel && selectedEmail && !selectedEmail._linkAlert) {
      // Every row that IS this message, by the scoped key rather than the uid:
      // in unified inbox `emails` spans accounts, and every row sharing the
      // number would light up. A search hit is one of the containers too.
      recordLinkAlert(scopeKey, scanAlertLevel);
    }
  }, [scanAlertLevel, scopeKey]);

  // Same round trip for the tracker verdict: onto the open message, onto every
  // row that IS this message (scoped key, not the uid — in unified inbox every
  // account's uid 41 would light up), and into settings so the glyph survives
  // a restart without re-fetching the body.
  useEffect(() => {
    if (!trackerSummary || !selectedEmail) return;
    const current = selectedEmail._trackerInfo;
    if (current && current.count === trackerSummary.count) return;
    recordTrackerSummary(scopeKey, trackerSummary);
  }, [trackerSummary, scopeKey]);

  useFrameLinks(iframeRef, iframeContent, onFrameClick);

  // Auto-resize iframe and apply dark mode overrides
  useFrameEffect(iframeRef, (iframe) => {
    const detachAutoSize = attachEmailIframeAutoSize(iframe, { minHeight: 100 });

    // Inline images open in the system viewer and save like an attachment.
    // Read at event time: the inline parts' bytes can arrive after the body.
    const inlineAttachments = () => useMailStore.getState().selectedEmail?.attachments;
    const isMac = navigator.platform?.startsWith('Mac') || navigator.userAgent?.includes('Mac');
    let detachImageGestures = () => {};

    // The selection under a right-press (or a macOS Ctrl+click), taken before
    // WebKit can drop it: the menu puts it back and Copy copies it.
    let pressed = null;
    const handleMouseDown = (e) => {
      if (e.button !== 2 && !e.ctrlKey) { pressed = null; return; }
      const sel = e.currentTarget.getSelection?.();
      pressed = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0).cloneRange() : null;
    };

    const handleContextMenu = (e) => {
      const doc = iframe.contentDocument || iframe.contentWindow?.document;
      if (!doc) return;
      e.preventDefault();
      const existing = doc.getElementById('mv-ctx-menu');
      if (existing) existing.remove();
      // The selection the menu was opened on, back on screen if the press
      // dropped it; Copy restores it again before copying.
      const sel = doc.getSelection();
      const saved = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0).cloneRange() : pressed;
      pressed = null;
      const restore = () => {
        if (saved && sel.isCollapsed) { sel.removeAllRanges(); sel.addRange(saved); }
      };
      restore();
      const copySelection = () => {
        restore();
        if (doc.execCommand('copy') || !saved) return;
        navigator.clipboard.writeText(saved.toString())
          .catch(err => console.error('Failed to copy:', err));
      };
      // Always emit light colors; Dark Reader will invert them in dark mode
      // via its MutationObserver (it catches the dynamically-added menu).
      const { menuBg, menuBorder, menuShadow, itemColor, itemHoverBg } = getContextMenuColors();
      const menu = doc.createElement('div');
      menu.id = 'mv-ctx-menu';
      menu.style.cssText = `position:fixed;z-index:99999;user-select:none;-webkit-user-select:none;background:${menuBg};border:1px solid ${menuBorder};border-radius:6px;padding:4px 0;min-width:180px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:13px;box-shadow:${menuShadow};`;
      menu.style.left = e.clientX + 'px';
      menu.style.top = e.clientY + 'px';
      const link = e.target.closest?.('a[href]');
      const image = window.__TAURI__ ? inlineImageAt(e.target, inlineAttachments()) : null;
      const items = [
        ...(image && canOpenImage(image) ? [
          { label: isMac ? t('viewer.openImageInPreview') : t('viewer.openImage'), action: () => openImageFromMail(image) },
        ] : []),
        ...(image ? [{ label: t('email.attachments.save'), action: () => saveImageFromMail(image) }] : []),
        { label: t('viewer.copy'), action: copySelection },
        ...(link ? [{
          label: t('viewer.copyLink'),
          // ponytail: copies the real address; a clipboard write is not painted on screen.
          action: () => navigator.clipboard.writeText(link.href)
            .catch(err => console.error('Failed to copy link:', err)),
        }] : []),
        { label: t('settings.migration.selectAll'), action: () => doc.execCommand('selectAll') },
      ];
      items.forEach(({ label, action }) => {
        const item = doc.createElement('div');
        item.textContent = label;
        item.style.cssText = `padding:6px 14px;cursor:pointer;color:${itemColor};`;
        item.onmouseover = () => item.style.background = itemHoverBg;
        item.onmouseout = () => item.style.background = 'none';
        // A press on the menu must not move the selection onto it.
        item.onmousedown = (ev) => ev.preventDefault();
        item.onclick = () => { action(); menu.remove(); };
        menu.appendChild(item);
      });
      doc.body.appendChild(menu);
      // The frame is as tall as the message and the pane scrolls it, so the
      // frame's own viewport is not what the reader sees: clamp to the part
      // of the frame that is inside the window.
      const frame = iframe.getBoundingClientRect();
      const visTop = Math.max(0, -frame.top);
      const visLeft = Math.max(0, -frame.left);
      const { x, y } = viewportShift(menu.getBoundingClientRect(),
        { width: menu.offsetWidth, height: menu.offsetHeight },
        {
          top: visTop, left: visLeft,
          width: Math.min(frame.width, window.innerWidth - frame.left) - visLeft,
          height: Math.min(frame.height, window.innerHeight - frame.top) - visTop,
        });
      menu.style.left = (e.clientX + x) + 'px';
      menu.style.top = (e.clientY + y) + 'px';
      const close = () => { menu.remove(); doc.removeEventListener('click', close); };
      setTimeout(() => doc.addEventListener('click', close), 0);
    };

    let currentDoc = null;

    const onLoad = () => {
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document;
        if (!doc) return;
        // Remove listeners from previous document if any
        if (currentDoc && currentDoc !== doc) {
          currentDoc.removeEventListener('contextmenu', handleContextMenu);
          currentDoc.removeEventListener('mousedown', handleMouseDown, true);
        }
        detachImageGestures();
        currentDoc = doc;
        doc.addEventListener('contextmenu', handleContextMenu);
        doc.addEventListener('mousedown', handleMouseDown, true);
        detachImageGestures = attachImageGestures(doc, inlineAttachments);
        // Dark Reader is inlined into the iframe HTML (see useMemo above);
        // it runs during load, so no post-load injection is needed here.
      } catch (e) {
        console.error('Failed to attach the mail frame handlers:', e);
      }
    };

    iframe.addEventListener('load', onLoad);

    return () => {
      iframe.removeEventListener('load', onLoad);
      detachAutoSize();
      if (currentDoc) {
        try {
          currentDoc.removeEventListener('contextmenu', handleContextMenu);
          currentDoc.removeEventListener('mousedown', handleMouseDown, true);
          detachImageGestures();
        } catch { /* iframe may already be detached */ }
      }
    };
    // Theme is NOT a dep: DR is now inlined into the iframe HTML (via the
    // iframeContent useMemo), so theme toggles don't need to tear down and
    // re-attach the load listener — which would race with the iframe reload
    // that srcDoc changes trigger. The frame element itself is tracked by
    // useFrameEffect: View Source and the alternative body both mount a fresh
    // iframe on the same html, and it needs the handlers attached.
  }, [selectedEmail?.html]);

  const openInWindow = async () => {
    const invoke = window.__TAURI__?.core?.invoke;
    if (!invoke || !(selectedEmail?.html || selectedEmail?.text)) return;
    if (refuseWindowUnderPrivacy()) return;
    // Build a standalone document so the popup matches the in-app
    // view: charset declared, plus inline Dark Reader when dark. A plain-text
    // message (a note to self, often) goes as escaped paragraphs.
    const bodyHtml = selectedEmail.html
      ? getEmailBodyContent(replaceCidUrls(selectedEmail.html, selectedEmail.attachments))
      : textToHtml(selectedEmail.text);
    // The popup is a second renderer of the same mail: a beacon
    // stripped in the pane but left in the window still fires.
    const popupScan = await scanForFrame(bodyHtml, { key: scopeKey, blocking: trackerBlocking });
    const popupBody = popupScan.html;
    // The renderer owns the window under it (no iframe page, no Dark Reader).
    // An unscanned body is not handed to it (it would load every image): it
    // takes the file:// window below, whose CSP refuses remote images.
    if (altRenderer?.openWindow && popupScan.scanned) {
      void Promise.resolve(altRenderer.openWindow({ html: popupBody, dark: emailDarkMode, title: selectedEmail.subject || t('settings.cleanup.emailFallback') })).catch(() => {});
      return;
    }
    // The popup loads from file:// and inherits no CSP, so its meta
    // (script-src 'nonce-…') is the ONLY policy: Dark Reader has to
    // carry the same nonce to run there.
    const popupNonce = emailScriptNonce();
    const popupHtml = buildEmailIframeHtml({
      bodyHtml: popupBody,
      themeTag: effectiveEmailTheme,
      extraHead: `${emailDarkMode ? getDarkReaderInlineScripts({ palette, nonce: popupNonce, inline: true }) : ''}${refusalHead(popupScan)}`,
      nonce: popupNonce,
    });
    invoke('open_email_window', { html: popupHtml, title: selectedEmail.subject || t('settings.cleanup.emailFallback') });
  };
  // A list row (double click, right-click) opens this message in a window
  // through the same function. The latest closure, under a stable entry.
  const openInWindowRef = useRef(openInWindow);
  openInWindowRef.current = openInWindow;
  const windowReady = !!(selectedEmail?.html || selectedEmail?.text);
  useEffect(() => (scopeKey && windowReady
    ? registerReaderWindow({ key: scopeKey, open: () => openInWindowRef.current() })
    : undefined), [scopeKey, windowReady]);

  // Thread view — show all emails in the thread
  if (selectedThread) {
    return <ThreadView thread={selectedThread} onComposeReply={onComposeReply} openEmailKey={threadFocusKey} />;
  }

  if (!selectedEmail && !loadingEmail) {
    return (
      <div className="flex-1 flex items-center justify-center bg-mail-bg h-full min-h-0">
        <div className="reader-welcome max-w-sm px-8 text-center">
          <FileText size={36} strokeWidth={1.25} className="mx-auto mb-5 text-mail-text-muted" />
          <h2 className="text-lg font-medium text-mail-text">{t('viewer.selectEmailRead')}</h2>
          <p className="mt-2 text-sm leading-relaxed text-mail-text-muted">{t('workspace.readerHint')}</p>
          {shortcutsEnabled && navigationShortcuts?.prevEmail && navigationShortcuts?.nextEmail && (
            <div className="reader-keys mt-6 inline-flex items-center gap-2 text-xs text-mail-text-muted">
              <kbd className="reader-key">{navigationShortcuts.prevEmail}</kbd>
              <kbd className="reader-key">{navigationShortcuts.nextEmail}</kbd>
              <span>{t('workspace.browseMessages')}</span>
            </div>
          )}
        </div>
      </div>
    );
  }

  // One place in both branches below, so a confirmation raised over the loader
  // is the same one when the body arrives under it.
  const confirmDelete = <DeleteConfirmModal {...deleteConfirmation.modalProps} />;

  if (loadingEmail) {
    return (<>
      <div
        data-testid="email-viewer-loading"
        role="status"
        className="flex-1 flex flex-col items-center justify-center gap-3 bg-mail-bg h-full min-h-0"
      >
        <svg
          className="email-viewer-spinner w-8 h-8"
          viewBox="0 0 32 32"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="16" cy="16" r="13" stroke="var(--mail-border)" strokeWidth="2" />
          <circle
            cx="16"
            cy="16"
            r="13"
            stroke="var(--mail-accent)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray="54 82"
          />
        </svg>
        <p className="text-sm text-mail-text-muted">{t('viewer.loadingMessage')}</p>
      </div>
      {confirmDelete}
    </>);
  }

  return (<>
    <div className="email-reader flex-1 flex flex-col bg-mail-bg overflow-hidden min-h-0 min-w-0 h-full relative">
      <ReadDelayProgress />
      {/* Drag region: this strip and the subject band under it (`deep`: its text too; its buttons stay buttons). */}
      <div data-tauri-drag-region className="h-2 border-b border-mail-border" />

      {/* Subject */}
      <div key={scopeKey} data-tauri-drag-region="deep" className="viewer-swap px-5 py-4 border-b border-mail-border flex items-start gap-3">
        <h1 className="text-xl leading-snug font-semibold text-mail-text flex-1 min-w-0 flex items-center gap-2">
          <SenderAlertIcon level={selectedEmail._senderAlert} email={selectedEmail} size={18} />
          <ReplyToAlertIcon mismatch={selectedEmail._replyToMismatch} size={18} />
          <LinkAlertIcon level={selectedEmail._linkAlert} size={18} alerts={getCachedAlerts(scopeKey)} />
          <TrackerAlertIcon
            info={selectedEmail._trackerInfo || trackerSummary}
            trackers={getCachedTrackers(scopeKey)}
            blocked={trackerBlocking}
            size={18}
          />
          <Subject text={selectedEmail.subject} />
        </h1>
        <ReaderHeaderTools onOpenInWindow={showOpenInWindow && !import.meta.env.ARIA_PHONE ? openInWindow : undefined} onClose={onClose} />
      </div>

      {/* Custody band — the reading pane opens under the claim about where this
          message lives. Same words the row glyph's tooltip uses; the tint is a
          solid custody surface, so the text contrast on it is a fixed number. */}
      <div
        data-testid="email-custody-band"
        data-tone={custody.tone}
        data-landed={custodyLanded || undefined}
        className={`custody-band flex items-center gap-2 px-3 py-1.5 border-b border-mail-border text-xs
                   ${custody.tone === 'only-copy'
                     ? 'bg-mail-only-copy-tint'
                     : custody.tone === 'local'
                       ? 'bg-mail-local-tint'
                       : 'bg-mail-server-tint'}`}
      >
        {custody.icon === 'cloud-off'
          ? <CloudOff size={14} className="flex-shrink-0 text-mail-only-copy" />
          : custody.icon === 'cloud'
          ? <Cloud size={14} className="flex-shrink-0 text-mail-server" />
          : <HardDrive size={14} className="flex-shrink-0 text-mail-local" />}
        <span className="font-medium text-mail-text">{custody.label}</span>
        {custody.tone !== 'local' && <span className="text-mail-text-on-tint truncate">{custody.detail}</span>}
        {/* An only copy whose server copy is gone can go back (stores/slices/putBack.js). */}
        {!insightsCustody && custody.tone === 'only-copy' && selectedEmail && (
          <CustodyPutBack email={custodyRow ? custodySubject : { ...selectedEmail, ...custodySubject }} />
        )}
      </div>

      {/* Header */}
      <EmailSenderInfo
        email={selectedEmail}
        variant="single"
        expanded={headerExpanded}
        onToggle={() => setHeaderExpanded(!headerExpanded)}
        onReply={() => composeFrom('reply', selectedEmail)}
        showRaw={showRaw}
        onToggleRaw={toggleRawSource}
        loadingRaw={loadingRaw}
        showInsights={showInsights}
        onToggleInsights={() => setShowInsights(!showInsights)}
        showViewBuilder={showViewBuilder}
        onToggleViewBuilder={toggleViewBuilder}
        archivedEmailIds={archivedEmailIds}
      />
      <div className="px-3 pt-1"><TagChips email={selectedEmail} /></div>
      <div className="px-3"><FieldStrip email={selectedEmail} /></div>

      {/* Action Bar — below sender info, above content */}
      <div className="px-3 pb-2 relative">
        <EmailActionBar
            email={selectedEmail}
            variant="single"
            onReply={(email) => composeFrom('reply', email)}
            onReplyAll={(email) => composeFrom('replyAll', email)}
            onForward={(email) => composeFrom('forward', email)}
            onArchive={(email) => isRowArchived(email, useMailStore.getState(), archivedEmailIds)
              ? handleRemoveLocal(email) : handleSave(email)}
            onDelete={(email) => email.source === 'local-only' || email._origin === 'local-only'
              ? handleRemoveLocal(email) : handleDelete(email)}
            onMove={() => setShowMoveDropdown(v => !v)}
            onToggleRead={handleToggleReadStatus}
            onToggleFlag={handleToggleFlag}
            onDeleteEverywhere={handleDeleteEverywhere}
            onOpenInWindow={import.meta.env.ARIA_PHONE ? undefined : openInWindow}
            onViewSource={toggleRawSource}
            onExport={(email) => useExportStore.getState().openExport({ messages: [email] })}
            onToggleEmailTheme={() => setEmailThemeOverride(emailDarkMode ? 'light' : 'dark')}
            onKeep={keep.available ? keep.toggle : undefined}
            isKept={keep.kept}
            emailThemeDark={emailDarkMode}
            isArchived={isArchived}
            isRead={isRead}
            isLocalOnly={isLocalOnly}
            isSentEmail={isSentEmail}
            singleRecipient={(selectedEmail.to || []).length <= 1 && !(selectedEmail.cc?.length > 0)}
            disabled={{ delete: !!deleting && deleting === selectionKey(selectedEmail, useMailStore.getState()), toggleRead: togglingRead, archive: saving, compose: composing }}
            moveDropdownOpen={showMoveDropdown}
            moveButtonRef={moveButtonRef}
            onActionStart={deleteConfirmation.onActionStart}
          />
          {showMoveDropdown && selectedEmail && (
            <MoveToFolderDropdown
              // The open message's own key: a merged Sent copy, or a message
              // opened from a branch listing, is not the view's folder's.
              uids={[selectionKey(selectedEmail, useMailStore.getState())]}
              accountId={selectedLocation?.accountId}
              currentMailbox={selectedLocation?.mailbox}
              onClose={() => setShowMoveDropdown(false)}
              anchorRect={moveButtonRef.current?.getBoundingClientRect()}
              returnFocusRef={moveButtonRef}
            />
          )}
        </div>

      {/* Sender Insights and the view builder, each on its own toggle */}
      <AnimatePresence>
        {showInsights && selectedEmail?.from?.address && (
          <SenderInsightsPanel key="insights" senderEmail={selectedEmail.from.address} email={selectedEmail} />
        )}
        {showViewBuilder && (
          <ViewBuilderPanel
            key="view-builder"
            email={selectedEmail}
            accountId={selectedLocation?.accountId}
            mailbox={selectedLocation?.mailbox}
            onClose={closeViewBuilder}
          />
        )}
      </AnimatePresence>

      {/* Content */}
      <div className="flex-1 overflow-y-auto min-h-0 flex flex-col">
        <div className="p-3 flex-1 flex flex-col">
          {!showRaw && <ProtectionBadge email={selectedEmail} />}
          {/* The index's snippet stands in while the body downloads (selectEmail). */}
          {selectedEmail._bodyLoading && (
            <p data-testid="email-body-loading" role="status" className="mb-2 text-xs text-mail-text-muted">
              {t(selectedEmail.text ? 'viewer.showingPreviewWhileDownloading' : 'viewer.loadingMessage')}
            </p>
          )}
          {!showRaw && selectedEmail.html && <ExternalContentBar scan={bodyScan} className="mb-2" />}
          {showRaw && (rawSource || rawError) ? (
            sourceBlocked ? <SourceBlocked /> : (
              <pre className="text-xs font-mono text-mail-text bg-mail-surface rounded-lg p-4 overflow-x-auto whitespace-pre-wrap break-all" data-testid={rawError ? 'email-raw-error' : undefined}>
                {rawError || rawText(rawSource)}
              </pre>
            )
          ) : isLockedMail(selectedEmail) ? (
            <LockedNotice email={selectedEmail} />
          ) : selectedEmail.html ? (
            // Outer wrapper matches app theme so DR-inverted iframe content
            // blends seamlessly. In light mode, white wrapper + white iframe.
            <div
              className="rounded-lg overflow-hidden max-w-full h-full"
              style={{
                contain: 'inline-size',
                backgroundColor: emailColors.background,
              }}
            >
              {/* No frame until its document is there, so a new body gets a new frame: WKWebView drops a srcdoc
                  change made while the one before (the '' of a pending scan) still loads, and the mail stays blank. */}
              {/* Blitz fetches images itself: an unscanned body is drawn with remote content off (remoteAllowed). */}
              {AltBody ? (!bodyScan ? null : (
                <AltBody
                  ref={altBodyRef} surface="reader" messageKey={scopeKey} bodyHtml={altBodyHtml} indicatorCss={indicatorCss}
                  plainText={selectedEmail.text} theme={{ dark: emailDarkMode, palette }} signatureDisplay={signatureDisplay}
                  foldQuotes privacy={privacyOn} searchQuery={searchQueryForHighlight} accountId={selectedEmail._accountId}
                  message={selectedEmail} onLink={onAltLink} sizing="content" allowRemote={remoteAllowed(bodyScan)}
                />
              )) : !iframeContent ? null : (
                <iframe
                  ref={iframeRef}
                  srcDoc={iframeContent}
                  className="w-full border-0 h-full"
                  style={{ minHeight: '100px', display: 'block', maxWidth: '100%' }}
                  sandbox="allow-same-origin allow-popups allow-scripts"
                  title={t('viewer.emailContent')}
                  onContextMenu={e => e.preventDefault()}
                />
              )}
            </div>
          ) : selectedEmail._bodyError ? (
            // The body never arrived. Saying so — with the reason and a retry —
            // is the whole point: the silent version of this state rendered the
            // subject line as the body and read as a successfully loaded email.
            <div
              data-testid="email-body-error"
              className="rounded-lg p-6 flex flex-col items-center text-center gap-3 border border-mail-border bg-mail-surface"
            >
              {selectedEmail._bodyGone
                ? <CloudOff size={28} className="text-mail-text-muted" />
                : <AlertTriangle size={28} className="text-mail-warning" />}
              <div>
                <p className="text-sm font-medium text-mail-text">
                  {t(selectedEmail._bodyGone ? 'viewer.messageRemovedElsewhere' : 'viewer.couldnTLoadMessage')}
                </p>
                <p className="text-xs text-mail-text-muted mt-1 max-w-md break-words">
                  {selectedEmail._bodyGone && `${t('viewer.messageRemovedElsewhereHint')} `}
                  {tErr(selectedEmail._bodyError)}
                </p>
              </div>
              {/* No retry on a proven removal: the server already answered, and
                  the only thing a second ask can do is fail the same way. */}
              {!selectedEmail._bodyGone && (
                <button
                  data-testid="email-body-retry"
                  // A bare uid names no message in a spanning view.
                  onClick={() => selectEmail(selectionKey(selectedEmail, useMailStore.getState()), 'server')}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-mail-text bg-mail-bg
                            border border-mail-border rounded-lg hover:bg-mail-surface-hover transition-colors"
                >
                  <RefreshCw size={14} />
                  {t('viewer.tryAgain')}
                </button>
              )}
            </div>
          ) : (
            <div
              ref={plainBodyRef}
              className="email-content email-plain-body whitespace-pre-wrap rounded-lg"
              style={{
                backgroundColor: emailColors.background,
                color: emailColors.text,
              }}
            >
              <AddressText text={selectedEmail.text || (selectedEmail._bodyLoading ? '' : t('email.noContent'))} accountId={selectedEmail?._accountId} />
            </div>
          )}
        </div>

        {/* Quick Replies (Phase 5) — chips under the newest message. Suppressed
            on your own sent mail: replying to yourself is not a quick reply. */}
        {/* Neither runs on the snippet stand-in: it is not the message. */}
        {!showRaw && !selectedEmail._bodyLoading && <QuickReplyChips email={selectedEmail} suppressed={isSentEmail} />}

        {/* AI Compose actions (Phase 6) — the viewer only gets Summarize
            thread; draft reply/shorten/tone/action items need an open draft,
            which only Compose has. */}
        {!showRaw && !selectedEmail._bodyLoading && (
          <div className="px-3 pb-3">
            <AiComposeActions
              actions={['summarize']}
              accountIds={accountIdsOf([selectedEmail], activeAccountId)}
              getThreadText={() => selectedEmail.text || (selectedEmail.html ? htmlToText(selectedEmail.html) : '') || selectedEmail.snippet || ''}
              onResult={(_actionId, text) => setAiSummary(text)}
            />
            {aiSummary && (
              <div data-testid="ai-summary-panel" className="mt-2 rounded-lg border border-mail-border bg-mail-surface p-3 text-sm text-mail-text space-y-2">
                <p className="whitespace-pre-wrap">{aiSummary}</p>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setAiSummary(null)}
                    className="px-2 py-1 text-xs rounded-md text-mail-text-muted hover:text-mail-text">
                    {t('common.close')}
                  </button>
                  <button
                    type="button"
                    onClick={() => { openCompose({ mode: 'reply', replyTo: { ...selectedEmail }, templateBody: aiSummary }); setAiSummary(null); }}
                    className="px-2 py-1 text-xs rounded-md border border-mail-border text-mail-text hover:bg-mail-surface-hover"
                  >
                    {t('ai.actions.useInReply')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Attachments */}
        {(() => {
          const realAttachments = getRealAttachments(selectedEmail.attachments, selectedEmail.html);
          return realAttachments.length > 0 && (
            <div className="p-4 border-t border-mail-border">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2 text-sm text-mail-text-muted">
                  <Paperclip size={14} />
                  <span>{t('common.attachmentCountCap', { count: realAttachments.length })}</span>
                </div>
                {realAttachments.length > 1 && (
                  <DownloadAllButton attachments={realAttachments} emailUid={selectedEmail.uid} accountId={selectedEmail._accountId || activeAccountId} mailbox={selectedEmail._mailbox} subject={selectedEmail.subject} />
                )}
              </div>
              <div className="attachment-grid">
                {realAttachments.map((attachment, index) => (
                  <AttachmentItem key={index} listIndex={index} attachment={attachment} attachmentIndex={attachment._originalIndex} emailUid={selectedEmail.uid} accountId={selectedEmail._accountId || activeAccountId} mailbox={selectedEmail._mailbox} />
                ))}
              </div>
            </div>
          );
        })()}
      </div>

      <LinkSafetyModal {...linkSafetyModal} />
    </div>
    {confirmDelete}
  </>);
}

export const EmailViewer = memo(EmailViewerComponent);
