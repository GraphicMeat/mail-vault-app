// One account's row in the drawer's account list, drawn whatever is open (desktop's account row,
// ExpandedAccountRow): avatar with its issue dot, name, unread count. A tap opens the account as
// desktop's single click does (`onSelect`: the folder read last there); the row is marked while
// the account is the selection (`active`, utils/sidebarSelection.js), as a rounded row.
// In desktop's account tree (`tree`) the row carries its own 44pt arrow that opens and closes the
// account's folder tree under it: the folders are read when the section first opens (or at once for
// an account with pinned folders, which a closed section keeps drawing), the account in front draws
// its live list (`liveFolders`), and the open folder is marked under its own account only
// (`activeFolder`). A tap on a folder opens that account's folder.
import React from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useT } from '../i18n.js';
import { Avatar, hasIssue } from '../AccountSwitcher.jsx';
import { useMobileStore } from '../store.js';
import { foldedFolderPaths } from '../../utils/folderModes.js';
import FolderList from './FolderList.jsx';
import { useAccountFolders } from './useAccountFolders.js';

export default function AccountSection({ account, tree = false, active = false, activeFolder = null, liveFolders = null, draftsPath = null, drafts = 0, expanded = false, onToggle, onSelect, onSelectIn, onHold, pinned = [] }) {
  const t = useT();
  const unread = useMobileStore((s) => s.unread[account.id] || 0);
  const live = Array.isArray(liveFolders);
  const read = useAccountFolders(account.id, tree && !live && (expanded || pinned.length > 0));
  const { status, folders } = live ? { status: 'ready', folders: liveFolders } : read;
  const name = account.displayName && account.displayName !== account.email ? account.displayName : account.email;
  // A closed section still draws its pinned folders (and their parents), and the open one.
  const keep = expanded ? null : foldedFolderPaths({ mailboxes: folders, pinned, activePath: activeFolder });
  const shown = keep ? folders.filter((f) => keep.has(f.path)) : folders;
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <section className="mv-drawer__section">
      <div className={`mv-drawer__acct-row${active ? ' mv-drawer__acct-row--active' : ''}`}>
        <button
          type="button"
          className="mv-folder mv-drawer__acct"
          data-mv-drawer-account={account.id}
          aria-current={active ? 'true' : undefined}
          aria-label={t('sidebar.groupInbox', { name })}
          onClick={() => onSelect(account.id)}
        >
          <Avatar account={account} small issue={hasIssue(account)} />
          <span className="mv-folder__name" dir="auto">{name}</span>
          {unread > 0 && <span className="mv-folder__count" aria-label={t('mobile.unreadCount', { count: unread })}>{unread}</span>}
        </button>
        {tree && (
          <button
            type="button"
            className="mv-group__fold"
            data-mv-drawer-account-fold={account.id}
            aria-expanded={expanded}
            aria-label={t(expanded ? 'sidebar.hideFoldersOf' : 'sidebar.showFoldersOf', { name })}
            onClick={() => onToggle(account.id)}
          >
            <Chevron size={16} className="mv-drawer__chevron" aria-hidden="true" />
          </button>
        )}
      </div>
      {tree && status === 'ready' && shown.length > 0 && (
        <FolderList folders={shown} accountId={account.id} pinned={pinned} activeFolder={activeFolder} draftsPath={draftsPath} drafts={drafts} onSelect={(path) => onSelectIn(account.id, path)} onHold={(folder) => onHold(folder, account.id)} />
      )}
      {tree && expanded && (status === 'failed' || (status === 'ready' && folders.length === 0)) && (
        <p className="mv-drawer__empty">{t('mobile.drawer.empty')}</p>
      )}
    </section>
  );
}
