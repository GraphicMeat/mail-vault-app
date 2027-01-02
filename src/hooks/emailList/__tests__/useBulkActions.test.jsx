// @vitest-environment jsdom
// A bulk run the manager refuses must not look like one that started.
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { bulkOperationManager } from '../../../services/BulkOperationManager';
import { useMailStore } from '../../../stores/mailStore';
import '../../../services/workflows/bindStoreActions';
import { t } from '../../../i18n';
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
  const { result } = renderHook(() => useBulkActions({ formatArchiveBackupDeleteOutcome: () => null }));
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
