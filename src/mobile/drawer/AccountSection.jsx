// One account's section of the drawer while All Inboxes is open (iOS Mail's Mailboxes): a header
// (avatar with its issue dot, name, unread count) that opens the account's inbox, as a group's row
// opens the group's (AccountGroups.jsx), and its own 44pt arrow that opens and closes the account's
// folder tree. The folders are read when the section first opens (or at once for an account with
// pinned folders, which a closed section keeps drawing); a tap on one opens that
// account's folder.
import React from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useT } from '../i18n.js';
import { Avatar, hasIssue } from '../AccountSwitcher.jsx';
import { useMobileStore, INBOX } from '../store.js';
import { foldedFolderPaths } from '../../utils/folderModes.js';
import FolderList from './FolderList.jsx';
import { useAccountFolders } from './useAccountFolders.js';

export default function AccountSection({ account, expanded, onToggle, onSelectIn, onHold, pinned = [] }) {
  const t = useT();
  const unread = useMobileStore((s) => s.unread[account.id] || 0);
  const { status, folders } = useAccountFolders(account.id, expanded || pinned.length > 0);
  const name = account.displayName && account.displayName !== account.email ? account.displayName : account.email;
  // A closed section still draws its pinned folders (and their parents).
  const keep = expanded ? null : foldedFolderPaths({ mailboxes: folders, pinned });
  const shown = keep ? folders.filter((f) => keep.has(f.path)) : folders;
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <section className="mv-drawer__section">
      <div className="mv-drawer__acct-row">
        <button
          type="button"
          className="mv-folder mv-drawer__acct"
          data-mv-drawer-account={account.id}
          aria-label={t('sidebar.groupInbox', { name })}
          onClick={() => onSelectIn(account.id, INBOX)}
        >
          <Avatar account={account} small issue={hasIssue(account)} />
          <span className="mv-folder__name" dir="auto">{name}</span>
          {unread > 0 && <span className="mv-folder__count" aria-label={t('mobile.unreadCount', { count: unread })}>{unread}</span>}
        </button>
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
      </div>
      {status === 'ready' && shown.length > 0 && (
        <FolderList folders={shown} accountId={account.id} pinned={pinned} onSelect={(path) => onSelectIn(account.id, path)} onHold={(folder) => onHold(folder, account.id)} />
      )}
      {expanded && (status === 'failed' || (status === 'ready' && folders.length === 0)) && (
        <p className="mv-drawer__empty">{t('mobile.drawer.empty')}</p>
      )}
    </section>
  );
}
