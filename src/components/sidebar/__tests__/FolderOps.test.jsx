// @vitest-environment jsdom
// Delete folder: the phone's Outlook and JMAP folders do not say that they lie in Trash, the server
// does (`inTrash`): then the permanent delete is asked first, as it is where the app can tell.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FolderOps } from '../FolderOps';
import { useAccountStore } from '../../../stores/accountStore';
import { useMailStore } from '../../../stores/mailStore';
import { useFolderOpsStore } from '../../../stores/folderOpsStore';
import { t } from '../../../i18n';

const node = { path: 'fld-9', name: 'Clients' };
const deleteItem = () => screen.getByRole('menuitem', { name: t('sidebar.deleteFolder') });

function open(answer) {
  const deleteFolder = vi.fn(async () => answer);
  useMailStore.setState({ deleteFolder, error: null, activeAccountId: 'a', mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { ...node }] });
  useAccountStore.setState?.({ activeAccountId: 'a' });
  render(<FolderOps />);
  React.act(() => useFolderOpsStore.setState({ menu: { x: 0, y: 0, node } }));
  return deleteFolder;
}
afterEach(() => { cleanup(); useFolderOpsStore.setState({ menu: null, confirmDelete: null }); });

it('asks before a folder the server says is in Trash is deleted for good', async () => {
  const deleteFolder = open({ path: 'fld-9', inTrash: true });
  fireEvent.click(deleteItem());
  const yes = await screen.findByTestId('confirm-delete-folder');
  expect(useMailStore.getState().error).toBeNull();
  fireEvent.click(yes);
  expect(deleteFolder.mock.calls).toEqual([['fld-9'], ['fld-9', { permanent: true }]]);
});

it('moves any other into Trash and says so', async () => {
  open({ path: 'fld-9' });
  fireEvent.click(deleteItem());
  await waitFor(() => expect(useMailStore.getState().error).toBe(t('sidebar.folderMovedToTrash', { name: 'Clients' })));
  expect(screen.queryByTestId('confirm-delete-folder')).toBeNull();
});
