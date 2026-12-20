// Customize Sidebar: the header's More menu, the edit mode that replaces the navigation while it is
// on, and the chip row that keeps live state on screen once the bottom bar is hidden. The choices
// live in the settings store (`sidebarHidden`, `sidebarShortcutsAt`, `sidebarFooter`,
// `sidebarProgressAt`, `accountOrder`); see utils/sidebarCustomize.js. Nothing here changes a default.
import { version } from '../../../package.json';
import React, { useEffect } from 'react';
import {
  ChevronDown, ChevronsDownUp, ChevronsUpDown, ChevronUp, Eye, EyeOff, Gift, Bug, HardDrive, Inbox, Info, Link, Shield, SlidersHorizontal, Timer,
} from 'lucide-react';
import '../../styles/account-settings-navigation.css';
import { Popover, MenuItem } from '../ui/Popover';
import { Button } from '../ui/Button';
import { Sheet } from '../../ui/mail/Sheet.jsx';
import { SegmentedChoice } from '../ui/SegmentedChoice';
import { XLogo, DiscordLogo } from '../ui/BrandGlyphs';
import { AccountReorderList } from '../settings/AccountReorderList';
import { GroupGrip, groupDropAttrs, useGroupDrag } from '../settings/views/GroupGrip';
import { moveGroup, placeGroup } from '../../utils/groupAccounts';
import { registerPopoverLayer } from '../../hooks/useDialogA11y';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { Private } from '../privacy/Private';
import { useT } from '../../i18n/index.js';
import { AccountAvatar } from '../ui/AccountAvatar';
import { SHORTCUT_LABELS, SIDEBAR_SHORTCUTS } from '../../utils/sidebarCustomize';


/**
 * The More menu. Customize Sidebar… always; with the bottom bar hidden, what that bar held too,
 * and with only its links hidden, the links (all of it is also in the app menu or Settings, so
 * nothing is lost by hiding the bar).
 */
const SheetRow = ({ run, action, checked, children }) =>
  <button type="button" className="desk-row" aria-pressed={checked} onClick={run(action)}>{children}</button>;
const MoreItem = ({ run, action, checked, children }) =>
  <MenuItem onClick={run(action)} {...(checked === undefined ? {} : { role: 'menuitemcheckbox', 'aria-checked': checked })}>{children}</MenuItem>;

export function SidebarMoreMenu({ position, onClose, footerShown, linksShown = footerShown, onFoldAll, onUnfoldAll, onCustomize, onStartFocus, privacyOn, onTogglePrivacy,
  onReportBug, onReferFriend, onDiscord, onX }) {
  const t = useT();
  // The phone shell, not the window width: a narrow desktop window keeps the menu.
  const compact = typeof document !== 'undefined' && document.documentElement.dataset.shell === 'mobile';
  const run = action => () => { onClose(); action?.(); };
  // A menu by the button on the desktop; the phone takes a sheet of the same rows.
  if (!compact) return (
    <Popover open={!!position} onClose={onClose} style={position || undefined} role="menu" data-testid="sidebar-more-menu">
      <MoreItem run={run} action={onCustomize}><SlidersHorizontal size={14} aria-hidden="true" />{t('sidebar.customize.open')}</MoreItem>
      {onFoldAll && onUnfoldAll && <>
        <MoreItem run={run} action={onFoldAll}><ChevronsDownUp size={14} aria-hidden="true" />{t('sidebar.foldAll')}</MoreItem>
        <MoreItem run={run} action={onUnfoldAll}><ChevronsUpDown size={14} aria-hidden="true" />{t('sidebar.unfoldAll')}</MoreItem>
      </>}
      {!footerShown && <>
        <div className="sidebar-menu-separator" role="separator" />
        <MoreItem run={run} action={onStartFocus}><Timer size={14} aria-hidden="true" />{t('sidebar.menu.startFocus')}</MoreItem>
        <MoreItem run={run} action={onTogglePrivacy} checked={!!privacyOn}><Shield size={14} aria-hidden="true" />{t('privacy.title')}</MoreItem>
      </>}
      {!linksShown && <>
        <div className="sidebar-menu-separator" role="separator" />
        <MoreItem run={run} action={onReportBug}><Bug size={14} aria-hidden="true" />{t('sidebar.reportABug')}</MoreItem>
        <MoreItem run={run} action={onReferFriend}><Gift size={14} aria-hidden="true" />{t('sidebar.referAFriend')}</MoreItem>
        <MoreItem run={run} action={onDiscord}><DiscordLogo size={14} />{t('bugReport.joinDiscord')}</MoreItem>
        <MoreItem run={run} action={onX}><XLogo size={12} />{t('bugReport.followX')}</MoreItem>
      </>}
    </Popover>
  );
  if (!position) return null;
  return (
    <Sheet title={t('sidebar.more')} onClose={onClose}>
      <div data-testid="sidebar-more-menu">
        <div className="desk-group">
          <SheetRow run={run} action={onCustomize}><SlidersHorizontal size={20} />{t('sidebar.customize.open')}</SheetRow>
          {onFoldAll && onUnfoldAll && <>
            <SheetRow run={run} action={onFoldAll}><ChevronsDownUp size={20} />{t('sidebar.foldAll')}</SheetRow>
            <SheetRow run={run} action={onUnfoldAll}><ChevronsUpDown size={20} />{t('sidebar.unfoldAll')}</SheetRow>
          </>}
        </div>
        {!footerShown && <div className="desk-group">
          <SheetRow run={run} action={onStartFocus}><Timer size={20} />{t('sidebar.menu.startFocus')}</SheetRow>
          <SheetRow run={run} action={onTogglePrivacy} checked={!!privacyOn}><Shield size={20} />{t('privacy.title')}</SheetRow>
        </div>}
        {!linksShown && <div className="desk-group">
          <SheetRow run={run} action={onReportBug}><Bug size={20} />{t('sidebar.reportABug')}</SheetRow>
          <SheetRow run={run} action={onReferFriend}><Gift size={20} />{t('sidebar.referAFriend')}</SheetRow>
          <SheetRow run={run} action={onDiscord}><DiscordLogo size={20} />{t('bugReport.joinDiscord')}</SheetRow>
          <SheetRow run={run} action={onX}><XLogo size={18} />{t('bugReport.followX')}</SheetRow>
        </div>}
      </div>
    </Sheet>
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

/** One group's accounts (or the ungrouped ones), each with a drag handle and arrows bounded to the group. */
function EditAccountGroup({ name, accounts, onMove, onReorder, grip, dragAttrs }) {
  const t = useT();
  const pa = usePrivateAttr();
  return (
    <div {...dragAttrs} className={`sidebar-edit-account-group${dragAttrs?.['data-dragging'] ? ' is-dragging' : ''}`}
      data-group-name={name ?? undefined} role={name ? 'group' : undefined} aria-label={name ? pa(name, 'name') : undefined}>
      {name && <div className="sidebar-group-label sidebar-edit-group-label">{grip}<Private kind="name">{name}</Private></div>}
      <AccountReorderList accounts={accounts} onReorder={onReorder} privateKind="email"
        labels={{ list: name ? pa(name, 'name') : t('workspace.accounts'), instructions: t('settings.accounts.reorderInstructions') }}>
        {account => {
          const index = accounts.indexOf(account);
          const label = pa(account.label, 'name');
          const ids = accounts.map(a => a.id);
          return (
            <div className="sidebar-edit-account">
              <AccountAvatar className="sidebar-account-avatar" color={account.color} initial={account.initial} image={account.image} aria-hidden="true" />
              <span className="sidebar-edit-name">{label}</span>
              <span className="sidebar-edit-arrows">
                <button type="button" aria-label={t('sidebar.customize.moveUp', { name: label })} disabled={index === 0}
                  onClick={() => onMove(account.id, -1, ids)}><ChevronUp size={13} aria-hidden="true" /></button>
                <button type="button" aria-label={t('sidebar.customize.moveDown', { name: label })} disabled={index === accounts.length - 1}
                  onClick={() => onMove(account.id, 1, ids)}><ChevronDown size={13} aria-hidden="true" /></button>
              </span>
            </div>
          );
        }}
      </AccountReorderList>
    </div>
  );
}

/**
 * Edit mode's navigation: where the shortcuts sit, each one with its eye; All Inboxes' eye and the
 * accounts inside their groups (`sections`: `{ name, accounts: [{ id, email, label, color, initial }] }`,
 * `name` null for the ungrouped), each with a drag handle and arrows that move it within its group;
 * then the bottom bar, its links and the download progress, with where the progress sits. Hidden
 * rows stay listed, dimmed, so they can be shown again.
 */
export function SidebarEditPanel({ sections, allInboxes = false, onMove, onReorder, hidden, onToggleHidden, shortcutsAt, onShortcutsAt,
  footer, onToggleFooter, progressAt = 'bottom', onProgressAt }) {
  const t = useT();
  const shortcuts = (
    <div className="sidebar-edit-group" role="group" aria-label={t('sidebar.customize.shortcuts')}>
      {SIDEBAR_SHORTCUTS.map(key => (
        <EditRow key={key} name={t(SHORTCUT_LABELS[key])} hidden={!!hidden[key]} onToggle={() => onToggleHidden(key, !hidden[key])} />
      ))}
    </div>
  );
  // Groups move as in Settings > Accounts: by the grip on their name, with the ungrouped kept first.
  const shown = sections.flatMap(section => section.accounts);
  const groupOf = Object.fromEntries(sections.flatMap(section => section.name ? section.accounts.map(a => [a.id, section.name]) : []));
  const reorderGroups = ids => { if (ids) onReorder(ids); };
  const pa = usePrivateAttr();
  const groupDrag = useGroupDrag((name, beforeName) => reorderGroups(placeGroup(shown, groupOf, name, beforeName)));
  const named = sections.filter(section => section.name).length;
  const accountList = (
    <div className="sidebar-edit-group" data-group-list="">
      <div className="sidebar-section-heading"><h2>{t('workspace.accounts')}</h2></div>
      {allInboxes && <EditRow name={t('sidebar.allInboxes')} icon={Inbox} hidden={!!hidden.allInboxes}
        onToggle={() => onToggleHidden('allInboxes', !hidden.allInboxes)} />}
      {sections.map((section, index) => (
        <EditAccountGroup key={section.name === null ? 'ungrouped' : `group-${section.name}`} name={section.name}
          accounts={section.accounts} onMove={onMove} onReorder={onReorder}
          dragAttrs={{ ...groupDropAttrs(groupDrag.drag, section.name, index, sections.length), 'data-dragging': groupDrag.drag?.name === section.name || undefined }}
          grip={named > 1 && <GroupGrip groupDrag={groupDrag} name={section.name}
            label={t('settings.accounts.reorderGroup', { name: pa(section.name, 'name') })} title={t('settings.accounts.reorderGroupInstructions')}
            onShift={delta => reorderGroups(moveGroup(shown, groupOf, section.name, delta))} />} />
      ))}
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
      <EditRow name={t('sidebar.customize.links')} icon={Link} hidden={!!hidden.links} onToggle={() => onToggleHidden('links', !hidden.links)} />
      <EditRow name={t('sidebar.mailvaultVersion', { version: version.split('-')[0] })} icon={Info} hidden={hidden.version} onToggle={() => onToggleHidden('version', !hidden.version)} />
      <EditRow name={t('sidebar.customize.progress')} icon={HardDrive} hidden={!!hidden.progress} onToggle={() => onToggleHidden('progress', !hidden.progress)} />
      {!hidden.progress && <SegmentedChoice className="sidebar-edit-position" label={t('sidebar.customize.progressPosition')} value={progressAt} onChange={onProgressAt}
        options={[{ value: 'top', label: t('sidebar.customize.progressTop') }, { value: 'bottom', label: t('sidebar.customize.progressBottom') }]} />}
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
