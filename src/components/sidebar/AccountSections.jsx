import React from 'react';
import { Private } from '../privacy/Private';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { AccountGroupHeader, CollapsedGroupChip } from './AccountGroupHeader';

export function AccountSections({ sections, renderAccount, renderAfterHeader, compact = false, collapsed, selectedGroup, unreadOf, onOpenGroup, onToggleGroup, groupFoldSide = 'left', groupColors = null, groupIcons = null }) {
  const pa = usePrivateAttr();
  if (compact) return sections.map((section, index) => <React.Fragment key={section.name === null ? 'ungrouped' : `group-${section.name}`}>
    {index > 0 && <div role="separator" className="sidebar-collapsed-divider" title={pa(section.name, 'name')} />}
    {section.name && onOpenGroup && <CollapsedGroupChip name={section.name} selected={selectedGroup === section.name} unread={unreadOf?.(section.name) || 0} onOpen={onOpenGroup} />}
    {section.accounts.map(renderAccount)}
  </React.Fragment>);
  return sections.map(section => section.name === null
    ? <React.Fragment key="ungrouped">{section.accounts.map(renderAccount)}</React.Fragment>
    : <div key={`group-${section.name}`} role="group" aria-label={pa(section.name, 'name')}>
      {onOpenGroup ? <AccountGroupHeader name={section.name} collapsed={!!(collapsed && Object.hasOwn(collapsed, section.name) && collapsed[section.name])}
        selected={selectedGroup === section.name} unread={unreadOf?.(section.name) || 0}
        onOpen={onOpenGroup} onToggle={onToggleGroup} foldSide={groupFoldSide} colors={groupColors} icons={groupIcons}
        accountIds={section.accounts.map(account => account.id)} />
        : <div className="sidebar-group-label"><Private kind="name">{section.name}</Private></div>}
      {renderAfterHeader?.(section.name)}
      {(!onOpenGroup || !collapsed || !Object.hasOwn(collapsed, section.name) || !collapsed[section.name]) && section.accounts.map(renderAccount)}
    </div>);
}
