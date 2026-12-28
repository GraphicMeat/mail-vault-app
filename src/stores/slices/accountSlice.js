// ── accountSlice — accounts, activation, unified inbox, and workflow actions ──
// Large async orchestration functions live in src/services/workflows/. This
// slice holds state and the inline actions; every action a workflow
// implements is declared as an unbound stub, replaced by
// services/workflows/bindStoreActions.js (stores never import workflows).

import { send } from '../../services/transport.js';
import { unboundAction } from './unboundAction';
import { useSettingsStore } from '../settingsStore';
import { foldModeOf, isFoldedAccount } from '../../utils/folderModes';

export const createAccountSlice = (set) => ({
  // Accounts
  accounts: [],
  activeAccountId: null,

  // Mailboxes
  mailboxes: [],
  mailboxesFetchedAt: null,
  // Vault-only folders (MBOX import mode 3), per account, as `list_local_folders`
  // answers: { [accountId]: [{ name, dir, kind, created, source }] }. Kept apart
  // from `mailboxes`, the server's list, and merged only where the sidebar
  // draws (withLocalFolders), so no server-list write or reader ever sees one.
  localFolders: {},
  // Per-account STATUS counts for folders that are not open:
  // { [accountId]: { [path]: { path, messages, unseen, uidNext, uidValidity } } }
  folderStatus: {},
  // Newest message date (ms) per folder, from the daemon's search index, for the Smart folder mode:
  // { [accountId]: { [path]: ms } | null }. null = the daemon cannot say; a folder without an entry
  // counts as active. Written only by services/workflows/folderActivity.js.
  folderActivity: {},
  // The saved folder list of each account that is not on screen, for the account tree: { [accountId]: mailbox[] }.
  // Read-only copies of what the cache holds; the account on screen always draws `mailboxes`.
  // Written only by services/workflows/accountMailboxes.js.
  accountMailboxes: {},
  activeMailbox: 'INBOX',
  // Set while the list shows a whole branch: { root, paths }. activeMailbox
  // stays the branch root — a real, SELECT-able path — so nothing that treats
  // it as a mailbox has to learn a second magic value the way 'UNIFIED' made
  // twenty call sites do.
  mailboxScope: null,
  // { done, total } while a branch is still fanning out, else null.
  subtreeProgress: null,

  // Connection status: 'connected' | 'disconnected' | 'error'
  connectionStatus: 'disconnected',
  connectionError: null,
  connectionErrorType: null,
  // The daemon's errorCode for a 'serverError' (what the failed sync ran
  // into: dns, refused, blocked_or_timeout, tls, auth, throttled, ...). Read
  // only alongside connectionErrorType 'serverError', and every writer of
  // that type writes this too, null when there is no code.
  connectionErrorCode: null,
  // Every account the last try could not reach ({ [id]: true }): the fields above are the open account's
  // alone, and All Inboxes has none open.
  failingAccounts: {},
  noteAccountResults: rows => set(state => {
    const failingAccounts = { ...state.failingAccounts };
    for (const row of rows || []) delete failingAccounts[row.accountId];
    for (const row of rows || []) if (!row.success) failingAccounts[row.accountId] = true;
    return { failingAccounts };
  }),

  // Unified inbox mode
  unifiedInbox: false,
  unifiedGroup: null,
  unifiedFolder: 'INBOX',

  // ── Actions implemented by workflows (bound in bindStoreActions) ──

  init: unboundAction('init'),
  _prefetchAllMailboxes: unboundAction('_prefetchAllMailboxes'),
  _prewarmAccountCaches: unboundAction('_prewarmAccountCaches'),
  addAccount: unboundAction('addAccount'),
  updateAccount: unboundAction('updateAccount'),
  changeServer: unboundAction('changeServer'),
  removeAccount: unboundAction('removeAccount'),
  setActiveAccount: unboundAction('setActiveAccount'),
  activateAccount: unboundAction('activateAccount'),
  loadSubtree: unboundAction('loadSubtree'),
  setUnifiedInbox: unboundAction('setUnifiedInbox'),
  switchUnifiedFolder: unboundAction('switchUnifiedFolder'),
  loadUnifiedInbox: unboundAction('loadUnifiedInbox'),
  saveEmailLocally: unboundAction('saveEmailLocally'),
  saveEmailsLocally: unboundAction('saveEmailsLocally'),

  // A folder opened from outside the sidebar (a banner, a contact, the unsubscribe list) must be in
  // view: a fold would hide it, so its account unfolds. The sidebar's own clicks do not come here.
  unfoldAccount: (accountId) => {
    const settings = useSettingsStore.getState();
    if (isFoldedAccount(settings.foldedAccounts, accountId, foldModeOf(settings))) settings.setAllFolded([accountId], false);
  },

  cancelArchive: () => {
    if (window.__TAURI__?.core?.invoke) send('cancel_archive').catch(() => {});
    set({ bulkSaveProgress: null });
  },

  saveSelectedLocally: unboundAction('saveSelectedLocally'),
  removeLocalEmail: unboundAction('removeLocalEmail'),
  removeLocalEmails: unboundAction('removeLocalEmails'),
  deleteEmailFromServer: unboundAction('deleteEmailFromServer'),
  markEmailReadStatus: unboundAction('markEmailReadStatus'),
  exportEmail: unboundAction('exportEmail'),

  // Manual-refresh UI spinner — briefly spins on every click so the button
  // feels instant even when the underlying sync is throttled or already running.
  manualRefreshSpinning: false,
  // Loads of the list still running, the server's part included (bindStoreActions `whileLoading`).
  mailLoads: 0,

  // Folder management, the manual-refresh throttle and the rest: bound in
  // bindStoreActions. The folder actions imply the active account, as every
  // other sidebar action does; failures reach the caller, which owns the toast.
  createFolder: unboundAction('createFolder'),
  renameFolder: unboundAction('renameFolder'),
  deleteFolder: unboundAction('deleteFolder'),
  deleteLocalFolder: unboundAction('deleteLocalFolder'),
  refreshCurrentView: unboundAction('refreshCurrentView'),
  refreshAllAccounts: unboundAction('refreshAllAccounts'),
  retryKeychainAccess: unboundAction('retryKeychainAccess'),
});
