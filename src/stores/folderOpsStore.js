// ── folderOpsStore — which folder menu or folder dialog is open ──
// UI state only: the sidebar's folder tree and the Tabs folder mode's chips and panel open the same
// menu and dialogs (components/sidebar/FolderOps.jsx draws them, once, from the sidebar). The
// folder operations themselves run through the mail store's actions when a dialog is confirmed.
import { create } from 'zustand';

export const useFolderOpsStore = create(set => ({
  // { node, x, y, accountId }: the right-clicked folder, where, and whose it is.
  menu: null,
  // { mode: 'create' | 'rename', node }: node is the parent (or null) for create, the folder for rename.
  nameDialog: null,
  // The folder Move folder… was picked on.
  moveDialog: null,
  // The folder whose permanent delete still needs a yes.
  confirmDelete: null,

  openFolderMenu: ({ node, x, y, accountId }) => set({ menu: { node, x, y, accountId } }),
  closeFolderMenu: () => set({ menu: null }),
  openNewFolder: (parent = null) => set({ nameDialog: { mode: 'create', node: parent } }),
  openRenameFolder: node => set({ nameDialog: { mode: 'rename', node } }),
  closeNameDialog: () => set({ nameDialog: null }),
  openMoveFolder: node => set({ moveDialog: node }),
  closeMoveFolder: () => set({ moveDialog: null }),
  askDeleteFolder: node => set({ confirmDelete: node }),
  closeDeleteFolder: () => set({ confirmDelete: null }),
}));
