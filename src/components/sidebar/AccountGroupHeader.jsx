import React from 'react';
import { ChevronDown } from 'lucide-react';
import { Private } from '../privacy/Private';
import { usePrivacyActive, usePrivateAttr } from '../../hooks/usePrivacy';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { getGroupColor, groupColorKey } from '../../utils/accountAvatar';
import { normalizeGroupStyle } from '../../services/accountGroups';
import { GroupMark } from '../settings/views/GroupMark';

/** The group's emoji, none in privacy mode (a name is masked, so is what stands for it). */
function useGroupIcon(name) {
  const hidden = usePrivacyActive();
  const icon = useSettingsStore(s => s.accountGroupIcons?.[groupColorKey(name)]);
  return hidden ? null : icon || null;
}

// The fold arrow sits in the avatar column, under the All Inboxes icon and the account avatars,
// except in 'trailing', where the group badge takes that column and the arrow ends the row.
export function AccountGroupHeader({ name, collapsed, selected, unread, onOpen, onToggle }) {
  const t = useT();
  const pa = usePrivateAttr();
  const style = normalizeGroupStyle(useSettingsStore(s => s.sidebarGroupStyle));
  const color = getGroupColor(useSettingsStore(s => s.accountGroupColors), name);
  const icon = useGroupIcon(name);
  const toggle = <button type="button" className="sidebar-group-toggle" aria-expanded={!collapsed}
    aria-label={pa(t(collapsed ? 'sidebar.groupExpand' : 'sidebar.groupCollapse', { name }), 'name')}
    onClick={() => onToggle(name)}><ChevronDown size={14} aria-hidden="true" /></button>;
  return <div className={`sidebar-account-row sidebar-group-row${selected ? ' sidebar-account-selected' : ''}`} data-group-style={style}>
    {style !== 'trailing' && toggle}
    <button type="button" data-account-choice className="sidebar-group-open" aria-current={selected ? 'true' : undefined}
      aria-label={pa(t('sidebar.groupInbox', { name }), 'name')} onClick={() => onOpen(name)}>
      <GroupMark style={style} color={color} icon={icon} />
      <span className="sidebar-group-label"><Private kind="name">{name}</Private></span>
      {collapsed && unread > 0 && <span className="sidebar-unread-count">{unread > 99 ? '99+' : unread}</span>}
    </button>
    {style === 'trailing' && toggle}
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
    {icon ? <span className="sidebar-group-emoji" aria-hidden="true">{icon}</span> : <Private kind="name">{name.slice(0, 1)}</Private>}
    {unread > 0 && <span className="sidebar-collapsed-group-count">{unread > 99 ? '99+' : unread}</span>}
  </button>;
}
