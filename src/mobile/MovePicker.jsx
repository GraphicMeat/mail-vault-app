// The folder picker for a move: a bottom sheet over the viewer listing the account's folders,
// depth first as the engine lists them, without the folder the message is in. A folder that
// cannot hold mail (`noselect`) shows as a heading for its children. Each folder wears its glyph in
// the drawer's colour (`accountId`: whose folders these are, for the colours picked per folder).
import React from 'react';
import Sheet from './Sheet.jsx';
import { useT } from './i18n.js';
import FolderList from './drawer/FolderList.jsx';

export default function MovePicker({ folders, current, onPick, onClose, accountId = null }) {
  const t = useT();
  const shown = (folders || []).filter((f) => f.path !== current);
  const any = shown.some((f) => !f.noselect);
  return (
    <Sheet kind="sheet" label={t('mobile.actions.moveTitle')} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title">{t('mobile.actions.moveTitle')}</h2>
      {!any ? (
        <p className="mv-drawer__empty">{t('mobile.actions.noFolders')}</p>
      ) : (
        <FolderList folders={shown} accountId={accountId} onSelect={onPick} showCounts={false} />
      )}
    </Sheet>
  );
}
