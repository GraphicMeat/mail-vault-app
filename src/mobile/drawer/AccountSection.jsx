// One account's row in the drawer's account list, drawn whatever is open (desktop's account row,
// ExpandedAccountRow), in the switcher's row (AccountSwitcher.jsx `AccountRow`): avatar with its
// issue dot, name over address, unread badge, "Sign in again" when its sign-in lapsed. A tap opens
// the account as desktop's single click does (`onSelect`: the folder read last there); the row is
// marked while the account is the selection (`active`, utils/sidebarSelection.js), as a rounded
// tinted row. In desktop's account tree (`tree`) the row ends with its own 44pt arrow that opens
// and closes the account's folder tree under it: the folders are read when the section first opens
// (or at once for an account with pinned folders, which a closed section keeps drawing), the
// account in front draws its live list (`liveFolders`), and the open folder is marked under its own
// account only (`activeFolder`). A tap on a folder opens that account's folder.
import React from 'react';
import { useT } from '../i18n.js';
import { AccountRow } from '../AccountSwitcher.jsx';
import { useMobileStore } from '../store.js';
import { foldedFolderPaths } from '../../utils/folderModes.js';
import { FoldGlyph, PHONE_FOLD_SIZE } from '../../components/sidebar/FoldGlyph.jsx';
import FolderList from './FolderList.jsx';
import { useAccountFolders } from './useAccountFolders.js';

export default function AccountSection({ account, tree = false, active = false, activeFolder = null, liveFolders = null, draftsPath = null, drafts = 0, expanded = false, onToggle, onSelect, onSelectIn, onHold, onReauth = null, reauthBusy = false, pinned = [] }) {
  const t = useT();
  const unread = useMobileStore((s) => s.unread[account.id] || 0);
  const live = Array.isArray(liveFolders);
  const read = useAccountFolders(account.id, tree && !live && (expanded || pinned.length > 0));
  const { status, folders } = live ? { status: 'ready', folders: liveFolders } : read;
  const name = account.displayName && account.displayName !== account.email ? account.displayName : account.email;
  // A closed section still draws its pinned folders (and their parents), and the open one.
  const keep = expanded ? null : foldedFolderPaths({ mailboxes: folders, pinned, activePath: activeFolder });
  const shown = keep ? folders.filter((f) => keep.has(f.path)) : folders;
  const fold = tree && (
    <button
      type="button"
      className="mv-group__fold"
      data-mv-drawer-account-fold={account.id}
      aria-expanded={expanded}
      aria-label={t(expanded ? 'sidebar.hideFoldersOf' : 'sidebar.showFoldersOf', { name })}
      onClick={() => onToggle(account.id)}
    >
      <FoldGlyph folded={!expanded} size={PHONE_FOLD_SIZE} className="mv-drawer__chevron" />
    </button>
  );
  return (
    <section className="mv-drawer__section">
      <AccountRow as="div" account={account} active={active} unread={unread} onSelect={onSelect} onReauth={onReauth} reauthBusy={reauthBusy}
        attrs={{ 'data-mv-drawer-account': account.id, 'aria-label': t('sidebar.groupInbox', { name }) }} trailing={fold} />
      {tree && status === 'ready' && shown.length > 0 && (
        <FolderList folders={shown} accountId={account.id} pinned={pinned} activeFolder={activeFolder} draftsPath={draftsPath} drafts={drafts} onSelect={(path) => onSelectIn(account.id, path)} onHold={(folder) => onHold(folder, account.id)} />
      )}
      {tree && expanded && (status === 'failed' || (status === 'ready' && folders.length === 0)) && (
        <p className="mv-drawer__empty">{t('mobile.drawer.empty')}</p>
      )}
    </section>
  );
}
