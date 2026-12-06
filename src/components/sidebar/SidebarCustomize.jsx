// Customize Sidebar: the header's More menu, the edit mode that replaces the navigation while it is
// on, and the chip row that keeps live state on screen once the bottom bar is hidden. The choices
// live in the settings store (`sidebarHidden`, `sidebarShortcutsAt`, `sidebarFooter`,
// `accountOrder`); see utils/sidebarCustomize.js. Nothing here changes a default.
import React, { useEffect } from 'react';
import {
  ChevronDown, ChevronUp, Eye, EyeOff, Gift, Bug, Moon, Shield, SlidersHorizontal, Sun, Timer,
} from 'lucide-react';
import '../../styles/account-settings-navigation.css';
import { Popover, MenuItem } from '../ui/Popover';
import { Button } from '../ui/Button';
import { SegmentedChoice } from '../ui/SegmentedChoice';
import { XLogo, DiscordLogo } from '../ui/BrandGlyphs';
import { AccountReorderList } from '../settings/AccountReorderList';
import { registerPopoverLayer } from '../../hooks/useDialogA11y';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { useT } from '../../i18n/index.js';
import { SIDEBAR_SHORTCUTS } from '../../utils/sidebarCustomize';
import { SHORTCUT_LABELS } from './sidebarShortcutLabels';


/**
 * The More menu. Customize Sidebar… always; with the bottom bar hidden, what that bar held too
 * (all of it is also in the app menu or Settings, so nothing is lost by hiding the bar).
 */
export function SidebarMoreMenu({ position, onClose, footerShown, onCustomize, onStartFocus, privacyOn, onTogglePrivacy,
  theme, onToggleTheme, onReportBug, onReferFriend, onDiscord, onX }) {
  const t = useT();
  const run = action => () => { onClose(); action?.(); };
  return (
    <Popover open={!!position} onClose={onClose} style={position || undefined} role="menu" data-testid="sidebar-more-menu">
      <MenuItem onClick={run(onCustomize)}><SlidersHorizontal size={14} aria-hidden="true" />{t('sidebar.customize.open')}</MenuItem>
      {!footerShown && <>
        <div className="sidebar-menu-separator" role="separator" />
        <MenuItem onClick={run(onStartFocus)}><Timer size={14} aria-hidden="true" />{t('sidebar.menu.startFocus')}</MenuItem>
        <MenuItem role="menuitemcheckbox" aria-checked={!!privacyOn} onClick={run(onTogglePrivacy)}>
          <Shield size={14} aria-hidden="true" />{t('privacy.title')}
        </MenuItem>
        <MenuItem onClick={run(onToggleTheme)}>
          {theme === 'dark' ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
          {theme === 'dark' ? t('sidebar.switchLightMode') : t('sidebar.switchDarkMode')}
        </MenuItem>
        <div className="sidebar-menu-separator" role="separator" />
        <MenuItem onClick={run(onReportBug)}><Bug size={14} aria-hidden="true" />{t('sidebar.reportABug')}</MenuItem>
        <MenuItem onClick={run(onReferFriend)}><Gift size={14} aria-hidden="true" />{t('sidebar.referAFriend')}</MenuItem>
        <MenuItem onClick={run(onDiscord)}><DiscordLogo size={14} />{t('bugReport.joinDiscord')}</MenuItem>
        <MenuItem onClick={run(onX)}><XLogo size={12} />{t('bugReport.followX')}</MenuItem>
      </>}
    </Popover>
  );
}

/** The bar that stands in for Compose while editing: what to do, and the way out. Escape also leaves. */
export function SidebarEditBar({ onDone }) {
  const t = useT();
  useEffect(() => registerPopoverLayer(onDone), [onDone]);
  return (
    <div className="sidebar-edit-bar" data-testid="sidebar-edit-bar" role="status">
      <span>{t('sidebar.customize.hint')}</span>
      <Button variant="primary" size="xs" onClick={onDone}>{t('common.done')}</Button>
    </div>
  );
}

function EyeToggle({ name, hidden, onToggle }) {
  const t = useT();
  const label = t(hidden ? 'sidebar.customize.show' : 'sidebar.customize.hide', { name });
  return (
    <button type="button" className="sidebar-edit-eye" aria-label={label} title={label} onClick={onToggle}>
      {hidden ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
    </button>
  );
}

function EditRow({ name, hidden, onToggle, icon: Icon }) {
  return (
    <div className={`sidebar-edit-row${hidden ? ' is-hidden' : ''}`}>
      {Icon && <Icon size={14} aria-hidden="true" />}
      <span className="sidebar-edit-name">{name}</span>
      <EyeToggle name={name} hidden={hidden} onToggle={onToggle} />
    </div>
  );
}

/**
 * Edit mode's navigation: where the shortcuts sit, each one with its eye, the accounts with a drag
 * handle and arrows (`accounts`: the shown ones, `{ id, email, label, color, initial }`), and the
 * bottom bar's eye. Hidden rows stay listed, dimmed, so they can be shown again.
 */
export function SidebarEditPanel({ accounts, onMove, onReorder, hidden, onToggleHidden, shortcutsAt, onShortcutsAt, footer, onToggleFooter }) {
  const t = useT();
  const pa = usePrivateAttr();
  const shortcuts = (
    <div className="sidebar-edit-group" role="group" aria-label={t('sidebar.customize.shortcuts')}>
      {SIDEBAR_SHORTCUTS.map(key => (
        <EditRow key={key} name={t(SHORTCUT_LABELS[key])} hidden={!!hidden[key]} onToggle={() => onToggleHidden(key, !hidden[key])} />
      ))}
    </div>
  );
  const accountList = (
    <div className="sidebar-edit-group">
      <div className="sidebar-section-heading"><h2>{t('workspace.accounts')}</h2></div>
      <AccountReorderList accounts={accounts} onReorder={onReorder} privateKind="email"
        labels={{ list: t('workspace.accounts'), instructions: t('settings.accounts.reorderInstructions') }}>
        {account => {
          const index = accounts.indexOf(account);
          const name = pa(account.label, 'name');
          return (
            <div className="sidebar-edit-account">
              <span className="sidebar-account-avatar" style={{ backgroundColor: account.color }} aria-hidden="true">{account.initial}</span>
              <span className="sidebar-edit-name">{name}</span>
              <span className="sidebar-edit-arrows">
                <button type="button" aria-label={t('sidebar.customize.moveUp', { name })} disabled={index === 0}
                  onClick={() => onMove(account.id, -1)}><ChevronUp size={13} aria-hidden="true" /></button>
                <button type="button" aria-label={t('sidebar.customize.moveDown', { name })} disabled={index === accounts.length - 1}
                  onClick={() => onMove(account.id, 1)}><ChevronDown size={13} aria-hidden="true" /></button>
              </span>
            </div>
          );
        }}
      </AccountReorderList>
    </div>
  );
  return (
    <div className="sidebar-edit-panel" data-testid="sidebar-edit-panel">
      <div className="sidebar-section-heading"><h2>{t('sidebar.customize.position')}</h2></div>
      <SegmentedChoice className="sidebar-edit-position" label={t('sidebar.customize.position')} value={shortcutsAt} onChange={onShortcutsAt}
        options={[{ value: 'top', label: t('sidebar.customize.above') }, { value: 'bottom', label: t('sidebar.customize.below') }]} />
      {shortcutsAt === 'bottom' ? <>{accountList}{shortcuts}</> : <>{shortcuts}{accountList}</>}
      <div className="sidebar-section-heading"><h2>{t('sidebar.customize.bottomBarHeading')}</h2></div>
      <EditRow name={t('sidebar.customize.bottomBar')} icon={Timer} hidden={!footer} onToggle={() => onToggleFooter(!footer)} />
    </div>
  );
}

/**
 * With the bottom bar hidden, what it showed that is live: a running focus session, privacy mode
 * while on, the portable badge and the download progress. One row under the header, only while
 * something is on; `items` are the rendered chips, nulls dropped.
 */
export function SidebarStatusChips({ items }) {
  const shown = items.filter(Boolean);
  if (!shown.length) return null;
  return <div className="sidebar-status-chips" data-testid="sidebar-status-chips">{shown}</div>;
}
