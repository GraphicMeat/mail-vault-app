// The folder menu and the folder dialogs (New folder, Rename, Move folder, permanent delete), drawn
// once by the sidebar for every place that opens them: the sidebar's folder trees and the Tabs
// folder mode's chips and all folders panel. Which one is open lives in stores/folderOpsStore.js.
import React from 'react';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { FolderContextMenu, hasLocalSubfolders } from '../FolderContextMenu';
import { runningAccounts } from '../../services/mailImport';
import { FolderNameDialog } from '../FolderNameDialog';
import { MoveFolderDialog } from '../MoveFolderDialog';
import { useMailStore } from '../../stores/mailStore';
import { useAccountStore } from '../../stores/accountStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useFolderOpsStore } from '../../stores/folderOpsStore';
import { mailboxLabel } from '../../utils/imapUtf7';
import { useT } from '../../i18n/index.js';

const NO_PINS = [];

/** Every folder op reports through the app's one error toast. */
async function runFolderOp(op, notice, instead) {
  try {
    await op();
    if (instead?.()) return;
    if (notice) useMailStore.setState({ error: notice, errorType: 'success', errorTypeFor: notice });
  } catch (e) {
    useMailStore.setState({ error: e?.message || String(e) });
  }
}

/**
 * The folder operations run against the account on screen (the mail store's folder actions imply
 * it). A menu opened on another account's folder (`menu.accountId`, account tree) is `foreign`:
 * pin and colour only.
 */
export function FolderOps({ onOpenSettings }) {
  const t = useT();
  const activeAccountId = useAccountStore(s => s.activeAccountId);
  const mailboxes = useAccountStore(s => s.mailboxes);
  const localFolders = useAccountStore(s => s.localFolders?.[s.activeAccountId]);
  // An import in progress may be filling one of them (see FolderContextMenu).
  const mboxImporting = useAccountStore(s => !!s.exportProgress?.active && s.exportProgress.mode === 'import');
  const menu = useFolderOpsStore(s => s.menu);
  const nameDialog = useFolderOpsStore(s => s.nameDialog);
  const moveDialog = useFolderOpsStore(s => s.moveDialog);
  const confirmDelete = useFolderOpsStore(s => s.confirmDelete);
  const ops = useFolderOpsStore.getState();
  const menuAccount = menu?.accountId || activeAccountId;
  // An Outlook / Thunderbird import of this account, read when the menu opens.
  const importRunning = mboxImporting || runningAccounts.has(menuAccount);
  const pins = useSettingsStore(s => s.pinnedFolders?.[menuAccount]) || NO_PINS;

  // A refusal goes back to the dialog, which keeps the typed name. Once the dialog is gone, or the
  // server already renamed the folder, it is the app's own message instead.
  const submitFolderName = async (name) => {
    const dialog = nameDialog;
    const rename = dialog.mode === 'rename';
    const open = () => useFolderOpsStore.getState().nameDialog === dialog;
    try {
      await (rename
        ? useMailStore.getState().renameFolder(dialog.node.path, name)
        : useMailStore.getState().createFolder(dialog.node?.path || null, name));
    } catch (e) {
      const landed = rename && !useMailStore.getState().mailboxes.some(m => m.path === dialog.node.path);
      if (open() && !landed) throw e;
      useMailStore.setState({ error: e?.message || String(e) });
    }
    if (open()) ops.closeNameDialog();
  };

  const deleteFolder = (node, { permanent } = {}) => {
    // A move into Trash is reversible from Trash; a real DELETE is not, so only
    // that one stops for a confirmation.
    if (permanent) { ops.askDeleteFolder(node); return; }
    let inTrash = false;
    runFolderOp(
      // The phone's Outlook and JMAP folders do not say what they lie in: the server does.
      async () => { inTrash = !!(await useMailStore.getState().deleteFolder(node.path))?.inTrash; },
      t('sidebar.folderMovedToTrash', { name: mailboxLabel(node.name) }),
      () => { if (inTrash) ops.askDeleteFolder(node); return inTrash; },
    );
  };

  return (
    <>
      <FolderContextMenu
        menu={menu}
        mailboxes={mailboxes}
        localFolders={localFolders}
        onClose={ops.closeFolderMenu}
        onNewSubfolder={ops.openNewFolder}
        onRename={ops.openRenameFolder}
        onMove={ops.openMoveFolder}
        onDelete={deleteFolder}
        onSetColor={(node, color) => useSettingsStore.getState().setFolderIconColor(menuAccount, node.path, color)}
        onTogglePin={node => useSettingsStore.getState().togglePinnedFolder(menuAccount, node.path)}
        pinned={!!menu && pins.includes(menu.node.path)}
        foreign={menuAccount !== activeAccountId}
        importRunning={importRunning}
      />
      <FolderNameDialog
        open={!!nameDialog}
        title={t(nameDialog?.mode === 'rename' ? 'sidebar.folderRenameTitle' : 'sidebar.folderCreateTitle')}
        initial={nameDialog?.mode === 'rename' ? mailboxLabel(nameDialog.node.name) : ''}
        confirmLabel={t(nameDialog?.mode === 'rename' ? 'common.rename' : 'common.create')}
        onSubmit={submitFolderName}
        onClose={ops.closeNameDialog}
      />
      {moveDialog && (
        <MoveFolderDialog
          node={moveDialog}
          accountId={activeAccountId}
          mailboxes={mailboxes}
          onClose={ops.closeMoveFolder}
          onUpgrade={() => onOpenSettings?.('billing')}
        />
      )}
      <Dialog
        open={!!confirmDelete}
        onClose={ops.closeDeleteFolder}
        role="alertdialog"
        size="sm"
        title={t(confirmDelete?.local ? 'sidebar.deleteLocalFolderTitle' : 'sidebar.deleteFolderForever')}
        description={confirmDelete
          ? t(!confirmDelete.local ? 'sidebar.deleteFolderConfirm'
            : hasLocalSubfolders(localFolders, confirmDelete.path) ? 'sidebar.deleteLocalFolderTreeConfirm' : 'sidebar.deleteLocalFolderConfirm',
          // A local folder by its whole path: a nested one's leaf ("Inbox") alone names nothing.
          { name: mailboxLabel(confirmDelete.local ? confirmDelete.path : confirmDelete.name) })
          : null}
        footer={
          <>
            <Button variant="secondary" fullWidth onClick={ops.closeDeleteFolder}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              fullWidth
              data-testid="confirm-delete-folder"
              onClick={() => {
                const node = confirmDelete;
                ops.closeDeleteFolder();
                runFolderOp(() => (node.local
                  ? useMailStore.getState().deleteLocalFolder(node.path)
                  : useMailStore.getState().deleteFolder(node.path, { permanent: true })));
              }}
            >
              {t('common.delete')}
            </Button>
          </>
        }
      />
    </>
  );
}
