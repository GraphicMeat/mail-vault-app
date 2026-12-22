import { ControlToolbar, ControlToggle } from '../ui/primitives.js';
import React, { useEffect, useState } from 'react';
import { Cloud, HardDrive, Layers, Plus, Search } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useUiStore } from '../../stores/uiStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { Button } from '../ui/Button';
import { AccountFolders } from './AccountFolders';
import { UnifiedFolderList } from './UnifiedFolderList';
import { OverlayScrollArea } from '../ui/OverlayScrollArea';

const SOURCES = [
  { id: 'all', icon: Layers, label: 'sidebar.allMail' },
  { id: 'server', icon: Cloud, label: 'sidebar.viewServer' },
  { id: 'local', icon: HardDrive, label: 'sidebar.viewVault' },
];

/**
 * The mail source switch (All mail / Server / Vault), in the message list's header (EmailList) and
 * the chat view's (ChatSenderList). Server and Vault, picked, take their custody tint
 * (`data-source`); a narrow list shows the glyphs only (app-main.css), the names staying in each
 * button's accessible name, its tooltip the source's hint.
 */
export function MailSourceFilter({ onOpenMail }) {
  const viewMode = useUiStore(s => s.viewMode);
  const setViewMode = useUiStore(s => s.setViewMode);
  return <MailSourceSwitch value={viewMode} onChange={(id) => { onOpenMail?.(); setViewMode(id); }} />;
}

/**
 * The switch itself, bound to nothing: the list's filter above, and tip 1's sample, which picks
 * only what its own rows show. One component, so the two can never look different.
 */
export function MailSourceSwitch({ value, onChange }) {
  const t = useT();
  return (
    <ControlToolbar className="mail-source-switch" role="group" aria-label={t('sidebar.mailSource')}>
      {SOURCES.map(mode => (
        <ControlToggle key={mode.id} type="button" data-source={mode.id} onClick={() => onChange(mode.id)}
          aria-pressed={value === mode.id} aria-label={t(mode.label)} title={t(`workspace.sourceHint.${mode.id}`)}>
          <mode.icon size={13} aria-hidden="true" /><span className="mail-source-label">{t(mode.label)}</span>
        </ControlToggle>
      ))}
    </ControlToolbar>
  );
}

/**
 * Folder selection: the fold of the block (`fold`) beside the folder search, then the folder list
 * of the account on screen (or All Inboxes, or a group). Folded, as an account tree row is, the block
 * draws no folder at all, only the chevron and the word Folders. The mail source switch is the
 * message list's. The sidebar mounts it as its own Folders section (`heading`: no title, the fold row
 * names it), or right under the selected account row, where New folder sits on that row instead
 * (`newFolder` puts it on the fold row when that row is hidden inside a collapsed group).
 */
export function FolderSelector({
  heading = false, newFolder = false, unifiedInbox = false, mailHidden = false, onOpenMail, onNewFolder,
  accountId, mailboxes, activeMailbox, expanded, onToggle, onSelect, counts, onContextMenu, flash, onFlashEnd,
  folderMode = 'shared', folded = false, pinned, activity, fold = null, style,
}) {
  const t = useT();
  const tagCloud = useSettingsStore(s => s.sidebarStyle) === 'tagcloud';
  const [query, setQuery] = useState('');
  useEffect(() => { setQuery(''); }, [accountId, unifiedInbox]);

  const body = <>
    {(fold || !folded) && <div className="sidebar-find-row">
      {fold}
      {folded ? <span className="sidebar-find-folded" onClick={fold?.props.onToggle}>{t('sidebar.folders')}</span> : <label className="sidebar-find-field">
        <Search size={14} aria-hidden="true" />
        <input type="search" value={query} onChange={event => setQuery(event.target.value)}
          aria-label={t('sidebar.findFolder')} placeholder={t('sidebar.findFolder')} />
      </label>}
      {newFolder && <NewFolderButton onClick={onNewFolder} />}
    </div>}
    <OverlayScrollArea className="sidebar-folder-list" frameClassName="sidebar-folder-list-frame" data-testid="sidebar-folder-list">
      {folded ? null : unifiedInbox ? <UnifiedFolderList tagCloud={tagCloud} onOpenMail={onOpenMail} mailHidden={mailHidden} searchQuery={query} /> : (
        <AccountFolders accountId={accountId} mailboxes={mailboxes} activeMailbox={activeMailbox} expanded={expanded}
          onToggle={onToggle} onSelect={onSelect} counts={counts} tagCloud={tagCloud}
          onContextMenu={onContextMenu} searchQuery={query}
          flash={flash} onFlashEnd={onFlashEnd}
          mode={folderMode} pinned={pinned} activity={activity} />
      )}
    </OverlayScrollArea>
  </>;

  if (!heading) return <div className="sidebar-folder-selector sidebar-folder-selector-nested" data-testid="folder-selector">{body}</div>;
  return <section className="sidebar-folder-section" aria-label={t('sidebar.folders')} data-testid="folder-selector" style={style}>
    {body}
  </section>;
}

export function NewFolderButton({ onClick }) {
  const t = useT();
  return <Button variant="ghost" icon size="xs" data-testid="new-folder-btn" aria-label={t('sidebar.newFolder')}
    title={t('sidebar.newFolder')} onClick={onClick}><Plus size={14} /></Button>;
}
