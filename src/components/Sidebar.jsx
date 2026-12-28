import { APP_ICONS, normalizeAppIcon } from '../utils/appIcon';
import { version } from '../../package.json';
import React, { useState, useMemo, useEffect, useLayoutEffect, useCallback, useRef, memo } from 'react';
import '../styles/sidebar-navigation.css';
import { Dialog } from './ui/Dialog';
import { Button } from './ui/Button';
import { XLogo, DiscordLogo } from './ui/BrandGlyphs';
import { openInBrowser } from '../services/billingApi';
import { DISCORD_INVITE, X_PROFILE } from '../utils/communityLinks';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { useMailStore } from '../stores/mailStore';
import { useAccountStore } from '../stores/accountStore';
import { RefreshIcon } from './RefreshIcon';
import { useMessageListStore } from '../stores/messageListStore';
import { useSyncStore } from '../stores/syncStore';
import { useUiStore } from '../stores/uiStore';
import { useSettingsStore, getAccountInitial, getAccountColor } from '../stores/settingsStore';
import { useAccountImages } from '../hooks/useAccountImages';
import { AccountAvatar } from './ui/AccountAvatar';
import { useBackupStore } from '../stores/backupStore';
import * as api from '../services/api';
import { formatBytes } from '../utils/formatBytes';
import { formatCount } from '../utils/formatCount';
import { DownloadProgress } from './sidebar/DownloadProgress';
import { lastDaysSeries } from '../utils/transferSeries';
import { t as tr, useT } from '../i18n/index.js';
import { FolderTree } from './FolderTree';
import { FolderSelector, NewFolderButton } from './sidebar/FolderSelector';
import { AccountChooser } from './sidebar/AccountChooser';
import { AccountSections } from './sidebar/AccountSections';
import { UnifiedFolderList } from './sidebar/UnifiedFolderList';
import { AccountFolders } from './sidebar/AccountFolders';
import { useAccountGroupNav } from '../hooks/useAccountGroupNav';
import { groupAccounts, groupUnread } from '../services/accountGroups';
import { BackupStatusIcon, CollapsedAccountButton, ExpandedAccountRow, FoldChevron } from './sidebar/AccountRows';
import { SidebarViews } from './SidebarViews';
import { useViewStore } from '../stores/viewStore';
import { useScheduledStore, scheduledPendingCount } from '../stores/scheduledStore';
import { ScheduledFolderModal } from './scheduled/ScheduledFolderModal';
import { FolderOps } from './sidebar/FolderOps';
import { useFolderOpsStore } from '../stores/folderOpsStore';
import { FocusTimerButton } from './FocusTimerButton';
import { PrivacyModeButton } from './privacy/PrivacyModeButton';
import { buildMailboxTree, mailboxAncestors, withLocalFolders } from '../services/workflows/mailboxTree';
import { openFolder } from '../services/workflows/loadSubtree';
import { useKeychainGateStore } from '../stores/keychainGateStore';
import { usePortableStore } from '../stores/portableStore';
import { PortableBadge } from './PortableIndicators';
import { connectionFailureStatus } from '../utils/connectionError';
import { isJmapAccount } from '../services/providerKind';
import { Private } from './privacy/Private';
import { usePrivateAttr } from '../hooks/usePrivacy';
import { useBackupEmail } from '../hooks/useBackupEmail';
import { appLink } from '../services/appLink.js';
import { usePrivacyStore } from '../stores/privacyStore';
import { useFocusStore } from '../stores/focusStore';
import { SidebarMoreMenu, SidebarEditBar, SidebarEditPanel, SidebarStatusChips } from './sidebar/SidebarCustomize';
import { normalizeSidebarParts } from '../utils/sidebarLayouts';
import { sidebarSelection, showAllInboxesRow } from '../utils/sidebarSelection';

import { isFoldedAccount, visibleFolderPaths } from '../utils/folderModes';
import { OverlayScrollArea } from './ui/OverlayScrollArea';
import { FoldersIcon } from '../ui/mail/FoldersIcon.jsx';
import { FolderSectionResizer } from './sidebar/FolderSectionResizer';
import { moveVisibleAccount, normalizeSidebarHidden, reorderVisibleAccounts } from '../utils/sidebarCustomize';
import {
  Layers,
  Network,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Plus,
  Settings,
  Bug,
  HardDrive,
  PenSquare,
  RefreshCw,
  PanelLeftClose,
  PanelLeftOpen,
  Loader,
  Gift,
  ChevronDown,
  Clock,
  MoreHorizontal,
  Timer,
} from 'lucide-react';

function refreshCurrentView() {
  return useMailStore.getState().refreshCurrentView();
}

function CollapsedBackupIcon({ onOpenBackup }) {
  const pa = usePrivateAttr();
  const ab = useBackupStore(s => s.activeBackup);
  const email = useBackupEmail(ab);
  if (!ab?.active) return null;
  return (
    <button onClick={onOpenBackup} className="p-2 hover:bg-mail-accent/10 rounded-lg transition-colors" title={`Backing up ${pa(email, 'email')}...`}>
      <HardDrive size={16} className="text-mail-accent-text animate-pulse" />
    </button>
  );
}

function BackupIndicator({ onOpenBackup }) {
  const t = useT();
  const pa = usePrivateAttr();
  const activeBackup = useBackupStore(s => s.activeBackup);
  const email = useBackupEmail(activeBackup);
  const waiting = useBackupStore(s => s.queue.length);
  if (!activeBackup || !activeBackup.active) return null;

  const isDone = activeBackup.done;
  const done = activeBackup.doneFolders ?? activeBackup.completedFolders ?? 0;
  const percent = activeBackup.totalFolders > 0
    ? Math.floor((done / activeBackup.totalFolders) * 100)
    : 0;

  return (
    <button
      onClick={onOpenBackup}
      className={`w-full mt-1 flex items-center gap-2 px-2 py-1.5 rounded-lg text-xs transition-colors ${
        isDone ? 'text-mail-success hover:bg-mail-success/10' : 'text-mail-accent-text hover:bg-mail-accent/10'
      }`}
    >
      {isDone ? (
        <CheckCircle2 size={12} className="flex-shrink-0" />
      ) : (
        <Loader size={12} className="animate-spin flex-shrink-0" />
      )}
      <div className="flex-1 min-w-0">
        <div className="truncate">
          {isDone ? t('sidebar.backupComplete') : t('sidebar.backingUp', { activeBackup: pa(email, 'email') })}
        </div>
        {!isDone && waiting > 0 && (
          <div className="text-mail-text-muted text-left">
            {t('settings.backup.status.waitingOthers', { count: waiting })}
          </div>
        )}
        {!isDone && activeBackup.totalFolders > 0 && (
          <div className="h-0.5 rounded-full bg-mail-border mt-1 overflow-hidden">
            <div className="h-0.5 rounded-full bg-mail-accent transition-all" style={{ width: `${percent}%` }} />
          </div>
        )}
      </div>
    </button>
  );
}

// Sidebar notices expand and collapse rather than snapping in and out: they
// appear under a row the eye is already on, and a box that pops changes the
// position of every folder below it in one frame. `height: auto` is measured
// by motion; `overflow: hidden` on the wrapper both clips the reveal and opens
// a block formatting context, so the notice's own margins are inside the
// measured box instead of jumping at the end of the animation.
const noticeMotion = {
  initial: { height: 0, opacity: 0, overflow: 'hidden' },
  // Overflow goes back to visible once expanded, or the box clips the focus
  // ring of the Retry / Details buttons sitting inside it.
  animate: { height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } },
  exit: { height: 0, opacity: 0, overflow: 'hidden' },
  style: { overflow: 'hidden' },
  transition: {
    height: { duration: 0.26, ease: [0.32, 0.72, 0, 1] },
    // Opacity trails the expand on the way in and leads it on the way out, so
    // the text is never legible at a height that cannot hold it.
    opacity: { duration: 0.18, ease: 'easeOut' },
  },
};

/** A readable status and the next useful action. Technical repair lives in Details. */
export const ConnectionErrorCard = memo(function ConnectionErrorCard({
  account, connectionErrorType, connectionErrorCode, activeMailbox, activateAccount,
  setShowErrorModal, onOpenAccounts, wrapperClassName = '',
}) {
  const t = useT();
  // The daemon's errorCode says what a failed sync ran into. Only a
  // serverError carries one; any other type keeps its own notice.
  const failure = connectionErrorType === 'serverError'
    ? connectionFailureStatus(connectionErrorCode, account) : null;
  const signInRejected = connectionErrorType === 'serverError' && connectionErrorCode === 'auth';
  const isOAuth = account?.authType === 'oauth2';
  const needsPassword = connectionErrorType === 'passwordMissing' || (signInRejected && !isOAuth);
  const needsSignIn = connectionErrorType === 'oauthExpired' || (signInRejected && isOAuth);
  const usesToken = isJmapAccount(account) && account.jmapAuth === 'bearer';
  const statusKey = failure ? failure.key
    : connectionErrorType === 'passwordMissing' ? (usesToken ? 'account.jmapTokenMissing' : 'sidebar.passwordMissing')
    : connectionErrorType === 'oauthExpired' ? 'sidebar.signInRequired'
    : connectionErrorType === 'offline' ? 'sidebar.noInternet'
    : connectionErrorType === 'outlookOAuth' ? 'sidebar.microsoftIssue'
    : connectionErrorType === 'timeout' ? 'sidebar.timedOut'
    : 'sidebar.connectionProblem';
  const repair = () => needsPassword || needsSignIn
    ? onOpenAccounts?.(account.id, 'connection')
    : activateAccount(account.id, activeMailbox);

  return (
    <div className={`sidebar-connection-notice ${wrapperClassName}`}>
      <p role="status"><AlertCircle size={13} aria-hidden="true" /><span>{t(statusKey, failure?.params)}</span></p>
      <div className="sidebar-connection-actions">
        <Button variant="link" size="xs" onClick={repair}>
          {t(needsPassword ? (usesToken ? 'account.jmapEnterToken' : 'sidebar.enterPassword') : needsSignIn ? 'sidebar.reconnect' : 'common.retry')}
        </Button>
        <Button variant="ghost" size="xs" onClick={() => setShowErrorModal(true)} title={t('sidebar.viewErrorDetails')}>
          {t('sidebar.details')}
        </Button>
      </div>
    </div>
  );
});

// Module-level so the 30s cache survives re-renders (but not app reloads — that's fine).
const transferStatsHoverCache = new Map(); // accountId -> { data, ts }
const HOVER_DELAY_MS = 400;
const HOVER_CACHE_MS = 30_000;

const HOVER_CLOSE_MS = 220;
const HOVER_BUBBLE_HEIGHT = 230; // approximate, only used to keep the bubble on screen

function StatRow({ label, bucket }) {
  const t = useT();
  return (
    <div className="flex items-center justify-between">
      <span className="text-mail-text-muted">{label}</span>
      <span className="text-mail-text font-medium">
        {t('sidebar.downUpBytes', { down: formatBytes(bucket?.down), up: formatBytes(bucket?.up) })}
      </span>
    </div>
  );
}

/** Portaled hover bubble: 7-day bar chart + totals, click opens Settings > Data Usage. */
function TransferStatsHoverBubble({ pos, stats, onClick, onMouseEnter, onMouseLeave }) {
  const t = useT();
  const week = stats ? lastDaysSeries(stats.days, 7) : [];
  const peak = Math.max(1, ...week.map(d => d.down + d.up));

  return createPortal(
    <div
      className="fixed z-[80] w-64 bg-mail-surface border border-mail-strong rounded-lg p-3 text-xs cursor-pointer"
      style={{ top: pos.top, left: pos.left }}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {stats ? (
        <>
          <div className="flex items-center justify-between mb-2">
            <span className="text-mail-text-muted">{t('sidebar.lastNDays', { n: 7 })}</span>
            <span className="flex items-center gap-2 text-[11px] text-mail-text-muted">
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-mail-accent" />{t('sidebar.down')}</span>
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-mail-accent/45" />{t('sidebar.up')}</span>
            </span>
          </div>

          <div className="flex items-end gap-1 h-16">
            {week.map(d => {
              const total = d.down + d.up;
              return (
                <div
                  key={d.key}
                  className="flex-1 h-full flex flex-col justify-end"
                  title={`${d.key}: ${tr('sidebar.downUpBytes', { down: formatBytes(d.down), up: formatBytes(d.up) })}`}
                >
                  <div
                    className="w-full flex flex-col justify-end rounded-t-sm overflow-hidden"
                    style={{ height: total > 0 ? `${Math.max(6, (total / peak) * 100)}%` : '2px' }}
                  >
                    {total > 0 ? (
                      <>
                        <div className="w-full bg-mail-accent/45" style={{ flexGrow: d.up }} />
                        <div className="w-full bg-mail-accent" style={{ flexGrow: d.down }} />
                      </>
                    ) : (
                      <div className="w-full h-full bg-mail-border" />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="flex gap-1 mt-1 mb-2 text-[11px] text-mail-text-muted">
            {week.map(d => <div key={d.key} className="flex-1 text-center">{d.label}</div>)}
          </div>

          <div className="space-y-1.5 pt-2 border-t border-mail-border">
            <StatRow label="Today" bucket={stats.today} />
            <StatRow label="This week" bucket={stats.week} />
            <StatRow label="This month" bucket={stats.month} />
          </div>

          <div className="mt-2 pt-2 border-t border-mail-border text-mail-accent-text">
            {t('sidebar.clickToSeeMore')}
          </div>
        </>
      ) : (
        <div className="text-mail-text-muted">{t('sidebar.loading')}</div>
      )}
    </div>,
    document.body
  );
}

/** A group's own folder fold, beside the accounts' and All Inboxes' (`__unified`) in `foldedAccounts`. */
const groupFoldKey = name => `__group:${name}`;

export function Sidebar({ onDismissDrawer, onAddAccount, onCompose, onOpenSettings, onOpenBackup, onOpenAccounts, onOpenDataUsage, onReportBug, onReferFriend, onOpenInsights, onOpenNotes, onOpenContacts, onOpenMail, insightsOpen = false, notesOpen = false, contactsOpen = false }) {
  const t = useT();
  const pa = usePrivateAttr();
  // Either full page hides the mail view, so neither leaves a folder or an
  // account looking selected.
  const mailHidden = insightsOpen || notesOpen || contactsOpen;
  const accounts = useAccountStore(s => s.accounts);
  const activeAccountId = useAccountStore(s => s.activeAccountId);
  // A view and a folder are two lists, and only one of them is on screen. The
  // account stays active — the daemon needs its mailboxes to run the view at
  // all — so what a view takes away is the highlight, not the account.
  const activeViewId = useViewStore(s => s.activeViewId);
  const mailboxes = useAccountStore(s => s.mailboxes);
  // The active account's vault-only folders, drawn under "On this computer"
  // after its server folders. Merged here only: `mailboxes` stays the server's.
  const localFolders = useAccountStore(s => s.localFolders?.[s.activeAccountId]);
  const shownMailboxes = useMemo(() => withLocalFolders(mailboxes, localFolders), [mailboxes, localFolders]);
  const activeMailbox = useAccountStore(s => s.activeMailbox);
  // STATUS counts for the folders that are not open. Keyed by account, and
  // `mailboxes` is the ACTIVE account's list, so that is the key to read.
  const folderStatus = useAccountStore(s => s.folderStatus);
  const connectionStatus = useAccountStore(s => s.connectionStatus);
  const failingAccounts = useAccountStore(s => s.failingAccounts);
  const connectionError = useAccountStore(s => s.connectionError);
  const connectionErrorType = useAccountStore(s => s.connectionErrorType);
  const connectionErrorCode = useAccountStore(s => s.connectionErrorCode);
  const suspectEmptyServerData = useSyncStore(s => s.suspectEmptyServerData);
  const totalEmails = useMessageListStore(s => s.totalEmails);
  const cachedCount = useMessageListStore(s => s.cachedCount);
  const loading = useSyncStore(s => s.loading);
  const loadingMore = useSyncStore(s => s.loadingMore);
  const manualRefreshSpinning = useAccountStore(s => s.manualRefreshSpinning);
  const activateAccount = useAccountStore(s => s.activateAccount);
  const refreshAllAccounts = useAccountStore(s => s.refreshAllAccounts);
  const [showScheduled, setShowScheduled] = useState(false);
  // The Scheduled folder leads to a Settings tab (Background helper from its
  // "keep running" card, Billing from its upgrade prompt); the folder closes
  // first so Settings is what is left on screen.
  const openSettingsFromScheduled = (tab) => { setShowScheduled(false); onOpenSettings?.(tab); };
  const scheduledPending = useScheduledStore(s => scheduledPendingCount(s.rows));

  // Single click resumes the folder you last read in that account; double click
  // is the shortcut straight to its Inbox. Bound on the row WRAPPER so all
  // three layouts (collapsed, tag cloud, expanded) get it from one place.
  //
  // Unconditional on purpose. A dblclick lands while the click's own activation
  // is still in flight, and the store it would be tested against is mid-switch:
  // a guard that skipped "already on this inbox" read the placeholder INBOX the
  // restore path paints first, returned, and let the click's real mailbox land
  // last. activateAccount aborts whatever is in flight, so the later call is
  // the one that wins — as long as it is actually made.
  const activateInbox = useCallback(
    (accountId) => {
      if (useViewStore.getState().activeViewId) useViewStore.getState().closeView();
      onOpenMail?.();
      return activateAccount(accountId, 'INBOX');
    },
    [activateAccount, onOpenMail],
  );
  const retryKeychainAccess = useAccountStore(s => s.retryKeychainAccess);
  const unreadPerAccount = useSettingsStore(s => s.unreadPerAccount);
  const unreadFlash = useUiStore(s => s.unreadFlash);
  const clearUnreadFlash = useUiStore(s => s.clearUnreadFlash);
  const transferHoverEnabled = useSettingsStore(s => s.transferHoverEnabled);

  // Only the local cache lagging the mailbox is real, user-visible progress.
  // This used to read `emails.length / totalEmails` — the store window, which
  // legitimately drops to a first-window paint on every account switch, so the
  // count fell back and climbed again and looked like a reload each time.
  const cacheFilling = totalEmails > 0 && cachedCount > 0 && cachedCount < totalEmails;

  const getOrderedAccounts = useSettingsStore(s => s.getOrderedAccounts);
  const displayNames = useSettingsStore(s => s.displayNames);
  const accountColors = useSettingsStore(s => s.accountColors);
  const accountGroups = useSettingsStore(s => s.accountGroups);
  const hiddenAccounts = useSettingsStore(s => s.hiddenAccounts);
  const sidebarCollapsed = useSettingsStore(s => s.sidebarCollapsed);
  const toggleSidebarCollapsed = useSettingsStore(s => s.toggleSidebarCollapsed);
  const sidebarAccounts = useSettingsStore(s => s.sidebarAccounts) === 'switcher' ? 'switcher' : 'list';
  // A switcher has no account list for folders to sit under: they take their own section there.
  const folderSetting = useSettingsStore(s => s.sidebarFolders);
  // The mode as chosen (switcher + nested already separate); Pinned only and Smart sit where shared
  // does and only filter, Tabs draws no folder block here, and the account tree draws it per account.
  const { sidebarFolders: folderMode } = normalizeSidebarParts(sidebarAccounts, folderSetting);
  const sidebarFolders = folderMode === 'pinned' || folderMode === 'smart' ? 'shared' : folderMode;
  const foldedAccounts = useSettingsStore(s => s.foldedAccounts);
  const folderHeight = useSettingsStore(s => s.sidebarFolderHeight);
  const pinnedFolders = useSettingsStore(s => s.pinnedFolders);
  const toggleAccountFolded = useSettingsStore(s => s.toggleAccountFolded);
  const setAllFolded = useSettingsStore(s => s.setAllFolded);
  const setAccountGroupsCollapsed = useSettingsStore(s => s.setAccountGroupsCollapsed);
  const folderActivity = useAccountStore(s => s.folderActivity);
  const tagCloud = useSettingsStore(s => s.sidebarStyle) === 'tagcloud';
  const sidebarDensity = useSettingsStore(s => s.sidebarDensity) || 'comfortable';
  // Smart folder mode asks the daemon for each folder's newest message date when the mode is chosen
  // or another account comes on screen. A new folder list is asked about where it is fetched
  // (activateAccount, refreshAccounts), not on every store write of the list; the workflow also drops
  // a repeat of the same question. Fire and forget; a missing answer hides nothing.
  useEffect(() => {
    const current = useMailStore.getState().mailboxes;
    if (folderSetting !== 'smart' || !activeAccountId || !current?.length) return;
    import('../services/workflows/folderActivity')
      .then(m => m.refreshFolderActivity(activeAccountId, current))
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderSetting, activeAccountId]);
  // Account tree: the folders of accounts that are not on screen come from the saved lists (read-only,
  // no server call). Asked for when a tree opens, and again for the account just left, whose list may
  // have changed while it was on screen.
  const accountMailboxes = useAccountStore(s => s.accountMailboxes);
  const localFoldersByAccount = useAccountStore(s => s.localFolders);
  const previousActiveRef = useRef(activeAccountId);
  const accountOrder = useSettingsStore(s => s.accountOrder);
  const setAccountOrder = useSettingsStore(s => s.setAccountOrder);
  // Customize Sidebar (utils/sidebarCustomize.js). Read through the normalizer: a test or an old
  // store may hold none of it, and that is the sidebar as it was.
  const appIcon = useSettingsStore(s => APP_ICONS[normalizeAppIcon(s.appIcon)]);
  const sidebarHiddenRaw = useSettingsStore(s => s.sidebarHidden);
  const hidden = useMemo(() => normalizeSidebarHidden(sidebarHiddenRaw), [sidebarHiddenRaw]);
  const shortcutsAt = useSettingsStore(s => s.sidebarShortcutsAt) === 'bottom' ? 'bottom' : 'top';
  const footerShown = useSettingsStore(s => s.sidebarFooter) !== false;
  // The bottom bar's links, and the download progress: in the bar, under the header, or nowhere.
  // Links have their own eye: with the bar hidden they still show, on a row of their own.
  const linksShown = !hidden.links;
  const versionLabel = !hidden.version && <div className="sidebar-version" title={version}>
    {t('sidebar.mailvaultVersion', { version: version.split('-')[0] })}
  </div>;
  const progressAt = useSettingsStore(s => s.sidebarProgressAt) === 'top' ? 'top' : 'bottom';
  const progressInBar = !hidden.progress && progressAt === 'bottom';
  // Once the progress has shown it keeps its height until its place changes: an account switch that
  // lands on one with nothing to download (or a count of 0 mid-switch) must not move the sidebar.
  const progressPlace = `${progressAt}|${!!hidden.progress}`;
  const [progressSeenAt, setProgressSeenAt] = useState(null);
  if (cacheFilling && !hidden.progress && progressSeenAt !== progressPlace) setProgressSeenAt(progressPlace);
  const progressReserved = !hidden.progress && progressSeenAt === progressPlace;
  const privacyOn = usePrivacyStore(s => s.enabled);
  const focusRunning = useFocusStore(s => !!s.endsAt);
  const portable = usePortableStore(s => !!s.status?.portable);
  // Edit mode, the More menu's position, and a counter the menu raises to open the focus dialog.
  const [editing, setEditing] = useState(false);
  // "Bottom" with no bottom bar drawn (customizing, or the bar turned off) still means the bottom.
  const progressStrip = progressInBar && (!footerShown || editing);
  const [moreMenu, setMoreMenu] = useState(null);
  const [focusSignal, setFocusSignal] = useState(0);
  // Hiding Views while one is open would leave nothing marked in the sidebar: leave the view.
  useEffect(() => {
    if (hidden.views && useViewStore.getState().activeViewId) useViewStore.getState().closeView();
  }, [hidden.views]);

  const storedExpanded = useSettingsStore(s => s.expandedFolders);
  const setStoredExpanded = useSettingsStore(s => s.setExpandedFolders);

  const [showErrorModal, setShowErrorModal] = useState(false);
  // WHICH account has held an error long enough to be worth a card - not a
  // bare boolean. A boolean only went false in the effect that follows an
  // account switch, so the incoming account's card rendered for one frame with
  // a repair button the 3s gate had not offered yet. Harmless while the card
  // appeared and vanished within a single render; once it animates out, that
  // frame becomes a visible flash. Comparing against the current account makes
  // it false in the switching render itself.
  const [errorReadyFor, setErrorReadyFor] = useState(null);
  const [chooserPosition, setChooserPosition] = useState(null);
  const accountTriggerRef = useRef(null);

  // Account hover bubble: today/month transfer stats, shown after a short delay
  const [hoverAccountId, setHoverAccountId] = useState(null);
  const [hoverStats, setHoverStats] = useState(null);
  const [hoverPos, setHoverPos] = useState(null);
  const hoverTimerRef = useRef(null);
  const hoverCloseTimerRef = useRef(null);
  const hoverRowRefs = useRef({});
  // Picking an account closes the folder list under the previous one. When
  // that list sits above the picked row, the row would jump up by its height;
  // shift the scroll by the same amount so the row stays under the pointer.
  const navScrollRef = useRef(null);
  const pickAnchorRef = useRef(null);
  const anchorPickedRow = accountId => {
    const el = hoverRowRefs.current[accountId];
    pickAnchorRef.current = el ? { accountId, top: el.getBoundingClientRect().top } : null;
  };
  useLayoutEffect(() => {
    const anchor = pickAnchorRef.current;
    pickAnchorRef.current = null;
    if (!anchor || anchor.accountId !== activeAccountId) return;
    const el = hoverRowRefs.current[anchor.accountId];
    const scroller = navScrollRef.current;
    if (el && scroller) scroller.scrollTop += el.getBoundingClientRect().top - anchor.top;
  }, [activeAccountId]);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = null;
  }, []);

  // Cancels a pending dismissal — this is what lets the pointer cross the gap
  // between the row and the bubble without the bubble unmounting underneath it.
  const cancelHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = null;
  }, []);

  const handleAccountHoverEnd = useCallback(() => {
    clearHoverTimer();
    cancelHoverClose();
    setHoverAccountId(null);
    setHoverStats(null);
    setHoverPos(null);
  }, [clearHoverTimer, cancelHoverClose]);

  /** Leaving the row only schedules the close; entering the bubble cancels it. */
  const scheduleHoverClose = useCallback(() => {
    clearHoverTimer();
    cancelHoverClose();
    hoverCloseTimerRef.current = setTimeout(handleAccountHoverEnd, HOVER_CLOSE_MS);
  }, [clearHoverTimer, cancelHoverClose, handleAccountHoverEnd]);

  const handleAccountHoverStart = useCallback((accountId) => {
    clearHoverTimer();
    cancelHoverClose();
    if (!transferHoverEnabled || import.meta.env.ARIA_PHONE) return;
    hoverTimerRef.current = setTimeout(async () => {
      const el = hoverRowRefs.current[accountId];
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const top = Math.max(8, Math.min(rect.top, window.innerHeight - HOVER_BUBBLE_HEIGHT));
      setHoverPos({ top, left: rect.right + 8 });
      setHoverAccountId(accountId);

      const cached = transferStatsHoverCache.get(accountId);
      if (cached && Date.now() - cached.ts < HOVER_CACHE_MS) {
        setHoverStats(cached.data);
        return;
      }
      setHoverStats(null); // show "Loading..." while the fetch is in flight
      try {
        const res = await api.getTransferStats(accountId);
        const data = res?.accounts?.[accountId] || null;
        transferStatsHoverCache.set(accountId, { data, ts: Date.now() });
        setHoverStats(data);
      } catch (e) {
        console.warn('[Sidebar] transfer stats fetch failed:', e);
      }
    }, HOVER_DELAY_MS);
  }, [clearHoverTimer, cancelHoverClose, transferHoverEnabled]);

  // Timers outlive the component otherwise — a close firing after unmount is a
  // setState on a dead tree.
  useEffect(() => () => { clearHoverTimer(); cancelHoverClose(); }, [clearHoverTimer, cancelHoverClose]);

  const openHoveredAccountUsage = useCallback(() => {
    if (hoverAccountId) onOpenDataUsage?.(hoverAccountId);
    handleAccountHoverEnd();
  }, [hoverAccountId, onOpenDataUsage, handleAccountHoverEnd]);

  // Delay showing connection errors by 3 seconds — transient errors on launch resolve quickly
  useEffect(() => {
    setErrorReadyFor(null);
    if (connectionStatus === 'error') {
      const timer = setTimeout(() => setErrorReadyFor(activeAccountId), 3000);
      return () => clearTimeout(timer);
    }
  }, [connectionStatus, activeAccountId]);
  // While the daemon cannot read the keychain, its unlock card is the one
  // place that says so: the account's "Password missing" or timeout notice
  // would be the same problem told twice, in worse words.
  const keychainBlocked = useKeychainGateStore(s => s.blocked);
  // Same for a portable copy's unlock card.
  const portableLocked = usePortableStore(s => s.status.portable && s.status.locked);
  // Retry hides the notice until the attempt settles; a failure then shows it
  // again at once, since the status never left `error`. The restore
  // descriptor's paint would return before the server is even asked, so the
  // retry takes the background-refresh path, which awaits it and keeps the
  // rows on screen. The ref turns away a second click on the card while it
  // animates out.
  // All Inboxes has no folder of its own to reload ('UNIFIED' is not one): it
  // refreshes that account alone and repaints the merged list.
  const [retryingFor, setRetryingFor] = useState(null);
  const retryingRef = useRef(false);
  const retryConnection = useCallback(async (accountId, mailbox) => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetryingFor(accountId);
    try {
      await (mailbox === 'UNIFIED'
        ? refreshAllAccounts({ accountId })
        : activateAccount(accountId, mailbox, { _backgroundRefresh: true }));
    } catch (err) {
      console.warn('[Sidebar] connection retry failed:', err);
    } finally {
      retryingRef.current = false;
      setRetryingFor(null);
    }
  }, [activateAccount, refreshAllAccounts]);
  const showError = !keychainBlocked && !portableLocked && errorReadyFor !== null && errorReadyFor === activeAccountId
    && retryingFor !== activeAccountId;

  const unifiedInbox = useAccountStore(s => s.unifiedInbox);
  const unifiedGroup = useAccountStore(s => s.unifiedGroup);
  const setUnifiedInbox = useAccountStore(s => s.setUnifiedInbox);
  // What is marked: one rule for this sidebar and the phone's drawer (utils/sidebarSelection.js).
  const selection = sidebarSelection({ unified: unifiedInbox, group: unifiedGroup, accountId: activeAccountId, mailbox: activeMailbox, viewId: activeViewId, mailHidden });

  useEffect(() => { setChooserPosition(null); }, [sidebarAccounts, sidebarFolders, sidebarCollapsed, activeAccountId, unifiedInbox]);

  const orderedAccounts = useMemo(
    () => getOrderedAccounts(accounts).filter(a => !hiddenAccounts[a.id]),
    [accounts, hiddenAccounts, getOrderedAccounts, accountOrder]
  );
  const sections = useMemo(() => groupAccounts(orderedAccounts, accountGroups), [orderedAccounts, accountGroups]);
  const accountImages = useAccountImages(accounts);
  useEffect(() => {
    if (sidebarFolders !== 'tree') return;
    const previous = previousActiveRef.current;
    previousActiveRef.current = activeAccountId;
    const load = (id, opts) => import('../services/workflows/accountMailboxes')
      .then(m => m.loadAccountMailboxes(id, opts)).catch(() => {});
    if (previous && previous !== activeAccountId) load(previous, { force: true });
    // A folded account draws nothing, so only unfolded ones are read. `undefined` is "never read";
    // `null` is "nothing saved yet", which the workflow asks again on its own timer.
    for (const account of orderedAccounts) {
      const wanted = !isFoldedAccount(foldedAccounts, account.id, sidebarFolders);
      if (account.id !== activeAccountId && wanted && accountMailboxes?.[account.id] === undefined) load(account.id);
    }
  }, [sidebarFolders, orderedAccounts, activeAccountId, foldedAccounts, accountMailboxes]);
  const groupNav = useAccountGroupNav(sections, accounts, mailHidden, onOpenMail);
  const collapsed = !onDismissDrawer && sidebarCollapsed;
  const showUnifiedInbox = showAllInboxesRow(orderedAccounts.length, hidden);
  // All Inboxes counts every shown account; a group inbox only its own.
  const unifiedUnread = groupUnread(orderedAccounts, unifiedInbox ? unifiedGroup || null : null, { accountGroups, unreadPerAccount });
  const allUnread = groupUnread(orderedAccounts, null, { unreadPerAccount });
  const unreadBadge = count => count > 0 && <span className="sidebar-unread-count">{count > 99 ? '99+' : count}</span>;
  const activeAccount = orderedAccounts.find(a => a.id === activeAccountId);

  const folderTree = useMemo(() => buildMailboxTree(mailboxes), [mailboxes]);
  const localFolderTree = useMemo(() => buildMailboxTree(shownMailboxes, { local: true }), [shownMailboxes]);
  // The collapsed rail has no "More folders" row: Pinned only and Smart draw there what their rule
  // keeps (Inbox, pins, the open folder, active ones), local folders always; the wide sidebar lists the rest.
  const railVisible = useMemo(() => {
    if (!collapsed || (folderMode !== 'pinned' && folderMode !== 'smart')) return null;
    const list = shownMailboxes || [];
    const { shown } = visibleFolderPaths({
      mode: folderMode, mailboxes: list.filter(box => !box.local), pinned: pinnedFolders?.[activeAccountId],
      counts: folderStatus?.[activeAccountId], activity: folderActivity?.[activeAccountId],
      activePath: activeMailbox, now: Date.now(), parents: false,
    });
    for (const box of list) if (box.local) shown.add(box.path);
    return shown;
  }, [collapsed, folderMode, shownMailboxes, pinnedFolders, activeAccountId, folderStatus, folderActivity, activeMailbox]);

  // Whatever was open last time, plus every folder that has to be open for the
  // one being read to be on screen — a hit opened from search can be five
  // levels down inside four collapsed parents.
  const expandedFolders = useMemo(() => {
    const set = new Set(storedExpanded[activeAccountId] || []);
    for (const p of mailboxAncestors(activeMailbox, folderTree)) set.add(p);
    // A nested local folder (an import tree) opens its parents the same way.
    for (const p of mailboxAncestors(activeMailbox, localFolderTree)) set.add(p);
    return set;
  }, [storedExpanded, activeAccountId, activeMailbox, folderTree, localFolderTree]);

  // The subfolders an account has open: the saved ones, plus (for the account on screen) every parent
  // of the folder being read. The account tree opens any account's subfolders, so the account is named.
  const expandedOf = (accountId) => (accountId === activeAccountId ? expandedFolders : new Set(storedExpanded[accountId] || []));
  const toggleFolderOf = (accountId, path) => {
    const next = new Set(expandedOf(accountId));
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setStoredExpanded(accountId, next);
  };
  const toggleFolder = (path) => toggleFolderOf(activeAccountId, path);

  // A folder with folders under it lists the whole branch; a leaf is an
  // ordinary folder and takes the ordinary path. The decision itself lives in
  // openFolder, because a remembered folder has to be restored the same way.
  const openMailFolder = (accountId, path) => {
    // Opening a folder leaves the view: the list shows one or the other.
    if (useViewStore.getState().activeViewId) useViewStore.getState().closeView();
    onOpenMail?.();
    return openFolder(accountId, path);
  };
  const selectFolder = (path) => openMailFolder(activeAccountId, path);

  // ── Folder operations ──
  // The menu and dialogs are FolderOps (sidebar/FolderOps.jsx), opened through folderOpsStore so the
  // Tabs folder mode's chips open the same ones.
  const onFolderContextMenu = (node, at, accountId = activeAccountId) => useFolderOpsStore.getState().openFolderMenu({ node, ...at, accountId });
  const folderOpsUi = <FolderOps onOpenSettings={onOpenSettings} />;

  // Shared hover bubble (rendered in both collapsed and expanded views)
  const hoverBubble = hoverAccountId && hoverPos && (
    <TransferStatsHoverBubble
      pos={hoverPos}
      stats={hoverStats}
      onClick={openHoveredAccountUsage}
      onMouseEnter={cancelHoverClose}
      onMouseLeave={scheduleHoverClose}
    />
  );

  // Recovery details stay out of navigation, but every existing repair remains available.
  const errorModal = (
    <Dialog
      open={Boolean(showErrorModal && activeAccount)}
      onClose={() => setShowErrorModal(false)}
      size="sm"
      title={t('sidebar.accountConnection')}
      description={pa(activeAccount?.email, 'email')}
    >
      {connectionError && <p className="text-sm text-mail-text-muted whitespace-pre-wrap break-words">{connectionError}</p>}
      {connectionErrorType === 'passwordMissing' && (
        <Button variant="secondary" size="sm" onClick={retryKeychainAccess}>
          <RefreshCw size={14} />{t('common.retry')}
        </Button>
      )}
      {activeAccount?.authType !== 'oauth2' && ['passwordMissing', 'oauthExpired', 'serverError'].includes(connectionErrorType) && (
        <div className="pt-3 border-t border-mail-border">
          <p className="text-xs text-mail-text-muted mb-2">{t('sidebar.switchedProviders')}</p>
          <Button variant="secondary" size="sm" title={t('sidebar.repointAccount')}
            onClick={() => { setShowErrorModal(false); onDismissDrawer?.(); useSettingsStore.getState().openChangeServer(activeAccount.id); }}>
            {t('sidebar.changeServer')}
          </Button>
        </div>
      )}
      {connectionErrorType === 'outlookOAuth' && (
        <button
          onClick={async () => {
            const url = appLink('https://mailvaultapp.com/faq.html#microsoft-outlook-oauth2', 'connection_error');
            if (window.__TAURI__) {
              const { open } = await import('@tauri-apps/plugin-shell');
              await open(url);
            } else window.open(url, '_blank');
          }}
          className="text-sm text-mail-accent-text hover:underline"
        >{t('sidebar.learnMoreFaq')}</button>
      )}
    </Dialog>
  );

  const insightsEntry = <button type="button" data-testid="open-insights" onClick={onOpenInsights}
    aria-label={t('insights.title')} title={t('insights.title')} aria-current={insightsOpen ? 'page' : undefined}
    className={`sidebar-account-row sidebar-insights-row ${collapsed ? 'sidebar-insights-collapsed' : ''} ${insightsOpen ? 'sidebar-account-selected' : ''}`}>
    <span className="sidebar-unified-icon"><Network size={17} aria-hidden="true" /></span>{!collapsed && <span className="sidebar-account-name">{t('insights.title')}</span>}
  </button>;

  // ── Customize Sidebar ──
  // Moves write the whole saved order (hidden accounts too), with the shown ones re-slotted.
  const fullOrder = () => getOrderedAccounts(accounts).map(a => a.id);
  const shownIds = orderedAccounts.map(a => a.id);
  // Within its group: `ids` are the shown accounts of the account's own section.
  const moveAccount = (id, delta, ids = shownIds) => setAccountOrder(moveVisibleAccount(fullOrder(), ids, id, delta));
  const reorderAccounts = ids => setAccountOrder(reorderVisibleAccounts(fullOrder(), ids));
  const openMoreMenu = event => {
    const rect = event.currentTarget.getBoundingClientRect();
    setMoreMenu(collapsed ? { top: Math.max(8, rect.top - 8), left: rect.right + 6 } : { top: rect.bottom + 4, left: rect.left });
  };
  // The rail has no room to edit in: Customize opens the wide sidebar first.
  const startCustomizing = () => { if (collapsed) toggleSidebarCollapsed(); setEditing(true); };
  const stopCustomizing = useCallback(() => setEditing(false), []);
  const togglePrivacy = () => { if (usePrivacyStore.getState().setEnabled(!privacyOn) === 'premium') onOpenSettings?.('billing'); };
  // Fold all / Unfold all: every shown account, All Inboxes when it is drawn, and every group: its
  // folder block and its account list (with Tabs folders, as on the phone, the list is all that folds).
  const groupNames = sections.filter(section => section.name).map(section => section.name);
  const foldIds = [...orderedAccounts.map(a => a.id), ...(showUnifiedInbox ? ['__unified'] : []), ...groupNames.map(groupFoldKey)];
  const foldAll = () => { setAllFolded(foldIds, true); setAccountGroupsCollapsed(groupNames, true); };
  const unfoldAll = () => { setAllFolded(foldIds, false); setAccountGroupsCollapsed(groupNames, false); };
  const linkButtons = <>
    <Button variant="ghost" icon size="sm" onClick={onReportBug} title={t('sidebar.reportABug')} aria-label={t('sidebar.reportABug')}><Bug size={15} /></Button>
    <Button variant="ghost" icon size="sm" onClick={onReferFriend} title={t('sidebar.referAFriend')} aria-label={t('sidebar.referAFriend')}><Gift size={15} /></Button>
    <Button variant="ghost" icon size="sm" onClick={() => openInBrowser(DISCORD_INVITE).catch(() => {})} title={t('bugReport.joinDiscord')} aria-label={t('bugReport.joinDiscord')}><DiscordLogo size={15} /></Button>
    <Button variant="ghost" icon size="sm" onClick={() => openInBrowser(X_PROFILE).catch(() => {})} title={t('bugReport.followX')} aria-label={t('bugReport.followX')}><XLogo size={13} /></Button>
  </>;
  const moreMenuUi = <SidebarMoreMenu position={moreMenu} onClose={() => setMoreMenu(null)} footerShown={footerShown} linksShown={linksShown}
    onFoldAll={collapsed ? undefined : foldAll} onUnfoldAll={collapsed ? undefined : unfoldAll}
    onCustomize={startCustomizing} onStartFocus={() => setFocusSignal(n => n + 1)} privacyOn={privacyOn} onTogglePrivacy={togglePrivacy}
    onReportBug={onReportBug} onReferFriend={onReferFriend}
    onDiscord={() => openInBrowser(DISCORD_INVITE).catch(() => {})} onX={() => openInBrowser(X_PROFILE).catch(() => {})} />;
  const moreButton = glyph => <Button variant="ghost" icon size="sm" onClick={openMoreMenu} title={t('sidebar.more')} aria-label={t('sidebar.more')}
    aria-haspopup="dialog" aria-expanded={!!moreMenu} data-testid="sidebar-more" className={editing ? 'is-active' : undefined}>
    <MoreHorizontal size={glyph} className={collapsed ? 'text-mail-text-muted' : undefined} />
  </Button>;
  // With the bar hidden, the menu's Start focus session opens the same dialog, without its button.
  const hiddenFocusDialog = !footerShown && <FocusTimerButton trigger={false} openSignal={focusSignal} onStarted={onDismissDrawer} onUpgrade={() => onOpenSettings?.('billing')} />;
  // A right click on the sidebar's own background (not on a row) offers Customize too.
  const onNavContextMenu = event => {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    setMoreMenu({ top: event.clientY, left: event.clientX });
  };

  // --- COLLAPSED SIDEBAR ---
  if (collapsed) {
    return (
      <div className="sidebar-collapsed-rail w-14 h-full bg-mail-surface border-r border-mail-border flex flex-col items-center relative">
        {/* Expand button */}
        <div data-tauri-drag-region className="sidebar-rail-header w-full py-3 flex justify-center border-b border-mail-border flex-shrink-0">
          <Button variant="ghost" icon size="md"
            onClick={toggleSidebarCollapsed}
            title={t('sidebar.expandSidebar')}
          >
            <PanelLeftOpen size={18} className="text-mail-text-muted" />
          </Button>
        </div>

        {/* Compose */}
        <div className="w-full py-2 flex justify-center border-b border-mail-border shrink-0">
          <button
            onClick={onCompose}
            className="p-2.5 bg-mail-accent-fill hover:bg-mail-accent-hover text-white rounded-lg transition-colors"
            title={t('sidebar.compose')}
          >
            <PenSquare size={16} />
          </button>
        </div>

        {/* All Inboxes (collapsed) */}
        {showUnifiedInbox && (
          <div className="w-full py-2 border-b border-mail-border flex justify-center shrink-0">
            <button
              data-testid="all-inboxes-btn"
              aria-current={selection.allInboxes ? 'true' : undefined}
              onClick={() => { onOpenMail?.(); setUnifiedInbox(true); }}
              className={`relative p-2 rounded-lg transition-all
                         ${selection.allInboxes
                           ? 'bg-mail-accent/10 text-mail-accent-text'
                           : 'text-mail-text-muted hover:text-mail-text hover:bg-mail-surface-hover'}`}
              title={t('sidebar.allInboxes')}
            >
              <Layers size={16} />
              {allUnread > 0 && (
                <span aria-hidden="true" className="absolute -top-0.5 -right-0.5 min-w-[14px] h-[14px] px-0.5 rounded-full
                                  bg-mail-accent-fill text-white text-[9px] leading-[14px] text-center">
                  {allUnread > 99 ? '99+' : allUnread}
                </span>
              )}
            </button>
          </div>
        )}

        {!hidden.scheduled && <div className="w-full py-2 flex justify-center shrink-0">
          <button
            type="button"
            data-testid="sidebar-scheduled-btn-collapsed"
            onClick={() => setShowScheduled(true)}
            className="relative p-2 rounded-lg transition-all text-mail-text-muted hover:text-mail-text hover:bg-mail-surface-hover"
            title={t('scheduled.sidebar.label')}
          >
            <Clock size={16} />
            {scheduledPending > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-[14px] h-[14px] px-0.5 rounded-full
                                bg-mail-accent-fill text-white text-[9px] leading-[14px] text-center">
                {scheduledPending}
              </span>
            )}
          </button>
        </div>}

        {!hidden.insights && <div className="w-full py-2 border-b border-mail-border flex justify-center shrink-0">{insightsEntry}</div>}

        {/* Account icons */}
        <SidebarViews collapsed hidden={hidden} onOpenSettings={onOpenSettings} onOpenNotes={onOpenNotes} onOpenContacts={onOpenContacts} onOpenMail={onOpenMail} notesOpen={notesOpen} contactsOpen={contactsOpen} mailHidden={mailHidden} />
        <div className="desk-rail-nav">
          <div className="sidebar-collapsed-accounts w-full py-2 border-b border-mail-border flex flex-col items-center gap-1 flex-1 min-h-0 overflow-y-auto">
            <AccountSections compact sections={sections} {...groupNav} onOpenGroup={groupNav.openGroup} onToggleGroup={groupNav.toggleGroup} renderAccount={account => (
              <div
                key={account.id}
                ref={el => { hoverRowRefs.current[account.id] = el; }}
                onMouseEnter={() => handleAccountHoverStart(account.id)}
                onMouseLeave={scheduleHoverClose}
              >
                <CollapsedAccountButton
                  account={account}
                  label={displayNames[account.id] || account.name || account.email}
                  isActive={account.id === selection.accountId}
                  color={getAccountColor(accountColors, account)}
                  initial={getAccountInitial(account, displayNames[account.id])}
                  image={accountImages[account.id]}
                  unifiedInbox={unifiedInbox}
                  connectionStatus={connectionStatus} failing={!!failingAccounts?.[account.id]}
                  unreadCount={unreadPerAccount[account.id] || 0}
                  onActivateInbox={() => activateInbox(account.id)}
                  onActivate={() => {
                    const lastMailbox = useSettingsStore.getState().getLastMailbox(account.id);
                    openMailFolder(account.id, lastMailbox || 'INBOX');
                  }}
                  onOpenBackup={onOpenBackup}
                  insightsOpen={mailHidden}
                />
              </div>
            )} />
            {orderedAccounts.length === 0 && (
              <button
                data-testid="add-account-btn"
                onClick={onAddAccount}
                className="p-1.5 hover:bg-mail-surface-hover rounded-lg transition-all"
                title={t('sidebar.addAccount')}
              >
                <Plus size={16} className="text-mail-text-muted" />
              </button>
            )}
          </div>

          {/* Folder icons with expandable children — hidden in unified inbox mode */}
          {/* Tabs mode keeps the folders in the chip row above the list; the rail draws none. */}
          {sidebarFolders !== 'tabs' && unifiedInbox && <UnifiedFolderList compact onOpenMail={onOpenMail} mailHidden={mailHidden} />}
          {sidebarFolders !== 'tabs' && !unifiedInbox && <div className="sidebar-collapsed-folders flex-1 min-h-0 overflow-y-auto w-full py-2 text-sm">
            <FolderTree
              compact
              visiblePaths={railVisible}
              accountId={activeAccountId}
              mailboxes={shownMailboxes}
              activeMailbox={selection.folder}
              expanded={expandedFolders}
              onToggle={toggleFolder}
              onSelect={selectFolder}
              counts={folderStatus?.[activeAccountId]}
              onContextMenu={onFolderContextMenu}
            />
          </div>}

        </div>
        {/* Footer icons */}
        <div className="w-full py-2 border-t border-mail-border flex flex-col items-center gap-0.5 shrink-0">
          <Button variant="ghost" icon size="sm"
            onClick={refreshCurrentView}
            title={t('sidebar.refreshEmails')}
          >
            <RefreshIcon size={15} className="text-mail-text-muted" spinning={loading || loadingMore || manualRefreshSpinning} />
          </Button>
          {/* Backup in progress indicator (collapsed) */}
          <CollapsedBackupIcon onOpenBackup={onOpenBackup} />
          <Button variant="ghost" icon size="sm"
            onClick={onOpenSettings}
            data-testid="open-settings"
            title={t('sidebar.settings')}
          >
            <Settings size={15} className="text-mail-text-muted" />
          </Button>
          {moreButton(15)}
          {footerShown && <FocusTimerButton collapsed onUpgrade={() => onOpenSettings('billing')} />}
          {!footerShown && focusRunning && <span className="p-2" title={t('sidebar.customize.focusRunning')} data-testid="sidebar-chip-focus">
            <Timer size={15} className="text-mail-accent-text" aria-label={t('sidebar.customize.focusRunning')} />
          </span>}
          {(footerShown || privacyOn) && <PrivacyModeButton onUpgrade={() => onOpenSettings('billing')} />}
          {linksShown && <>
          <Button variant="ghost" icon size="sm"
            onClick={onReportBug}
            title={t('sidebar.reportABug')}
          >
            <Bug size={15} className="text-mail-text-muted" />
          </Button>
          <Button variant="ghost" icon size="sm"
            onClick={onReferFriend}
            title={t('sidebar.referAFriend')}
          >
            <Gift size={15} className="text-mail-text-muted" />
          </Button>
          <Button variant="ghost" icon size="sm"
            onClick={() => openInBrowser(DISCORD_INVITE).catch(() => {})}
            title={t('bugReport.joinDiscord')} aria-label={t('bugReport.joinDiscord')}
          >
            <span className="text-mail-text-muted"><DiscordLogo size={15} /></span>
          </Button>
          <Button variant="ghost" icon size="sm"
            onClick={() => openInBrowser(X_PROFILE).catch(() => {})}
            title={t('bugReport.followX')} aria-label={t('bugReport.followX')}
          >
            <span className="text-mail-text-muted"><XLogo size={13} /></span>
          </Button>
          </>}
          {totalEmails > 0 && !hidden.progress && (footerShown || loading || cacheFilling) && (
            <div
              className="p-2"
              title={cacheFilling
                ? t('sidebar.emailsDownloaded', { cachedCount: formatCount(cachedCount), totalEmails: formatCount(totalEmails) })
                : t('sidebar.emails', { totalEmails: formatCount(totalEmails) })}
            >
              {(loading || cacheFilling) ? (
                <RefreshCw size={14} className="animate-spin text-mail-accent-text" />
              ) : (
                <HardDrive size={14} className="text-mail-text-muted" />
              )}
            </div>
          )}
        </div>

        {errorModal}
        {hoverBubble}
        {folderOpsUi}
        {moreMenuUi}
        {hiddenFocusDialog}
        {showScheduled && <ScheduledFolderModal onClose={() => setShowScheduled(false)} onEdit={onDismissDrawer} onOpenSettings={openSettingsFromScheduled} />}
      </div>
    );
  }

  // --- EXPANDED SIDEBAR ---
  const closeChooser = () => setChooserPosition(null);
  const openChooser = () => {
    handleAccountHoverEnd();
    const rect = accountTriggerRef.current.getBoundingClientRect();
    // Keep the selected account as the visual anchor; shared Popover clamps
    // the complete panel if a short window cannot fit it underneath.
    accountTriggerRef.current.focus();
    setChooserPosition({ left: rect.left, top: rect.bottom + 6, width: Math.max(280, rect.width) });
  };
  const useSwitcher = sidebarAccounts === 'switcher';
  // Own section beside an account list: the folders sit at the bottom at the height the user dragged
  // (FolderSectionResizer), the accounts take what is left above them.
  const ownSection = sidebarFolders === 'separate' && !useSwitcher;
  const folderSectionStyle = ownSection && folderHeight ? { '--sidebar-folder-height': `${folderHeight}px` } : undefined;
  // Folders under the selected account: the same selector, mounted inside the
  // account list right below that account (or All Inboxes), not in a section.
  const nested = sidebarFolders === 'nested';
  // An open view closes the folders under the selected row; picking an inbox
  // again reopens them, in the mail source (All mail / Server / Vault) kept in the store.
  const nestedFolders = nested && !activeViewId;
  const openNewFolder = () => useFolderOpsStore.getState().openNewFolder(null);
  // The group that holds the selector under its header: a group inbox that is
  // open, or the active account's group while it is collapsed (its rows, and
  // the selector under them, are not drawn then).
  const activeGroup = accountGroups?.[activeAccountId];
  const nestedGroup = unifiedInbox ? unifiedGroup
    : activeGroup && groupNav.collapsed?.[activeGroup] ? activeGroup : null;
  // The fold of the folder block on screen: the selected account's, All Inboxes' (`__unified`), or the
  // open group's own (`__group:<name>`), so All Inboxes' fold never hides a group's folders.
  const foldKey = unifiedInbox ? (unifiedGroup ? groupFoldKey(unifiedGroup) : '__unified') : activeAccountId;
  const foldedOf = id => isFoldedAccount(foldedAccounts, id, sidebarFolders);
  const folded = foldedOf(foldKey);
  // Outside the account tree a folder block starts folded each time its row is selected, as a tree
  // row starts; its chevron opens it. The tree keeps each row's fold, and Tabs has no block.
  const foldOnSelect = id => { if (sidebarFolders !== 'tree' && sidebarFolders !== 'tabs') setAllFolded([id], true); };
  const openGroup = name => { foldOnSelect(groupFoldKey(name)); groupNav.openGroup(name); };
  const renderFolderSelector = (heading = false, newFolder = false) => (
    <FolderSelector heading={heading} newFolder={newFolder} unifiedInbox={unifiedInbox} mailHidden={mailHidden} onOpenMail={onOpenMail}
      folderMode={folderMode} folded={folded} pinned={pinnedFolders?.[activeAccountId]} activity={folderActivity?.[activeAccountId]}
      fold={<FoldChevron name={shownAccountLabel} folded={folded} onToggle={() => toggleAccountFolded(foldKey)} />}
      style={folderSectionStyle}
      onNewFolder={openNewFolder} accountId={activeAccountId} mailboxes={shownMailboxes}
      activeMailbox={selection.folder} expanded={expandedFolders}
      onToggle={toggleFolder} onSelect={selectFolder} counts={folderStatus?.[activeAccountId]}
      onContextMenu={onFolderContextMenu} flash={unreadFlash} onFlashEnd={clearUnreadFlash} />
  );
  const unifiedFolded = foldedOf('__unified');
  // A chevron on a row only in the account tree, where it folds that row's folders. Every other mode
  // folds the folder block with the chevron below its mail source switch (FolderSelector `fold`).
  const tree = sidebarFolders === 'tree';
  // In the account tree an unfolded row shows its folders, and the open folder is what is marked there;
  // the row itself is marked only while folded.
  const unifiedOpen = selection.allInboxes;
  const renderUnifiedRow = (chooser = false) => showUnifiedInbox && (
    <div className={chooser || !tree ? undefined : 'sidebar-unified-wrap sidebar-unified-fold-right'}>
    <button type="button" data-account-choice data-testid="all-inboxes-btn" aria-current={unifiedOpen && (chooser || !tree || unifiedFolded) ? 'true' : undefined}
      className={`sidebar-account-row sidebar-unified-row ${unifiedOpen && (chooser || !tree || unifiedFolded) ? 'sidebar-account-selected' : ''}`}
      onClick={() => {
        if (chooser) closeChooser();
        if (useViewStore.getState().activeViewId) useViewStore.getState().closeView();
        foldOnSelect('__unified');
        onOpenMail?.();
        setUnifiedInbox(true);
      }}>
      <span className="sidebar-unified-icon"><Layers size={17} /></span>
      <span className="flex-1 min-w-0 truncate text-left">{t('sidebar.allInboxes')}</span>
      {allUnread > 0 && <span className="sidebar-unread-count" aria-hidden="true">{allUnread > 99 ? '99+' : allUnread}</span>}
    </button>
    {!chooser && tree && <FoldChevron name={t('sidebar.allInboxes')} folded={unifiedFolded}
      onToggle={() => toggleAccountFolded('__unified')} side="right" />}
    </div>
  );
  const renderAccount = (account, chooser = false) => (
    <div key={account.id}
      ref={el => { if (!chooser) hoverRowRefs.current[account.id] = el; }}
      onMouseEnter={chooser ? undefined : () => handleAccountHoverStart(account.id)}
      onMouseLeave={chooser ? undefined : scheduleHoverClose}>
      <ExpandedAccountRow account={account} label={displayNames[account.id] || account.name || account.email}
        isActive={account.id === selection.accountId} color={getAccountColor(accountColors, account)}
        initial={getAccountInitial(account, displayNames[account.id])} image={accountImages[account.id]} unifiedInbox={unifiedInbox}
        connectionStatus={connectionStatus} failing={!!failingAccounts?.[account.id]} unreadCount={unreadPerAccount[account.id] || 0}
        insightsOpen={mailHidden}
        onActivateInbox={() => { if (chooser) closeChooser(); activateInbox(account.id); }}
        onActivate={() => {
          if (chooser) closeChooser();
          else if (nested) anchorPickedRow(account.id);
          foldOnSelect(account.id);
          // A folded account in the tree opens its Inbox; anywhere else the folder open last.
          const lastMailbox = tree && foldedOf(account.id) ? 'INBOX' : useSettingsStore.getState().getLastMailbox(account.id);
          openMailFolder(account.id, lastMailbox || 'INBOX');
        }}
        onOpenBackup={id => { if (chooser) closeChooser(); onOpenBackup?.(id); }}
        foldable={!chooser && !useSwitcher && tree} folded={foldedOf(account.id)}
        quiet={!chooser && tree && !foldedOf(account.id)}
        onToggleFold={() => toggleAccountFolded(account.id)} foldSide="right"
        trailing={(nestedFolders || (sidebarFolders === 'tree' && !activeViewId)) && !chooser && !unifiedInbox && account.id === activeAccountId ? <NewFolderButton onClick={openNewFolder} /> : null} />
    </div>
  );
  // Account tree: one account's folders inline under its row. The account on screen draws its live list,
  // the others the saved one ("Loading folders" until it arrives, "No folders yet" with a way to its
  // Inbox when nothing is saved); the open folder is marked only under its own account, and everything
  // here is a store write or an open of that account's folder. A folded account draws nothing.
  const renderAccountTree = account => {
    const id = account.id;
    if (foldedOf(id)) return null;
    const live = id === activeAccountId;
    const saved = accountMailboxes?.[id];
    const list = live ? shownMailboxes : saved ? withLocalFolders(saved, localFoldersByAccount?.[id]) : null;
    const here = selection.accountId === id;
    return <div key={`tree-${id}`} className="sidebar-account-tree" data-testid="account-tree-folders" data-account={id}>
      <AccountFolders accountId={id} mailboxes={list} loading={!list} tagCloud={tagCloud}
        onOpenInbox={!live && saved === null ? () => openMailFolder(id, 'INBOX') : null}
        activeMailbox={here ? activeMailbox : null} expanded={expandedOf(id)} onToggle={path => toggleFolderOf(id, path)}
        onSelect={path => openMailFolder(id, path)} counts={folderStatus?.[id]} pinned={pinnedFolders?.[id]}
        onContextMenu={(node, at) => onFolderContextMenu(node, at, id)}
        flash={live ? unreadFlash : undefined} onFlashEnd={live ? clearUnreadFlash : undefined} />
    </div>;
  };
  // Account tree, under a group header: the generic folders, shown and hidden with the group's account
  // rows by its chevron (never by selecting it). A click opens the group inbox first, then the folder.
  const renderTreeGroupBody = name => !(Object.hasOwn(groupNav.collapsed || {}, name) && groupNav.collapsed[name])
    && <div className="sidebar-account-tree" data-testid="account-tree-folders" data-account={`__group:${name}`}>
      <UnifiedFolderList tagCloud={tagCloud} onOpenMail={onOpenMail} mailHidden={mailHidden} active={unifiedInbox && unifiedGroup === name} group={name} />
    </div>;
  // Keyed by account: switching accounts must swap the notice, not collapse it.
  // Without the key React keeps the same AnimatePresence and the outgoing
  // account's card plays its exit animation while already showing the INCOMING
  // account's error - including a repair button the 3s persistence gate has not
  // offered yet. A new key remounts the subtree, so the swap is instant and only
  // a notice that appears or clears within one account animates.
  const renderAccountNotice = account => account && (
    <div key={`notice-${account.id}`}>
      <AnimatePresence initial={false}>
        {suspectEmptyServerData?.accountId === account.id && (
          <motion.div key="cached-data" {...noticeMotion}>
            <div data-testid="cached-data-banner" className="sidebar-connection-notice">
              <p role="status"><AlertTriangle size={13} aria-hidden="true" /><span>{t('sidebar.showingCachedData')}</span></p>
              <p className="sidebar-cache-explanation">{suspectEmptyServerData.message}</p>
              <Button variant="link" size="xs" onClick={refreshCurrentView} title={t('sidebar.retryConnection')}>{t('common.retry')}</Button>
            </div>
          </motion.div>
        )}
        {showError && connectionStatus === 'error' && (
          <motion.div key="connection-error" {...noticeMotion}>
            <ConnectionErrorCard account={account} connectionErrorType={connectionErrorType}
              connectionErrorCode={connectionErrorCode}
              activeMailbox={activeMailbox} activateAccount={retryConnection}
              setShowErrorModal={setShowErrorModal} onOpenAccounts={onOpenAccounts} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
  const selectedAccountLabel = unifiedInbox ? unifiedGroup || t('sidebar.allInboxes')
    : activeAccount ? displayNames[activeAccount.id] || activeAccount.name || activeAccount.email : t('sidebar.addAccount');
  // The label as shown: an account's own label masks, "All Inboxes" does not.
  const shownAccountLabel = (unifiedGroup || (!unifiedInbox && activeAccount)) ? pa(selectedAccountLabel, 'name') : selectedAccountLabel;
  const shownAccountEmail = pa(activeAccount?.email, 'email');

  const refreshButton = (
    <Button variant="ghost" icon size="sm" onClick={refreshCurrentView} title={t('sidebar.refreshEmails')} aria-label={t('sidebar.refreshEmails')}>
      <RefreshIcon size={16} spinning={loading || loadingMore || manualRefreshSpinning} />
    </Button>
  );

  // Scheduled, Insights, then Views with Notes to Self and Contacts: above the accounts, or below
  // everything else (a Fragment, so the default DOM and the split layout's flex children stay as they were).
  const shortcutsBlock = <>
    {!hidden.scheduled && <button
      type="button"
      data-testid="sidebar-scheduled-btn"
      onClick={() => setShowScheduled(true)}
      className="w-full flex items-center gap-2 px-3 py-2 mx-0 text-sm text-mail-text-muted
                hover:text-mail-text hover:bg-mail-surface-hover transition-colors rounded-lg"
    >
      <Clock size={14} />
      <span className="flex-1 text-left">{t('scheduled.sidebar.label')}</span>
      {scheduledPending > 0 && (
        <span className="text-xs text-mail-text-muted">{scheduledPending}</span>
      )}
    </button>}
    {!hidden.insights && insightsEntry}
    <SidebarViews hidden={hidden} onOpenSettings={onOpenSettings} onOpenNotes={onOpenNotes} onOpenContacts={onOpenContacts} onOpenMail={onOpenMail} notesOpen={notesOpen} contactsOpen={contactsOpen} mailHidden={mailHidden} />
  </>;

  return (
    <div className="mail-sidebar w-64 h-full bg-mail-surface border-r border-mail-border flex flex-col relative" data-sidebar-density={sidebarDensity}>
      <div data-tauri-drag-region="deep" data-testid="sidebar-header" className="sidebar-header">
        <h1 className="sidebar-brand font-display font-bold">
          <img src={appIcon} width="28" height="28" alt="" />
          <span className="text-mail-accent-text">{t('sidebar.mail')}</span><span>{t('sidebar.vault')}</span>
        </h1>
        <div className="sidebar-header-tools" data-fold-slot="glass">
          {(!footerShown || editing) && refreshButton}
          {moreButton(16)}
          <Button variant="ghost" icon size="sm" onClick={onOpenSettings} title={t('sidebar.settings')} aria-label={t('sidebar.settings')} data-testid="open-settings">
            <Settings size={16} />
          </Button>
          <Button variant="ghost" icon size="sm" className="sidebar-collapse-toggle" onClick={onDismissDrawer || toggleSidebarCollapsed} title={t('sidebar.collapseSidebar')}>
            {onDismissDrawer ? <FoldersIcon /> : <PanelLeftClose size={16} />}
          </Button>
        </div>
      </div>

      {/* Edit mode hides the bottom bar too, so live state stays on screen then as well. The download
          progress sits here when moved to the top. */}
      {(!footerShown || editing || progressAt === 'top') && <SidebarStatusChips items={[
        (!footerShown || editing) && focusRunning && <span key="focus" className="sidebar-status-chip" data-testid="sidebar-chip-focus">
          <Timer size={12} aria-hidden="true" />{t('sidebar.customize.focusRunning')}
        </span>,
        (!footerShown || editing) && privacyOn && <span key="privacy" className="sidebar-status-chip sidebar-status-chip-button">
          <PrivacyModeButton onUpgrade={() => onOpenSettings?.('billing')} />{t('privacy.title')}
        </span>,
        (!footerShown || editing) && portable && <PortableBadge key="portable" onClick={() => onOpenSettings?.('portable')} />,
        progressAt === 'top' && !hidden.progress && (totalEmails > 0 || progressReserved) && <div key="fill" className="sidebar-status-fill"
          style={totalEmails > 0 ? undefined : { visibility: 'hidden' }} aria-hidden={totalEmails > 0 ? undefined : 'true'}>
          <DownloadProgress totalEmails={totalEmails} cachedCount={cachedCount} filling={cacheFilling} reserved={progressReserved} idleLabel />
        </div>,
      ]} />}

      {/* Compose Button, or while customizing the bar that explains it and closes it */}
      {editing ? <SidebarEditBar onDone={stopCustomizing} /> : <div className="sidebar-compose px-3 pt-3 pb-2">
        <button
          onClick={onCompose}
          className="w-full flex items-center justify-center gap-2 px-4 py-2.5
                     bg-mail-accent-fill hover:bg-mail-accent-hover text-white
                     font-medium rounded-lg transition-colors"
        >
          <PenSquare size={18} />
          {t('sidebar.compose')}
        </button>
      </div>}

      {editing ? <div className="sidebar-navigation-scroll sidebar-edit-scroll">
        <SidebarEditPanel sections={sections.map(section => ({ name: section.name, accounts: section.accounts.map(account => ({
          id: account.id, email: account.email, label: displayNames[account.id] || account.name || account.email,
          color: getAccountColor(accountColors, account), initial: getAccountInitial(account, displayNames[account.id]),
          image: accountImages[account.id],
        })) }))} onMove={moveAccount} onReorder={reorderAccounts} allInboxes={orderedAccounts.length >= 2}
          hidden={hidden} onToggleHidden={useSettingsStore.getState().setSidebarHidden}
          shortcutsAt={shortcutsAt} onShortcutsAt={useSettingsStore.getState().setSidebarShortcutsAt}
          footer={footerShown} onToggleFooter={useSettingsStore.getState().setSidebarFooter}
          progressAt={progressAt} onProgressAt={useSettingsStore.getState().setSidebarProgressAt} />
      </div> : <OverlayScrollArea ref={navScrollRef} className="sidebar-navigation-scroll" frameClassName="sidebar-navigation-frame" data-sidebar-accounts={sidebarAccounts} data-sidebar-folders={folderMode} onContextMenu={onNavContextMenu}>
        {shortcutsAt === 'top' && shortcutsBlock}
        <section className={`sidebar-account-section ${useSwitcher ? 'sidebar-switcher-section' : ''}`} aria-label={t('workspace.accounts')}>
          {useSwitcher ? <>
            <div className="sidebar-account-row sidebar-switcher-row">
              <button type="button" ref={accountTriggerRef} className="sidebar-account-switcher"
                aria-label={`${t('sidebar.switchAccount')}: ${shownAccountLabel}${!unifiedInbox && activeAccount && selectedAccountLabel !== activeAccount.email ? `, ${shownAccountEmail}` : ''}`}
                title={!unifiedInbox && activeAccount && selectedAccountLabel !== activeAccount.email ? `${shownAccountLabel} - ${shownAccountEmail}` : shownAccountLabel}
                aria-haspopup="dialog" aria-expanded={!!chooserPosition}
                onClick={chooserPosition ? closeChooser : openChooser}
                onDoubleClick={() => { if (activeAccount && !unifiedInbox) activateInbox(activeAccount.id); }}>
                {unifiedInbox ? <span className="sidebar-unified-icon"><Layers size={17} /></span>
                  : activeAccount ? <AccountAvatar className="sidebar-account-avatar" color={getAccountColor(accountColors, activeAccount)}
                    initial={getAccountInitial(activeAccount, displayNames[activeAccount.id])} image={accountImages[activeAccount.id]} aria-hidden="true" />
                  : <Plus size={17} />}
                <span className="sidebar-account-label"><span className="sidebar-account-name">{shownAccountLabel}</span>
                  {!unifiedInbox && activeAccount && selectedAccountLabel !== activeAccount.email && <span className="sidebar-account-address">{shownAccountEmail}</span>}
                </span>
                {unreadBadge(unifiedInbox ? unifiedUnread : activeAccount ? unreadPerAccount[activeAccount.id] || 0 : 0)}
                {unifiedInbox && orderedAccounts.some(account => failingAccounts?.[account.id])
                  && <AlertCircle size={14} className="text-mail-warning shrink-0" aria-label={t('sidebar.connectionProblem')} />}
                {!unifiedInbox && activeAccount && connectionStatus !== 'connected' && (connectionStatus === 'error'
                  ? <AlertCircle size={14} className="text-mail-warning shrink-0" aria-label={t('sidebar.connectionProblem')} />
                  : <Loader size={13} className="text-mail-text-muted animate-spin shrink-0" aria-label={t('sidebar.connecting')} />)}
                <ChevronDown size={15} className="shrink-0 text-mail-text-muted" aria-hidden="true" />
              </button>
              {!unifiedInbox && activeAccount && <BackupStatusIcon accountId={activeAccount.id} onClick={onOpenBackup} />}
            </div>
            {!unifiedInbox && renderAccountNotice(activeAccount)}
            <BackupIndicator onOpenBackup={onOpenBackup} />
          </> : <>
            <OverlayScrollArea className="sidebar-account-list" frameClassName="sidebar-account-list-frame" data-testid="sidebar-account-list">
              {renderUnifiedRow()}
              {sidebarFolders === 'tree' && showUnifiedInbox && !unifiedFolded && <div className="sidebar-account-tree" data-testid="account-tree-folders" data-account="__unified">
                <UnifiedFolderList tagCloud={tagCloud} onOpenMail={onOpenMail} mailHidden={mailHidden} active={unifiedInbox && !unifiedGroup} group={null} />
              </div>}
              {nestedFolders && showUnifiedInbox && unifiedInbox && !unifiedGroup && renderFolderSelector()}
              <AccountSections sections={sections} {...groupNav} onOpenGroup={openGroup} onToggleGroup={groupNav.toggleGroup}
                groupFoldSide={tree ? 'right' : 'left'} selectedGroup={tree ? null : groupNav.selectedGroup}
                renderAfterHeader={nestedFolders ? name => name === nestedGroup && renderFolderSelector(false, !unifiedInbox)
                  : sidebarFolders === 'tree' ? renderTreeGroupBody : undefined}
                renderAccount={account => <React.Fragment key={account.id}>
                {renderAccount(account)}
                {account.id === activeAccountId && renderAccountNotice(account)}
                {sidebarFolders === 'tree' && renderAccountTree(account)}
                {nestedFolders && !unifiedInbox && account.id === activeAccountId && renderFolderSelector()}
              </React.Fragment>} />
              {orderedAccounts.length === 0 && <Button variant="ghost" fullWidth className="justify-start" size="sm" onClick={onAddAccount} data-testid="add-account-btn"><Plus size={16} />{t('sidebar.addAccount')}</Button>}
              <BackupIndicator onOpenBackup={onOpenBackup} />
            </OverlayScrollArea>
          </>}
        </section>

        {ownSection && <FolderSectionResizer />}
        {!nested && sidebarFolders !== 'tabs' && sidebarFolders !== 'tree' && renderFolderSelector(true, !unifiedInbox)}
        {shortcutsAt === 'bottom' && shortcutsBlock}
      </OverlayScrollArea>}
      {chooserPosition && useSwitcher && <AccountChooser position={chooserPosition} onClose={closeChooser}
        sections={sections} displayNames={displayNames}
        renderAccount={renderAccount} unifiedRow={renderUnifiedRow(true)} onAddAccount={onAddAccount} groupNav={{ ...groupNav, openGroup }} />}

      {!footerShown && !editing && (linksShown || versionLabel) && <div className="sidebar-footer sidebar-footer-links" data-testid="sidebar-links">
        {linksShown && <div className="sidebar-footer-actions">{linkButtons}</div>}
        {versionLabel}
      </div>}

      {footerShown && !editing && <div className="sidebar-footer">
        <div className="sidebar-utilities">
          <FocusTimerButton onStarted={onDismissDrawer} onUpgrade={() => onOpenSettings('billing')} />
          <PrivacyModeButton onUpgrade={() => onOpenSettings('billing')} />
          {refreshButton}
        </div>
        {linksShown && <div className="sidebar-footer-actions">{linkButtons}</div>}
        <div className="sidebar-status">
          {progressInBar && <DownloadProgress totalEmails={totalEmails} cachedCount={cachedCount} filling={cacheFilling}
            spinning={loading || cacheFilling} reserved={progressReserved} idleLabel />}
          {versionLabel}
          <PortableBadge onClick={() => onOpenSettings?.('portable')} />
        </div>
      </div>}

      {progressStrip && (totalEmails > 0 || progressReserved) && <div className="sidebar-progress-bottom" data-testid="sidebar-progress-bottom">
        <DownloadProgress totalEmails={totalEmails} cachedCount={cachedCount} filling={cacheFilling} reserved={progressReserved} idleLabel />
      </div>}

      {errorModal}
      {hoverBubble}
      {folderOpsUi}
      {moreMenuUi}
      {hiddenFocusDialog}
      {showScheduled && <ScheduledFolderModal onClose={() => setShowScheduled(false)} onEdit={onDismissDrawer} onOpenSettings={openSettingsFromScheduled} />}
    </div>
  );
}
