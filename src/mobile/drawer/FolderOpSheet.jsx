// Desktop's folder dialogs (FolderNameDialog.jsx, MoveFolderDialog.jsx and sidebar/FolderOps.jsx's
// permanent delete) as one phone sheet, for one folder of one account, run through the engine
// (`mobile.folders.*`, folder_ops.rs). `op`:
// - `create`: a name, made under `folder` (or at the top with none);
// - `rename`: a name, prefilled with the folder's own;
// - `move`: the account's folders to put it in (or the top level), never itself or below it;
// - `delete`: moves it into Trash at once (desktop asks nothing for that, Trash can undo it);
// - `deleteForever`: asks, then deletes it and its subfolders.
// `onDone` follows a success (the drawer reads the account's folders again); a refusal stays on the
// sheet with the engine's reason.
import React, { useEffect, useRef, useState } from 'react';
import Sheet from '../Sheet.jsx';
import { useT } from '../i18n.js';
import { daemonCall } from '../transport.js';
import { ERROR_KEYS, errorKey } from '../errors.js';
import { folderLabel } from '../folders.js';
import { haptic } from '../haptics.js';
import { Button } from '../../components/ui/Button.jsx';

const failureOf = (err) => (err?.code === 'INTERNAL' && Object.hasOwn(ERROR_KEYS, err.message) ? err.message : err?.code);

export default function FolderOpSheet({ op, accountId, folder, onDone, onClose }) {
  const t = useT();
  const [name, setName] = useState(op === 'rename' ? folder?.name || '' : '');
  const [target, setTarget] = useState(null); // move: '' is the top level
  const [folders, setFolders] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const started = useRef(false);

  // `call` names its method itself (the seam reads every engine call by its literal name).
  const run = async (call) => {
    setBusy(true);
    setError(null);
    try {
      await call();
      haptic.notify('success');
      onDone?.();
    } catch (err) {
      haptic.notify('error');
      setError(failureOf(err) || 'INTERNAL');
      setBusy(false);
    }
  };

  // Move to Trash runs as the menu item is tapped.
  useEffect(() => {
    if (op !== 'delete' || started.current) return;
    started.current = true;
    run(() => daemonCall('mobile.folders.delete', { accountId, path: folder.path }));
  }, [op]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (op !== 'move') return undefined;
    let live = true;
    daemonCall('mobile.folders.list', { accountId }).then(
      (r) => { if (live) setFolders(Array.isArray(r?.folders) ? r.folders : []); },
      () => { if (live) setFolders([]); },
    );
    return () => { live = false; };
  }, [op, accountId]);

  const label = folderLabel(folder);
  const errorLine = error && <p className="mv-add__error" role="alert">{t(errorKey(error))}</p>;

  if (op === 'create' || op === 'rename') {
    const submit = (e) => {
      e.preventDefault();
      const clean = name.trim();
      if (!clean || busy) return;
      run(op === 'rename'
        ? () => daemonCall('mobile.folders.rename', { accountId, path: folder.path, name: clean })
        : () => daemonCall('mobile.folders.create', { accountId, ...(folder ? { parent: folder.path } : {}), name: clean }));
    };
    const title = t(op === 'rename' ? 'sidebar.folderRenameTitle' : 'sidebar.folderCreateTitle');
    return (
      <Sheet kind="sheet" label={title} onClose={onClose}>
        <form className="mv-folderop" data-mv-folder-op={op} onSubmit={submit}>
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title">{title}</h2>
          {op === 'create' && folder && <p className="mv-folderop__under" dir="auto">{label}</p>}
          <input className="mv-folderop__input" value={name} autoFocus aria-label={t('sidebar.folderName')} placeholder={t('sidebar.folderName')}
            dir="auto" autoCapitalize="sentences" onChange={(e) => setName(e.target.value)} />
          {errorLine}
          <div className="mv-acct__actions">
            <Button variant="secondary" size="touch" onClick={onClose}>{t('common.cancel')}</Button>
            <Button variant="primary" size="touch" type="submit" disabled={!name.trim() || busy}>{t(op === 'rename' ? 'common.rename' : 'common.create')}</Button>
          </div>
        </form>
      </Sheet>
    );
  }

  if (op === 'move') {
    const d = folder.delimiter || '/';
    const own = (p) => p === folder.path || p.startsWith(`${folder.path}${d}`);
    const choices = (folders || []).filter((f) => !own(f.path));
    const title = t('folderMove.title', { name: label });
    return (
      <Sheet kind="sheet" label={title} onClose={onClose}>
        <div className="mv-folderop" data-mv-folder-op="move">
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title" dir="auto">{title}</h2>
          <p className="mv-folderop__under">{t('folderMove.into')}</p>
          <div className="mv-folderop__targets" role="radiogroup" aria-label={t('folderMove.into')}>
            {[{ path: '', top: true }, ...choices].map((f) => (
              <button key={f.path || '\u0000top'} type="button" role="radio" aria-checked={target === f.path} className="mv-folderop__target"
                data-mv-move-target={f.path} style={f.top ? undefined : { paddingInlineStart: `${12 + 16 * (f.depth || 0)}px` }}
                onClick={() => setTarget(f.path)}>
                <span dir="auto">{f.top ? t('folderMove.topLevel', { name: label }) : folderLabel(f)}</span>
              </button>
            ))}
          </div>
          {errorLine}
          <div className="mv-acct__actions">
            <Button variant="secondary" size="touch" onClick={onClose}>{t('common.cancel')}</Button>
            <Button variant="primary" size="touch" disabled={target === null || busy}
              onClick={() => run(() => daemonCall('mobile.folders.move', { accountId, path: folder.path, ...(target ? { parent: target } : {}) }))}>
              {t('folderMove.confirm')}
            </Button>
          </div>
        </div>
      </Sheet>
    );
  }

  const forever = op === 'deleteForever';
  const title = t(forever ? 'sidebar.deleteFolderForever' : 'sidebar.deleteFolder');
  return (
    <Sheet kind="sheet" label={title} onClose={onClose}>
      <div className="mv-folderop" data-mv-folder-op={op}>
        <div className="mv-sheet__grip" aria-hidden="true" />
        <h2 className="mv-sheet__title" dir="auto">{forever ? title : label}</h2>
        {forever && <p className="mv-folderop__under" dir="auto">{t('sidebar.deleteFolderConfirm', { name: label })}</p>}
        {!forever && !error && <p className="mv-folderop__under" role="status">{t('sidebar.deleteFolder')}</p>}
        {errorLine}
        <div className="mv-acct__actions">
          <Button variant="secondary" size="touch" onClick={onClose}>{t(forever ? 'common.cancel' : 'common.close')}</Button>
          {forever && (
            <Button variant="danger" size="touch" disabled={busy} onClick={() => run(() => daemonCall('mobile.folders.delete', { accountId, path: folder.path, permanent: true }))}>
              {t('common.delete')}
            </Button>
          )}
        </div>
      </div>
    </Sheet>
  );
}
