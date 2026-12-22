import React from 'react';
import { FoldChevron } from './AccountRows';
import { Private } from '../privacy/Private';
import { usePrivacyActive, usePrivateAttr } from '../../hooks/usePrivacy';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { useAccountHoverStore } from '../../stores/accountHoverStore';
import { getGroupColor, groupColorKey } from '../../utils/accountAvatar';
import { normalizeGroupStyle } from '../../services/accountGroups';
import { GroupMark } from '../settings/views/GroupMark';
import { firstLetter } from '../../utils/firstLetter';

/** The group's emoji, none in privacy mode (a name is masked, so is what stands for it). */
function useGroupIcon(name) {
  const hidden = usePrivacyActive();
  const icon = useSettingsStore(s => s.accountGroupIcons?.[groupColorKey(name)]);
  return hidden ? null : icon || null;
}

// The fold arrow sits in the avatar column, under the All Inboxes icon and the account avatars,
// except in 'trailing', where the group badge takes that column and the arrow ends the row.
// `colors` and `icons` (keyed as the settings keep them, by the lowercased name): a lesson's sample
// draws groups that are not saved yet with its own; the sidebar reads the saved ones. `groupStyle`:
// a lesson's option card draws the row in the look it offers, not the one saved. `accountIds`: the
// group's accounts; collapsed, their rows are hidden, so a list row pointing at one lights this one.
export function AccountGroupHeader({ name, collapsed, selected, unread, onOpen, onToggle, foldSide = 'left', colors = null, icons = null, groupStyle = null, accountIds = null }) {
  const t = useT();
  const pointed = useAccountHoverStore(s => !!(collapsed && s.accountId && accountIds?.includes(s.accountId)));
  const pa = usePrivateAttr();
  const savedStyle = useSettingsStore(s => s.sidebarGroupStyle);
  const style = normalizeGroupStyle(groupStyle ?? savedStyle);
  const savedColors = useSettingsStore(s => s.accountGroupColors);
  const color = getGroupColor(colors || savedColors, name);
  const savedIcon = useGroupIcon(name);
  const hidden = usePrivacyActive();
  const icon = icons ? (hidden ? null : icons[groupColorKey(name)] || null) : savedIcon;
  // The same small button as an account's fold chevron: at the end of the row in 'trailing' and
  // wherever the account rows keep theirs on the right (account tree), else in the avatar column.
  const right = style === 'trailing' || foldSide === 'right';
  const toggle = <FoldChevron name={name} folded={collapsed} side={right ? 'right' : 'left'} testId="group-toggle"
    label={pa(t(collapsed ? 'sidebar.groupExpand' : 'sidebar.groupCollapse', { name }), 'name')} onToggle={() => onToggle(name)} />;
  return <div className={`sidebar-account-row sidebar-group-row${selected ? ' sidebar-account-selected' : ''}${pointed ? ' sidebar-account-pointed' : ''}`} data-group-style={style} data-fold-side={right ? 'right' : 'left'}>
    {!right && toggle}
    <button type="button" data-account-choice className="sidebar-group-open" aria-current={selected ? 'true' : undefined}
      aria-label={pa(t('sidebar.groupInbox', { name }), 'name')} onClick={() => onOpen(name)}>
      <GroupMark style={style} color={color} icon={icon} />
      <span className="sidebar-group-label"><Private kind="name">{name}</Private></span>
      {collapsed && unread > 0 && <span className="sidebar-unread-count">{unread > 99 ? '99+' : unread}</span>}
    </button>
    {right && toggle}
  </div>;
}

export function CollapsedGroupChip({ name, selected, unread, onOpen }) {
  const t = useT();
  const pa = usePrivateAttr();
  const color = getGroupColor(useSettingsStore(s => s.accountGroupColors), name);
  const icon = useGroupIcon(name);
  const label = pa(t('sidebar.groupInbox', { name }), 'name');
  return <button type="button" className="sidebar-collapsed-group" aria-current={selected ? 'true' : undefined}
    title={label} aria-label={label} onClick={() => onOpen(name)} style={{ backgroundColor: color }}>
    {icon ? <span className="sidebar-group-emoji" aria-hidden="true">{icon}</span> : <Private kind="name">{firstLetter(name)}</Private>}
    {unread > 0 && <span className="sidebar-collapsed-group-count">{unread > 99 ? '99+' : unread}</span>}
  </button>;
}
