// @vitest-environment jsdom
// A bulk run the manager refuses must not look like one that started.
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { bulkOperationManager } from '../../../services/BulkOperationManager';
import { useMailStore } from '../../../stores/mailStore';
import '../../../services/workflows/bindStoreActions';
import { t } from '../../../i18n';
import { formatArchiveBackupDeleteOutcome } from '../../../components/email/MailboxSummary';
import { useBulkActions } from '../useBulkActions';

const KEY = 'a1:INBOX:7';
beforeEach(() => {
  vi.restoreAllMocks();
  useMailStore.setState({
    accounts: [{ id: 'a1', email: 'me@example.test' }], activeAccountId: 'a1', activeMailbox: 'INBOX',
    emails: [{ uid: 7, messageId: 'm7@mock', flags: [] }], selectedEmailIds: new Set([KEY]), error: null,
  });
});
const confirm = async (action) => {
  const { result } = renderHook(() => useBulkActions({ formatArchiveBackupDeleteOutcome }));
  await act(() => result.current.handleBulkConfirm({ action, uids: [KEY] }));
};

it('an archive asked for while another run is on says so and keeps the selection', async () => {
  vi.spyOn(bulkOperationManager, 'isRunning', 'get').mockReturnValue(true);
  const start = vi.spyOn(bulkOperationManager, 'start');
  await confirm('archive_and_delete');
  expect(start).not.toHaveBeenCalled();
  expect(useMailStore.getState().error).toBe(t('errors.operationRunning'));
  expect([...useMailStore.getState().selectedEmailIds]).toEqual([KEY]);
});

it('a run that could not start says why', async () => {
  vi.spyOn(bulkOperationManager, 'start').mockRejectedValue(new Error('errors.daemonUnavailable'));
  await confirm('archive');
  expect(useMailStore.getState().error).toBe(t('errors.daemonUnavailable'));
});

it.each(['archive_and_delete', 'archive_backup_delete'])('%s says how many the server kept because their copy failed its check', async action => {
  // The worker counts no error for it, so the corner panel says nothing.
  const op = { type: action, status: 'complete', errors: 0, result: { removed: 0, keptNotArchived: 1 } };
  useMailStore.setState({ loadEmails: async () => {} });
  vi.spyOn(bulkOperationManager, 'start').mockResolvedValue(op);
  vi.spyOn(bulkOperationManager, 'operation', 'get').mockReturnValue(op);
  await confirm(action);
  expect(useMailStore.getState()).toMatchObject({ errorType: 'warning' });
  expect(useMailStore.getState().error).toContain('kept on the server because it could not be verified in your vault');
});
