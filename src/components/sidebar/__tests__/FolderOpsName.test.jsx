// @vitest-environment jsdom
//
// The name dialog of New folder and Rename: a refused name stays in it, with the reason.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';

const { FolderOps } = await import('../FolderOps');
const { useMailStore } = await import('../../../stores/mailStore');
const { useFolderOpsStore } = await import('../../../stores/folderOpsStore');

const field = () => screen.queryByTestId('folder-name-input');
const type = (value) => fireEvent.change(field(), { target: { value } });

beforeEach(() => useMailStore.setState({ error: null, mailboxes: [{ name: 'Old', path: 'Old', delimiter: '/' }] }));
afterEach(() => { cleanup(); act(() => useFolderOpsStore.getState().closeNameDialog()); });

it('a refused name stays in the dialog with the reason, and a good one closes it', async () => {
  const createFolder = vi.fn().mockRejectedValueOnce(new Error('Folder names cannot contain "/".')).mockResolvedValue('Bills');
  useMailStore.setState({ createFolder });
  render(<FolderOps />);
  act(() => useFolderOpsStore.getState().openNewFolder());
  type('Bills/2026');
  fireEvent.click(screen.getByText('Create'));
  expect((await screen.findByRole('alert')).textContent).toBe('Folder names cannot contain "/".');
  expect(field().value).toBe('Bills/2026');
  expect(useMailStore.getState().error).toBeNull();
  type('Bills');
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByText('Create'));
  await waitFor(() => expect(field()).toBeNull());
  expect(createFolder).toHaveBeenLastCalledWith(null, 'Bills');
});

it('says a refusal in the app\'s own message once the dialog is gone', async () => {
  let refuse;
  useMailStore.setState({ createFolder: () => new Promise((_, reject) => { refuse = reject; }) });
  render(<FolderOps />);
  act(() => useFolderOpsStore.getState().openNewFolder());
  type('Bills');
  fireEvent.click(screen.getByText('Create'));
  expect(screen.getByText('Create').closest('button').disabled).toBe(true);
  fireEvent.click(screen.getByText('Cancel'));
  await act(async () => refuse(new Error('A folder with this name already exists.')));
  expect(useMailStore.getState().error).toBe('A folder with this name already exists.');
});

// The server renamed it, its saved mail did not follow: asking for the name again would rename nothing.
it('closes for a rename the server did, whatever failed after it', async () => {
  useMailStore.setState({ renameFolder: async () => {
    useMailStore.setState({ mailboxes: [{ name: 'New', path: 'New', delimiter: '/' }] });
    throw new Error('vault');
  } });
  render(<FolderOps />);
  act(() => useFolderOpsStore.getState().openRenameFolder({ name: 'Old', path: 'Old' }));
  type('New');
  fireEvent.click(screen.getByText('Rename'));
  await waitFor(() => expect(field()).toBeNull());
  expect(useMailStore.getState().error).toBe('vault');
});
