import React, { memo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Copy, Loader } from 'lucide-react';
import { Popover, MenuItem } from '../ui/Popover';
import { createLongPress } from '../../mobile/gestures/recognizers';
import { FoldGlyph } from './FoldGlyph';
import { useSettingsStore, hasPremiumAccess } from '../../stores/settingsStore';
import { useAccountHoverStore } from '../../stores/accountHoverStore';
import { useT } from '../../i18n/index.js';
import { Private } from '../privacy/Private';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { useBackupPause } from '../../hooks/useBackupPause';
import { AccountAvatar } from '../ui/AccountAvatar';

export function BackupStatusIcon({ accountId, onClick }) {
  const t = useT();
  const backupState = useSettingsStore(s => s.backupState?.[accountId]);
  const backupGlobalEnabled = useSettingsStore(s => s.backupGlobalEnabled);
  const backupGlobalConfig = useSettingsStore(s => s.backupGlobalConfig);
  const schedule = useSettingsStore(s => s.backupSchedules?.[accountId]);
  const billingProfile = useSettingsStore(s => s.billingProfile);
  const location = useSettingsStore(s => s.sidebarBackupStatusLocation);
  const paused = useBackupPause(accountId);
  // No premium, no automatic runs — so no schedule health to report.
  if (!hasPremiumAccess(billingProfile)) return null;
  if (!schedule?.enabled && !backupGlobalEnabled) return null;
  if (location === 'hidden') return null;

  const isFailed = backupState?.lastStatus === 'failed';
  const isSuccess = backupState?.lastStatus === 'success';
  // Partial run: the vault got most of it, but something did not arrive.
  const isDegraded = backupState?.lastStatus === 'degraded';
  // Stopped at a download limit: healthy, carries on by itself.
  const isLimitPaused = !!paused;
  const lastBackup = backupState?.lastBackupTime || 0;
  const neverBackedUp = lastBackup === 0;

  // Determine if overdue based on configured interval (idle backups don't use nextRunTime)
  const interval = backupGlobalEnabled ? backupGlobalConfig?.interval : schedule?.interval;
  const intervalMs = interval === 'hourly' ? 3600_000 : interval === 'weekly' ? 7 * 24 * 3600_000 : 24 * 3600_000;
  // Give 50% grace period before showing overdue (e.g. daily = 36 hours grace)
  const isOverdue = lastBackup > 0 && (Date.now() - lastBackup) > intervalMs * 1.5;

  // Show a healthy status if the last backup succeeded — even if slightly overdue, it means the backup
  // ran fine and the scheduler just hasn't had a chance to run again yet.
  // Show amber only for failures, never-backed-up, or overdue WITHOUT a success status.
  const showWarning = !isLimitPaused && (isFailed || isDegraded || neverBackedUp || (isOverdue && !isSuccess));

  const title = isLimitPaused ? paused
    : isFailed ? t('sidebar.backupFailedClickView')
    : isDegraded ? t('sidebar.backupIncompleteClickView')
    : neverBackedUp ? t('sidebar.neverBackedUpClickConfigure')
    : isOverdue && !isSuccess ? t('sidebar.backupOverdueClickView')
    : t('sidebar.backupUpDate');

  return <BackupStatusBadge health={showWarning ? 'warning' : 'success'} title={title} location={location}
    onClick={(e) => { e.stopPropagation(); onClick?.(accountId); }} />;
}

/** The chip itself: a check when backups are healthy, a warning when not. Also drawn by tip 12's sample. */
export function BackupStatusBadge({ health, title, location, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      onDoubleClick={e => e.stopPropagation()}
      className="sidebar-backup-status hover:opacity-70 transition-opacity"
      data-location={location}
      data-health={health}
      aria-label={title}
      title={title}
    >
      {health === 'warning' ? <AlertCircle size={12} aria-hidden="true" /> : <CheckCircle2 size={12} aria-hidden="true" />}
    </button>
  );
}

/** Collapsed sidebar: one button per account — memoized so backup badge changes only rerender this row */
export const CollapsedAccountButton = memo(function CollapsedAccountButton({
  account, label, isActive, color, initial, image = null, unifiedInbox, connectionStatus, failing = false,
  unreadCount, onActivate, onActivateInbox, onOpenBackup, insightsOpen = false
}) {
  const t = useT();
  const pa = usePrivateAttr();
  // A list row in a spanning view is pointing at this account.
  const pointed = useAccountHoverStore(s => s.accountId === account.id);
  return (
    <div className="relative">
      <button type="button"
        data-pointed={pointed || undefined}
        className={`relative p-1.5 rounded-lg transition-colors ${isActive && !unifiedInbox && !insightsOpen ? 'bg-mail-accent-tint' : pointed ? 'bg-mail-surface-hover ring-1 ring-mail-accent' : 'hover:bg-mail-surface-hover'}`}
        onClick={onActivate}
        onDoubleClick={onActivateInbox}
        aria-label={label === account.email ? pa(label, 'email') : `${pa(label, 'name')}, ${pa(account.email, 'email')}`}
        aria-current={isActive && !unifiedInbox && !insightsOpen ? 'true' : undefined}
        title={label === account.email ? pa(label, 'email') : `${pa(label, 'name')} - ${pa(account.email, 'email')}`}>
        <AccountAvatar className="w-7 h-7 rounded-full flex items-center justify-center text-white text-xs font-bold select-none"
          color={color} initial={initial} image={image} />
        {unreadCount > 0 && (
          <span className="absolute -top-1.5 -right-1.5 min-w-[16px] h-4 px-0.5 rounded-full bg-mail-danger-fill flex items-center justify-center">
            <span className="text-[11px] font-bold text-white leading-none">{unreadCount > 99 ? '99+' : unreadCount}</span>
          </span>
        )}
        {isActive && !unifiedInbox && !insightsOpen && (
          <span className={`absolute bottom-1 right-1 w-2.5 h-2.5 rounded-full border-2 border-mail-surface ${connectionStatus === 'connected' ? 'bg-mail-success' : connectionStatus === 'error' ? 'bg-mail-danger' : 'bg-mail-warning'}`}
            title={connectionStatus === 'connected' ? t('settings.accounts.connected') : connectionStatus === 'error' ? t('sidebar.connectionProblem') : t('sidebar.connecting')} />
        )}
        {!(isActive && !unifiedInbox && !insightsOpen) && failing && (
          <span className="absolute bottom-1 right-1 w-2.5 h-2.5 rounded-full border-2 border-mail-surface bg-mail-danger" title={t('sidebar.connectionProblem')} />
        )}
      </button>
      <div className="sidebar-collapsed-backup"><BackupStatusIcon accountId={account.id} onClick={onOpenBackup} /></div>
    </div>
  );
});

/**
 * The fold control of an account's folders: a real button (never hover-only) whose label names what it
 * will do. `side` is where it sits on the row: left of the avatar, or on the right edge (account tree).
 */
export function FoldChevron({ name, folded, onToggle, side = 'left', label: given, testId = 'fold-toggle' }) {
  const t = useT();
  const label = given || t(folded ? 'sidebar.showFoldersOf' : 'sidebar.hideFoldersOf', { name });
  return (
    <button type="button" className="sidebar-fold-toggle" data-side={side} data-testid={testId}
      aria-expanded={!folded} aria-label={label} title={label}
      onClick={event => { event.stopPropagation(); onToggle(); }} onDoubleClick={event => event.stopPropagation()}>
      <FoldGlyph folded={folded} />
    </button>
  );
}

/**
 * The account row's own menu: Copy address. A right click opens it, and on a touch screen a long
 * press does (iOS has no right click, and its own text selection is turned off on the row).
 * Returns the row button's handlers and the menu to draw. A press that opened the menu swallows
 * the click that ends it, so the account is not opened as well.
 */
function useAccountCopyMenu(email) {
  const t = useT();
  const [at, setAt] = useState(null);
  const opened = useRef(false);
  const press = useRef(null);
  if (!press.current) press.current = createLongPress({ onFire: ({ x, y }) => { opened.current = true; setAt({ top: y, left: x }); } });
  const close = () => setAt(null);
  const copy = () => {
    close();
    navigator.clipboard?.writeText(email)?.catch?.(() => {});
  };
  const handlers = {
    onContextMenu: event => { event.preventDefault(); setAt({ top: event.clientY, left: event.clientX }); },
    onPointerDown: event => { if (event.button > 0 || event.isPrimary === false) return; opened.current = false; press.current.down(event.clientX, event.clientY); },
    onPointerMove: event => press.current.move(event.clientX, event.clientY),
    onPointerUp: () => press.current.up(),
    onPointerCancel: () => press.current.cancel(),
  };
  const swallowClick = () => {
    if (!opened.current) return false;
    opened.current = false;
    return true;
  };
  const menu = (
    <Popover open={!!at} onClose={close} style={at || undefined} role="menu" data-testid="account-row-menu">
      <MenuItem onClick={copy}><Copy size={14} aria-hidden="true" />{t('contacts.action.copy')}</MenuItem>
    </Popover>
  );
  return { handlers, swallowClick, menu };
}

/** Account identity is the same in both navigation styles. Folder style is independent. */
export const ExpandedAccountRow = memo(function ExpandedAccountRow({
  account, label, isActive, color, initial, image = null, unifiedInbox, connectionStatus, failing = false,
  unreadCount, onActivate, onActivateInbox, onOpenBackup, insightsOpen = false, trailing = null,
  foldable = false, folded = false, onToggleFold, foldSide = 'left', quiet = false,
}) {
  const t = useT();
  const pa = usePrivateAttr();
  const selected = isActive && !unifiedInbox && !insightsOpen;
  // `quiet`: the open folder is drawn under this row and is what is marked (an unfolded account tree row).
  const marked = selected && !quiet;
  const showAddress = label !== account.email;
  const foldName = showAddress ? pa(label, 'name') : pa(account.email, 'email');
  // A list row in a spanning view is pointing at this account.
  const pointed = useAccountHoverStore(s => s.accountId === account.id);
  const copyMenu = useAccountCopyMenu(account.email);
  return (
    <div className={`sidebar-account-row ${marked ? 'sidebar-account-selected' : ''}${pointed ? ' sidebar-account-pointed' : ''}${foldable ? ` sidebar-account-foldable sidebar-account-fold-${foldSide}` : ''}`}>
      {foldable && foldSide === 'left' && <FoldChevron name={foldName} folded={folded} onToggle={onToggleFold} side="left" />}
      <button type="button" className="sidebar-account-open"
        aria-label={showAddress ? `${pa(label, 'name')}, ${pa(account.email, 'email')}` : pa(account.email, 'email')}
        aria-current={marked ? 'true' : undefined}
        title={showAddress ? `${pa(label, 'name')} - ${pa(account.email, 'email')}` : pa(account.email, 'email')}
        {...copyMenu.handlers}
        onClick={event => { if (!copyMenu.swallowClick()) onActivate?.(event); }} onDoubleClick={onActivateInbox}>
        <AccountAvatar className="sidebar-account-avatar" color={color} initial={initial} image={image} aria-hidden="true" />
        <span className="sidebar-account-label">
          <span className="sidebar-account-name"><Private kind="name">{label}</Private></span>
          {showAddress && <span className="sidebar-account-address"><Private kind="email">{account.email}</Private></span>}
        </span>
        <span className="sidebar-account-indicators">
          {unreadCount > 0 && <span className="sidebar-unread-count">{unreadCount > 99 ? '99+' : unreadCount}</span>}
          {selected && connectionStatus !== 'connected' && (
            connectionStatus === 'error'
              ? <AlertCircle size={14} className="text-mail-warning" aria-label={t('sidebar.connectionProblem')} />
              : <Loader size={13} className="text-mail-text-muted animate-spin" aria-label={t('sidebar.connecting')} />
          )}
          {/* The open account says it for itself; any other one that could not be reached, here. */}
          {!selected && failing && <AlertCircle size={14} className="text-mail-warning" aria-label={t('sidebar.connectionProblem')} />}
        </span>
      </button>
      <BackupStatusIcon accountId={account.id} onClick={onOpenBackup} />
      {trailing}
      {foldable && foldSide === 'right' && <FoldChevron name={foldName} folded={folded} onToggle={onToggleFold} side="right" />}
      {copyMenu.menu}
    </div>
  );
});

