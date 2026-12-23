import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontal, Pin, X } from 'lucide-react';
import '../styles/folder-tabs.css';
import { useAccountStore } from '../stores/accountStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSearchStore } from '../stores/searchStore';
import { useViewStore, viewFolderLabel } from '../stores/viewStore';
import { folderNode } from './SidebarViews';
import { useT } from '../i18n/index.js';
import { Popover } from './ui/Popover';
import { FolderTree, FolderIcon } from './FolderTree';
import { NewFolderButton } from './sidebar/FolderSelector';
import { useFolderOpsStore } from '../stores/folderOpsStore';
import { UNIFIED_FOLDERS, UnifiedIcon, useUnifiedInboxUnread } from './sidebar/UnifiedFolderList';
import { mailboxAncestors, buildMailboxTree, withLocalFolders } from '../services/workflows/mailboxTree';
import { openFolder } from '../services/workflows/loadSubtree';
import { folderPickerLabels } from '../utils/folderPickerLabels';
import { normalizeSidebarParts } from '../utils/sidebarLayouts';
import { tabFolders } from '../utils/folderModes';

const NO_PINS = [];
const PANEL_WIDTH = 300;

/**
 * The Tabs folder mode: the folders as a chip row above the message list (Inbox, the pinned folders,
 * the system folders that exist, and the folder being read), with a `⋯` button that opens every folder
 * in a panel. Over an open view the chips are the view's folders, as the sidebar lists them under the
 * view's row. Draws only in that mode and never over search results; EmailList mounts it between its
 * header and its toolbar in every mode. Every click is
 * a store write or the same folder open the sidebar makes, and a right click opens the sidebar's own
 * folder menu (sidebar/FolderOps.jsx): the chips are the account on screen's folders.
 */
export function FolderTabs(props) {
  const tabs = useSettingsStore(s => normalizeSidebarParts(s.sidebarAccounts, s.sidebarFolders).sidebarFolders === 'tabs');
  const searching = useSearchStore(s => !!s.searchActive);
  const viewOpen = useViewStore(s => !!s.activeViewId);
  if (!tabs || searching) return null;
  return viewOpen ? <ViewFolderTabsRow {...props} /> : <FolderTabsRow {...props} />;
}

function Chip({ icon, label, active, count, pinned, onClick, onContextMenu }) {
  const t = useT();
  return (
    <button type="button" className="folder-tab" aria-current={active ? 'true' : undefined} onClick={onClick} onContextMenu={onContextMenu}>
      {icon}
      {label}
      {pinned && <Pin size={10} role="img" aria-label={t('sidebar.pinnedFolder')} data-testid="folder-pin" className="folder-tab-pin" />}
      {count > 0 && !active && <>{' '}<span className="folder-tab-count">{count > 99 ? '99+' : count}</span></>}
    </button>
  );
}

/**
 * What the `⋯` panel holds: New folder and Close over the account's whole folder tree. The Tabs row
 * draws it in its popover; tip 2's sample draws the same body over the person's own folders, its
 * clicks kept in the sample (no `onNewFolder` there).
 */
export function FolderPanelBody({ accountId, mailboxes, activeMailbox, expanded, onToggle, onSelect, counts, pinned, onContextMenu, onNewFolder, onClose }) {
  const t = useT();
  return (
    <>
      <div className="folder-tabs-panel-head">
        {onNewFolder && <NewFolderButton onClick={onNewFolder} />}
        <button type="button" className="folder-tabs-close" aria-label={t('sidebar.closeFolderList')} title={t('sidebar.closeFolderList')} onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <div className="folder-tabs-tree">
        <FolderTree accountId={accountId} mailboxes={mailboxes} activeMailbox={activeMailbox} expanded={expanded} onToggle={onToggle}
          onSelect={onSelect} counts={counts} pinned={pinned?.size ? pinned : null} onContextMenu={onContextMenu} />
      </div>
    </>
  );
}

/** An open view's folders as chips: the ones it finds mail in, each opening that folder of the view. */
function ViewFolderTabsRow({ onOpenMail }) {
  const t = useT();
  const folders = useViewStore(s => s.viewFolders);
  const activeKey = useViewStore(s => s.activeFolderKey);
  const openViewFolder = useViewStore(s => s.openViewFolder);
  const found = (folders || []).filter(folder => folder.count > 0);
  return (
    <nav className="folder-tabs" aria-label={t('sidebar.folderTabs')} data-testid="folder-tabs">
      <div className="folder-tabs-scroll">
        {found.map(folder => {
          const { node, accountId } = folderNode(folder);
          return <Chip key={folder.key} icon={<FolderIcon node={node} accountId={accountId} size={14} aria-hidden="true" className="folder-tab-icon" />}
            label={viewFolderLabel(folder, t)} active={activeKey === folder.key} count={folder.unread || 0}
            onClick={() => { onOpenMail?.(); return openViewFolder?.(folder.key); }} />;
        })}
      </div>
    </nav>
  );
}

function FolderTabsRow({ onOpenMail }) {
  const t = useT();
  const accountId = useAccountStore(s => s.activeAccountId);
  const server = useAccountStore(s => s.mailboxes);
  const localFolders = useAccountStore(s => s.localFolders?.[s.activeAccountId]);
  const activeMailbox = useAccountStore(s => s.activeMailbox);
  const unified = useAccountStore(s => !!s.unifiedInbox);
  const unifiedFolder = useAccountStore(s => s.unifiedFolder);
  const counts = useAccountStore(s => s.folderStatus?.[s.activeAccountId]);
  const switchUnifiedFolder = useAccountStore(s => s.switchUnifiedFolder);
  const pinned = useSettingsStore(s => s.pinnedFolders?.[accountId]) || NO_PINS;
  const stored = useSettingsStore(s => s.expandedFolders?.[accountId]);
  const inboxUnread = useUnifiedInboxUnread();
  const [panel, setPanel] = useState(null);
  const moreRef = useRef(null);

  const all = useMemo(() => withLocalFolders(server, localFolders) || [], [server, localFolders]);
  const chips = useMemo(() => {
    const base = tabFolders({ mailboxes: server || [], pinned });
    const open = activeMailbox && !base.some(box => box.path === activeMailbox) ? all.find(box => box.path === activeMailbox) : null;
    return open ? [...base, open] : base;
  }, [server, pinned, all, activeMailbox]);
  // A chip's name: Inbox in the reader's language, as the list header names it; any other folder as its tree row does,
  // with its parent where two chips would read the same.
  const names = useMemo(() => folderPickerLabels(chips), [chips]);
  const chipLabel = (box, inboxName) => (String(box.path).toUpperCase() === 'INBOX' ? inboxName : names.get(box.path));
  const pinnedSet = useMemo(() => new Set(pinned), [pinned]);
  const tree = useMemo(() => buildMailboxTree(all), [all]);
  const localTree = useMemo(() => buildMailboxTree(all, { local: true }), [all]);
  const expanded = useMemo(() => {
    const set = new Set(stored || []);
    for (const path of mailboxAncestors(activeMailbox, tree)) set.add(path);
    for (const path of mailboxAncestors(activeMailbox, localTree)) set.add(path);
    return set;
  }, [stored, activeMailbox, tree, localTree]);
  const toggle = path => {
    const next = new Set(expanded);
    if (next.has(path)) next.delete(path); else next.add(path);
    useSettingsStore.getState().setExpandedFolders(accountId, next);
  };

  const select = path => { onOpenMail?.(); return openFolder(accountId, path); };
  const openPanel = () => {
    const rect = moreRef.current.getBoundingClientRect();
    setPanel({ top: rect.bottom + 6, left: Math.max(8, Math.min(rect.right - PANEL_WIDTH, window.innerWidth - PANEL_WIDTH - 8)) });
  };
  const closePanel = () => setPanel(null);
  // A dialog from the panel's folder menu takes its place: left open, the panel
  // swallows the dialog's first click and first Escape.
  const asking = useFolderOpsStore(s => !!(s.nameDialog || s.moveDialog || s.confirmDelete));
  useEffect(() => { if (asking) setPanel(null); }, [asking]);
  const unseen = path => counts?.[path]?.unseen || 0;
  const openMenu = (node, at) => useFolderOpsStore.getState().openFolderMenu({ node, ...at, accountId });
  const chipMenu = box => event => {
    event.preventDefault();
    openMenu(box, { x: event.clientX, y: event.clientY });
  };
  const newFolder = () => { closePanel(); useFolderOpsStore.getState().openNewFolder(null); };

  return (
    <nav className="folder-tabs" aria-label={t('sidebar.folderTabs')} data-testid="folder-tabs">
      <div className="folder-tabs-scroll">
        {unified
          ? UNIFIED_FOLDERS().map(folder => (
            <Chip key={folder.id} icon={<UnifiedIcon folder={folder} size={14} aria-hidden="true" className="folder-tab-icon" />} label={folder.name} active={unifiedFolder === folder.id} count={folder.id === 'INBOX' ? inboxUnread : 0}
              onClick={() => { onOpenMail?.(); switchUnifiedFolder(folder.id); }} />
          ))
          : chips.map(box => (
            <Chip key={box.path} icon={<FolderIcon node={box} accountId={accountId} size={14} aria-hidden="true" className="folder-tab-icon" />} label={chipLabel(box, t('sidebar.inbox'))} active={!box.noselect && activeMailbox === box.path}
              count={unseen(box.path)} pinned={pinnedSet.has(box.path)} onClick={() => select(box.path)} onContextMenu={chipMenu(box)} />
          ))}
      </div>
      {!unified && (
        <button type="button" ref={moreRef} className="folder-tabs-more" aria-label={t('sidebar.allFolders')} title={t('sidebar.allFolders')}
          aria-haspopup="dialog" aria-expanded={!!panel} onClick={panel ? closePanel : openPanel}>
          <MoreHorizontal size={16} aria-hidden="true" />
        </button>
      )}
      <Popover open={!!panel} onClose={closePanel} variant="panel" role="dialog" aria-label={t('sidebar.allFolders')}
        className="folder-tabs-panel" style={panel ? { top: panel.top, left: panel.left, width: PANEL_WIDTH } : undefined}>
        <FolderPanelBody accountId={accountId} mailboxes={all} activeMailbox={activeMailbox} expanded={expanded} onToggle={toggle}
          onSelect={path => { closePanel(); select(path); }} counts={counts} pinned={pinnedSet} onContextMenu={openMenu}
          onNewFolder={newFolder} onClose={closePanel} />
      </Popover>
    </nav>
  );
}
