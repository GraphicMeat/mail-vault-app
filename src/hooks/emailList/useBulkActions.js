import { tErr, useT } from '../../i18n/index.js';
import { useEffect, useState } from 'react';
import { bulkOperationManager } from '../../services/BulkOperationManager';
import { useMailStore } from '../../stores/mailStore';
import { captureBulkScope } from '../../services/bulkSelection.js';
import { archivedSelectionKeys, loadedRows } from '../../utils/quickActionFacts';
import { useSearchStore } from '../../stores/searchStore';
import { searchedRows } from '../../stores/searchRows';
import { bulkDeleteFromServer, purgeEverywhereReporting } from '../../services/workflows/messageMutations';
import { formatPurgeEverywhereOutcome } from '../../utils/purgeOutcome';

export function useBulkActions({ formatArchiveBackupDeleteOutcome }) {
  const t = useT();
  const [bulkOpProgress, setBulkOpProgress] = useState(null);
  // A bulk run (archive or delete, or one recovered after a relaunch) reports
  // in the corner panel; one row's delete answers with its toast alone.
  useEffect(() => bulkOperationManager.subscribe((op, lifecycle) => { if (lifecycle?.panel) setBulkOpProgress(op); }), []);

  const handleBulkConfirm = async ({ action, uids }) => {
    const selectionState = useMailStore.getState();
    const scope = captureBulkScope(uids, selectionState);
    const { activeAccountId, accounts, activeMailbox } = selectionState;
    let account = accounts.find(a => a.id === activeAccountId);
    if (!account) return;

    // One archive run at a time. The selection is kept for when this one is done.
    // (A delete waits its turn or is queued: bulkDeleteFromServer, purgeEverywhere.)
    if (action.startsWith('archive') && bulkOperationManager.isRunning) {
      useMailStore.setState({ error: t('errors.operationRunning') });
      return;
    }

    // The run consumes the selection; the session is done either way.
    useMailStore.getState().endBulkSession();

    // Handle unarchive separately — not a bulk operation manager action
    if (action === 'unarchive') {
      const state = useMailStore.getState();
      const { removeLocalEmails, archivedEmailIds } = state;
      // Only archived messages have anything to remove, read by the selection
      // bar's rule: a key's own row, or the open folder's uids for a bare
      // key. One call for the run: one vault delete and one re-read per
      // (account, mailbox).
      const rows = loadedRows(state, searchedRows(useSearchStore.getState()));
      const targets = archivedSelectionKeys(uids, rows, archivedEmailIds, state);
      try { if (targets.length) await removeLocalEmails(targets); } catch (e) {
        console.error('Failed to unarchive the selection:', e);
        useMailStore.setState({ error: t('list.unarchiveFailed', { err: tErr(e) }) });
      }
      useMailStore.getState().updateSortedEmails();
      return;
    }

    // Delete everywhere takes its rows off the list at the click and works in
    // the background, reporting in the corner panel; what it could not do is
    // said, as a toast.
    if (action === 'delete_everywhere') {
      purgeEverywhereReporting(uids, { scope }).catch(err => {
        console.error('[EmailList] Delete everywhere failed:', err);
        useMailStore.setState({ error: t('list.deleteFailed', { err: err?.message || err }) });
      });
      return;
    }

    try {
      // The selection's keys can name any account and folder; a bare uid
      // names the open folder's message only where the view is one folder.
      // A delete leaves the list at the click and reports in the corner
      // panel like any bulk run.
      if (action === 'delete') await bulkDeleteFromServer(scope);
      else {
        await bulkOperationManager.start({ type: action, scope, onProgress: op => setBulkOpProgress({ ...op }), panel: true });
        if (bulkOperationManager.operation?.status === 'complete') {
          await useMailStore.getState().loadEmails();
        }
      }

      // The archives that delete count what they kept on the server; delete
      // everywhere counts other things. Each shape has its own formatter, which
      // answers null when there is nothing to say.
      const opResult = bulkOperationManager.operation?.result;
      const skipped = bulkOperationManager.operation?.skipped || 0;
      const skippedLocal = bulkOperationManager.operation?.skippedLocal || 0;
      // What the manager refused (no one folder to run it in, or a folder no
      // server holds) is said, not dropped.
      const outcomeMessage = [
        action === 'archive_and_delete' || action === 'archive_backup_delete' ? formatArchiveBackupDeleteOutcome(opResult) : formatPurgeEverywhereOutcome(opResult),
        skipped > 0 ? t('bulk.result.skippedNoFolder', { count: skipped }) : null,
        skippedLocal > 0 ? t('bulk.result.skippedLocalFolder', { count: skippedLocal }) : null,
      ].filter(Boolean).join(' ') || null;
      if (outcomeMessage) {
        // Reuses the store's `error` field, the one feedback channel already
        // wired to a Toast at the app root (App.jsx renders it off `error`/
        // `errorType`/`errorTypeFor`/`clearError`). `failed`/`queuedBackup`/
        // `needsResync` are caveats on a run that otherwise succeeded, not a
        // hard failure — `errorType: 'warning'` gets the warning-styled, 8s
        // Toast per docs/modal-standards.md instead of the default
        // error-red one. `errorTypeFor` must be set to this exact message:
        // App.jsx only trusts `errorType` when the two still match, which is
        // what stops this warning from tinting an unrelated later error.
        useMailStore.setState({ error: outcomeMessage, errorType: 'warning', errorTypeFor: outcomeMessage });
      }
    } catch (err) {
      console.error('[EmailList] Bulk operation failed:', err);
      useMailStore.setState({ error: tErr(err) });
    }
  };

  const handleBulkCancel = async () => {
    try { await bulkOperationManager.cancel(); }
    catch (error) { useMailStore.setState({ error: error.message || String(error) }); }
  };

  return { bulkOpProgress, setBulkOpProgress, handleBulkConfirm, handleBulkCancel };
}
