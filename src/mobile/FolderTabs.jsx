// Desktop's Tabs folder mode (FolderTabs.jsx) on the phone: with `sidebarFolders` `tabs`, a chip
// row above the list: Inbox, the pinned folders (held in the drawer, drawer/folderState.js), the
// system folders the account has (core's order, utils/folderModes.js `tabFolders`) and the folder
// being read; All folders opens the drawer. Scrolls sideways when it does not fit.
import React from 'react';
import { MoreHorizontal, Pin } from 'lucide-react';
import { useT } from './i18n.js';
import { folderLabel } from './folders.js';
import { tabFolders } from '../utils/folderModes.js';
import { readPinned } from './drawer/folderState.js';
import FolderGlyph from './drawer/FolderGlyph.jsx';

export default function FolderTabs({ folders, accountId, activeFolder, onSelect, onAll }) {
  const t = useT();
  const pins = readPinned()[accountId] || [];
  const tabs = tabFolders({ mailboxes: folders, pinned: pins });
  const open = (folders || []).find((f) => f.path === activeFolder);
  if (open && !tabs.some((f) => f.path === open.path)) tabs.push(open);
  return (
    <nav className="mv-folder-tabs" aria-label={t('workspace.sidebarFolders')} data-mv-folder-tabs>
      {tabs.map((f) => {
        const active = f.path === activeFolder;
        return (
          <button key={f.path} type="button" className="mv-folder-tab" data-mv-folder-tab={f.path} aria-current={active ? 'true' : undefined} onClick={() => onSelect(f.path)}>
            <FolderGlyph folder={f} accountId={accountId} />
            <span dir="auto">{folderLabel(f)}</span>
            {pins.includes(f.path) && <Pin size={10} role="img" aria-label={t('sidebar.pinnedFolder')} />}
            {f.unseen > 0 && !active && <span className="mv-folder-tab__count">{f.unseen > 99 ? '99+' : f.unseen}</span>}
          </button>
        );
      })}
      <button type="button" className="mv-folder-tab mv-folder-tab--more" aria-label={t('sidebar.allFolders')} title={t('sidebar.allFolders')} onClick={onAll}>
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
    </nav>
  );
}
