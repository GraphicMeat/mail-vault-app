import { ListHeaderActions, ListToolbar, ListEditBar } from '../ui/mail/ListActions';
import { MobileInboxTip } from '../ui/mail/MobileLearning.jsx';
import { DeskStorage, ActiveFilters, useListFilters } from '../ui/mail/ListTools.jsx';
import { useShownMail, listCount } from '../ui/mail/VisibleMail.js';
import { DateSelection } from '../ui/mail/DateSelection.jsx';
import { SenderSelection } from '../ui/mail/SenderSelection.jsx';
import { ReviewMailList, GroupCell, SenderCollection } from './ui/primitives.js';
import React, { memo, useState, useCallback, useRef, useEffect, useMemo } from 'react';
import ReactDOM from 'react-dom';
import { useMailStore } from '../stores/mailStore';
import { useAccountStore } from '../stores/accountStore';
import { useMessageListStore } from '../stores/messageListStore';
import { useSelectionStore } from '../stores/selectionStore';
import { useSyncStore } from '../stores/syncStore';
import { selectionKey, emailScopeKey, viewOwnAddresses } from '../stores/slices/unifiedHelpers';
import { mergesSentIntoThreads } from '../utils/sentFolder';
import { useUiStore } from '../stores/uiStore';
import { FolderTabs } from './FolderTabs';
import { EmailListSkeleton } from './EmailListSkeleton';
import { useViewStore, viewLabel, viewFolderLabel, effectiveViewConfig, viewDefaults, viewPresentationStamp } from '../stores/viewStore';
import { ViewAttachmentsDownload, useTimelineDownload, PeriodDownloadButtons } from './ViewAttachmentsDownload';
import { useSearchStore } from '../stores/searchStore';
import { useSettingsStore, getAccountInitial, getAccountColor, hashColor, normalizeListPreviewLines } from '../stores/settingsStore';
import { rowStamp, groupBySender, getSenderName, filterUnread, threadRowMembers } from '../utils/emailParser';
import { getLinkAlertLevel, getAlertsForEmails } from '../services/bodyScan';
import { listRowGround } from '../utils/listRowGround';
import { decodeImapUtf7 } from '../utils/imapUtf7';
import { localFolderLeaf } from '../utils/localMailbox.js';
import { formatCount } from '../utils/formatCount';
import { LinkAlertIcon } from './LinkAlertIcon';
import { SenderAlertIcon, getSenderAlertLevel } from './SenderAlertIcon';
import { motion, AnimatePresence } from 'framer-motion';
import { formatEmailDate } from '../utils/dateFormat';
import { SearchBar } from './SearchBar';
import { ExplorerView } from './ExplorerView';
import { ViewUnavailableState } from './ViewUnavailableState';
import { LEGEND_ENTRIES } from './email/stateLegend.jsx';
import { RecipientHeader } from './email/RecipientHeader';
import { groupsByRecipient } from '../utils/recipientGroups';
import { useRecipientGroups, useViewFieldGroup } from '../hooks/emailList/useViewGrouping';
import { DateScrubber, MonthHeader, MONTH_HEADER_H, useDateScrubber, useMonthBuckets } from './email/DateScrubber';
import { bucketAtIndex, firstRowOfMonth } from '../utils/dateBuckets';
import {
  RefreshCw,
  HardDrive,
  Cloud,
  ServerOff,
  Paperclip,
  Archive,
  X,
  Layers,
  Search,
  MessageSquare,
  Mail,
} from 'lucide-react';
import { BulkOperationsModal } from './BulkOperationsModal';
import { FollowUpPinnedRows } from './FollowUpPinnedRows';
import { LifecyclePinnedRows } from './LifecyclePinnedRows';
import { useListTipBands } from './LifecycleListRows';
import { DeleteConfirmModal } from './DeleteConfirmModal';
import { BulkSelectionBubble } from './BulkSelectionBubble';
import { BulkOperationProgress } from './BulkOperationProgress';
import { useVirtualizer } from '@tanstack/react-virtual';
import { EmailRow, CompactEmailRow, listRowHeight } from './EmailRow';
import { ThreadRow, CompactThreadRow } from './ThreadRow';
import { RowQuickActions } from './RowQuickActions';
import { useMenuAtPointer } from '../hooks/useMenuAtPointer';
import { SwipeBackdrop } from './SwipeBackdrop';
import { useRowSwipe } from '../hooks/useRowSwipe';
import { TagChips } from './TagChips';
import { ConnectedStateIcon, StateTooltip } from './email/MessageStateIcon';
import { t, useT } from '../i18n/index.js';
import { formatPurgeEverywhereOutcome } from '../utils/purgeOutcome';
import { cleanPreviewText } from '../utils/previewText';
import { Private } from './privacy/Private';
import { unifiedFolderName } from './sidebar/UnifiedFolderList';
import { usePrivateAttr } from '../hooks/usePrivacy';
import { useDeferredThreads } from '../hooks/emailList/useDeferredThreads';
import { useThreadedDisplay } from '../hooks/emailList/useThreadedDisplay';
import { useRowAppearance } from '../hooks/emailList/useRowAppearance';
import { useBulkActions } from '../hooks/emailList/useBulkActions';
import { useRowMenuState } from '../hooks/emailList/useRowMenuState';
import { useSenderAccordion } from '../hooks/emailList/useSenderAccordion';
import { useListHeaderMetrics } from '../hooks/emailList/useListHeaderMetrics';
import { useRowSelection } from '../hooks/emailList/useRowSelection';
import { useSelectAll } from '../hooks/emailList/useSelectAll';
import { useSenderVirtualizer } from '../hooks/emailList/useSenderVirtualizer';
import { useSenderFlatItems } from '../hooks/emailList/useSenderFlatItems';
import { useListScrollEffects } from '../hooks/emailList/useListScrollEffects';
import { usePullToRefresh } from '../hooks/emailList/usePullToRefresh';

// One identity for "no siblings", so the memo below keeps a stable result
// while nothing is open and the rows it feeds do not all repaint.
const EMPTY_SET = Object.freeze(new Set());
const ROW_HEIGHT_DEFAULT = listRowHeight(false);

// Order-sensitive 32-bit digest of a row list's uids, for cache keys that
// length and end uids cannot tell apart. One pass, far cheaper than the
// threading it saves.
function uidDigest(rows) {
  let h = 0;
  for (const e of rows) h = (Math.imul(h, 31) + (e.uid | 0)) | 0;
  return h;
}

export { formatPurgeEverywhereOutcome };

import { formatArchiveBackupDeleteOutcome, formatListCount, MailboxHeaderSummary, MailboxCustodyStatus } from './email/MailboxSummary';
export { formatArchiveBackupDeleteOutcome, formatListCount, MailboxHeaderSummary, MailboxCustodyStatus };

export { confirmationReturnTarget } from '../hooks/emailList/useRowMenuState';

// A sender-view message row mounts its quick actions the way EmailRow does:
// only while hovered or focused, or while a menu opened from them is up.
function LiveRowShell({ renderActions, children }) {
  const [, { onPointerEnter, onPointerLeave, onFocus, onBlur }, live] = useMenuAtPointer();
  const [busy, setBusy] = useState(false);
  return (
    <div className="relative group w-full h-full" onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave} onFocus={onFocus} onBlur={onBlur}>
      {children}
      {(live || busy) && renderActions(setBusy)}
    </div>
  );
}

function EmailListComponent({ stacked = false, onOpenMail }) {
  const t = useT();
  const pa = usePrivateAttr();
  // Individual selectors — component only re-renders when these specific fields change
  const loading = useSyncStore(s => s.loading);
  const loadingMore = useSyncStore(s => s.loadingMore);
  const activeMailbox = useAccountStore(s => s.activeMailbox);
  const mailboxScope = useAccountStore(s => s.mailboxScope);
  const activeAccountId = useAccountStore(s => s.activeAccountId);
  const localTitle = useAccountStore(s => localFolderLeaf(s, s.activeMailbox));
  const viewMode = useUiStore(s => s.viewMode);
  const totalEmails = useMessageListStore(s => s.totalEmails);
  const selectedEmailId = useSelectionStore(s => s.selectedEmailId);
  const [datesOpen, setDatesOpen] = useState(false);
  const [editingList, setEditingList] = useState(datesOpen);
  const selectedEmailIds = useSelectionStore(s => s.selectedEmailIds);
  const loadedMessages = useMessageListStore(s => s.sortedEmails);
  const sentEmails = useMessageListStore(s => s.sentEmails);
  const hasMoreEmails = useMessageListStore(s => s.hasMoreEmails);
  const unreadOnly = useUiStore(s => s.unreadOnly);
  // Messages read earlier in this filter session — they stay on screen until
  // the filter is toggled. See uiSlice's `unreadKeep`.
  const unreadKeep = useUiStore(s => s.unreadKeep);
  const toggleUnreadOnly = useUiStore(s => s.toggleUnreadOnly);
  const searchActive = useSearchStore(s => s.searchActive);
  // Set by a lesson's Show more and by the Explorer's "Search whole mailbox": this search shows in
  // the List (see isExplorer below).
  const searchWantsList = useSearchStore(s => !!s.searchInList);
  const [showSearch, setShowSearch] = useState(false);
  const activeView = useViewStore(s => s.views.find(view => view.id === s.activeViewId) || null);
  // Why the open view could not be worked out (the index is rebuilding, off
  // or closed), or null. Said in place of the rows, not as an empty list.
  const viewUnavailable = useViewStore(s => (s.activeViewId ? s.unavailableReason : null));
  // A view runs on the daemon. Until its rows land, everything the list holds
  // belongs to the folder behind it, so none of that may be drawn as the view.
  const viewLoading = useViewStore(s => !!s.activeViewId && s.loading);
  // What the open view holds, from the daemon: the rows on screen are one page.
  // Narrowed to one of its folders, it is that folder's count.
  const viewTotal = useViewStore(s => {
    if (!s.activeViewId) return undefined;
    if (s.activeFolderKey) return s.viewFolders?.find(folder => folder.key === s.activeFolderKey)?.count;
    return s.counts[s.activeViewId];
  });
  const closeView = useViewStore(s => s.closeView);
  // "Hide view mail" is a folder's switch: inside a view the view's rows are
  // the point, and with no views there is nothing for it to hide.
  const viewCount = useViewStore(s => s.views.length);

  const activeViewId = useViewStore(s => s.activeViewId);
  useEffect(() => { if (activeViewId) setShowSearch(false); }, [activeViewId]);
  const activeViewFolder = useViewStore(s => (s.activeFolderKey && s.viewFolders?.find(folder => folder.key === s.activeFolderKey)) || null);
  const hideToggleOffered = !activeViewId && viewCount > 0;
  const hideViewMail = useSettingsStore(s => s.hideViewMail);

  const hits = useSearchStore(s => s.searchResults);
  const { extra, setExtra, sortedEmails, searchResults } =
    useListFilters(loadedMessages, hits, activeAccountId, activeMailbox, activeViewId);

  const searchRun = useSearchStore(s => s.activeSearchId);
  const searchHasAttachments = useSearchStore(s => !!s.searchFilters?.hasAttachments);
  const flagSeq = useUiStore(s => s._flagSeq);
  const archivedSize = useMessageListStore(s => s.archivedEmailIds.size);
  const archivedEmailIds = useMessageListStore(s => s.archivedEmailIds);
  // Actions (stable references — never cause re-renders)
  const loadEmails = useMessageListStore(s => s.loadEmails);
  const loadMoreEmails = useMessageListStore(s => s.loadMoreEmails);
  const selectEmail = useSelectionStore(s => s.selectEmail);
  const selectEmailRow = useCallback((key, email, mailbox = email._mailbox, source = email.source) =>
    selectEmail(key, source, mailbox, null, email), [selectEmail]);
  // One callback for every row (the row passes its own message): an inline
  // closure per row is a new prop each render and defeats the rows' React.memo.
  const openEmailRow = useCallback((key, source, mailbox, email) =>
    selectEmail(key, source, mailbox, null, email), [selectEmail]);
  const selectThread = useSelectionStore(s => s.selectThread);
  const syncSelectedThread = useSelectionStore(s => s.syncSelectedThread);
  const selectedThread = useSelectionStore(s => s.selectedThread);
  const setEmailsSelected = useSelectionStore(s => s.setEmailsSelected);
  const setSelection = useSelectionStore(s => s.setSelection);
  const clearSelection = useSelectionStore(s => s.clearSelection);
  const clearSearch = useSearchStore(s => s.clearSearch);
  const getChatEmails = useMessageListStore(s => s.getChatEmails);
  const getSentMailboxPath = useMessageListStore(s => s.getSentMailboxPath);
  const refreshBackedUpUids = useMessageListStore(s => s.refreshBackedUpUids);
  // Whether this list threads Sent in: an account's INBOX, or All inboxes
  // showing INBOX (every account's INBOX at once).
  const mergesSent = useAccountStore(mergesSentIntoThreads);
  const accounts = useAccountStore(s => s.accounts);
  const sendAsAddresses = useSettingsStore(s => s.sendAsAddresses);
  const aliases = useSettingsStore(s => s.aliases);
  const hiddenAccounts = useSettingsStore(s => s.hiddenAccounts);
  // "You", for sender grouping: the login, default From and aliases of the
  // account on screen. All inboxes holds every visible account's mail, so a
  // reply from any of them is yours, not a correspondent's.
  const userAddress = useMemo(
    () => viewOwnAddresses({ accounts, activeAccountId, activeMailbox }, sendAsAddresses, hiddenAccounts, aliases),
    [activeMailbox, accounts, activeAccountId, sendAsAddresses, hiddenAccounts, aliases],
  );

  // Shared row props — subscribed once in parent, passed to all rows via props
  const saveEmailLocally = useAccountStore(s => s.saveEmailLocally);
  const removeLocalEmail = useAccountStore(s => s.removeLocalEmail);
  const removeLocalEmails = useAccountStore(s => s.removeLocalEmails);
  const deleteEmailFromServer = useAccountStore(s => s.deleteEmailFromServer);
  const saveEmailsLocally = useAccountStore(s => s.saveEmailsLocally);
  const toggleFlagged = useAccountStore(s => s.toggleFlagged);
  const unifiedInbox = useAccountStore(s => s.unifiedInbox);
  const unifiedGroup = useAccountStore(s => s.unifiedGroup);
  const unifiedFolder = useAccountStore(s => s.unifiedFolder);
  const accountColors = useSettingsStore(s => s.accountColors);
  // Stable actions ref — object identity doesn't change unless actions change (they don't)
  const rowActions = useMemo(() => ({ saveEmailLocally, removeLocalEmail, removeLocalEmails, deleteEmailFromServer, saveEmailsLocally, toggleFlagged }), [saveEmailLocally, removeLocalEmail, removeLocalEmails, deleteEmailFromServer, saveEmailsLocally, toggleFlagged]);

  const emailListStyle = useSettingsStore(s => s.emailListStyle);
  const previewLines = useSettingsStore(s => normalizeListPreviewLines(s.listPreviewLines));
  const listDensity = useSettingsStore(s => s.listDensity);
  const globalGrouping = useSettingsStore(s => s.emailListGrouping);
  const emailListView = useSettingsStore(s => s.emailListView);
  const setEmailListView = useSettingsStore(s => s.setEmailListView);
  const listTimelineVisible = useSettingsStore(s => s.listTimelineVisible);
  const setListTimelineVisible = useSettingsStore(s => s.setListTimelineVisible);
  // While a view is open, list mode, explorer grouping and timeline belong to
  // that view: a change is kept for it alone (reopening it, from another view
  // or mailbox, shows it as it was left) and never written into the global
  // settings, so closing the view leaves those exactly as they were.
  const viewOverrides = useSettingsStore(s => s.viewOverrides);
  const setViewOverride = useSettingsStore(s => s.setViewOverride);
  const clearViewOverride = useSettingsStore(s => s.clearViewOverride);
  const viewConfig = activeView ? effectiveViewConfig(activeView, { emailListView, viewOverrides }) : null;
  const overrideView = patch => setViewOverride(activeView.id, viewPresentationStamp(activeView.def), patch,
    viewDefaults(activeView, { emailListView }));

  const byRecipient = groupsByRecipient(activeView?.def?.group);
  // A view grouped by recipient is that list, not the app's Senders.
  const defaultGrouping = byRecipient ? 'chronological' : globalGrouping;
  const savedSenderOrder = activeView && viewOverrides?.[activeView.id];
  const emailListGrouping = (savedSenderOrder?.stamp === viewPresentationStamp(activeView?.def)
    && savedSenderOrder?.listGrouping) || defaultGrouping;
  if (viewConfig && emailListGrouping !== defaultGrouping) viewConfig.overridden = true;
  const timelineVisible = viewConfig ? viewConfig.timeline : listTimelineVisible;
  const toggleTimelineVisible = () => {
    if (activeView) overrideView({ timeline: !timelineVisible });
    else setListTimelineVisible(!listTimelineVisible);
  };
  const setListView = mode => (activeView ? overrideView({ listView: mode }) : setEmailListView(mode));
  const viewGrouping = viewConfig?.grouping || null;
  // A search opened in the List (`searchInList`: a lesson's Show more, the Explorer's "Search whole
  // mailbox") shows there while it lasts, and its box while it is still being typed; the saved
  // choice is never written, so the Explorer comes back once the search is cleared.
  const searchInList = searchWantsList && (searchActive || showSearch);
  const isExplorer = (viewConfig ? viewConfig.listView : searchInList ? 'list' : emailListView) === 'explorer';
  // The Explorer has no search box: back in it (the search cleared), none is left open for the List.
  useEffect(() => { if (isExplorer) setShowSearch(false); }, [isExplorer]);
  // The Explorer's "Search whole mailbox" and the header's Search there: leaving the view, as
  // a lesson's Show more, the List for this search only (`searchInList`).
  const searchMailbox = () => {
    if (activeView) closeView();
    useSearchStore.getState().setSearchInList?.(true); setShowSearch(true);
  };
  const viewFieldGroup = useViewFieldGroup(activeView?.def, activeAccountId);
  const explorerContext = useMemo(() => ({ activeAccountId, activeMailbox, viewMode, unifiedInbox, unifiedGroup, mailboxScope }),
    [activeAccountId, activeMailbox, viewMode, unifiedInbox, unifiedGroup, mailboxScope]);

  const setGlobalGrouping = useSettingsStore(s => s.setEmailListGrouping);
  const setEmailListGrouping = mode => activeView
    ? setViewOverride(activeView.id, viewPresentationStamp(activeView.def), { listGrouping: mode }, { listGrouping: defaultGrouping })
    : setGlobalGrouping(mode);
  const threadMode = useSettingsStore(s => s.threadMode);
  const emailRowHighlight = useSettingsStore(s => s.emailRowHighlight);
  const threadSortOrder = useSettingsStore(s => s.threadSortOrder);
  const layoutMode = useSettingsStore(s => s.layoutMode);
  const [narrowList, setNarrowList] = useState(false);
  const isCompact = emailListStyle === 'compact' || narrowList;
  // Every row the same height for a given N, whether or not its body has been
  // indexed yet: the virtualizer places rows by arithmetic, never by measuring.
  // Density is part of that arithmetic, so the rows and their slots agree.
  // Keep the native phone's larger type in sync with phone.css and virtual offsets.
  const textScale = useSettingsStore(s => s.textScale);
  const phoneRows = ReviewMailList && !isExplorer && typeof document !== 'undefined' && document.documentElement.dataset.shell === 'mobile';
  const ROW_HEIGHT = phoneRows
    ? Math.ceil(((emailListStyle === 'compact' ? 50 : 25) + previewLines * 21) * (textScale || 1)) + (listDensity === 'compact' ? 10 : 18)
    : listRowHeight(ReviewMailList && !isExplorer ? emailListStyle === 'compact' : isCompact, previewLines, listDensity, !!ReviewMailList);
  const rowStyle = useMemo(() => ({ height: ROW_HEIGHT }), [ROW_HEIGHT]);
  const RowComponent = isCompact ? CompactEmailRow : EmailRow;

  // Same signal the sidebar's ConnectionErrorCard reads, so the empty
  // state and the account row can never disagree about reachability.
  const connectionStatus = useMailStore(s => s.connectionStatus);
  // Phone only (preview/workspace.js): mail of this folder older than the phone keeps.
  const olderOnServer = useMailStore(s => s.olderOnServer);
  const bulkModalOpen = useMailStore(s => s.bulkModalOpen);
  const openBulkModal = useMailStore(s => s.openBulkModal);
  const minimizeBulkModal = useMailStore(s => s.minimizeBulkModal);
  const bulkSession = useMailStore(s => s.bulkSession);
  const endBulkSession = useMailStore(s => s.endBulkSession);
  const { bulkOpProgress, setBulkOpProgress, handleBulkConfirm, handleBulkCancel } = useBulkActions({ formatArchiveBackupDeleteOutcome });

  // A bulk session is bound to the (account, mailbox, viewMode, unifiedGroup) it was opened
  // against. The modal never unmounts on minimize, so a session for Spam
  // would otherwise sit there picking up Sent's rows once the user navigates
  // away — activateAccount already clears selectedEmailIds on account/mailbox
  // switch for exactly this cross-mailbox-bleed reason; this keeps the
  // session in agreement with that instead of resurrecting a selection it
  // just cleared. viewMode is bound too: "All" means a different pool of
  // messages in local-only view than in server view, even for the same
  // mailbox, so toggling it invalidates a session just as surely as
  // switching folders does. A different unified group invalidates it too.
  useEffect(() => {
    if (!bulkSession?.active) return;
    if (bulkSession.accountId !== activeAccountId || bulkSession.mailbox !== activeMailbox || bulkSession.viewMode !== viewMode || (bulkSession.unifiedGroup ?? null) !== (unifiedGroup ?? null)) {
      endBulkSession();
    }
  }, [bulkSession, activeAccountId, activeMailbox, viewMode, unifiedGroup, endBulkSession]);

  // The mirror is scanned from exactly one place. Keying on archivedEmailIds is
  // what makes that enough for archive changes: all fourteen paths that load
  // archived state replace that Set, so account switch, folder switch, archive and unarchive
  // all land here without threading a call through any of them.
  // A group switch can change the scanned accounts without replacing the Set.
  useEffect(() => {
    refreshBackedUpUids();
  }, [activeAccountId, activeMailbox, unifiedInbox, unifiedGroup, archivedEmailIds, refreshBackedUpUids]);

  // Sender-grouped accordion state
  const [senderGroups, setSenderGroups] = useState(null);
  const senderGroupCacheRef = useRef({ fingerprint: null, groups: null });
  const { activeMenuRowId, setActiveMenuRowId, deleteConfirmation, savingRowIds, setSavingRowIds, startSaving, stopSaving, openRowMenu, closeRowMenu, handleRowActionStart, requestRowDelete } = useRowMenuState();
  const scrollContainerRef = useRef(null);
  // Two-finger trackpad swipes on the chronological list's rows (not the
  // sender grouping, not the explorer). The row is found under the pointer
  // through its virtual wrapper, the one element that carries `data-index`.
  const trackpadSwipeEnabled = useSettingsStore(s => s.trackpadSwipeEnabled);
  const swipe = useRowSwipe(scrollContainerRef, {
    enabled: !ReviewMailList && trackpadSwipeEnabled && !isExplorer && emailListGrouping !== 'sender',
    resolveRow: (el) => {
      // A daily tip shares its slot with the row under it: a swipe on the tip is no swipe at all.
      if (el?.closest?.('[data-lifecycle-row]')) return null;
      const wrapper = el?.closest?.('[data-index]');
      const row = wrapper && scrollContainerRef.current?.contains(wrapper) ? wrapper.querySelector('.virtual-row') : null;
      return row ? { index: Number(wrapper.dataset.index), row, wrapper } : null;
    },
  });
  useEffect(() => {
    const element = scrollContainerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setNarrowList(entry.contentRect.width < 480));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { expandedSender, setExpandedSender, expandedTopics, setExpandedTopics, expandedEmail, setExpandedEmail, focusedRow, setFocusedRow } = useSenderAccordion({ senderGroups, isExplorer, emailListGrouping, selectEmailRow });

  useEffect(() => {
    setFocusedRow(null);
    // Clear display row cache when grouping mode changes
    displayRowCache.current = { deferredThreads: null, rows: [], displayEmails: null };
  }, [emailListGrouping, threadMode]);

  // Skeleton transition — show lightweight placeholders during account/mailbox switches
  const [showSkeleton, setShowSkeleton] = useState(false);
  const prevViewRef = useRef({ accountId: activeAccountId, mailbox: activeMailbox });

  useEffect(() => {
    const prev = prevViewRef.current;
    if (prev.accountId !== activeAccountId || prev.mailbox !== activeMailbox) {
      setShowSkeleton(true);
      // Aggressively clear all stale derived data to prevent retained memory
      displayRowCache.current = { deferredThreads: null, rows: [], displayEmails: null };
      threadCache.current = { fingerprint: '', threads: new Map() };
      senderGroupCacheRef.current = { fingerprint: null, groups: null };
      setDeferredThreads(null);
      setSenderGroups(null);
      setSavingRowIds(new Set());
      prevViewRef.current = { accountId: activeAccountId, mailbox: activeMailbox };
    }
    setExpandedSender(null);
    setExpandedTopics(new Set());
    setExpandedEmail(null);
    setFocusedRow(null);
    setActiveMenuRowId(null);
    deleteConfirmation.dismiss();
  }, [activeAccountId, activeMailbox]);

  // sortedEmails is already combined (server + local-only), flagged (isLocal, isArchived, source),
  // and sorted by updateSortedEmails(). Use directly to avoid redundant 17k-object spread + sort.
  // filterUnread hands back the very same array when the filter is off, so the
  // identity checks downstream (row cache, thread cache) stay hot.
  const displayEmails = useMemo(
    () => filterUnread(searchActive ? searchResults : sortedEmails, unreadOnly, selectedEmailId,
      e => selectionKey(e, useMailStore.getState()), unreadKeep),
    [searchActive, searchResults, sortedEmails, unreadOnly, selectedEmailId, unreadKeep]
  );

  // Exit skeleton mode once loading finishes for the current view (even if empty)
  useEffect(() => {
    if (showSkeleton && !loading) {
      setShowSkeleton(false);
    }
  }, [showSkeleton, loading]);
  // The latch alone can stick: a switch whose `loading` goes true -> false ->
  // false inside one batch never changes `loading` again after the latch is
  // set, the effect above never re-runs, and the store's rows sit behind
  // placeholders for good. A skeleton only ever means "still loading".
  const skeletonOn = showSkeleton && loading;

  const { dateRange, vaultShare, hidingViewMail, shownTotal, windowIsPartial } = useListHeaderMetrics({ displayEmails, sortedEmails: loadedMessages, hideViewMail, activeViewId, searchActive, unifiedInbox, activeMailbox, activeAccountId, mailboxScope, totalEmails, viewMode });

  // Count emails with alerts — used in fingerprints to invalidate caches when alerts change
  const alertCount = useMemo(() => {
    let count = 0;
    for (const e of displayEmails) {
      if (e._linkAlert || e._senderAlert) count++;
    }
    return count;
  }, [displayEmails]);

  // Threads unfolded in place (expandable mode). Reset with the list, and
  // whenever the mode changes: a folded row must not remember a stale unfold.
  const [expandedThreads, setExpandedThreads] = useState(() => new Set());
  const toggleThreadExpanded = useCallback((threadId) => {
    setExpandedThreads(prev => {
      const next = new Set(prev);
      if (next.has(threadId)) next.delete(threadId); else next.add(threadId);
      return next;
    });
  }, []);
  useEffect(() => { setExpandedThreads(new Set()); }, [activeMailbox, activeAccountId, viewMode, threadMode]);
  // Expandable mode: opening a conversation (click or tap) also unfolds it.
  // Only the chevron folds it back.
  const openThread = useCallback((thread) => {
    if (threadMode === 'expandable') {
      setExpandedThreads(prev => prev.has(thread.threadId) ? prev : new Set(prev).add(thread.threadId));
    }
    selectThread(thread);
  }, [threadMode, selectThread]);

  // Fingerprint for thread computation — only merge INBOX + Sent for INBOX views
  const mergedEmails = useMemo(
    // Explorer search narrows the groups, while its reader retains all loaded
    // conversation members. A search hit alone is not a complete thread pool.
    () => searchActive && !isExplorer ? null : (mergesSent ? getChatEmails() : sortedEmails),
    [isExplorer, searchActive, getChatEmails, sortedEmails, sentEmails, mergesSent]
  );
  // The `_accountId` stamps belong in the key. `threadedDisplay` matches cached
  // threads to rows by `accountId:uid`, and entering unified inbox swaps the
  // account's own INBOX rows for the SAME messages re-stamped with an
  // `_accountId` — same count, same first and last UID, so a key built from
  // those alone cannot tell the two lists apart. It kept the threads built from
  // the un-stamped rows, nothing matched them, and the list rendered zero rows
  // over a full store. (Only visible once the unified list stopped arriving
  // doubled, which had kept the two counts different.)
  //
  // So is a digest of every UID. Length and both ends do not move when a uid
  // changes in the middle — the restored row of an undo takes the uid the
  // server gave it — and the threads kept from the old uid matched no row of
  // the new list: the message was in the store and missing from the screen.
  const threadFingerprint = useMemo(
    () => mergedEmails ? `${activeAccountId}-${activeMailbox}-${viewMode}-${mergedEmails.length}-${uidDigest(mergedEmails)}-${mergedEmails[0]?.uid || 0}-${mergedEmails[mergedEmails.length - 1]?.uid || 0}-${mergedEmails[0]?._accountId || ''}-${mergedEmails[mergedEmails.length - 1]?._accountId || ''}-${flagSeq}-${archivedSize}-${alertCount}` : '',
    [mergedEmails, flagSeq, viewMode, archivedSize, alertCount, activeAccountId, activeMailbox]
  );

  const { threadCache, deferredThreads, setDeferredThreads } = useDeferredThreads({ isExplorer, mergedEmails, threadFingerprint, searchActive, activeViewId, viewMode, threadMode, emailRowHighlight, syncSelectedThread });

  // Deferred sender grouping computation
  useEffect(() => {
    if (isExplorer || emailListGrouping !== 'sender') {
      setSenderGroups(null);
      return;
    }

    // Only merge INBOX + Sent when viewing an INBOX; other folders use their own emails.
    // A Starred or Attachments filter narrows the list itself, so it keeps the filtered rows.
    const usesMerged = !extra.starred && !extra.attachments && !searchActive && userAddress?.length > 0 && mergesSent;
    const emails = usesMerged
      ? filterUnread(getChatEmails(), unreadOnly, selectedEmailId, e => selectionKey(e, useMailStore.getState()), unreadKeep)
      : displayEmails;
    const fp = `sender-${activeAccountId}-${activeMailbox}-${mergesSent}-${emails.length}-${uidDigest(emails)}-${emails[0]?.uid}-${emails[emails.length - 1]?.uid}-${archivedSize}-${userAddress}-${sentEmails.length}-${alertCount}-${unreadOnly}-${unreadKeep.size}`;

    if (senderGroupCacheRef.current.fingerprint === fp && senderGroupCacheRef.current.emails === emails) {
      if (senderGroups !== senderGroupCacheRef.current.groups) {
        setSenderGroups(senderGroupCacheRef.current.groups);
      }
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      const groups = groupBySender(emails, userAddress);
      senderGroupCacheRef.current = { fingerprint: fp, emails, groups };
      setSenderGroups(groups);
    }, 0);

    return () => { cancelled = true; clearTimeout(timer); };
  }, [isExplorer, searchActive, displayEmails, sentEmails, emailListGrouping, archivedSize, userAddress, mergesSent, activeMailbox, alertCount, unreadOnly, unreadKeep, selectedEmailId, extra]);

  const { displayRowCache, emailKey, threadedDisplay: dateRows } = useThreadedDisplay({ displayEmails, searchActive, deferredThreads, expandedThreads, threadMode, threadSortOrder, visibleOnly: !!ReviewMailList });

  const recipientGroups = useRecipientGroups(activeView?.def, dateRows, !isExplorer && emailListGrouping !== 'sender');
  const threadedDisplay = recipientGroups?.rows || dateRows;

  const { rowKeyOf, isFreshRow } = useRowAppearance({ threadedDisplay, emailKey });

  const { selKey, checkRows, checkEmailRow } = useRowSelection({ threadedDisplay, setEmailsSelected, selectedEmailIds, activeAccountId, activeMailbox });

  // The rest of the open message's conversation, as selection keys. A merged
  // Sent copy shares its uid with an INBOX message, so the set is keyed the way
  // the row is — `selKey`, not the bare number. Empty in hover mode: the setting
  // is what decides whether siblings are marked at all.
  const relatedKeys = useMemo(() => {
    if (emailRowHighlight !== 'selection' || !selectedEmailId || !deferredThreads) return EMPTY_SET;
    for (const thread of deferredThreads.values()) {
      if (thread.emails.some(e => selKey(e) === selectedEmailId)) {
        const keys = new Set();
        for (const e of thread.emails) { const k = selKey(e); if (k !== selectedEmailId) keys.add(k); }
        return keys;
      }
    }
    return EMPTY_SET;
    // selKey reads the store imperatively, the way selectedSenderLocus
    // (useSenderFlatItems) does; it is not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emailRowHighlight, selectedEmailId, deferredThreads]);

  const { allSelected, selectAllShown } = useSelectAll({ displayEmails, selectedEmailIds, activeViewId, selKey, setEmailsSelected });

  const rowCount = threadedDisplay.length;

  const { senderFlatItems, selectedSenderLocus } = useSenderFlatItems({ senderGroups, emailListGrouping, expandedSender, expandedTopics,
    expandedEmail, layoutMode, selectedEmailId, selKey });

  const { senderVirtualizer } = useSenderVirtualizer({ ariaRows: !!SenderCollection, senderFlatItems, scrollContainerRef, isExplorer, emailListGrouping });

  const getChronoItemKey = useCallback((index) => {
    const item = threadedDisplay[index];
    if (!item) return index;
    if (item.type === 'thread') return `th-${item.thread.threadId}`;
    // A Sent copy can share its uid with a message of this folder in the same thread.
    if (item.type === 'thread-member') return `tm-${item.threadId}-${emailKey(item.email)}`;
    return `em-${item.email._accountId || ''}:${item.email.uid}`;
  }, [threadedDisplay]);


  // Date scrubber (list mode only): a header band on each month's first row.
  // Heights change, indices do not — rows stay 1:1 with threadedDisplay.
  const monthList = useMonthBuckets(threadedDisplay, !recipientGroups && !isExplorer && emailListGrouping !== 'sender');
  const showScrubber = timelineVisible && emailListGrouping === 'chronological' && monthList.length >= 2;
  const monthHeaders = useMemo(() => recipientGroups?.heads || (showScrubber ? firstRowOfMonth(monthList) : EMPTY_SET), [recipientGroups, showScrubber, monthList]);
  // A saved view's timeline: every month header saves that month's
  // attachments, and the first header of each year that year's. Only a view
  // carries a definition the daemon can narrow to a month; a mailbox has none.
  const timelineDownload = useTimelineDownload(activeView);
  const firstOfYear = useMemo(() => new Set(monthList
    .filter((bucket, i) => i === 0 || monthList[i - 1].y !== bucket.y)
    .map(bucket => bucket.key)), [monthList]);
  const hasViewDef = !!activeView?.def;
  // Stable while nothing about the downloads changed: DateScrubber is memoized.
  const monthActions = useCallback((bucket, pinned = false) => (
    <PeriodDownloadButtons bucket={bucket} withYear={firstOfYear.has(bucket.key)} timeline={timelineDownload} pinned={pinned} />
  ), [firstOfYear, timelineDownload]);
  const headerActions = hasViewDef && showScrubber ? monthActions : null;
  const monthHeaderAt = index => {
    if (recipientGroups) return <RecipientHeader group={recipientGroups.heads.get(index)} />;
    const bucket = bucketAtIndex(monthList, index);
    return <MonthHeader bucket={bucket} actions={bucket && headerActions ? headerActions(bucket) : null} />;
  };

  // The daily tips among the mail of a time-ordered inbox list, or pinned above it (useListTipBands).
  const { pinTips, tipPlacement, tipBandPx, tipBandsAt, tail: tipTail } = useListTipBands({ threadedDisplay, rowCount, unreadOnly,
    isExplorer, emailListGrouping, activeViewId, searchActive, showSkeleton, loading, viewLoading, hasMoreEmails, monthHeaders,
    monthHeaderHeight: MONTH_HEADER_H, rowHeight: ROW_HEIGHT, isCompact, listDensity, threadMode });

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (i) => (monthHeaders.has(i) ? ROW_HEIGHT + MONTH_HEADER_H : ROW_HEIGHT) + tipBandPx(i),
    getItemKey: getChronoItemKey,
    overscan: 5,
    enabled: !isExplorer && emailListGrouping !== 'sender',
  });

  useEffect(() => { virtualizer.measure(); }, [virtualizer, ROW_HEIGHT, monthHeaders, tipPlacement]);

  // After the measure above: a jump's scroll must land on the new heights.
  const scrubber = useDateScrubber({
    enabled: showScrubber, buckets: monthList, virtualizer, scrollRef: scrollContainerRef, rowCount,
    accountId: activeAccountId, mailbox: activeMailbox, viewMode, totalEmails, loadedCount: sortedEmails.length,
    histogramEligible: windowIsPartial && !unifiedInbox && activeMailbox !== 'UNIFIED' && !searchActive && !unreadOnly,
  });

  useEffect(() => {
    if (ReviewMailList && (searchRun || activeViewId) && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [searchRun, activeViewId]);
  useListScrollEffects({ loading, rowCount, scrollContainerRef, activeMailbox, activeAccountId, viewMode, isExplorer, searchActive, loadingMore, hasMoreEmails, virtualizer, threadedDisplay, loadMoreEmails, ROW_HEIGHT_DEFAULT });

  const { pullDistance, isRefreshing, handleTouchStart, handleTouchMove, handleTouchEnd, handleTouchCancel, PULL_THRESHOLD } = usePullToRefresh({ scrollContainerRef });

  // The phone keeps the open folder itself in activeMailbox, so `unifiedInbox` counts too.
  const spansAccounts = unifiedInbox || activeMailbox === 'UNIFIED';
  const unifiedSuffix = unifiedFolder && unifiedFolder !== 'INBOX' ? ` - ${unifiedFolderName(unifiedFolder)}` : '';
  const mailboxTitle = activeView ? (activeViewFolder ? `${viewLabel(activeView, t)} - ${viewFolderLabel(activeViewFolder, t)}` : viewLabel(activeView, t))
    : searchActive ? t('list.searchResults')
    : spansAccounts ? `${unifiedGroup || t('sidebar.allInboxes')}${unifiedSuffix}`
      : activeMailbox === 'INBOX' ? t('sidebar.inbox')
        : localTitle ?? decodeImapUtf7(activeMailbox.includes('.') ? activeMailbox.split('.').pop() : activeMailbox.includes('/') ? activeMailbox.split('/').pop() : activeMailbox);
  // Privacy mode masks a group's name, not the folder after it.
  const groupTitle = !activeView && !searchActive && spansAccounts && !!unifiedGroup;
  const shownTitle = groupTitle ? `${pa(unifiedGroup, 'name')}${unifiedSuffix}` : mailboxTitle;

  const [branch, setBranch] = useState(null);
  const shown = isExplorer && branch ? branch.rows : displayEmails;
  const origin = JSON.stringify([activeAccountId, activeMailbox, mailboxScope?.paths, unifiedGroup,
    activeViewId, activeViewFolder?.key]);
  const scope = JSON.stringify([origin, searchActive, searchRun, viewMode, hideViewMail, unreadOnly, extra.starred,
    extra.attachments, isExplorer && branch?.scope, emailListGrouping]);
  const orderedRows = useMemo(() => isExplorer ? null : emailListGrouping === 'sender'
    ? senderGroups?.flatMap(group => group.topics.flatMap(topic => topic.emails.map(email => ({ email }))))
    : threadedDisplay, [isExplorer, emailListGrouping, senderGroups, threadedDisplay]);
  const eligible = useShownMail({ shown, rows: orderedRows, origin, scope, explorer: isExplorer, keyOf: selKey, store: useMailStore, settling: loading || viewLoading });
  const selectionRows = useMemo(() => [...eligible.values()], [eligible]);
  const loaded = searchActive ? hits.length : loadedMessages.length;
  const total = searchActive ? (viewTotal ?? loaded) : Math.max(loaded, viewMode === 'local' ? 0 : shownTotal);
  const mailboxSummary = viewLoading || (loading && rowCount === 0) ? ''
    : ReviewMailList ? listCount(t, eligible.size, loaded, total, unreadOnly)
    // A view's rows are its own: the folder behind it has no say in the count.
    : activeView && searchActive ? formatListCount({ shown: displayEmails.length, loaded: searchResults.length, total: viewTotal ?? searchResults.length, unreadOnly })
      : formatListCount({
        shown: displayEmails.length, loaded: sortedEmails.length, unreadOnly,
        // Never fewer than the rows on screen: the daemon's count and the
        // server's total are read at different moments.
        total: hidingViewMail ? Math.max(displayEmails.length, shownTotal) : totalEmails,
      });
  const mailboxScopeLabel = mailboxScope && t('list.acrossFolders', { count: mailboxScope.paths.length });
  const vaultShareLabel = vaultShare && t(windowIsPartial ? 'list.vaultShareLoaded' : 'list.vaultShare', {
    inVault: formatCount(vaultShare.inVault), loaded: formatCount(vaultShare.loaded),
  });

  // Placeholders while a folder switch or a view is still loading.
  const renderMailGrid = ReviewMailList && ((rows, rowKey, itemProps, viewport) => (
    <ReviewMailList eligible={eligible} key={JSON.stringify([activeAccountId, activeMailbox, viewMode, activeViewId, !!searchActive])}
            unifiedInbox={unifiedInbox} accountColors={accountColors}
            renderActions={(members, id, point) => <RowQuickActions openAt={point} emails={members} actions={rowActions}
              identity={id} onRequestDelete={requestRowDelete} onActionStart={handleRowActionStart} onClose={closeRowMenu} />}
            highlight={emailRowHighlight} lines={previewLines} compact={emailListStyle === 'compact'} dense={listDensity === 'compact'}
            rowHeight={ROW_HEIGHT} trackpad={trackpadSwipeEnabled}
            virtualizer={viewport} tipBandsAt={itemProps ? undefined : tipBandsAt}
            rows={rows} rowKey={rowKey} itemProps={itemProps} selKey={selKey}
            selected={selectedEmailIds} current={selectedEmailId}
            editing={editingList || selectedEmailIds.size > 0}
            select={setEmailsSelected} openEmail={selectEmailRow} openThread={openThread}
            expandable={threadMode === 'expandable'} expanded={expandedThreads}
            expand={toggleThreadExpanded} toggleStar={toggleFlagged}
            monthHeaders={itemProps ? new Set() : monthHeaders} monthHeaderAt={monthHeaderAt} showTime={!!recipientGroups} label={shownTitle} />
  ));

  const skeletonRows = <EmailListSkeleton rowHeight={ROW_HEIGHT} />;

  const listActions = { isExplorer, searchActive, viewMode, unreadOnly, toggleUnreadOnly, timelineVisible, toggleTimelineVisible, noTimeline: byRecipient, emailListGrouping, setEmailListGrouping, viewConfig, activeView, hideToggleOffered, clearViewOverride, setListView, setShowSearch, selectedEmailIds, clearSelection, setEditingList, editingList,
    leaveSearch: () => useSearchStore.getState().setSearchInList?.(false) };
  return (
    <div data-stacked={stacked || undefined} className="mail-list flex flex-col h-full min-h-0 overflow-hidden">
      <div data-tauri-drag-region="deep" data-testid="email-list-header" className="mail-list-header" data-fold-slot="lead-bar">
        <div className="flex items-start justify-between gap-3 min-w-0">
          <div className="min-w-0 flex-1">
            <h2 data-testid="mailbox-title" className="text-lg font-semibold text-mail-text truncate" title={shownTitle}>
              {groupTitle ? <><Private kind="name">{unifiedGroup}</Private>{unifiedSuffix}</> : mailboxTitle}
            </h2>
            <MailboxHeaderSummary summary={mailboxSummary} scope={mailboxScopeLabel} dateRange={dateRange} searchActive={searchActive || viewLoading} />
          </div>
          {activeView?.def?.hasAttachments ? <ViewAttachmentsDownload view={activeView} />
            : searchActive && searchHasAttachments && <ViewAttachmentsDownload rows={searchResults} name={t('list.searchResults')} />}
          <ListHeaderActions {...listActions} {...{ onOpenMail, activeViewId, showSearch, searchMailbox, extra, setExtra, hits }} />
        </div>
        {!ReviewMailList && <MailboxCustodyStatus vaultShare={vaultShare} vaultShareLabel={vaultShareLabel} searchActive={searchActive || viewLoading} />}
      </div>
      <FolderTabs />
      {!ReviewMailList && <ListToolbar {...listActions} {...{ allSelected, selectAllShown, openBulkModal }} />}
      {editingList && <ListEditBar {...{ selectionRows, setEmailsSelected, selectedEmailIds, selKey, datesOpen, setDatesOpen, clearSelection, setEditingList }} />}
      {datesOpen && <DateSelection rows={selectionRows} selected={selectedEmailIds} selKey={selKey}
        scope={shownTitle}
        loaded={loaded} total={total}
        onLoadMore={!searchActive && !isExplorer && viewMode !== 'local' && hasMoreEmails ? loadMoreEmails : null}
        loadingMore={loadingMore}
        onBulk={!import.meta.env.ARIA_PHONE && !searchActive && !isExplorer && !activeViewId ? openBulkModal : null}
        dateRange={isExplorer ? null : dateRange} onClose={() => setDatesOpen(false)}
        onSelect={setEmailsSelected} onReplace={setSelection} />}
      {ReviewMailList && <ActiveFilters {...{ unreadOnly, toggleUnreadOnly, viewMode, extra, setExtra, isExplorer,
        timelineVisible, emailListGrouping, setEmailListGrouping, toggleTimelineVisible, noTimeline: byRecipient }}
        showList={() => setListView('list')} />}
      {/* Search Bar */}
      <AnimatePresence>
        {!isExplorer && (showSearch || (searchActive && !activeViewId)) && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            id="mail-search-panel" className="border-b border-mail-border bg-mail-surface/50 relative z-20 flex-shrink-0"
          >
            <div className="px-4 py-3">
              <SearchBar
                shown={eligible.size}
                listFilters={{
                  ...(extra.starred && { starred: true }),
                  ...(extra.attachments && { hasAttachments: true }),
                  ...(unreadOnly && { unread: true }),
                }}
                autoFocus={showSearch && document.documentElement.dataset.shell !== 'mobile'} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Email List */}
      <div className="relative flex-1 min-h-0 flex flex-col">
      {/* Due follow-up reminders sit above the list, never in it. */}
      <FollowUpPinnedRows hidden={searchActive} />
      {import.meta.env.ARIA_PHONE && !searchActive && !showSearch && !activeViewId && !isExplorer &&
       !editingList && !selectedEmailIds.size && ['UNIFIED','INBOX'].includes(activeMailbox) && <MobileInboxTip />}
      {/* So do MailVault's own notes about Premium; the daily tips sit in the list below, unless it
          has no time order to place them in. */}
      <LifecyclePinnedRows hidden={searchActive || isExplorer} tips={pinTips} />
      <div
        ref={scrollContainerRef}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        className={`flex-1 min-h-0 ${isExplorer ? 'flex flex-col overflow-hidden' : 'overflow-y-auto overflow-x-hidden'} ${showScrubber ? 'mail-list-with-timeline' : ''}`}
      >
        {/* Pull-to-refresh indicator */}
        {(pullDistance > 0 || isRefreshing) && (
          <div
            className="flex items-center justify-center transition-all"
            style={{ height: pullDistance }}
          >
            <RefreshCw
              size={18}
              className={`text-mail-accent-text transition-transform ${isRefreshing ? 'animate-spin' : ''}`}
              style={{
                transform: `rotate(${Math.min(pullDistance / PULL_THRESHOLD, 1) * 360}deg)`,
                opacity: Math.min(pullDistance / PULL_THRESHOLD, 1),
              }}
            />
          </div>
        )}
        {activeView && viewUnavailable ? (
          <ViewUnavailableState reason={viewUnavailable} />
        ) : viewLoading ? (
          skeletonRows
        ) : isExplorer ? (
          <ExplorerView onShown={setBranch} renderMailGrid={renderMailGrid} emails={searchActive ? searchResults : sortedEmails}
            conversationEmails={mergedEmails || (searchActive ? searchResults : sortedEmails)}
            context={explorerContext} rootLabel={activeViewId || searchActive || spansAccounts || activeMailbox === 'INBOX' ? shownTitle : decodeImapUtf7(activeMailbox)}
            unreadOnly={unreadOnly} selectedEmailId={selectedEmailId} unreadKeep={unreadKeep}
            selectedEmailIds={selectedEmailIds} getSelectionKey={selKey}
            onSetSelection={setEmailsSelected} onOpenThread={selectThread} rowHeight={ROW_HEIGHT}
            hasOpenThread={!!selectedThread} onThreadsChanged={syncSelectedThread}
            onSelectEmail={email => selectEmailRow(selKey(email), email)}
            // Searching a folder is leaving the view, not narrowing it: while a
            // view is open, setting the global list mode alone changes nothing.
            // Like a lesson's Show more: the List for this search only (`searchInList`).
            onSearchMailbox={searchMailbox}
            partial={!searchActive && windowIsPartial} hasMore={!searchActive && viewMode !== 'local' && hasMoreEmails}
            loadingMore={loadingMore} loading={loading} onLoadMore={loadMoreEmails} searchActive={searchActive}
            groupingOverride={viewGrouping} fieldGroup={viewFieldGroup}
            onGroupingChange={activeView ? grouping => overrideView({ grouping }) : undefined}
            renderEmail={email => {
              const key = selKey(email);
              return <RowComponent rowId={key} email={email} style={rowStyle}
                isSelected={selectedEmailId === key} isRelated={relatedKeys.has(key)} isChecked={selectedEmailIds.has(key)}
                onSelect={() => selectEmailRow(key, email)}
                onToggleSelection={() => setEmailsSelected([email], !selectedEmailIds.has(key))}
                actions={{ ...rowActions, saveEmailLocally: () => saveEmailsLocally([email]) }}
                unifiedInbox={unifiedInbox} accountColors={accountColors}
                menuOpen={activeMenuRowId === key} onOpenMenu={openRowMenu} onCloseMenu={closeRowMenu}
                onRequestDelete={requestRowDelete} onActionStart={handleRowActionStart} isSaving={savingRowIds.has(key)} onStartSaving={startSaving} onStopSaving={stopSaving}
                derivedFrom={searchActive ? searchResults : sortedEmails} />;
            }} />
        ) : (loading && rowCount === 0) || skeletonOn ? (
          skeletonRows
        ) : rowCount === 0 ? (
          <div
            data-testid="email-list-empty-state"
            className="flex flex-col items-center justify-center h-full p-6 text-center text-mail-text-muted"
          >
            {unreadOnly && !searchActive ? (
              <>
                <Mail size={48} className="mb-4 opacity-50" />
                <p>{t('list.noUnreadMessages')}</p>
                <p className="text-sm mt-2">
                  {sortedEmails.length > 0
                    ? t('list.loadedAllRead', { count: sortedEmails.length })
                    : t('list.folderEmpty')}
                </p>
                <button
                  onClick={toggleUnreadOnly}
                  className="mt-4 px-4 py-2 bg-mail-surface border border-mail-border rounded-lg
                            text-sm hover:border-mail-accent transition-colors"
                >
                  {t('list.showAllMessages')}
                </button>
              </>
            ) : searchActive ? (
              <>
                <Search size={48} className="mb-4 opacity-50" />
                <p>{t('list.noResultsFound')}</p>
                <p className="text-sm mt-2">{t('list.tryDifferentKeywordsAdjustFilters')}</p>
                <button
                  onClick={() => {
                    clearSearch();
                    setShowSearch(false);
                  }}
                  className="mt-4 px-4 py-2 bg-mail-surface border border-mail-border rounded-lg
                            text-sm hover:border-mail-accent transition-colors"
                >
                  {t('list.clearSearch')}
                </button>
              </>
            ) : viewMode === 'local' ? (
              <>
                <HardDrive size={48} className="mb-4 opacity-50" />
                <p>{t('list.nothingVaultFolder')}</p>
                <p className="text-sm mt-2">{t('list.switchServerThenArchiveWhat')}</p>
              </>
            ) : viewMode === 'server' ? (
              <>
                {/* This used to read "This folder is empty or server is
                    unreachable" — one line for two states the app can already
                    tell apart, so neither answer was usable. connectionStatus
                    is the same signal the sidebar's error card reads. */}
                {connectionStatus === 'error' ? (
                  <>
                    <ServerOff size={48} className="mb-4 opacity-50" />
                    <p>{t('list.cantReachServer')}</p>
                    <p className="text-sm mt-2">{t('list.folderMayNotEmptyNothing')}</p>
                  </>
                ) : (
                  <>
                    <Cloud size={48} className="mb-4 opacity-50" />
                    <p>{t('list.nothingServerFolder')}</p>
                    <p className="text-sm mt-2">{t('list.anythingAlreadyArchivedStillVault')}</p>
                  </>
                )}
              </>
            ) : olderOnServer ? (
              <>
                <Layers size={48} className="mb-4 opacity-50" />
                <p>{t('mobile.list.older')}</p>
                <button
                  onClick={() => useMailStore.getState().requestSettingsTab('storage')}
                  className="mt-4 px-4 py-2 bg-mail-surface border border-mail-border rounded-lg
                            text-sm hover:border-mail-accent transition-colors"
                >
                  {t('mobile.list.keepMore')}
                </button>
              </>
            ) : (
              <>
                <Layers size={48} className="mb-4 opacity-50" />
                <p>{t('list.noEmailsFolder')}</p>
              </>
            )}
          </div>
        ) : emailListGrouping === 'sender' ? (
          /* Virtualized sender-grouped view */
          senderGroups === null ? (
            <div className="flex items-center justify-center h-32 text-mail-text-muted">
              <RefreshCw size={16} className="animate-spin mr-2" />
              {t('list.grouping')}
            </div>
          ) : senderGroups.length === 0 ? null : (
            <SenderRows virtualizer={senderVirtualizer} items={senderFlatItems} label={mailboxTitle}>
              {item => <SenderSelection item={item} editing={editingList || selectedEmailIds.size > 0}
                eligible={eligible} selected={selectedEmailIds} keyOf={selKey} change={setEmailsSelected}>
                    {item.type === 'sender' && (
                      <button
                        aria-expanded={expandedSender === item.sender.senderEmail}
                        data-testid="sender-group-row"
                        onClick={() => {
                          setExpandedSender(expandedSender === item.sender.senderEmail ? null : item.sender.senderEmail);
                          setExpandedTopics(new Set());
                          setExpandedEmail(null);
                        }}
                        className={`w-full h-full flex items-center gap-3 text-left hover:bg-mail-surface-hover border-b border-mail-border ${
                          selectedSenderLocus?.senderEmail === item.sender.senderEmail
                            ? 'border-l-2 border-l-mail-accent pl-[14px] pr-4'
                            : 'px-4'
                        } ${
                          expandedSender === item.sender.senderEmail ? 'bg-mail-surface-hover' : ''
                        } ${focusedRow?.type === 'sender' && focusedRow?.senderEmail === item.sender.senderEmail ? 'ring-2 ring-mail-accent ring-inset' : ''}`}
                      >
                        {GroupCell ? <GroupCell title={pa(item.sender.senderName || item.sender.senderEmail, 'name')}
                          detail={pa(item.sender.senderEmail, 'email')} unread={item.sender.unreadCount}
                          date={item.sender.lastDate} messages={item.sender.topics.flatMap(topic => topic.emails)}
                          expanded={expandedSender === item.sender.senderEmail} /> : <>
                        <div
                          className="w-8 h-8 rounded-full flex items-center justify-center text-white text-sm font-medium flex-shrink-0"
                          style={{ backgroundColor: hashColor(item.sender.senderEmail) }}
                        >
                          {getAccountInitial({ email: item.sender.senderEmail }, item.sender.senderName)}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className={`text-sm truncate ${item.sender.unreadCount > 0 ? 'font-semibold text-mail-text' : 'text-mail-text-muted'}`}>
                              <Private kind="name">{item.sender.senderName || item.sender.senderEmail}</Private>
                            </span>
                            {item.sender.totalEmails && (
                              <span className="text-xs text-mail-text-muted">({item.sender.totalEmails})</span>
                            )}
                            {item.sender.senderName && item.sender.senderName !== item.sender.senderEmail && (
                              <span className="text-xs text-mail-text-muted truncate hidden sm:inline"><Private kind="email">{item.sender.senderEmail}</Private></span>
                            )}
                          </div>
                        </div>
                        {item.sender.unreadCount > 0 && (
                          <span className="px-1.5 py-0.5 text-xs font-medium bg-mail-accent/15 text-mail-accent-text rounded-full">
                            {item.sender.unreadCount}
                          </span>
                        )}
                        <span className="text-xs text-mail-text-muted flex-shrink-0">
                          {item.sender.lastDate ? formatEmailDate(item.sender.lastDate) : ''}
                        </span>
                        </>}
                      </button>
                    )}

                    {item.type === 'topic' && (
                      <button
                        aria-expanded={expandedTopics.has(item.topicKey)}
                        data-testid="sender-topic-row"
                        onClick={() => {
                          setExpandedTopics(prev => {
                            const next = new Set(prev);
                            if (next.has(item.topicKey)) next.delete(item.topicKey);
                            else next.add(item.topicKey);
                            return next;
                          });
                          setExpandedEmail(null);
                        }}
                        className={`w-full h-full flex items-center gap-3 pr-4 text-left border-b border-mail-border ${
                          listRowGround({
                            highlight: emailRowHighlight,
                            selected: selectedSenderLocus?.topicKey === item.topicKey,
                            markedPad: 'pl-[46px]',
                            restPad: 'pl-12',
                          })
                        } ${
                          // The half-tint and the expanded ground are hover-mode
                          // furniture: in the marking mode an unmarked row is
                          // plain, so the marked one is the only thing lit.
                          emailRowHighlight === 'hover' && selectedSenderLocus?.topicKey !== item.topicKey
                            ? `bg-mail-surface-hover/50 ${expandedTopics.has(item.topicKey) ? 'bg-mail-surface-hover' : ''}`
                            : ''
                        } ${focusedRow?.type === 'topic' && focusedRow?.topicKey === item.topicKey ? 'ring-2 ring-mail-accent ring-inset' : ''}`}
                      >
                        {GroupCell ? <GroupCell title={pa(item.topic.originalSubject || t('common.noSubject'))}
                          detail={pa(cleanPreviewText(item.topic.emails[0]?.previewText || item.topic.emails[0]?.snippet || '') || t('common.emailCount', { count: item.topic.emails.length }))}
                          date={item.topic.lastDate} messages={item.topic.emails} unread={item.topic.unreadCount}
                          expanded={expandedTopics.has(item.topicKey)} /> : <>
                        <div className="flex-1 min-w-0">
                          <div className={`text-sm truncate flex items-center gap-1 ${item.topic.unreadCount > 0 ? 'font-semibold text-mail-text' : 'text-mail-text-muted'}`}>
                            {(() => { const sa = getSenderAlertLevel(item.topic.emails); return sa ? <SenderAlertIcon level={sa.level} email={sa.email} size={13} /> : null; })()}
                            <LinkAlertIcon level={getLinkAlertLevel(item.topic.emails)} size={13} alerts={getAlertsForEmails(item.topic.emails, useMailStore.getState())} />
                            <Private kind="text">{item.topic.originalSubject || '(No subject)'}</Private>
                          </div>
                          <div className="text-xs text-mail-text-muted truncate mt-0.5">
                            {item.topic.participants
                              .filter(p => p !== item.sender.senderEmail)
                              .map(p => pa(p.split('@')[0], 'name'))
                              .join(', ')
                              || 'No other participants'
                            }
                            <span> · {t('common.emailCount', { count: item.topic.emails.length })}</span>
                          </div>
                        </div>
                        {item.topic.unreadCount > 0 && (
                          <span className="px-1.5 py-0.5 text-xs font-medium bg-mail-accent/15 text-mail-accent-text rounded-full">
                            {item.topic.unreadCount}
                          </span>
                        )}
                        <span className="text-xs text-mail-text-muted flex-shrink-0">
                          {item.topic.lastDate ? formatEmailDate(item.topic.lastDate) : ''}
                        </span>
                        </>}
                      </button>
                    )}

                    {item.type === 'sender-email' && (
                      <LiveRowShell renderActions={holdMenu => (
                      <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1 invisible group-hover:visible group-focus-within:visible bg-mail-surface-hover rounded-md px-1">
                        <RowQuickActions emails={[item.email]} actions={rowActions} onRequestDelete={requestRowDelete} onActionStart={handleRowActionStart}
                          onClose={closeRowMenu} identity={emailScopeKey(item.email, useMailStore.getState()) || selKey(item.email)}
                          onArchive={async event => {
                            event.stopPropagation();
                            const id = selKey(item.email);
                            startSaving(id);
                            try { await saveEmailsLocally([item.email]); } finally { stopSaving(id); }
                          }} disabled={savingRowIds.has(selKey(item.email))} display="icon-only" onBusyChange={holdMenu} />
                      </div>
                      )}>
                      <div role="button" tabIndex={0}
                        data-testid="sender-email-row"
                        onKeyDown={event => {
                          if (event.target !== event.currentTarget) return;
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            event.currentTarget.click();
                          }
                        }}
                        onClick={() => {
                          // The message's own tag first — `_fromSentFolder` is a
                          // guess about which folder a Sent row came from, and a
                          // stamped `_mailbox` is the answer.
                          const mailbox = item.email._mailbox
                            || (item.email._fromSentFolder ? getSentMailboxPath(item.email._accountId || item.email._srcAccountId) : null);
                          selectEmailRow(selectionKey(item.email, useMailStore.getState()), item.email, mailbox);
                          if (layoutMode !== 'three-column') {
                            setExpandedEmail(expandedEmail === selKey(item.email) ? null : selKey(item.email));
                          }
                        }}
                        className={`w-full h-full flex items-center gap-3 pr-4 text-left border-b border-mail-border cursor-pointer ${
                          // pl-[62px], not pl-16: the 2px border eats into the
                          // padding box, so a fixed pl-16 shifted the row's
                          // content 2px right the moment it was marked. The
                          // hover ground moved in here too — it carries a
                          // pseudo-class, so on the marked row it outranked the
                          // mark and hovering hid it (69313e84).
                          listRowGround({
                            highlight: emailRowHighlight,
                            selected: selectedEmailId === selKey(item.email),
                            markedPad: 'pl-[62px]',
                            restPad: 'pl-16',
                          })
                        } ${
                          // This row's resting ground, in both modes — unlike the
                          // topic row's half-tint it is what the row looks like,
                          // not a pointer effect.
                          selectedEmailId === selKey(item.email)
                            ? ''
                            : (expandedEmail === selKey(item.email) ? 'bg-mail-accent/10' : 'bg-mail-surface')
                        } ${focusedRow?.type === 'email' && focusedRow?.emailUid === item.email.uid ? 'ring-2 ring-mail-accent ring-inset' : ''}`}
                      >
                        {GroupCell ? <GroupCell title={item.email._fromSentFolder ? t('list.you') : pa(getSenderName(item.email), 'name')}
                          detail={pa(cleanPreviewText(item.email.previewText || item.email.snippet || item.email.subject || ''))}
                          date={item.email.date || item.email.internalDate} messages={[item.email]} actions={<ConnectedStateIcon email={item.email} size={14} />} /> : <>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            {item.email._accountId && (
                              <div
                                className="w-2 h-2 rounded-full flex-shrink-0"
                                style={{ backgroundColor: getAccountColor(accountColors, { id: item.email._accountId, email: item.email._accountEmail || item.email._accountId }) }}
                                title={item.email._accountId}
                              />
                            )}
                            <span className="text-xs text-mail-text-muted">
                              {item.email.date || item.email.internalDate ? formatEmailDate(new Date(item.email.date || item.email.internalDate)) : ''}
                            </span>
                            <span className={`text-xs ${!item.email.flags?.includes('\\Seen') ? 'font-semibold text-mail-text' : 'text-mail-text-muted'}`}>
                              {item.email._fromSentFolder ? t('list.you') : <Private kind="name">{getSenderName(item.email)}</Private>}
                            </span>
                            {item.email._fromSentFolder && (
                              <span className="text-[10px] px-1 py-0.5 rounded bg-mail-accent/10 text-mail-accent-text font-medium">{t('list.sent')}</span>
                            )}
                          </div>
                          {/* The same text a list row's preview line shows (RowSnippet). */}
                          {cleanPreviewText(item.email.previewText || item.email.snippet) && (
                            <div className="text-xs text-mail-text-muted truncate mt-0.5"><Private kind="text">{cleanPreviewText(item.email.previewText || item.email.snippet)}</Private></div>
                          )}
                          <TagChips email={item.email} />
                        </div>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          {(item.email.hasAttachments || item.email.has_attachments) && <Paperclip size={12} className="text-mail-text-muted" />}
                          <ConnectedStateIcon email={item.email} size={13} />
                        </div>
                        </>}
                      </div>
                      </LiveRowShell>
                    )}

                    {item.type === 'email-body' && (
                      <div className="pl-16 pr-4 py-3 border-t border-mail-border bg-mail-surface h-full overflow-auto">
                        <div className="text-xs text-mail-text-muted mb-2">
                          {t('list.fromToLine', { from: pa(getSenderName(item.email), 'name'), to: pa(item.email.to?.[0]?.address || '', 'email') })}
                        </div>
                        <div className="text-sm text-mail-text whitespace-pre-wrap">
                          <Private kind="text">{item.email.text || item.email.textBody || item.email.snippet || item.email.subject || 'No content available'}</Private>
                        </div>
                      </div>
                    )}
              </SenderSelection>}
            </SenderRows>
          )
        ) : ReviewMailList ? (
          renderMailGrid(threadedDisplay, getChronoItemKey, undefined, virtualizer)
        ) : (
          /* Virtualized chronological scroll rendering */
          /*
            `stamp` below is read by no row. It exists so React.memo can see a
            change it structurally cannot: deriveDisplayRows writes
            isLocal/isArchived/source onto the store's OWN email objects in
            place (messageListSlice.js — copying every row on every derivation
            is what this list cannot afford), and the verdict scans write the
            alert marks the same way, so archiving a message, restoring it, or
            proving it gone from the server never changes a row's `email`
            identity. Every other row prop is referentially stable, so the memo
            bails and the row paints its mount-time state forever. A comparator
            cannot save this — with one shared object, prev.email.isArchived and
            next.email.isArchived are the same read. rowStamp reads exactly
            those fields off the row's own message(s): it moves when this row's
            paint moved, and for no other row. (It used to be the whole
            `displayEmails` array, replaced on every derivation — which
            repainted every visible row for any change to any one message.)
          */
          <div key={`${activeAccountId}-${viewMode}`} style={{ height: virtualizer.getTotalSize() + 'px', position: 'relative' }}>
            {virtualizer.getVirtualItems().map((vr) => {
              const item = threadedDisplay[vr.index];
              if (!item) return null;

              if (item.type === 'thread') {
                const ThreadRowComponent = isCompact ? CompactThreadRow : ThreadRow;
                // Over the row's own members, not every message the thread
                // holds: a merged Sent copy can carry the same uid as a
                // selected message in this folder and would tick the box for a
                // row nothing in it is selected.
                const members = threadRowMembers(item.thread.emails);
                const anyChecked = members.some(e => selectedEmailIds.has(selKey(e)));
                const rowId = `thread-${item.thread.threadId}`;
                const bands = tipBandsAt(vr.index, item);
                return (
                  <div
                    key={vr.key}
                    data-index={vr.index}
                    style={{
                      position: 'absolute',
                      top: 0,
                      width: '100%',
                      height: vr.size + 'px',
                      transform: `translateY(${vr.start}px)`,
                      ...(bands ? { '--row-offset': `${bands.offset}px` } : null),
                    }}
                    className={[monthHeaders.has(vr.index) && 'has-month-header', bands && 'has-lifecycle-band', isFreshRow(item) && 'row-appear'].filter(Boolean).join(' ') || undefined}
                  >
                    {bands?.above}
                    {monthHeaders.has(vr.index) && monthHeaderAt(vr.index)}
                    {bands?.below}
                    {swipe?.index === vr.index && <SwipeBackdrop side={swipe.side} action={swipe.action} height={ROW_HEIGHT} />}
                    <ThreadRowComponent
                      key={rowId}
                      rowId={rowId}
                      thread={item.thread}
                      isSelected={item.thread.emails.some(e => selectedEmailId === selKey(e))}
                      onSelectThread={openThread}
                      onSetSelection={checkRows}
                      anyChecked={anyChecked}
                      style={rowStyle}
                      actions={rowActions}
                      menuOpen={activeMenuRowId === rowId}
                      onOpenMenu={openRowMenu}
                      onCloseMenu={closeRowMenu}
                      onRequestDelete={requestRowDelete}
                      onActionStart={handleRowActionStart}
                      isSaving={savingRowIds.has(rowId)}
                      onStartSaving={startSaving}
                      onStopSaving={stopSaving}
                      stamp={rowStamp(item.thread)}
                      rowEmails={item.thread.emails}
                      expandable={threadMode === 'expandable'}
                      expanded={expandedThreads.has(item.thread.threadId)}
                      onToggleExpand={toggleThreadExpanded}
                    />
                  </div>
                );
              }

              const bands = tipBandsAt(vr.index, item);
              return (
                <div
                  key={vr.key}
                  data-index={vr.index}
                  style={{
                    position: 'absolute',
                    top: 0,
                    width: '100%',
                    height: vr.size + 'px',
                    transform: `translateY(${vr.start}px)`,
                    ...(bands ? { '--row-offset': `${bands.offset}px` } : null),
                  }}
                  data-testid={item.type === 'thread-member' ? 'thread-member-row' : undefined}
                  className={[item.type === 'thread-member' ? 'thread-member' : monthHeaders.has(vr.index) && 'has-month-header', bands && 'has-lifecycle-band', isFreshRow(item) && 'row-appear'].filter(Boolean).join(' ') || undefined}
                >
                  {bands?.above}
                  {monthHeaders.has(vr.index) && monthHeaderAt(vr.index)}
                  {bands?.below}
                  {swipe?.index === vr.index && <SwipeBackdrop side={swipe.side} action={swipe.action} height={ROW_HEIGHT} />}
                  <RowComponent
                    key={item.email.uid}
                    rowId={item.email.uid}
                    email={item.email}
                    isSelected={selectedEmailId === selKey(item.email)}
                    isRelated={relatedKeys.has(selKey(item.email))}
                    isChecked={selectedEmailIds.has(selKey(item.email))}
                    onSelect={openEmailRow}
                    onToggleSelection={checkEmailRow}
                    style={rowStyle}
                    actions={rowActions}
                    unifiedInbox={unifiedInbox}
                    accountColors={accountColors}
                    menuOpen={activeMenuRowId === item.email.uid}
                    onOpenMenu={openRowMenu}
                    onCloseMenu={closeRowMenu}
                    onRequestDelete={requestRowDelete}
                    onActionStart={handleRowActionStart}
                    isSaving={savingRowIds.has(item.email.uid)}
                    onStartSaving={startSaving}
                    onStopSaving={stopSaving}
                    stamp={rowStamp(item.email)}
                    // The thread rows' disclosure column, reserved on every
                    // row of an unfolding list so the text lines up.
                    threadSlot={threadMode === 'expandable' && !searchActive}
                    showTime={!!recipientGroups}
                  />
                </div>
              );
            })}
          </div>
        )}
        {tipTail}
      </div>
      {showScrubber && !skeletonOn && !viewLoading && (
        <DateScrubber scrollRef={scrollContainerRef} virtualizer={virtualizer} buckets={monthList}
          segments={scrubber.segments} onJump={scrubber.jump} loading={scrubber.jumping} headerActions={headerActions} />
      )}
      </div>

      {ReviewMailList ? (
        <DeskStorage {...{ vaultShare, vaultShareLabel, dateRange, viewMode }} searchActive={searchActive || viewLoading || isExplorer} />
      ) : (
        <div className="mail-state-legend px-4 py-2.5 border-t border-mail-border bg-mail-surface/50
                        flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-mail-text-muted flex-shrink-0">
          {LEGEND_ENTRIES().map(entry => (
            <StateTooltip key={entry.id} label={entry.label} detail={entry.detail} state={entry.id} testId="legend-state-icon">
              <span className="flex items-center gap-1.5 whitespace-nowrap leading-none">
                {entry.glyph}
                <span>{entry.text}</span>
              </span>
            </StateTooltip>
          ))}
        </div>
      )}
      <BulkSelectionBubble />
      <BulkOperationsModal
        isOpen={bulkModalOpen}
        onClose={minimizeBulkModal}
        onConfirm={handleBulkConfirm}
        // The upsell's Upgrade: park the bulk session (selection kept) and open Settings > Billing.
        onUpgrade={() => { minimizeBulkModal(); useMailStore.getState().requestSettingsTab('billing'); }}
      />
      <BulkOperationProgress
        operation={bulkOpProgress}
        onCancel={handleBulkCancel}
        onDismiss={() => setBulkOpProgress(null)}
      />
      <DeleteConfirmModal {...deleteConfirmation.modalProps} />
    </div>
  );
}

export const EmailList = memo(EmailListComponent);

function SenderRows({ virtualizer, items, label, children }) {
  if (SenderCollection) return <SenderCollection {...{virtualizer, items, label}}>{children}</SenderCollection>;
  return <div style={{ height: virtualizer.getTotalSize() + 'px', position: 'relative' }}>
    {virtualizer.getVirtualItems().map(vr => items[vr.index] && (
      <div key={vr.key} data-index={vr.index}
        style={{ position: 'absolute', top: 0, width: '100%', height: vr.size + 'px', transform: `translateY(${vr.start}px)` }}>
        {children(items[vr.index])}
      </div>
    ))}
  </div>;
}
