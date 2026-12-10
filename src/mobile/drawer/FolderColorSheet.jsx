// Desktop's folder colour palette (components/FolderColorPalette.jsx: the same swatches and the
// same "Default" as its folder context menu) in a sheet, for one folder of one account, under a
// Pin / Unpin button (`onTogglePin`). A pick is
// saved in the phone's `folderIconColors`; Default takes it away, back to the style's colour.
// `onFolderOp(op)` adds desktop's folder actions (FolderContextMenu.jsx): New subfolder, and for a
// folder of the user's own Rename, Move folder and Delete (Move to Trash; Delete permanently for one
// `inTrash`). drawer/FolderOpSheet.jsx runs them.
import React from 'react';
import Sheet from '../Sheet.jsx';
import { useT } from '../i18n.js';
import { folderLabel } from '../folders.js';
import { useMobileStore } from '../store.js';
import { FolderColorPalette } from '../../components/FolderColorPalette.jsx';
import { haptic } from '../haptics.js';
import { phoneFolderColor, withFolderPick } from './folderColor.js';

export default function FolderColorSheet({ folder, accountId, pinned = false, inTrash = false, onTogglePin, onFolderOp, onClose }) {
  const t = useT();
  const prefs = useMobileStore((s) => s.prefs);
  const current = phoneFolderColor(folder, accountId, prefs);
  // Inbox and the special folders stay where they are (folder_ops.rs).
  const mine = folder.path.toUpperCase() !== 'INBOX' && !folder.specialUse;
  const save = (color) => {
    haptic.selection();
    useMobileStore.getState().setPrefs({ folderIconColors: withFolderPick(prefs, folder, accountId, color) });
    onClose();
  };
  return (
    <Sheet kind="sheet" label={t('sidebar.folderIconColor')} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title" dir="auto">{folderLabel(folder)}</h2>
      {onTogglePin && (
        <button type="button" className="mv-sheet__action" onClick={() => { haptic.selection(); onTogglePin(); onClose(); }}>
          {pinned ? t('sidebar.unpinFolder') : t('sidebar.pinFolder')}
        </button>
      )}
      {onFolderOp && (
        <div className="mv-folder-actions">
          {[
            ['create', 'sidebar.newSubfolder', true],
            ['rename', 'sidebar.renameFolder', mine],
            ['move', 'sidebar.moveFolder', mine],
            [inTrash ? 'deleteForever' : 'delete', inTrash ? 'sidebar.deleteFolderForever' : 'sidebar.deleteFolder', mine],
          ].filter(([, , shown]) => shown).map(([op, key]) => (
            <button key={op} type="button" className="mv-sheet__action" data-mv-folder-action={op} onClick={() => { haptic.selection(); onFolderOp(op); }}>
              {t(key)}
            </button>
          ))}
        </div>
      )}
      <FolderColorPalette
        label={t('sidebar.folderIconColor')}
        resetLabel={t('sidebar.folderIconColorDefault')}
        current={current}
        showLabel={false}
        onPick={save}
        className="mv-palette"
        swatchClassName="mv-swatch"
        resetClassName="mv-palette__reset"
      />
    </Sheet>
  );
}
