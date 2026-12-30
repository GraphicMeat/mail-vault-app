import { AttachmentDrop, PanelSheet, RecipientCopies } from './ui/primitives.js';
import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useId, useMemo, lazy, Suspense, memo } from 'react';
import { Selection } from '@tiptap/pm/state';
import { useDialogA11y } from '../hooks/useDialogA11y';
import { useBackdropDismiss } from '../hooks/useBackdropDismiss';
import { useOriginalPictures } from '../hooks/useOriginalPictures';
import { Dialog } from './ui/Dialog';
import { EmailSelector, useAccountSections } from './ui/EmailSelector';
import { Button } from './ui/Button';
import { MenuItem, Popover } from './ui/Popover';
import { TabBar } from './ui/SettingsTabs';
import { useAccountStore } from '../stores/accountStore';
import { useMailStore } from '../stores/mailStore';
import { resolveEmailLocation } from '../stores/slices/unifiedHelpers';
import { useSettingsStore, hasPremiumAccess } from '../stores/settingsStore';
import { motion } from 'framer-motion';
import { X, Send, Paperclip, Image as ImageIcon, Loader, Minimize2, Maximize2, PictureInPicture2, ExternalLink, Trash2, BookTemplate, Plus, ChevronRight, Clock, Columns, PanelRight } from 'lucide-react';
import { RichTextEditor, textToHtml, htmlToText } from './RichTextEditor';
import { RecipientField } from './RecipientField';
import { OriginalFrame, OriginalThemeToggle, useDefaultEmailDark } from './OriginalFrame';
import { resolveOriginalThread } from '../utils/composeOriginalThread';
import { prepareMessage, preparationIdentity } from '../services/composePrep';
import { replyTemplateHtml } from '../utils/replyTemplate';
import { formatDateOnly } from '../utils/dateFormat';
import { bareContentId, htmlReferencesCid } from '../utils/cidRefs';
import { withoutSnippet } from '../utils/withoutSnippet';
import { composeIdentities, composeSenderName, composeSignature, resolveInitialComposeIdentity } from '../utils/sendAsSuggestions';
import { deleteLocalDraft, newDraftId } from '../services/localDrafts';
import { t, useT, getLocale } from '../i18n/index.js';
import { usePrivateInputClass } from '../hooks/usePrivacy';
import { SchedulePicker } from './scheduled/SchedulePicker';
import { ScheduledSendNotice } from './scheduled/ScheduledFolderModal';
import { isPastLocalTime, tooFarToSchedule, formatWallClock } from '../utils/scheduledTime';
import { MAX_DELAY_MINUTES, FREE_DELAY_MINUTES } from '../utils/sendPlan';
import { DelayPicker, SendPlanNote } from './scheduled/SendLater';
import { RemindIfNoReply } from './scheduled/RemindIfNoReply';
import { SmimeToggles, useSmime } from './compose/SmimeToggles';
import { isGraphAccount } from '../services/graphConfig';
import { firstRecipient } from '../utils/mailto';
import { AiComposeActions } from './ai/AiComposeActions';
import { signatureCaretPos, swapSignature } from '../utils/signatureCaret';
import { offerEditorFocus } from '../utils/typingField';
import { replyWireHtml } from '../utils/quoteWire';
import { pictureCount, useComposeTexts } from './compose/useComposeTexts';
import { cloneData, contentSignature, shortenData, shortenPictures } from '../utils/heavyData';
import { useSendState } from './compose/useSendState';
import { useComposeSize } from './compose/useComposeSize';
import { useComposeRecipients } from './compose/useComposeRecipients';
import { useComposeAttachments } from './compose/useComposeAttachments';
import { useOriginalWindow } from './compose/useOriginalWindow';
import { useDismissPopovers } from './compose/useDismissPopovers';
import { useScheduleZoneSuggestion } from './compose/useScheduleZoneSuggestion';
import { useDraftState } from './compose/useDraftState';
import { useDraftAutosave } from './compose/useDraftAutosave';
import { useComposeSend } from './compose/useComposeSend';
import { useDetachedWindowTitle } from './compose/useDetachedWindowTitle';
import { AttachmentChip, sizeLabel } from './compose/AttachmentChip';
import { DiscardDialog } from './compose/DiscardDialog';
import { useDiscardQuestion } from './compose/useDiscardQuestion';

// The message a reply answers shows beside it as the reading pane would show
// it (ThreadView, read-only). The detached compose window and the pop-out get
// the original as HTML over IPC and show that one body (OriginalFrame).
// Loaded only where it renders, never in the detached window; memo'd, so a
// keystroke in the reply does not redraw the thread (its props are stable).
const OriginalThreadView = lazy(() => import('./email/ThreadView').then(m => ({ default: memo(m.ThreadView) })));

// The HTML5 drag handlers below are the browser-preview path. In the app,
// wry answers AppKit before WebKit sees a file drag, and the drop arrives as
// `tauri://drag-drop` with pasteboard paths — see src/utils/nativeDrop.js and
// the effect next to removeAttachment.
// Only a FILE drag arms the drop zones — dragging selected text inside the
// editor must not paint the modal as a drop target.
const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
const NO_ALIASES = {};
const SEND_SETTING_KEYS = ['aliases', 'sendAsAddresses', 'displayNames', 'attachmentReminder', 'billingProfile', 'shareGrant', 'sendDelay', 'undoSendEnabled', 'undoSendDelay'];

// The person a reply answers, as { name, address }, for a template's fill-in fields.
function repliedToPerson(email) {
  const from = Array.isArray(email?.from) ? email.from[0] : email?.from;
  if (!from) return null;
  if (typeof from === 'string') return firstRecipient(from);
  return from.address || from.name ? { name: from.name || '', address: from.address || '' } : null;
}

function Copies({ children, hasRecipients }) {
  return RecipientCopies ? <RecipientCopies hasRecipients={hasRecipients}>{children}</RecipientCopies> : children;
}

export function ComposeModal({ mode = 'new', replyTo: replyToProp = null, initialData: initialDataProp = null, templateBody = null, onClose, onLeave = onClose, closeAsked = false, onMinimize, onSaveState, onDetach, onAttach, detached = false, onContextVisibleChange, onDiscard, snapshotRef, onAddTemplate, onQueueSend, onSchedule, onUpgrade, onOpenAliases, onSend, onDraftCleanup, acknowledgePreparation, prepareSendCheck, finalizeSendCheck, invalidateSendCheck, sendInvalidationRef, preparedQuote = null, leaving = false }) {
  const initialData = useMemo(() => shortenData(initialDataProp), [initialDataProp]);
  // The phone has one screen: compose never pops out, nor does the original beside it.
  if (import.meta.env.ARIA_PHONE) onDetach = undefined;
  const sendGeneration = useRef(0);
  // Invalidations that came from outside this editor (a token refresh, a
  // settings push): a send they cut short re-checks; an edit's does not.
  const externalInvalidations = useRef(0);
  const submission = useRef(null);
  const confirmation = useRef(null);
  const nextAttempt = useRef(0);
  const invalidateCallback = useRef(invalidateSendCheck);
  invalidateCallback.current = invalidateSendCheck;
  const invalidate = useCallback(() => {
    sendGeneration.current++;
    confirmation.current = null;
    invalidateCallback.current?.(sendGeneration.current);
  }, []);
  if (sendInvalidationRef) sendInvalidationRef.current = invalidate;
  // Parent-owned quote/fill changes commit before any pending check can resume.
  useLayoutEffect(() => { invalidate(); }, [invalidate, replyToProp, preparedQuote, initialData?._replyTo, mode]);
  const t = useT();
  const privateInput = usePrivateInputClass();
  // A reader's snippet stand-in (`_bodyLoading`) is never quoted or forwarded
  // as the message: without it the quote waits for the real body like a
  // radial reply does (the late-fill effect below).
  const replyTo = useMemo(() => withoutSnippet(replyToProp), [replyToProp]);
  const titleId = useId();
  // Compose owns Escape (minimize or discard); the shared hook owns focus.
  // Reply/replyAll skip the hook's own mount-time autofocus: the editor that
  // should get the caret doesn't exist yet (TipTap builds it lazily), and its
  // own onCreate callback below focuses it once it does (`placeCaret`).
  const dialogRef = useDialogA11y(true, undefined, { skipInitialFocus: mode === 'reply' || mode === 'replyAll' });
  const rawAccounts = useAccountStore(s => s.accounts);
  const activeAccountId = useAccountStore(s => s.activeAccountId);
  // Which mailbox the user is reading, which is who a fresh compose is from.
  // In the unified inbox every account's mail is on screen at once, so the
  // account of the last message opened is the only honest answer there.
  const readingAccountId = useAccountStore(s =>
    s.activeMailbox === 'UNIFIED' ? s.lastSelectedAccountId : s.activeAccountId);
  const getSignature = useSettingsStore(s => s.getSignature);
  const getDisplayName = useSettingsStore(s => s.getDisplayName);
  // Subscribed (not read through the getter) so the From row re-renders when
  // the default From or an alias changes while compose is open.
  const sendAsAddresses = useSettingsStore(s => s.sendAsAddresses);
  const aliasesByAccount = useSettingsStore(s => s.aliases) || NO_ALIASES;
  const billingProfile = useSettingsStore(s => s.billingProfile);
  const emailTemplates = useSettingsStore(s => s.emailTemplates);
  const spellcheckEnabled = useSettingsStore(s => s.spellcheckEnabled ?? true);
  const addEmailTemplate = useSettingsStore(s => s.addEmailTemplate);
  const getOrderedAccounts = useSettingsStore(s => s.getOrderedAccounts);
  // On the phone the original takes the room to write in: it opens when asked, for that message.
  const composeContextVisible = useSettingsStore(s => s.composeContextVisible ?? true) && !import.meta.env.ARIA_PHONE;
  const setComposeContextVisible = useSettingsStore(s => s.setComposeContextVisible);
  const composeContextSplit = useSettingsStore(s => s.composeContextSplit ?? null);
  const setComposeContextSplit = useSettingsStore(s => s.setComposeContextSplit);
  // The remembered compose size (see composeSize state below): same store,
  // same pattern as the split above, and — in a detached window — the same
  // relay to main that setComposeContextSplit already gets (ComposeWindow.jsx).
  const composeSizeSetting = useSettingsStore(s => s.composeSize ?? null);
  const setComposeSizeSetting = useSettingsStore(s => s.setComposeSize);
  const accounts = getOrderedAccounts(rawAccounts);
  // Replies and forwards leave from the mailbox the message is in (falling back
  // to the one being read); a restored draft keeps its saved identity; a fresh
  // compose defaults to the account being read, not to whoever sent last.
  const initialIdentity = resolveInitialComposeIdentity({
    replyTo,
    initialData,
    lastIdentity: useSettingsStore.getState().lastComposeIdentity,
    accounts,
    activeAccountId,
    selectedAccountId: readingAccountId,
    sendAsAddresses,
    aliasesByAccount,
  });
  const [selectedAccountId, setSelectedAccountId] = useSendState(initialIdentity.accountId, invalidate);
  const selectedAccount = accounts.find(a => a.id === selectedAccountId) || accounts[0];
  const composeSendAs = sendAsAddresses?.[selectedAccountId] || '';
  // '' = whatever the selected account sends as by default.
  const [pickedFrom, setPickedFrom] = useSendState(initialIdentity.address, invalidate);
  // Not memo'd: `accounts` is a fresh array every render anyway.
  let identities = composeIdentities(accounts, sendAsAddresses, aliasesByAccount);
  // A restored/remembered From may be an alias since removed: the row must
  // still show the address the message will actually leave from.
  if (pickedFrom && !identities.some(i => i.accountId === selectedAccountId && i.address.toLowerCase() === pickedFrom.toLowerCase())) {
    identities = [...identities, { key: `${selectedAccountId} ${pickedFrom}`, accountId: selectedAccountId, address: pickedFrom, name: '' }];
  }
  const composeFrom = pickedFrom || composeSendAs || selectedAccount?.email || '';
  // From rows: each account's first identity is its own row, the rest
  // (default From, aliases, a removed alias still in use) indent under it.
  const identitiesOf = (account) => identities.filter(i => i.accountId === account.id);
  const fromSections = useAccountSections(accounts.filter(account => identitiesOf(account).length), {
    valueFor: account => identitiesOf(account)[0].key,
    addressOf: account => identitiesOf(account)[0].address,
    // A leading send-as alias keeps its own name on the account's row.
    nameOf: account => identitiesOf(account)[0].name || '',
    aliasesOf: account => identitiesOf(account).slice(1).map(i => ({ value: i.key, address: i.address, name: i.name || '' })),
  });
  // The name the From header carries: the chosen alias's, else the account's.
  const senderNameFor = (account, fromAddress) => composeSenderName({
    account,
    fromAddress,
    displayName: getDisplayName(account?.id),
    aliases: aliasesByAccount?.[account?.id],
    sendAsAddress: sendAsAddresses?.[account?.id],
  });
  const actionReplyTo = replyTo || initialData?._replyTo || null;
  // A template's fill-in fields: the recipient given, the name this message is sent as, today.
  const templateFieldsFor = (recipient) => ({
    recipient, myName: senderNameFor(selectedAccount, composeFrom), date: formatDateOnly(new Date(), { alwaysShowYear: true }),
  });

  const [sending, setSending] = useState(false);
  const [detaching, setDetaching] = useState(false);
  // "Always open in a new window": this modal only builds the draft, hands it
  // to a native window and never shows. If the handoff fails it shows, with
  // the error, so the draft is never lost behind an invisible window.
  const composeOpenMode = useSettingsStore(s => s.composeOpenMode);
  const [autoDetach, setAutoDetach] = useState(() => composeOpenMode === 'window' && !!onDetach && !detached && !closeAsked);
  const [autoDetachTick, setAutoDetachTick] = useState(0);
  const [error, setError] = useState(null);
  const [showAttachmentReminder, setShowAttachmentReminder] = useState(false);
  // Bytes a Graph or JMAP account takes, while the "too large" warning is up.
  const [sizeWarningLimit, setSizeWarningLimit] = useState(null);
  const [showTemplates, setShowTemplates] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [quotedHtml, setQuotedHtml] = useSendState('', invalidate);
  // A restored window keeps what it was: its snapshot says so.
  const isForward = mode === 'forward' || !!initialData?._forward;
  const [contextHtml, setContextHtml] = useSendState('', invalidate);
  const originalMessages = useMemo(
    () => (actionReplyTo?._threadContext?.length ? actionReplyTo._threadContext : [actionReplyTo]),
    [actionReplyTo],
  );
  const shownContextHtml = useOriginalPictures(contextHtml, originalMessages);
  const [showContext, setShowContext] = useState(() => initialData?._showContext ?? ((mode === 'reply' || mode === 'replyAll') && composeContextVisible));
  // Context width as a ratio of the layout; null = 400px. A draft's own wins.
  const [contextSplit, setContextSplit] = useState(() => initialData?._contextSplit || composeContextSplit);
  // The replied message's thread, as the list threads it; resolved once, so
  // list churn never reshuffles what is being read.
  const [originalThread] = useState(() => (detached ? null : resolveOriginalThread(replyTo || initialData?._replyTo || null, useMailStore.getState())));
  // The reader's theme, and a toggle for this compose only.
  const defaultOriginalDark = useDefaultEmailDark();
  const [originalDarkOverride, setOriginalDarkOverride] = useState(() => initialData?._originalDark ?? null);
  const originalDark = originalDarkOverride ?? defaultOriginalDark;
  const contextDragRef = useRef(null);
  const [contentWidth, setContentWidth] = useState(Infinity);
  // What Send does (utils/sendPlan.js): null sends now under the global send
  // delay; the Send later panel arms `{ kind: 'in', minutes }` or
  // `{ kind: 'at' }` (scheduleDraft). An edit of a scheduled email starts
  // armed at its own time, so its Send saves over the row.
  // A plan cleared back to null (Send now) stays cleared through a minimize,
  // detach or Undo: only a snapshot without the key gets the edit default.
  const [sendPlan, setSendPlan] = useSendState(() => (initialData && '_sendPlan' in initialData
    ? initialData._sendPlan
    : initialData?._editScheduledId ? { kind: 'at' } : null), invalidate);
  const [laterTab, setLaterTab] = useState('in');
  const [delayMinutes, setDelayMinutes] = useState(0);
  const [showSchedulePicker, setShowSchedulePicker] = useState(false);
  const [scheduleMaxWidth, setScheduleMaxWidth] = useState();
  // `tzPicked`: the zone was chosen by hand, so no suggestion replaces it.
  // Kept in the draft so a minimize or detach keeps it too.
  const [scheduleDraft, setScheduleDraft] = useSendState(() => initialData?._scheduleDraft || ({
    localTime: '',
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }), invalidate);
  const [tzSuggestion, setTzSuggestion] = useState(null);
  // "Remind me if no reply", in days (0 = off). Rides the snapshot like the
  // send plan, so a minimize, an undo or a detach keeps it.
  const [remindDays, setRemindDays] = useSendState(() => Number(initialData?._remindDays) || 0, invalidate);
  // Premium, and IMAP only: the daemon has no Graph token to look for a
  // reply with (stores/followUpStore.js).
  const remindOffered = !isGraphAccount(selectedAccount);
  // Only a set time and a delay past the undo window are gated: Send and a
  // short delay stay free. Subscribed, so a subscription that lapses with the
  // panel open swaps the picker for the locked panel instead of leaving a
  // Schedule that fails.
  const premium = showSchedulePicker && hasPremiumAccess(billingProfile);
  const schedulePremium = premium && laterTab === 'at';
  const fileInputRef = useRef(null);
  const editorRef = useRef(null);
  const templatesRef = useRef(null);
  const scheduleRef = useRef(null);
  const contentRef = useRef(null);
  const shellRef = useRef(null);
  const onSaveStateRef = useRef(onSaveState);
  useEffect(() => { onSaveStateRef.current = onSaveState; }, [onSaveState]);
  const { originalDetached, openOriginalWindow } = useOriginalWindow({ shownContextHtml, originalDark, setError });


  const setComposeShellRef = useCallback((node) => {
    dialogRef.current = node;
    shellRef.current = node;
  }, [dialogRef]);

  useEffect(() => {
    const node = contentRef.current;
    if (!node) return undefined;
    const measure = () => {
      if (node.clientWidth) setContentWidth(node.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const { composeSize, resizeComposeWindow } = useComposeSize({ initialData, detached, composeSizeSetting, shellRef, setComposeSizeSetting });

  const { draftIdRef, draftUidRef, draftMailboxRef, draftAccountRef, acceptedRevisionRef, acceptanceUnknownRef, issuedDraftRef, initialNativeContentRef, recoveredContentRef, recoveryUiBaselineRef, recoveredKnownRef, acceptedContentRef, saveChainRef, queuedDraftRef, terminalIntentRef, terminalOperationRef, terminalState, setTerminalState, draftSaveError, setDraftSaveError, draftRetry, setDraftRetry, draftOmitted, setDraftOmitted, draftFailuresRef, draftRetryTimerRef, wordsIssuedHereRef } = useDraftState({ initialData });

  // A letter brought back has its fields from the first paint, not one effect later.
  const [formData, setFormData] = useSendState({
    to: initialData?.to || '', cc: initialData?.cc || '', bcc: initialData?.bcc || '',
    subject: initialData?.subject || '', body: '', // HTML content from the editor
    inReplyTo: initialData?.inReplyTo || '', references: initialData?.references || '',
  }, invalidate);
  const { smime, setSmime, smimeOffered, smimeProblem } = useSmime({ initialData, replyTo: actionReplyTo, from: composeFrom, ...formData, invalidate });
  
  const { bodyText, quotedText, shortQuote, shortContext } = useComposeTexts({ body: formData.body, quotedHtml, contextHtml });
  // Baseline for the dirty check (hasUserContent). Recorded by the init effect
  // from the form it actually produces — a snapshot taken from the render that
  // scheduled the effect holds the EMPTY pre-init form, so a signature-only
  // draft or an untouched forward reads as "unsaved changes".
  const initialSnapshot = useRef(null);
  const replyTemplateApplied = useRef(false);
  const replyTemplateCurrentBody = useRef('');
  const initializedRef = useRef(false);
  // Accepted full quote content survives a failed/header-only later fill.
  const quotedBodyReadyRef = useRef(Boolean(initialData?._quotedHtml));
  const needsPreparation = Boolean(replyTo || initialData?._preparationPending);
  const [preparationReady, setPreparationReady] = useState(!needsPreparation);
  const preparationReadyRef = useRef(!needsPreparation);
  const [preparationFailed, setPreparationFailed] = useState(false);
  const [preparationRetry, setPreparationRetry] = useState(0);
  const editRevision = useRef({ to: 0, cc: 0, bcc: 0, subject: 0, ...initialData?._preparationEdits });
  const generatedOnce = useRef(false);
  const preparedContext = useRef(null);
  const preparationWork = useRef({ running: false, desired: null });
  const preparationSource = replyTo || (initialData?._preparationPending ? initialData._replyTo : null);
  const preparationLocation = useRef(resolveEmailLocation(preparationSource, useMailStore.getState()));
  const preparationOriginalKey = preparationSource && JSON.stringify([
    preparationSource._accountId || preparationSource._srcAccountId || preparationLocation.current?.accountId || '',
    preparationSource._mailbox || preparationLocation.current?.mailbox || '',
    preparationSource.uid ?? preparationSource.messageId ?? preparationSource.message_id ?? null,
    preparationSource._selectedQuoteHtml || '',
  ]);
  const identityGeneration = preparationIdentity({ accountId: selectedAccountId, fromAddress: composeFrom,
    accounts, aliases: aliasesByAccount, sendAsAddresses });
  const currentPreparation = useRef(null);
  currentPreparation.current = { source: preparationSource, mode, identityGeneration };

  const publishedSnapshotRef = useRef(false);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; invalidate(); };
  }, [invalidate]);
  useEffect(() => {
    const stopSettings = useSettingsStore.subscribe?.((state, previous) => {
      if (SEND_SETTING_KEYS.some(key => state[key] !== previous[key])) { externalInvalidations.current++; invalidate(); }
    });
    const stopAccounts = useMailStore.subscribe?.((state, previous) => {
      if (state.accounts !== previous.accounts) { externalInvalidations.current++; invalidate(); }
    });
    return () => { stopSettings?.(); stopAccounts?.(); };
  }, [invalidate]);

  // The signature block the body carries for an identity: a blank line, the
  // standard "--" separator, then the signature. Empty when it signs nothing.
  // An alias may hold its own signature; otherwise the account's applies.
  const signatureBlock = (accountId, fromAddress = '') => {
    const signature = composeSignature({
      account: accounts.find(a => a.id === accountId),
      fromAddress,
      aliases: aliasesByAccount?.[accountId],
      sendAsAddress: sendAsAddresses?.[accountId],
      accountSignature: getSignature(accountId),
    });
    const sigBody = signature.html || textToHtml(signature.text || '');
    return signature.enabled && sigBody ? shortenPictures('<p></p><p>--</p>' + sigBody) : '';
  };

  // Initialize form based on mode and replyTo email
  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;
    const initForm = (next, { preserveSnapshot = false } = {}) => {
      if (!preserveSnapshot) {
        initialSnapshot.current = { to: next.to, subject: next.subject, body: next.body };
      }
      if (replyTemplateApplied.current) replyTemplateCurrentBody.current = next.body;
      setFormData(next);
    };
    const signatureHtml = signatureBlock(selectedAccountId, composeFrom);

    if (!replyTo) {
      if (initialData) {
        // Restore from undo-send or minimize: body is already HTML
        const bodyHtml = initialData.body || '';
        const next = {
          ...formData,
          to: initialData.to || '',
          cc: initialData.cc || '',
          bcc: initialData.bcc || '',
          subject: initialData.subject || '',
          // A prefill is the user's message to write, so the signature goes
          // under it. A restore already carries its signature inside `body`.
          body: initialData._prefill ? bodyHtml + signatureHtml : (bodyHtml || signatureHtml),
          inReplyTo: initialData.inReplyTo || '',
          references: initialData.references || '',
        };
        // A mailto: prefill is a fresh compose, not a restored draft: it
        // records its own baseline, so closing it untouched asks nothing.
        if (initialData._prefill) {
          initForm(next);
          return;
        }
        setFormData(next);
        // A restored window continues the SAME draft, so it keeps the baseline
        // recorded when that draft was first opened — carried through the
        // unmount by handleMinimize. Recording it from the restored content
        // instead made every restored draft read as pristine, and the next
        // dismissal took the "empty compose" branch: closed, no discard
        // confirmation, content gone. Restores that carry no baseline
        // (undo-send, outbox) had real content by definition — null means
        // "compare against empty", which reads them as dirty.
        initialSnapshot.current = initialData._baseline || null;
        if (initialData.attachments?.length) {
          setAttachments(initialData.attachments);
        }
        // Restore quoted content from minimized state
        setQuotedHtml(initialData._quotedHtml || '');
        setContextHtml(initialData._contextHtml || initialData._quotedHtml || '');
        setShowContext(initialData._showContext ?? composeContextVisible);
        setContextSplit(initialData._contextSplit || composeContextSplit);
      } else {
        initForm({ ...formData, body: signatureHtml });
      }
      return;
    }

    // Authored body/template/signature is initialized synchronously and never
    // replaced by a late preparation result. Generated fields arrive below.
    const replyBody = mode !== 'forward' && templateBody != null
      ? replyTemplateApplied.current ? replyTemplateCurrentBody.current : replyTemplateHtml(templateBody, templateFieldsFor(repliedToPerson(replyTo))) + signatureHtml
      : signatureHtml;
    initForm({ ...formData, body: replyBody });
    setShowContext((mode === 'forward' && !import.meta.env.ARIA_PHONE) || composeContextVisible);
    if (templateBody != null && !replyTemplateApplied.current) {
      replyTemplateCurrentBody.current = replyBody;
      replyTemplateApplied.current = true;
    }
    if (mode === 'forward') {
      if (replyTo.attachments?.length > 0) {
        // The light fetch that loaded the original carries no attachment
        // bytes. Native autosave resolves `_source`; the outgoing-send helper
        // still prepares any missing bytes at its own boundary.
        // Located the way the body resolver found the original: a row in a
        // single-account folder carries no `_accountId` or `_mailbox`.
        const loc = resolveEmailLocation(replyTo, useMailStore.getState());
        // A picture the original's HTML shows by cid: keeps that Content-ID,
        // or it arrives as a broken image beside a loose attachment.
        const forwarded = replyTo.attachments.map((att, i) => {
          return {
            filename: att.filename,
            contentType: att.contentType,
            size: att.size,
            content: att.content,
            isFromOriginal: true,
            ...(htmlReferencesCid(replyTo.html, att.contentId) && { cid: bareContentId(att.contentId) }),
            ...((att.content == null || import.meta.env.ARIA_PHONE) && loc && replyTo.uid != null
              ? { _source: { ...loc, uid: replyTo.uid, attachmentIndex: att._originalIndex ?? i } } : {}),
          };
        });
        setAttachments(forwarded);
      }
    }
  // composeContextVisible is the default for a newly opened reply. Toggling
  // it while this draft is active must not rerun this initializer and erase
  // the text the person is currently writing.
  }, [mode, replyTo, initialData, templateBody, selectedAccountId]);

  // One preparation in flight per editor. Superseded full-thread work is
  // coalesced; a timeout does not cancel the daemon's blocking worker.
  useEffect(() => {
    if (!preparationSource || !['reply', 'replyAll', 'forward'].includes(mode)) return;
    // Reuse the existing identity precedence before capturing a request. A
    // removed account must not leave the live fence comparing two senders.
    if (!accounts.some(account => account.id === selectedAccountId)) {
      preparationReadyRef.current = false;
      setPreparationReady(false);
      const next = resolveInitialComposeIdentity({ replyTo: preparationSource, initialData, accounts,
        activeAccountId: accounts.some(account => account.id === activeAccountId) ? activeAccountId : accounts[0]?.id,
        selectedAccountId: readingAccountId });
      if (next.accountId !== selectedAccountId && accounts.some(account => account.id === next.accountId)) {
        setSelectedAccountId(next.accountId); setPickedFrom(next.address);
      } else {
        setPreparationFailed(true); setAutoDetach(false); setError(t('compose.preparationUnavailable'));
      }
      return;
    }
    const state = preparationWork.current;
    const captured = { source: preparationSource, mode, identityGeneration, originalKey: preparationOriginalKey };
    const quoteOnly = generatedOnce.current && preparedContext.current?.identityGeneration === identityGeneration
      && preparedContext.current?.mode === mode && preparedContext.current?.originalKey === preparationOriginalKey;
    const request = { cancelled: false };
    const liveIdentity = () => {
      const settings = useSettingsStore.getState();
      const currentAccounts = settings.getOrderedAccounts(useMailStore.getState().accounts);
      return preparationIdentity({ accountId: selectedAccountId,
        fromAddress: pickedFrom || settings.sendAsAddresses?.[selectedAccountId] || (currentAccounts.find(a => a.id === selectedAccountId) || currentAccounts[0])?.email || '',
        accounts: currentAccounts, aliases: settings.aliases || NO_ALIASES, sendAsAddresses: settings.sendAsAddresses });
    };
    const current = () => !request.cancelled && aliveRef.current
      && currentPreparation.current.source === captured.source
      && currentPreparation.current.mode === captured.mode
      && currentPreparation.current.identityGeneration === captured.identityGeneration
      && liveIdentity() === captured.identityGeneration;
    // A quote-only fill cannot revoke accepted recipient/thread defaults.
    // A changed sender, original identity or selected excerpt still fences Send.
    if (quoteOnly) preparedContext.current = captured;
    else { preparationReadyRef.current = false; setPreparationReady(false); }
    setPreparationFailed(false);
    const canUsePrepared = (preparedQuote?.source === preparationSource || preparedQuote?.source === replyToProp) && preparedQuote.identityGeneration === identityGeneration;
    request.run = async () => {
      try {
        const result = canUsePrepared
          ? preparedQuote.result
          : await prepareMessage({ replyTo: preparationSource, mode, accountId: selectedAccountId, pickedFrom: composeFrom },
            { ...(acknowledgePreparation && { acknowledge: acknowledgePreparation }), isCurrent: current });
        if (!current()) return;
        // A header-only response never erases a complete accepted quote.
        if (result.bodyAvailable || !quotedBodyReadyRef.current) {
          setQuotedHtml(result.quotedHtml);
          setContextHtml(result.contextHtml);
          if (result.bodyAvailable) quotedBodyReadyRef.current = true;
        }
        if (!generatedOnce.current) {
          setFormData(previous => {
            const next = { ...previous, inReplyTo: result.inReplyTo, references: result.references };
            for (const field of ['to', 'cc', 'bcc', 'subject']) {
              if (editRevision.current[field] === 0) next[field] = result[field];
            }
            // Move only untouched generated baseline fields. Typed body,
            // template and identity edits keep their original dirty baseline.
            if (initialSnapshot.current) initialSnapshot.current = { ...initialSnapshot.current,
              ...(editRevision.current.to === 0 && { to: next.to }),
              ...(editRevision.current.subject === 0 && { subject: next.subject }) };
            return next;
          });
          generatedOnce.current = true;
        }
        preparedContext.current = captured;
        preparationReadyRef.current = true;
        setPreparationReady(true);
        setPreparationFailed(false);
      } catch (error) {
        if (!current()) return;
        if (error?.accountMismatch) {
          const next = resolveInitialComposeIdentity({ replyTo: preparationSource, initialData,
            accounts, activeAccountId, selectedAccountId: readingAccountId });
          if (next.accountId !== selectedAccountId) { setSelectedAccountId(next.accountId); setPickedFrom(next.address); return; }
        }
        setPreparationFailed(true);
        setAutoDetach(false);
        setError(t('compose.preparationUnavailable'));
      }
    };
    if (canUsePrepared) {
      void request.run();
      return () => { request.cancelled = true; };
    }
    state.desired = request;
    if (!state.running) {
      state.running = true;
      void (async () => {
        try { while (state.desired) { const next = state.desired; state.desired = null; await next.run(); } }
        finally { state.running = false; }
      })();
    }
    return () => { request.cancelled = true; if (state.desired === request) state.desired = null; };
  }, [preparationSource, mode, identityGeneration, preparationRetry, preparedQuote]);

  // The initializer runs once, so a draft being written is never rebuilt.
  // Changing From swaps the signature in place instead, and an untouched body
  // stays untouched: its baseline moves with it. From is the address, not just
  // the account: an alias can sign differently from its own login.
  const signedAsRef = useRef({ accountId: selectedAccountId, from: composeFrom });
  useEffect(() => {
    const previous = signedAsRef.current;
    signedAsRef.current = { accountId: selectedAccountId, from: composeFrom };
    if (previous.accountId === selectedAccountId && previous.from === composeFrom) return;
    const from = signatureBlock(previous.accountId, previous.from);
    const to = signatureBlock(selectedAccountId, composeFrom);
    if (from === to) return;
    setFormData(prev => {
      const body = swapSignature(prev.body || '', from, to, { above: mode === 'forward' });
      if (initialSnapshot.current && initialSnapshot.current.body === prev.body) {
        initialSnapshot.current = { ...initialSnapshot.current, body };
      }
      return { ...prev, body };
    });
  }, [selectedAccountId, composeFrom]);

  const { setRecipients, routeRecipients, moveRecipient, handleChange } = useComposeRecipients({ detaching, formData, editRevision, setFormData, setError });
  
  const { attachments, wireAttachments, setAttachments, dragging, setDragging, dragDepth, addFiles, handleFileSelect, handleDrop, removeAttachment } = useComposeAttachments({ invalidate, detaching, fileInputRef, editorRef, setError });
  // The phone's photos and its files are two pickers: this asks which.
  const [attachMenu, setAttachMenu] = useState(null); // where it hangs
  const pickComposeFiles = (event) => {
    if (!import.meta.env.ARIA_PHONE) return fileInputRef.current?.click();
    const at = event?.currentTarget?.getBoundingClientRect?.() ?? { left: 16, top: window.innerHeight / 2 };
    setAttachMenu({ left: at.left, bottom: window.innerHeight - at.top + 4 });
  };
  const pickPhoneFiles = async (kind) => {
    setAttachMenu(null);
    try {
      const files = await (await import('../preview/compose')).pickAttachments(kind);
      if (files.length) setAttachments(previous => [...previous, ...files]);
    } catch (error) { setError(error.message); }
  };
  
  useDismissPopovers({ showTemplates, templatesRef, setShowTemplates, setSavingTemplate, showSchedulePicker, scheduleRef, setShowSchedulePicker });

  const suggestFor = firstRecipient(formData.to);
  const suggestAddress = suggestFor?.address.toLowerCase() || '';
  const suggestName = suggestFor?.name || suggestFor?.address || '';
  const editingScheduled = Boolean(initialData?._editScheduledId);
  useScheduleZoneSuggestion({ schedulePremium, suggestAddress, scheduleDraft, editingScheduled, setScheduleDraft, setTzSuggestion, suggestName });

  const insertTemplate = (template) => {
    if (detaching) return;
    const editor = editorRef.current;
    // Fill-in fields take the first To recipient as it stands now; none leaves them literal.
    const templateHtml = replyTemplateHtml(template.body, templateFieldsFor(firstRecipient(formData.to)));
    if (editor) {
      // Insert template content as HTML at cursor position
      editor.chain().focus().insertContent(templateHtml).run();
    } else {
      // Fallback: append to body
      setFormData(prev => {
        const body = prev.body + templateHtml;
        if (replyTemplateApplied.current) replyTemplateCurrentBody.current = body;
        return { ...prev, body };
      });
    }
    setShowTemplates(false);
  };

  const handleSaveTemplate = async () => {
    if (detaching) return;
    const name = templateName.trim();
    if (!name) return;
    const body = bodyText;
    try {
      if (onAddTemplate) await onAddTemplate({ name, body });
      else addEmailTemplate(name, body);
    } catch (err) {
      setError(err?.message || String(err));
      return;
    }
    setTemplateName('');
    setSavingTemplate(false);
    setShowTemplates(false);
  };

  // "Add address..." beside From: aliases are added in Settings > Accounts >
  // Aliases. A compose window of its own asks the main window (ComposeWindow);
  // in the app the draft goes to its bubble first, so Settings is not hidden
  // behind it, and comes back with the new address in the From row.
  const openAliases = async () => {
    if (detaching) return;
    if (onOpenAliases) { onOpenAliases(selectedAccountId); return; }
    await handleMinimize();
    useMailStore.getState().requestSettingsTab('accounts', { accountId: selectedAccountId, section: 'aliases' });
  };

  const upgrade = () => {
    setShowSchedulePicker(false);
    // A compose window of its own has no Settings: ComposeWindow routes this
    // to the main window.
    if (onUpgrade) onUpgrade();
    else useMailStore.getState().requestSettingsTab('billing');
  };

  const hasUserContent = initialSnapshot.current
    ? (formData.to !== initialSnapshot.current.to ||
       formData.subject !== initialSnapshot.current.subject ||
       bodyText.trim() !== htmlToText(initialSnapshot.current.body).trim() ||
       pictureCount(formData.body) !== pictureCount(initialSnapshot.current.body) ||
       attachments.some(a => !a.isFromOriginal))
    : (formData.to.trim() !== '' || formData.subject.trim() !== '' ||
       bodyText.trim() !== '' || pictureCount(formData.body) > 0 || attachments.length > 0);

  // Exact persisted content, including ordered attachment bytes or native
  // source descriptors. UI layout and visual dirty state are separate.
  const draftContent = {
    accountId: selectedAccountId, fromAddress: composeFrom,
    displayName: selectedAccount ? senderNameFor(selectedAccount, composeFrom) : '',
    payload: {
      to: formData.to, cc: formData.cc, bcc: formData.bcc, subject: formData.subject,
      html: replyWireHtml(formData.body, shortQuote, isForward),
      text: quotedHtml ? bodyText + '\n\n-------- Original Message --------\n' + quotedText : bodyText,
      inReplyTo: formData.inReplyTo, references: formData.references,
      attachments: wireAttachments, smime: smime.sign || smime.encrypt ? smime : undefined,
    }, snippet: bodyText,
    ...((initialData?._draftContent?.previousIdentity || (!initialData?._draftId && initialData?._draftUid && initialData?._draftMailbox)) ? {
      previousIdentity: initialData._draftContent?.previousIdentity || { accountId: initialData._draftAccountId || initialData._accountId,
        mailbox: initialData._draftMailbox, uid: initialData._draftUid },
    } : {}),
  };
  // Built on every key press: never from the attachments' bytes themselves.
  const draftSignature = contentSignature(draftContent);
  const maySaveDraft = hasUserContent || Boolean(draftUidRef.current) || issuedDraftRef.current.revision > 0;
  // A native reopen already has accepted bytes. Establish its local complete
  // baseline after initialization without rewriting parsed MIME at the same
  // revision. Restored issued requests instead keep their exact wire content.
  if (initializedRef.current && !initialNativeContentRef.current && initialData?._draftId
      && initialData._draftRevision > 0 && initialData._draftRevision === initialData._draftAcceptedRevision && !initialData._draftContent) {
    initialNativeContentRef.current = draftSignature;
  }
  if (initializedRef.current && (recoveredContentRef.current || recoveredKnownRef.current) && recoveryUiBaselineRef.current == null) {
    recoveryUiBaselineRef.current = draftSignature;
  }
  const captureDraft = () => {
    if (!maySaveDraft || !selectedAccount || !initializedRef.current) return issuedDraftRef.current;
    if (!draftIdRef.current) draftIdRef.current = newDraftId();
    const issued = issuedDraftRef.current;
    if (issued.signature !== draftSignature && (issued.content || initialNativeContentRef.current !== draftSignature)) {
      // Cloning pins content, account and descriptors before any await.
      const content = cloneData(draftContent);
      const unchangedRecovery = recoveryUiBaselineRef.current === draftSignature;
      if (unchangedRecovery && recoveredKnownRef.current) {
        for (const field of ['html', 'text']) if (recoveredKnownRef.current[field] !== undefined) content.payload[field] = recoveredKnownRef.current[field];
        if (recoveredKnownRef.current.displayName !== undefined) content.displayName = recoveredKnownRef.current.displayName;
      }
      issuedDraftRef.current = { revision: Math.max(issued.revision, acceptedRevisionRef.current) + 1,
        signature: draftSignature, content: unchangedRecovery && recoveredContentRef.current ? recoveredContentRef.current : content };
      wordsIssuedHereRef.current = true;
      recoveredContentRef.current = null;
      recoveredKnownRef.current = null;
    }
    return issuedDraftRef.current;
  };

  const composeSnapshot = useCallback(() => {
    const issued = captureDraft();
    return {
      to: formData.to,
      cc: formData.cc,
      bcc: formData.bcc,
      subject: formData.subject,
      body: formData.body,
      inReplyTo: formData.inReplyTo,
      references: formData.references,
      attachments: [...attachments],
      _quotedHtml: quotedHtml,
      _preparationPending: !preparationReady,
      _preparationEdits: { ...editRevision.current },
      _forward: isForward,
      _contextHtml: contextHtml,
      _showContext: showContext,
      _contextSplit: contextSplit,
      _originalDark: originalDarkOverride,
      _replyTo: replyTo || initialData?._replyTo || null,
      _accountId: selectedAccountId,
      _fromAddress: composeFrom,
      _draftId: draftIdRef.current,
      _draftRevision: issued.revision,
      _draftContent: issued.content,
      _draftUiSignature: issued.signature,
      ...(initialData?._draftRecovery ? { _draftRecovery: initialData._draftRecovery } : {}),
      _draftAcceptedRevision: acceptedRevisionRef.current,
      _draftAcceptanceUnknown: acceptanceUnknownRef.current,
      ...(initialData?._draftNativeContent?.revision === issued.revision ? { _draftNativeContent: initialData._draftNativeContent } : {}),
      ...(recoveredContentRef.current ? { _draftRecoveredContent: recoveredContentRef.current } : {}),
      ...(recoveredKnownRef.current ? { _draftRecoveredKnown: recoveredKnownRef.current } : {}),
      _draftAccountId: draftAccountRef.current || selectedAccountId,
      _baseline: initialSnapshot.current,
      _draftUid: draftUidRef.current,
      _draftMailbox: draftMailboxRef.current,
      _sendPlan: sendPlan,
      _composeSize: composeSize,
      _scheduleDraft: scheduleDraft,
      _remindDays: remindDays, _smime: smime,
      // Which scheduled email this window is an edit of (localDrafts.js's
      // scheduledEmlToInitialData). Carried through every snapshot like
      // `_scheduleDraft`, so a minimize, undo or detach still replaces that
      // row instead of scheduling a second copy.
      ...(initialData?._editScheduledId && {
        _editScheduledId: initialData._editScheduledId,
        _editScheduledRow: initialData._editScheduledRow,
      }),
    };
  }, [formData, preparationReady, attachments, quotedHtml, contextHtml, showContext, contextSplit, originalDarkOverride, replyTo, initialData, selectedAccountId, pickedFrom, hasUserContent, sendPlan, composeSize, scheduleDraft, remindDays, smime, isForward, draftSignature, maySaveDraft]);

  const latestSnapshotRef = useRef(composeSnapshot);
  latestSnapshotRef.current = composeSnapshot;
  const { handleSend } = useComposeSend({ smimeProblem, externalInvalidations, submission, detaching, terminalIntentRef, aliveRef, preparationReadyRef, needsPreparation, preparedContext, currentPreparation, setError, sendGeneration, confirmation, nextAttempt, latestSnapshotRef, selectedAccount, senderNameFor, setShowAttachmentReminder, setSizeWarningLimit, setSending, saveChainRef, prepareSendCheck, mode, finalizeSendCheck, onSchedule, onDraftCleanup, onSend, onClose, onQueueSend, actionReplyTo, initialData, selectedAccountId, initialSnapshot, invalidate });
  if (snapshotRef) snapshotRef.current = async () => {
    await saveChainRef.current.catch(() => {});
    return latestSnapshotRef.current();
  };
  const publishSnapshot = useCallback(() => {
    if (!aliveRef.current) return;
    publishedSnapshotRef.current = true;
    onSaveStateRef.current?.(latestSnapshotRef.current());
  }, []);

  const hasSessionState = publishedSnapshotRef.current || Boolean(initialData) || Boolean(
    formData.to || formData.cc || formData.bcc || formData.subject || formData.body || attachments.length ||
    selectedAccountId !== initialIdentity.accountId || pickedFrom !== initialIdentity.address
  );
  const sessionSignature = contentSignature([
    formData.to, formData.cc, formData.bcc, formData.subject, formData.body, preparationReady,
    wireAttachments, shortQuote, shortContext, showContext, contextSplit, originalDarkOverride, selectedAccountId, pickedFrom, sendPlan, composeSize, scheduleDraft, remindDays, smime,
  ]);

  // Keep the UI session current independently of the vault draft write. App
  // stores this snapshot without passing it back as `initialData`, so it cannot
  // re-run this component's initialization effect while the user is typing.
  useEffect(() => {
    if (!hasSessionState || sending) return undefined;
    const timer = setTimeout(publishSnapshot, 300);
    return () => clearTimeout(timer);
  }, [hasSessionState, sending, sessionSignature, publishSnapshot]);

  const saveDraftNow = useDraftAutosave({ maySaveDraft, sending, terminalIntentRef, selectedAccount, captureDraft, acceptedContentRef, draftSaveError, queuedDraftRef, draftIdRef, publishSnapshot, saveChainRef, acceptedRevisionRef, draftAccountRef, draftMailboxRef, draftUidRef, issuedDraftRef, acceptanceUnknownRef, draftFailuresRef, setDraftSaveError, setDraftOmitted, wordsIssuedHereRef, aliveRef, draftRetryTimerRef, setDraftRetry, draftSignature, selectedAccountId, draftRetry });

  /** Freeze intent before waiting for saves; retries retain this exact ID. */
  const closeDiscarding = useCallback(() => {
    if (terminalOperationRef.current) return terminalOperationRef.current;
    if (!terminalIntentRef.current) {
      if (!draftIdRef.current) draftIdRef.current = newDraftId();
      terminalIntentRef.current = latestSnapshotRef.current();
    }
    setSending(true);
    setTerminalState('working');
    const operation = saveChainRef.current.catch(() => {}).then(async () => {
      const snapshot = terminalIntentRef.current;
      let result;
      try {
        result = onDiscard ? await onDiscard(snapshot) : await deleteLocalDraft({ draftId: snapshot._draftId });
        if (!result?.discarded || !['complete', 'pending'].includes(result.cleanup)) throw new Error(t('compose.draftCleanupUnknown'));
      } catch {
        setTerminalState('unknown');
        setError(t('compose.draftCleanupUnknown'));
        return { draftId: snapshot._draftId, discarded: false, cleanup: 'unknown' };
      }
      if (result.cleanup === 'complete') onClose();
      else {
        setTerminalState('pending');
        setError(t('compose.draftCleanupPending'));
      }
      return result;
    }).finally(() => { terminalOperationRef.current = null; });
    terminalOperationRef.current = operation;
    return operation;
  }, [onClose, onDiscard, t]);

  const { showDiscardDialog, setShowDiscardDialog, cancelDiscard, unseen, setUnseen } = useDiscardQuestion({ closeAsked, leaving, minimize: () => void handleMinimize() });

  const confirmClose = () => {
    if (terminalIntentRef.current) { void closeDiscarding(); return; }
    if (detaching) return;
    if (hasUserContent) {
      setShowDiscardDialog(true);
      return;
    }
    closeDiscarding();
  };
  // The X. A saved draft opened and left as it was has nothing to ask about: it stays saved.
  const requestClose = () => {
    if (!terminalIntentRef.current && !detaching && !issuedDraftRef.current.content && initialNativeContentRef.current === draftSignature) onLeave();
    else confirmClose();
  };
  // Nothing more is typed while the words are being kept: the window goes when they are.
  const [keeping, setKeeping] = useState(false);
  const keepDraft = async () => {
    setShowDiscardDialog(false);
    setKeeping(true);
    const kept = await saveDraftNow();
    setKeeping(false);
    if (kept) onLeave();
    else {
      setUnseen(false);
      setDraftSaveError(t('compose.draftContentNotAccepted'));
    }
  };

  // Modal-level Escape: mirror the backdrop click — minimize to a draft
  // bubble if there's user content, close otherwise. If the discard dialog
  // is open, Escape dismisses that first. Templates-dropdown Escape uses
  // capture-phase + stopPropagation, so it preempts this handler.
  useEffect(() => {
    const handleKey = (e) => {
      if (detaching || keeping) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.key !== 'Escape') return;
      // This modal owns Escape while it is mounted. App's global shortcut
      // (window, bubble phase — runs after this document listener) would
      // otherwise also resolve 'close-compose' and unmount the window: harmless
      // after a minimize, fatal with the discard dialog open — the dialog
      // closes and the draft is thrown away in the same keypress.
      e.stopPropagation();
      if (showDiscardDialog) {
        e.preventDefault();
        cancelDiscard();
        return;
      }
      e.preventDefault();
      handleBackdropClick();
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [detaching, keeping, showDiscardDialog, unseen, hasUserContent, onClose, onMinimize]);

  // Backdrop click: minimize if has content, close if empty
  const handleBackdropClick = () => {
    if (terminalIntentRef.current) return;
    if (detaching || keeping) return;
    if (hasUserContent && onMinimize) {
      handleMinimize();
    } else {
      closeDiscarding();
    }
  };
  const backdrop = useBackdropDismiss(handleBackdropClick);

  // A message saved before this window opened; one saved while it is open keeps its title.
  const [reopened] = useState(() => Boolean(initialData?._draftUid || initialData?._draftAcceptedRevision > 0));
  const getTitle = () => {
    switch (mode) {
      case 'reply': return t('chat.bubble.reply');
      case 'replyAll': return t('compose.replyAll');
      case 'forward': return t('settings.shortcuts.forward');
      // A draft reopened: what it answers or forwards is in the draft itself.
      default: return t(isForward ? 'settings.shortcuts.forward' : initialData?.inReplyTo ? 'chat.bubble.reply' : reopened ? 'compose.draft' : 'compose.newMessage');
    }
  };
  useDetachedWindowTitle(detached, formData.subject, getTitle());

  // Save editor state before minimizing so it persists across unmount/remount
  const handleMinimize = async () => {
    if (detaching || terminalIntentRef.current) return;
    invalidate();
    // The pause autosave waits for would end after this window is gone.
    if (!sending) void saveDraftNow();
    const snapshot = snapshotRef?.current ? await snapshotRef.current() : latestSnapshotRef.current();
    if (onSaveState) {
      onSaveState(snapshot);
    }
    if (onMinimize) onMinimize(snapshot);
    // The window closes at once; its bubble hears how the save ended.
    if (!snapshotRef) void saveChainRef.current.then(() => onSaveState?.(latestSnapshotRef.current()));
  };

  const handleDetach = async () => {
    if (!onDetach || sending || detaching) return false;
    invalidate();
    setDetaching(true);
    setSending(true);
    let transferred = false;
    try {
      // Do not hand a draft to another webview while a previous disk write can
      // still finish behind it. The snapshot is read after that chain settles
      // so its mailbox identity is the resolved one.
      // Allocate even for blank handoff without forcing a vault write.
      if (!draftIdRef.current) draftIdRef.current = newDraftId();
      await saveChainRef.current.catch(() => {});
      await onDetach(latestSnapshotRef.current());
      transferred = true;
    } catch (err) {
      setError(err?.message || t('compose.windowFailed'));
    } finally {
      // The exiting source can remain mounted while AnimatePresence waits for
      // its animation. Keep it inert after a successful handoff so only the
      // native child can own the draft and its autosave chain.
      if (!transferred) {
        setSending(false);
        setDetaching(false);
      }
    }
    return transferred;
  };

  // The way back from a window of its own (ComposeWindow.jsx): the draft goes
  // to the main window's compose, open, not minimized. Frozen from the
  // snapshot until the window is gone, so nothing typed in that gap is lost,
  // and handed over only once an autosave in flight has landed, so this
  // window's write and main's first one never interleave on one draft.
  const handleAttach = async () => {
    if (!onAttach || sending || detaching) return;
    invalidate();
    setDetaching(true);
    setSending(true);
    try {
      await saveChainRef.current.catch(() => {});
      await onAttach(latestSnapshotRef.current());
    } catch (err) {
      setError(err?.message || String(err));
      setSending(false);
      setDetaching(false);
    }
  };

  // A pop-out is remembered: every compose after it opens in a window of its
  // own, until Settings switches back. Auto-detach calls handleDetach alone,
  // so following the setting never writes it.
  const popOut = async () => {
    if (await handleDetach()) useSettingsStore.getState().setComposeOpenMode('window');
  };

  // Tick first: that update renders in the same batch as the init effect's
  // form state, so the handoff below snapshots the initialized draft.
  useEffect(() => { if (autoDetach) setAutoDetachTick(1); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!autoDetach || autoDetachTick !== 1 || !preparationReady) return;
    setAutoDetachTick(2);
    handleDetach().then(ok => { if (!ok && aliveRef.current) setAutoDetach(false); });
  }, [autoDetachTick, autoDetach, preparationReady]); // eslint-disable-line react-hooks/exhaustive-deps

  // The phone never needs the two columns: it stacks the original under the message (responsive.css).
  const contextCollapsed = Boolean(contextHtml && contentWidth < 564) && !import.meta.env.ARIA_PHONE;
  const contextOn = showContext && !contextCollapsed;
  const contextLabel = contextCollapsed ? t('compose.originalTooNarrow')
    : t('compose.showHideOriginalMessage', { action: showContext ? t('settings.backup.verify.hide') : t('compose.show') });
  const layoutWidth = Number.isFinite(contentWidth) ? contentWidth : 896;
  // Neither side of the split may go below 10% of the layout.
  const clampSplit = ratio => Math.min(0.9, Math.max(0.1, ratio));
  const effectiveContextWidth = Math.round(layoutWidth * clampSplit(contextSplit || 400 / layoutWidth));
  // Every new reply opens at the last split chosen. A detached window relays
  // the setter to main, which shows its own error when that fails.
  const chooseContextSplit = (ratio) => {
    setContextSplit(ratio);
    Promise.resolve(setComposeContextSplit?.(ratio)).catch(() => {});
  };
  // The header's on/off toggle for the reading context. A failed relay (the
  // detached window's onContextVisibleChange) reverts the optimistic flip.
  const toggleShowContext = async () => {
    const next = !showContext;
    setShowContext(next);
    // Below the letter on a narrow phone (preview/phone.css): asked for, it comes into view.
    if (next) requestAnimationFrame(() => contentRef.current?.querySelector('.compose-context-aside')?.scrollIntoView?.({ block: 'nearest' }));
    try {
      if (onContextVisibleChange) await onContextVisibleChange(next);
      else setComposeContextVisible?.(next);
    } catch (err) {
      setShowContext(!next);
      setError(err?.message || String(err));
    }
  };
  const composeWindowStyle = {
    ...(!detached && composeSize ? { width: composeSize.width, height: composeSize.height } : {}),
    ...(detaching ? { pointerEvents: 'none' } : {}),
  };

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      style={autoDetach || unseen ? { visibility: 'hidden' } : leaving ? { pointerEvents: 'none' } : undefined}
      data-auto-detach={autoDetach ? 'true' : undefined}
      className={detached ? 'h-screen w-screen bg-mail-bg' : 'fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4'}
      {...backdrop}
    >
      <motion.div
        initial={{ scale: 0.95, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.95, opacity: 0 }}
        data-testid="compose-modal"
        data-leaving={leaving || unseen || undefined}
        ref={setComposeShellRef}
        inert={detaching || keeping || (sending && !terminalState) ? '' : undefined}
        style={composeWindowStyle}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-dragging={dragging ? 'true' : 'false'}
        aria-busy={detaching || undefined}
        className={`compose-window bg-mail-surface border rounded-2xl
                   ${detached ? 'compose-window-detached h-screen w-screen border-0 rounded-none' : 'w-[min(100%,56rem)] max-h-[90vh] h-[min(80vh,700px)] min-h-[200px] relative'} flex flex-col overflow-hidden
                   ${dragging ? 'border-mail-accent border-2' : 'border-mail-border'}`}
        onClick={(e) => e.stopPropagation()}
        onDragEnter={(e) => { if (detaching || !hasFiles(e)) return; dragDepth.current += 1; setDragging(true); }}
        onDragOver={(e) => { if (detaching || !hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
        onDragLeave={() => { if (detaching) return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false); }}
        // Capture phase: the editor's handleDrop stops propagation in the bubble
        // phase, so a bubble-phase reset would never run for editor drops.
        // The reset itself waits for the next task. A browser-dispatched event
        // gets a microtask checkpoint after every listener, so a synchronous
        // setState here would be committed — and the attach strip unmounted —
        // before the strip's own onDrop is dispatched; React then drops an
        // event whose target is no longer mounted, and the file never arrives.
        onDropCapture={() => { if (!detaching) { dragDepth.current = 0; setTimeout(() => setDragging(false), 0); } }}
        onDrop={detaching ? undefined : handleDrop}
      >
        <div ref={contentRef} data-testid="compose-content" className="flex flex-1 min-h-0 min-w-0 overflow-hidden">
        <div data-testid="compose-main" className="flex flex-1 min-h-0 min-w-[268px] flex-col overflow-hidden">
        {/* Header stays with the composer so the reading context is a true
            sibling of the complete working surface, not only its editor. */}
        {/* A detached window has no native title bar: this header moves it and
            makes room for the macOS traffic lights (window-frame.css). */}
        <div {...(detached ? { 'data-tauri-drag-region': true, 'data-window-titlebar': true } : { 'data-window-corner': true })}
          className="flex items-center justify-between px-4 py-3 border-b border-mail-border shrink-0">
          <h2 id={titleId} className="font-semibold text-mail-text">{getTitle()}</h2>
          <div className="flex items-center gap-1">
            {contextHtml && (
              <Button variant="ghost" icon size="sm"
                className={contextOn ? 'bg-mail-accent/15 text-mail-accent-text hover:bg-mail-accent/20' : 'hover:bg-mail-border'}
                onClick={toggleShowContext}
                disabled={contextCollapsed}
                aria-pressed={contextOn}
                title={contextLabel}
                aria-label={contextLabel}
                data-testid="compose-context-toggle"
              >
                <PanelRight size={16} className={contextOn ? '' : 'text-mail-text-muted'} />
              </Button>
            )}
            {onMinimize && (
              <Button variant="ghost" icon size="sm" className="hover:bg-mail-border"
                onClick={handleMinimize} data-testid="compose-minimize" data-fold-slot="rail-top-2"
                title={t('common.minimize')}
              >
                <Minimize2 size={16} className="text-mail-text-muted" />
              </Button>
            )}
            {onDetach && !detached && (
              <Button variant="ghost" icon size="sm" className="hover:bg-mail-border"
                onClick={popOut} title={t('chat.bubble.openNewWindow')} data-testid="compose-detach">
                <Maximize2 size={16} className="text-mail-text-muted" />
              </Button>
            )}
            {onAttach && detached && (
              <Button variant="ghost" icon size="sm" className="hover:bg-mail-border"
                onClick={handleAttach} title={t('compose.moveToMainWindow')}
                aria-label={t('compose.moveToMainWindow')} data-testid="compose-attach">
                <PictureInPicture2 size={16} className="text-mail-text-muted" />
              </Button>
            )}
            <Button variant="ghost" icon size="sm" className="hover:bg-mail-border"
              onClick={requestClose} data-testid="compose-close" data-fold-slot="rail-top"
              title={t('common.close')}
            >
              <X size={16} className="text-mail-text-muted" />
            </Button>
          </div>
        </div>

        {terminalState && <div role="status" data-testid="compose-terminal-status" className="px-5 py-3 text-sm text-mail-text">
          {t(terminalState === 'working' ? 'compose.draftCleanupWorking' : terminalState === 'pending' ? 'compose.draftCleanupPending' : 'compose.draftCleanupUnknown')}
          {terminalState !== 'working' && <button type="button" className="ml-3 underline" onClick={() => { void closeDiscarding(); }}>{t('common.retry')}</button>}
        </div>}
        {/* Form */}
        <form inert={terminalState ? '' : undefined}
          data-preparation-ready={preparationReady}
          // React bubbles events from portaled panels (the editor's link form)
          // through this form; only its own DOM may submit or steer Enter.
          onSubmit={(e) => { if (e.currentTarget.contains(e.target)) handleSend(e); }}
          onKeyDown={(e) => {
            if (!e.currentTarget.contains(e.target)) return;
            if (detaching) {
              e.preventDefault();
              e.stopPropagation();
              return;
            }
            // Enter in text inputs must NOT submit the form — autocomplete
            // selection with Enter would otherwise send an empty/incomplete
            // email. Shift+Enter is the explicit send shortcut.
            // The Send later panel's fields are inputs in this form too:
            // Shift+Enter there must not send before the plan is armed.
            if (e.key === 'Enter' && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) {
              if (e.shiftKey && !showSchedulePicker) {
                e.preventDefault();
                handleSend(e);
              } else {
                e.preventDefault();
              }
            }
          }}
          className="flex-1 min-h-0 flex flex-col overflow-hidden"
        >
          <div className="compose-scroll">
          {initialData?._editScheduledRow && (
            <p data-testid="compose-editing-scheduled"
              className="px-5 py-2 flex items-center gap-1.5 text-xs text-mail-text-muted bg-mail-accent/5 border-b border-mail-border">
              <Clock size={12} className="shrink-0" aria-hidden="true" />
              {t('scheduled.compose.editing', {
                time: formatWallClock(initialData._editScheduledRow.localTime, getLocale()),
                tz: initialData._editScheduledRow.tz,
              })}
            </p>
          )}
          <div className="compose-addresses px-5 py-3 space-y-1 border-b border-mail-border">
            {/* From: every account's login, default From and aliases, each
                alias under its own name. */}
            {identities.length > 0 && (
              <div className="flex items-center gap-2">
                <label className="w-16 flex-shrink-0 text-sm text-mail-text-muted">{t('compose.from')}</label>
                <div className="flex-1 min-w-0">
                  <EmailSelector variant="inline" ariaLabel={t('compose.from')} testId="compose-from"
                    value={`${selectedAccountId} ${composeFrom}`}
                    sections={fromSections}
                    onChange={(key) => {
                      if (detaching) return;
                      const at = key.indexOf(' ');
                      setSelectedAccountId(key.slice(0, at));
                      setPickedFrom(key.slice(at + 1));
                    }}
                    footer={{ label: t('compose.addAddress'), title: t('compose.addAddressHint'), onClick: openAliases,
                      testId: 'compose-add-address', icon: <Plus size={14} aria-hidden="true" /> }} />
                </div>
              </div>
            )}

            {/* To */}
            <RecipientField
              name="to"
              label={t('compose.to')}
              placeholder={t('compose.recipientExampleCom')}
              value={formData.to}
              setValue={setRecipients('to')}
              onRoute={routeRecipients}
              onMove={moveRecipient}
              testid="compose-to"
              boostAccountId={selectedAccountId}
              // Reply/replyAll already have a recipient — the caret belongs in
              // the body instead (RichTextEditor's onCreate below). Forward
              // starts with no recipients, so To is still the right landing spot.
              autoFocus={mode === 'new' || mode === 'forward'}
            />

            <Copies hasRecipients={!!(formData.cc || formData.bcc)}>
            {/* CC */}
            <RecipientField
              name="cc"
              label={t('compose.cc')}
              placeholder={t('compose.ccExampleCom')}
              value={formData.cc}
              setValue={setRecipients('cc')}
              onRoute={routeRecipients}
              onMove={moveRecipient}
              testid="compose-cc"
              boostAccountId={selectedAccountId}
            />

            {/* BCC */}
            <RecipientField
              name="bcc"
              label={t('compose.bcc')}
              placeholder={t('compose.bccExampleCom')}
              value={formData.bcc}
              setValue={setRecipients('bcc')}
              onRoute={routeRecipients}
              onMove={moveRecipient}
              testid="compose-bcc"
              boostAccountId={selectedAccountId}
            />
            </Copies>

            {/* Subject */}
            <div className="flex items-center gap-2">
              <label className="w-16 flex-shrink-0 text-sm text-mail-text-muted">{t('compose.subject2')}</label>
              <input aria-label={t('compose.subject2')}
                type="text"
                name="subject"
                data-testid="compose-subject"
                value={formData.subject}
                onChange={handleChange}
                onKeyDown={(e) => {
                  if (e.key === 'Tab' && !e.shiftKey) {
                    const editor = editorRef.current;
                    if (editor?.chain) {
                      e.preventDefault();
                      editor.chain().focus(signatureCaretPos(editor.state.doc) ?? 'start').run();
                    }
                  }
                }}
                placeholder={t('compose.subject')}
                spellCheck={spellcheckEnabled}
                className={`${privateInput} flex-1 bg-transparent text-mail-text placeholder-mail-text-muted
                          outline-none text-sm py-1`}
              />
            </div>
          </div>

          {/* AI Compose actions (Phase 6). Draft reply/action items/summarize
              need thread text, which only exists when replying/forwarding —
              a fresh compose only gets shorten/tone. */}
          <div className="px-5 py-1.5 border-b border-mail-border">
            <AiComposeActions
              actions={actionReplyTo ? ['draftReply', 'shorten', 'tone', 'actionItems', 'summarize'] : ['shorten', 'tone']}
              // Whose mail the text is: the account this draft leaves from, and
              // the account of the message being answered (whose body is the
              // thread text), which can differ once From is switched.
              accountIds={[...new Set([selectedAccountId, actionReplyTo ? (actionReplyTo._accountId || readingAccountId) : null].filter(Boolean))]}
              getThreadText={() => htmlToText(contextHtml || quotedHtml || '')}
              getDraftText={() => bodyText}
              onResult={(_actionId, text) => {
                // Through the editor's own chain, not the `content` prop —
                // RichTextEditor's external-sync effect applies that with
                // `addToHistory: false` (it exists for spellcheck/minimize
                // restores), which would make Ctrl+Z unable to bring back
                // whatever this action just replaced. Falls back to the prop
                // path only if the editor has not mounted yet, where there
                // is nothing to undo either way.
                const editor = editorRef.current;
                const html = textToHtml(text);
                // The answer took a while: focus is offered, not taken.
                if (editor?.chain) { editor.chain().setContent(html).run(); offerEditorFocus(editor); }
                else setFormData(prev => ({ ...prev, body: html }));
                setError(null);
              }}
            />
          </div>

          {/* Attachments */}
          {attachments.length > 0 && (
            <div data-testid="compose-attachments" className="px-5 py-3 border-b border-mail-border shrink-0">
              <div className="flex items-center gap-2 mb-2 text-sm text-mail-text-muted">
                <Paperclip size={14} />
                <span>{t('common.attachmentCountCap', { count: attachments.length })}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {attachments.map((att, index) => (
                  <AttachmentChip
                    key={index}
                    attachment={att}
                    onRemove={() => removeAttachment(index)}
                  />
                ))}
              </div>
            </div>
          )}
          
          <div className="flex flex-1 flex-col lg:flex-row">
          {/* Body — Rich Text Editor */}
          <div
            className={`compose-editor relative flex-1 flex flex-col ${dragging ? 'ring-2 ring-inset ring-mail-accent' : ''}`}
            data-testid="compose-body"
          >
            {dragging && (
              // pointer-events-none so the drop lands on the editor underneath —
              // ProseMirror's posAtCoords needs the real target.
              <div data-testid="compose-inline-dropzone-hint"
                   className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center pt-2">
                <span className="rounded-full bg-mail-accent-fill px-3 py-1 text-xs font-medium text-white shadow">
                  {t('compose.dropImagePlaceMessage')}
                </span>
              </div>
            )}
            <RichTextEditor
              autoGrow namedPictures
              content={formData.body}
              editorRef={editorRef}
              onFiles={addFiles}
              // Reply/replyAll: put the caret in the body instead of To
              // (RecipientField above skips data-autofocus for these modes).
              // Runs from TipTap's own onCreate, never during render, and again
              // when the body lands after the editor was built — see the
              // immediatelyRender note in RichTextEditor.jsx.
              placeCaret={(mode === 'reply' || mode === 'replyAll')
                ? (editor) => {
                  editor.commands.setTextSelection(signatureCaretPos(editor.state.doc) ?? Selection.atStart(editor.state.doc).from);
                  offerEditorFocus(editor);
                }
                : undefined}
              onUpdate={(html) => {
                if (terminalIntentRef.current) return;
                if (detaching) return;
                if (replyTemplateApplied.current) replyTemplateCurrentBody.current = html;
                setFormData(prev => ({ ...prev, body: html }));
                setError(null);
              }}
              placeholder={t('compose.writeMessage')}
            />
          </div>

          {/* Still mounted when its own onDrop is dispatched: the modal's
              onDropCapture resets `dragging` on the next task, never inside
              the drop's own dispatch. */}
          {dragging && (AttachmentDrop ? <AttachmentDrop addFiles={addFiles}>
            <Paperclip size={16} />{t('compose.dropHereAttachFile')}
          </AttachmentDrop> : <div
              data-testid="compose-attach-dropzone"
              onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
              onDrop={(e) => { e.preventDefault(); e.stopPropagation(); addFiles(Array.from(e.dataTransfer?.files || [])); }}
              className="mx-4 my-2 flex items-center justify-center gap-2 rounded-lg border-2 border-dashed
                         border-mail-accent/60 bg-mail-accent/5 py-3 text-sm text-mail-text-muted"
            >
              <Paperclip size={16} />
              <span>{t('compose.dropHereAttachFile')}</span>
            </div>
          )}

          </div>

          </div>
          
          {/* Error: pinned above the footer, never scrolled out of view. */}
          {(error || draftSaveError || draftOmitted || terminalState) && (
            <div data-testid="compose-error" role="alert"
                 className="px-4 py-2 bg-mail-danger/10 border-t border-mail-danger/20
                           text-mail-danger text-sm shrink-0">
              {terminalState === 'working' ? t('compose.draftCleanupWorking') : error || draftSaveError || t('compose.draftAttachmentsOmitted', { names: draftOmitted })}
              {!terminalState && preparationFailed && <button type="button" className="ml-3 underline" onClick={() => { setError(null); setPreparationRetry(value => value + 1); }}>{t('common.retry')}</button>}
              {!terminalState && draftSaveError && <button type="button" className="ml-3 underline" onClick={() => setDraftRetry(value => value + 1)}>{t('common.retry')}</button>}
              {!terminalState && error && error === t('compose.noSendFromAddress') && <button type="button" data-testid="compose-add-send-from" className="ml-3 underline" onClick={openAliases}>{t('compose.addSendFromAddress')}</button>}
            </div>
          )}
          {smimeProblem && <p role="status" data-testid="compose-smime-problem" className="px-5 py-1.5 text-xs text-mail-danger shrink-0">{smimeProblem}</p>}
          {/* Footer */}
          <div className="compose-footer flex items-center justify-between gap-3 px-5 py-3 border-t border-mail-border shrink-0">
            <div className="flex items-center gap-2">
              <input
                type="file"
                data-testid="compose-attach-input"
                ref={fileInputRef}
                onChange={handleFileSelect}
                multiple
                className="hidden"
              />
              <Button variant="ghost" icon size="md" className="hover:bg-mail-border"
                type="button"
                onClick={pickComposeFiles}
                title={t('compose.attachFiles')}
              >
                <Paperclip size={18} className="text-mail-text-muted" />
              </Button>
              {import.meta.env.ARIA_PHONE && <Popover open={!!attachMenu} onClose={() => setAttachMenu(null)} role="menu"
                data-testid="compose-attach-menu" style={attachMenu ?? undefined}>
                <MenuItem onClick={() => pickPhoneFiles('photos')}><ImageIcon size={14} />{t('mobile.compose.pickPhotos')}</MenuItem>
                <MenuItem onClick={() => pickPhoneFiles('files')}><Paperclip size={14} />{t('mobile.compose.pickFiles')}</MenuItem>
              </Popover>}
              <div className="relative" ref={templatesRef}>
                <Button variant="ghost" icon size="md" className="hover:bg-mail-border"
                  type="button"
                  data-testid="compose-templates-btn"
                  onClick={() => { setShowTemplates(v => !v); setSavingTemplate(false); }}
                  title={t('compose.templates')}
                >
                  <BookTemplate size={18} className="text-mail-text-muted" />
                </Button>
                {showTemplates && (
                  <div className="absolute bottom-full left-0 mb-1 w-64 bg-mail-surface border border-mail-border
                                  rounded-lg z-50 overflow-hidden">
                    {emailTemplates.length > 0 && (
                      <div className="max-h-48 overflow-y-auto">
                        {emailTemplates.map(t => (
                          <button
                            key={t.id}
                            type="button"
                            data-testid="compose-template-item"
                            onClick={() => insertTemplate(t)}
                            className="w-full text-left px-3 py-2 text-sm text-mail-text
                                      hover:bg-mail-surface-hover transition-colors truncate"
                          >
                            {t.name}
                          </button>
                        ))}
                      </div>
                    )}
                    {emailTemplates.length === 0 && (
                      <div data-testid="compose-templates-empty" className="px-3 py-2 text-xs text-mail-text-muted">
                        {t('compose.noTemplatesYet')}
                      </div>
                    )}
                    <div className="border-t border-mail-border">
                      {savingTemplate ? (
                        <div className="flex items-center gap-1 p-2">
                          <input
                            aria-label={t('compose.templateName')}
                            type="text"
                            data-testid="compose-template-name"
                            value={templateName}
                            onChange={(e) => setTemplateName(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleSaveTemplate(); } }}
                            placeholder={t('compose.templateName')}
                            autoFocus
                            className="flex-1 min-w-0 bg-transparent text-sm text-mail-text placeholder-mail-text-muted
                                      outline-none border border-mail-border rounded px-2 py-1"
                          />
                          <button
                            type="button"
                            data-testid="compose-template-save"
                            onClick={handleSaveTemplate}
                            disabled={!templateName.trim()}
                            className="px-2 py-1 text-xs bg-mail-accent-fill text-white rounded
                                      hover:bg-mail-accent-hover disabled:opacity-50 transition-colors"
                          >
                            {t('common.save')}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          data-testid="compose-template-save-as"
                          onClick={() => setSavingTemplate(true)}
                          className="w-full text-left px-3 py-2 text-sm text-mail-accent-text
                                    hover:bg-mail-surface-hover transition-colors"
                        >
                          {t('compose.saveTemplate')}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
              {smimeOffered && <SmimeToggles smime={smime} onChange={setSmime} disabled={sending} />}
              {remindOffered && (
                <RemindIfNoReply days={remindDays} onChange={setRemindDays}
                  isPremium={() => hasPremiumAccess(billingProfile)} onUpgrade={upgrade} disabled={sending} />
              )}
            </div>

            <SendPlanNote plan={sendPlan} draft={scheduleDraft} onClear={() => setSendPlan(null)} />
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="compose-discard"
                onClick={confirmClose}
                className="px-4 py-2 text-mail-danger hover:opacity-80
                          transition-opacity text-sm"
              >
                {t('common.discard')}
              </button>
              <button
                type="submit"
                data-testid="compose-send"
                data-plan={sendPlan?.kind || ''}
                disabled={sending || !preparationReady}
                title={t('compose.sendShiftEnter')}
                className="flex items-center gap-2 px-4 py-2 bg-mail-accent-fill
                          hover:bg-mail-accent-hover disabled:opacity-50
                          text-white font-medium rounded-lg transition-all text-sm"
              >
                {sending ? (
                  <>
                    <Loader size={16} className="animate-spin" />
                    {t('compose.sending')}
                  </>
                ) : sendPlan ? (
                  <>
                    <Clock size={16} />
                    {t('compose.scheduleSend')}
                  </>
                ) : (
                  <>
                    <Send size={16} />
                    {t('compose.send')}
                  </>
                )}
              </button>
              <div className="relative" ref={scheduleRef}>
                <button
                  type="button"
                  data-testid="compose-schedule-toggle"
                  disabled={sending}
                  title={t('compose.later.title')}
                  aria-label={t('compose.later.title')}
                  aria-expanded={showSchedulePicker}
                  onClick={() => {
                    // The panel hangs left from this button inside compose-main,
                    // which clips: with a reply's context pane open that can be
                    // ~320px, less than the panel wants. Never wider than the room.
                    const main = scheduleRef.current?.closest('[data-testid="compose-main"]');
                    const room = main ? scheduleRef.current.getBoundingClientRect().right - main.getBoundingClientRect().left - 8 : 0;
                    setScheduleMaxWidth(room > 0 ? room : undefined);
                    // Opens on what is armed, so a second look edits it.
                    if (!showSchedulePicker) {
                      setLaterTab(sendPlan?.kind || 'in');
                      setDelayMinutes(sendPlan?.kind === 'in' ? sendPlan.minutes : 0);
                    }
                    setShowSchedulePicker(v => !v);
                  }}
                  className="flex items-center justify-center px-2 py-2 bg-mail-accent-fill
                            hover:bg-mail-accent-hover disabled:opacity-50
                            text-white rounded-lg transition-all"
                >
                  <ChevronRight size={16} className={showSchedulePicker ? '-rotate-90 transition-transform' : 'rotate-90 transition-transform'} />
                </button>
                {showSchedulePicker && (() => {
                  // Send later's choices: a panel over the button on a wide
                  // window, a bottom sheet on a phone (PanelSheet).
                  const later = (
                  <>
                    <TabBar label={t('compose.later.title')} value={laterTab} onChange={setLaterTab}
                      tabs={[['in', t('compose.later.tabIn')], ['at', t('compose.later.tabAt')]].map(([key, label]) => ({ id: key, label, testId: `compose-later-tab-${key}` }))} />
                    {laterTab === 'in' ? <>
                      <DelayPicker minutes={delayMinutes} onChange={setDelayMinutes}
                        max={premium ? MAX_DELAY_MINUTES : FREE_DELAY_MINUTES} />
                      {!premium && (
                        <p data-testid="compose-later-free" className="text-xs text-mail-text-muted">
                          {t('scheduled.premium.freeDelay')}{' '}
                          <button type="button" data-testid="compose-later-upgrade" onClick={upgrade}
                            className="text-mail-accent-text hover:underline">
                            {t('common.upgrade')}
                          </button>
                        </p>
                      )}
                    </> : schedulePremium ? <>
                    <SchedulePicker
                      localTime={scheduleDraft.localTime}
                      tz={scheduleDraft.tz}
                      onChange={(next) => setScheduleDraft(d => ({ ...next, tzPicked: d.tzPicked || next.tz !== d.tz }))}
                      testIdPrefix="compose-schedule"
                      tzNote={tzSuggestion?.tz !== scheduleDraft.tz || tzSuggestion.address !== suggestAddress ? null
                        : tzSuggestion.source === 'email'
                        ? t('scheduled.picker.suggestedFromEmail', { name: tzSuggestion.name, offset: tzSuggestion.offset })
                        : t('scheduled.picker.suggestedLastUsed', { name: tzSuggestion.name })}
                    />
                    <ScheduledSendNotice />
                    </> : (
                      <div data-testid="compose-schedule-locked" className="space-y-2">
                        <p className="text-xs text-mail-text">{t('scheduled.premium.upsell')}</p>
                        <p className="text-xs text-mail-text-muted">{t('scheduled.premium.freeDelay')}</p>
                        <div className="flex justify-end pt-1">
                          <button type="button" data-testid="compose-schedule-upgrade" onClick={upgrade}
                            className="px-3 py-1.5 text-sm bg-mail-accent-fill hover:bg-mail-accent-hover
                                      text-white font-medium rounded-lg transition-all">
                            {t('common.upgrade')}
                          </button>
                        </div>
                      </div>
                    )}
                    {(laterTab === 'in' || schedulePremium) && (
                    <div className="flex justify-end gap-2 pt-1">
                      <button type="button" data-testid="compose-schedule-cancel"
                        onClick={() => setShowSchedulePicker(false)}
                        className="px-3 py-1.5 text-sm text-mail-text-muted hover:text-mail-text transition-colors">
                        {t('common.cancel')}
                      </button>
                      <button type="button" data-testid="compose-schedule-submit"
                        disabled={sending || (laterTab === 'in' ? delayMinutes <= 0
                          : !scheduleDraft.localTime || isPastLocalTime(scheduleDraft.localTime, scheduleDraft.tz) || tooFarToSchedule(scheduleDraft.localTime, scheduleDraft.tz))}
                        onClick={() => {
                          // Arms Send, sends nothing: the button and the line
                          // under it now say when it goes.
                          setSendPlan(laterTab === 'in' ? { kind: 'in', minutes: delayMinutes } : { kind: 'at' });
                          setShowSchedulePicker(false);
                          setError(null);
                        }}
                        className="px-3 py-1.5 text-sm bg-mail-accent-fill hover:bg-mail-accent-hover
                                  disabled:opacity-50 text-white font-medium rounded-lg transition-all">
                        {t('scheduled.compose.submit')}
                      </button>
                    </div>
                    )}
                  </>
                  );
                  const panel = (
                  <div style={{ maxWidth: scheduleMaxWidth }}
                    data-testid="compose-schedule-panel"
                    className="absolute bottom-full right-0 mb-1 w-[26rem] bg-mail-surface border border-mail-border
                                  rounded-lg z-50 p-3 space-y-2">
                    <div className="text-sm font-medium text-mail-text">{t('compose.later.title')}</div>
                    {later}
                  </div>
                  );
                  return PanelSheet
                    ? <PanelSheet title={t('compose.later.title')} panel={panel} onClose={() => setShowSchedulePicker(false)}>
                        <div data-testid="compose-schedule-panel" className="space-y-2">{later}</div>
                      </PanelSheet>
                    : panel;
                })()}
              </div>
            </div>
          </div>
          </form>
          </div>

          {contextHtml && showContext && !contextCollapsed && <>
            <button
              type="button"
              data-testid="compose-resize"
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={t('compose.resizeOriginalPanel')}
              aria-valuemin={Math.round(layoutWidth * 0.1)}
              aria-valuemax={Math.round(layoutWidth * 0.9)}
              aria-valuenow={effectiveContextWidth}
              onPointerDown={event => {
                contextDragRef.current = { id: event.pointerId, x: event.clientX, width: effectiveContextWidth };
                event.currentTarget.setPointerCapture?.(event.pointerId);
              }}
              onPointerMove={event => {
                const drag = contextDragRef.current;
                if (!drag || drag.id !== event.pointerId) return;
                drag.split = clampSplit((drag.width + drag.x - event.clientX) / layoutWidth);
                setContextSplit(drag.split);
              }}
              // Remembered once, where the drag ends, not on every move.
              onPointerUp={() => {
                const split = contextDragRef.current?.split;
                contextDragRef.current = null;
                if (split) chooseContextSplit(split);
              }}
              onPointerCancel={() => { contextDragRef.current = null; }}
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
                event.preventDefault();
                chooseContextSplit(clampSplit((effectiveContextWidth + (event.key === 'ArrowLeft' ? -20 : 20)) / layoutWidth));
              }}
              className="w-1.5 shrink-0 cursor-col-resize touch-none bg-mail-border hover:bg-mail-accent focus:outline-none focus:bg-mail-accent"
            />
            <aside
              data-testid="compose-context"
              style={{ width: effectiveContextWidth }}
              className="shrink-0 flex flex-col min-h-0 overflow-hidden border-l border-mail-border compose-context-aside"
            >
              <div className="flex shrink-0 items-center justify-end">
                <OriginalThemeToggle dark={originalDark} onToggle={() => setOriginalDarkOverride(!originalDark)} />
                {!import.meta.env.ARIA_PHONE && <Button variant="ghost" icon size="sm" onClick={openOriginalWindow}
                  title={originalDetached ? t('compose.focusOriginalWindow') : t('compose.detachOriginal')}
                  aria-label={originalDetached ? t('compose.focusOriginalWindow') : t('compose.detachOriginal')}
                  data-testid="compose-original-detach"><ExternalLink size={16} className="text-mail-text-muted" /></Button>}
              </div>
              <div className="review-segments flex shrink-0 items-center gap-1 px-4 pb-2">
                {[{ ratio: 0.5, label: '50/50', testid: 'compose-split-half', Icon: Columns }, { ratio: 0.25, label: '75/25', testid: 'compose-split-quarter', Icon: PanelRight }].map(({ ratio, label, testid, Icon }) => (
                  <button key={label} type="button" data-testid={testid}
                    aria-pressed={contextSplit === ratio}
                    aria-label={t('compose.splitRatio', { ratio: label })}
                    title={t('compose.splitRatio', { ratio: label })}
                    onClick={() => chooseContextSplit(ratio)}
                    className={`rounded p-1.5 transition-colors ${contextSplit === ratio ? 'bg-mail-accent/15 text-mail-accent-text' : 'text-mail-text-muted hover:bg-mail-surface-hover hover:text-mail-text'}`}
                  ><Icon size={14} aria-hidden="true" /></button>
                ))}
              </div>
              {originalThread ? (
                // ThreadView scrolls itself: its list is the virtualizer's scroll element.
                <div data-testid="compose-context-panel" className="flex-1 min-h-0 flex flex-col overflow-hidden">
                  <div data-testid="compose-quoted" className="flex-1 min-h-0 flex flex-col">
                    <Suspense fallback={null}>
                      <OriginalThreadView thread={originalThread.thread} openEmailKey={originalThread.openKey} readOnly emailThemeDark={originalDark} />
                    </Suspense>
                  </div>
                </div>
              ) : (
                <div data-testid="compose-context-panel" className="flex-1 min-h-0 overflow-y-auto px-4 pb-3">
                  <div data-testid="compose-quoted" className="pt-2">
                    <OriginalFrame html={shownContextHtml} dark={originalDark} title={t('compose.originalMessage')} message={actionReplyTo} />
                  </div>
                </div>
              )}
            </aside>
          </>}
          </div>
          {!detached && (
            <button
              type="button"
              data-testid="compose-window-resize"
              role="separator"
              tabIndex={0}
              aria-label={t('compose.resizeWindow')}
              onKeyDown={resizeComposeWindow}
              className="compose-window-resize"
            ><span aria-hidden="true">↘</span></button>
          )}
      </motion.div>

      {/* Mentioned an attachment, attached nothing. */}
      <Dialog
        open={showAttachmentReminder}
        onClose={() => { invalidate(); setShowAttachmentReminder(false); }}
        role="alertdialog"
        size="sm"
        panelBg="bg-mail-surface"
        data-testid="compose-attachment-reminder"
        title={t('compose.attachmentReminder.title')}
        description={t('compose.attachmentReminder.description')}
        footer={
          <div className="flex justify-end gap-2 w-full">
            <Button variant="ghost" data-testid="compose-attachment-reminder-send"
              onClick={() => { setShowAttachmentReminder(false); handleSend(null, true); }}>
              {t('compose.attachmentReminder.sendAnyway')}
            </Button>
            <Button variant="primary" data-autofocus data-testid="compose-attachment-reminder-attach"
              onClick={() => { invalidate(); setShowAttachmentReminder(false); pickComposeFiles(); }}>
              {t('compose.attachmentReminder.attach')}
            </Button>
          </div>
        }
      />

      {/* Attachments over what a Graph or JMAP account's server takes. */}
      <Dialog
        open={sizeWarningLimit != null}
        onClose={() => { invalidate(); setSizeWarningLimit(null); }}
        role="alertdialog"
        size="sm"
        panelBg="bg-mail-surface"
        data-testid="compose-size-warning"
        title={t('compose.sizeWarning.title')}
        description={t('compose.sizeWarning.description', { limit: sizeLabel(t, sizeWarningLimit ?? 0) })}
        footer={
          <div className="flex justify-end gap-2 w-full">
            <Button variant="ghost" data-testid="compose-size-warning-send"
              onClick={() => { setSizeWarningLimit(null); handleSend(null, true); }}>
              {t('compose.sizeWarning.sendAnyway')}
            </Button>
            <Button variant="primary" data-autofocus data-testid="compose-size-warning-back"
              onClick={() => { invalidate(); setSizeWarningLimit(null); }}>
              {t('compose.sizeWarning.back')}
            </Button>
          </div>
        }
      />

      {/* Above the compose window it belongs to. */}
      <DiscardDialog open={showDiscardDialog} scheduled={!!initialData?._editScheduledId} empty={!maySaveDraft} onCancel={cancelDiscard}
        onDiscard={() => { setShowDiscardDialog(false); closeDiscarding(); }} onKeep={() => { void keepDraft(); }} />
    </motion.div>
  );
}
