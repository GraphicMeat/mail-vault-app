import { FolderCollection } from '../ui/primitives.js';
import React from 'react';
import { Inbox, Send, File, Trash2, Archive, ShieldAlert } from 'lucide-react';
import { useAccountStore } from '../../stores/accountStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { folderIconColor } from '../../utils/folderIconColor';
import { groupUnread } from '../../services/accountGroups';
import { t as tr } from '../../i18n/index.js';

// Ids are canonical, never translated: SPECIAL_USE_MAP resolves them to each account's folder by role.
export const UNIFIED_FOLDERS = () => ([
  { id: 'INBOX', name: tr('sidebar.inbox'), icon: Inbox, path: 'INBOX' },
  { id: 'Sent', name: tr('list.sent'), icon: Send, specialUse: '\\Sent' },
  { id: 'Drafts', name: tr('sidebar.drafts'), icon: File, specialUse: '\\Drafts' },
  { id: 'Junk', name: tr('mobile.folder.junk'), icon: ShieldAlert, specialUse: '\\Junk' },
  { id: 'Trash', name: tr('settings.storage.trash'), icon: Trash2, specialUse: '\\Trash' },
  { id: 'Archive', name: tr('common.archiveFolder'), icon: Archive, specialUse: '\\Archive' },
]);

/** The shown name of a store's `unifiedFolder`. */
export const unifiedFolderName = id => UNIFIED_FOLDERS().find(folder => folder.id === id)?.name ?? id;

/** Same role colours as an account's tree; per-account picks don't apply across accounts. */
export function UnifiedIcon({ folder, ...props }) {
  const style = useSettingsStore(s => s.folderIconStyle);
  const Icon = folder.icon;
  return <Icon {...props} style={{ color: folderIconColor(folder, { style }) }} />;
}

/**
 * Inbox's unread count across the shown accounts (a group's own when one is open), as an account's
 * tree shows its Inbox's; callers show it on every unified folder row but the open one.
 */
export function useUnifiedInboxUnread(scope) {
  const accounts = useAccountStore(s => s.accounts);
  const open = useAccountStore(s => s.unifiedGroup);
  // `scope`: a list that is not about the open group (the account tree draws All Inboxes' and the
  // group's side by side) names its own: a group name, or null for every account.
  const group = scope === undefined ? open : scope;
  const hiddenAccounts = useSettingsStore(s => s.hiddenAccounts);
  const accountGroups = useSettingsStore(s => s.accountGroups);
  const unreadPerAccount = useSettingsStore(s => s.unreadPerAccount);
  return groupUnread(accounts, group || null, { hiddenAccounts, accountGroups, unreadPerAccount });
}

/**
 * `active`: All Inboxes is what the list shows. The account tree draws this list while an account or
 * a group inbox is on screen too (`active` false): then no folder looks selected, and a click opens
 * All Inboxes first and then the folder.
 */
export function UnifiedFolderList({ tagCloud = false, compact = false, onOpenMail, mailHidden = false, searchQuery = '', active = true, group }) {
  // A full page or an open view over the mail list leaves no folder looking selected.
  const current = useAccountStore(s => s.unifiedFolder);
  const viewOpen = useViewStore(s => !!s.activeViewId);
  const unifiedFolder = mailHidden || viewOpen || !active ? null : current;
  const activateUnifiedFolder = useAccountStore(s => s.switchUnifiedFolder);
  const setUnifiedInbox = useAccountStore(s => s.setUnifiedInbox);
  // Opening a folder leaves the view: the list shows one or the other.
  const switchUnifiedFolder = async folder => {
    if (useViewStore.getState().activeViewId) useViewStore.getState().closeView();
    onOpenMail?.();
    if (!active) {
      await (group ? setUnifiedInbox(true, group) : setUnifiedInbox(true));
      // All Inboxes (and a group's) opens on its Inbox.
      if (folder === 'INBOX') return undefined;
    }
    return activateUnifiedFolder(folder);
  };
  const inboxUnread = useUnifiedInboxUnread(group);
  const query = searchQuery.trim().toLocaleLowerCase();
  const folders = UNIFIED_FOLDERS().filter(folder => !query || folder.name.toLocaleLowerCase().includes(query));
  if (!folders.length) return <p role="status" className="px-2 py-3 text-xs text-mail-text-muted">{tr('sidebar.noFoldersFound')}</p>;

  if (FolderCollection) {
    const tree = <FolderCollection nodes={folders.map(f => ({ ...f, path: f.id, depth: 0, children: [] }))}
    label={tr('sidebar.folders')} compact={compact} bubbles={tagCloud} expanded={new Set()} activeMailbox={unifiedFolder}
    onSelect={switchUnifiedFolder} contextMenu={() => undefined} unseenOf={path => path === 'INBOX' ? inboxUnread : 0}
    Icon={({node, size}) => <UnifiedIcon folder={node} size={size} />} Pin={() => null} />;
    return compact ? <div className="sidebar-collapsed-folders flex-1 min-h-0 overflow-y-auto w-full py-2">{tree}</div> : tree;
  }

  if (compact) {
    return (
      <div className="sidebar-collapsed-folders flex-1 min-h-0 overflow-y-auto w-full py-2">
        {folders.map(folder => {
            return (
            <button key={folder.id} type="button" title={folder.name} aria-label={folder.name}
              aria-current={unifiedFolder === folder.id ? 'true' : undefined}
              onClick={() => switchUnifiedFolder(folder.id)}
              className={`flex items-center justify-center w-10 h-8 mx-auto mb-1 rounded-lg transition-colors ${unifiedFolder === folder.id ? 'bg-mail-accent-tint text-mail-accent-text' : 'text-mail-text-muted hover:bg-mail-surface-hover'}`}>
              <span className="relative inline-flex" data-testid="folder-rail-icon">
                <UnifiedIcon folder={folder} size={16} />
                {folder.id === 'INBOX' && inboxUnread > 0 && <span data-testid="folder-unseen" className="sidebar-rail-count sidebar-rail-count-accent" aria-hidden="true">{inboxUnread > 99 ? '99+' : inboxUnread}</span>}
              </span>
            </button>
          );
        })}
      </div>
    );
  }

  if (tagCloud) {
    return (
      <div>
        <div className="sidebar-folder-bubbles flex flex-wrap gap-1.5">
          {folders.map(folder => {
            const isActive = unifiedFolder === folder.id;
                return (
              <button
                key={folder.id}
                aria-current={isActive ? 'true' : undefined}
                onClick={() => switchUnifiedFolder(folder.id)}
                className={`sidebar-folder-chip inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs transition-colors border
                           ${isActive
                             ? 'bg-mail-accent-tint text-mail-accent-text border-mail-accent'
                             : 'text-mail-text border-mail-border hover:bg-mail-surface-hover'}`}
                title={folder.name}
              >
                <UnifiedIcon folder={folder} size={12} />
                <span className="truncate max-w-[140px]">{folder.name}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div>
      {folders.map(folder => {
        const isActive = unifiedFolder === folder.id;
        return (
          <div
            key={folder.id}
            role="button" tabIndex={0} aria-current={isActive ? 'true' : undefined}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchUnifiedFolder(folder.id); } }}
            className={`sidebar-folder-row flex items-center gap-2 px-2 py-1.5 mb-1 rounded-lg cursor-pointer transition-colors
                       ${isActive ? 'bg-mail-accent/10 text-mail-accent-text' : 'text-mail-text hover:bg-mail-surface-hover'}`}
            onClick={() => switchUnifiedFolder(folder.id)}
          >
            <div className="w-5 shrink-0" aria-hidden="true" />
            <UnifiedIcon folder={folder} size={16} />
            <span className="text-sm flex-1 truncate">{folder.name}</span>
            {folder.id === 'INBOX' && !isActive && inboxUnread > 0 && (
              <span data-testid="folder-unseen" className="ml-auto text-xs tabular-nums text-mail-text-muted">{inboxUnread > 99 ? '99+' : inboxUnread}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
