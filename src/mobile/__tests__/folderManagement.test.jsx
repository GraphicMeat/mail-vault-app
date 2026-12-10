// @vitest-environment jsdom
// Desktop's folder menu and dialogs (FolderContextMenu, FolderNameDialog, MoveFolderDialog,
// sidebar/FolderOps) on the phone: holding a folder in the drawer offers New subfolder, Rename,
// Move folder and Delete; each runs through the engine (`mobile.folders.*`, folder_ops.rs) and the
// account's folders are read again.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import FolderColorSheet from '../drawer/FolderColorSheet.jsx';
import FolderOpSheet from '../drawer/FolderOpSheet.jsx';
import { daemonCall } from '../transport.js';
import { t } from '../i18n.js';

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(),
  listen: vi.fn(() => () => {}),
}));

const FOLDERS = [
  { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', delimiter: '/', depth: 0 },
  { path: 'Work', name: 'Work', specialUse: null, delimiter: '/', depth: 0 },
  { path: 'Work/2026', name: '2026', specialUse: null, delimiter: '/', depth: 1 },
  { path: 'Home', name: 'Home', specialUse: null, delimiter: '/', depth: 0 },
  { path: 'Trash', name: 'Trash', specialUse: '\\Trash', delimiter: '/', depth: 0 },
  { path: 'Trash/Old', name: 'Old', specialUse: null, delimiter: '/', depth: 1 },
];
const byPath = (p) => FOLDERS.find((f) => f.path === p);
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const calls = (m) => daemonCall.mock.calls.filter(([x]) => x === m).map(([, p]) => p);

beforeEach(() => {
  daemonCall.mockImplementation(async (method, params) => {
    if (method === 'mobile.folders.list') return { folders: FOLDERS };
    if (method.startsWith('mobile.folders.')) return { path: params.name ? `x/${params.name}` : null };
    return {};
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Folder management on the phone', () => {
  it('holding a folder offers desktop\'s folder actions; Inbox and special folders only a subfolder', () => {
    const onOp = vi.fn();
    const r = render(<FolderColorSheet folder={byPath('Work')} accountId="a1" onFolderOp={onOp} onClose={vi.fn()} />);
    for (const key of ['sidebar.newSubfolder', 'sidebar.renameFolder', 'sidebar.moveFolder', 'sidebar.deleteFolder']) {
      expect(screen.getByRole('button', { name: t(key) })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.renameFolder') }));
    expect(onOp).toHaveBeenCalledWith('rename');
    r.unmount();
    render(<FolderColorSheet folder={byPath('INBOX')} accountId="a1" onFolderOp={onOp} onClose={vi.fn()} />);
    expect(screen.getByRole('button', { name: t('sidebar.newSubfolder') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('sidebar.renameFolder') })).toBeNull();
    expect(screen.queryByRole('button', { name: t('sidebar.deleteFolder') })).toBeNull();
  });

  it('a folder in Trash offers Delete permanently', () => {
    render(<FolderColorSheet folder={byPath('Trash/Old')} inTrash accountId="a1" onFolderOp={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole('button', { name: t('sidebar.deleteFolderForever') })).toBeTruthy();
  });

  it('New subfolder and Rename take a name and run through the engine', async () => {
    const onDone = vi.fn();
    const r = render(<FolderOpSheet op="create" accountId="a1" folder={byPath('Work')} onDone={onDone} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(t('sidebar.folderName')), { target: { value: 'Q1' } });
    fireEvent.click(screen.getByRole('button', { name: t('common.create') }));
    await flush();
    expect(calls('mobile.folders.create')).toEqual([{ accountId: 'a1', parent: 'Work', name: 'Q1' }]);
    expect(onDone).toHaveBeenCalled();
    r.unmount();
    render(<FolderOpSheet op="rename" accountId="a1" folder={byPath('Work')} onDone={onDone} onClose={vi.fn()} />);
    const input = screen.getByLabelText(t('sidebar.folderName'));
    expect(input.value).toBe('Work');
    fireEvent.change(input, { target: { value: 'Job' } });
    fireEvent.click(screen.getByRole('button', { name: t('common.rename') }));
    await flush();
    expect(calls('mobile.folders.rename')).toEqual([{ accountId: 'a1', path: 'Work', name: 'Job' }]);
  });

  it('Move folder lists where it can go, never into itself', async () => {
    render(<FolderOpSheet op="move" accountId="a1" folder={byPath('Work')} onDone={vi.fn()} onClose={vi.fn()} />);
    await flush();
    const options = [...document.querySelectorAll('[data-mv-move-target]')].map((b) => b.getAttribute('data-mv-move-target'));
    expect(options).toEqual(['', 'INBOX', 'Home', 'Trash', 'Trash/Old']);
    fireEvent.click(document.querySelector('[data-mv-move-target="Home"]'));
    fireEvent.click(screen.getByRole('button', { name: t('folderMove.confirm') }));
    await flush();
    expect(calls('mobile.folders.move')).toEqual([{ accountId: 'a1', path: 'Work', parent: 'Home' }]);
  });

  it('Delete moves to Trash at once; Delete permanently asks first', async () => {
    const onDone = vi.fn();
    const r = render(<FolderOpSheet op="delete" accountId="a1" folder={byPath('Home')} onDone={onDone} onClose={vi.fn()} />);
    await flush();
    expect(calls('mobile.folders.delete')).toEqual([{ accountId: 'a1', path: 'Home' }]);
    expect(onDone).toHaveBeenCalled();
    r.unmount();
    render(<FolderOpSheet op="deleteForever" accountId="a1" folder={byPath('Trash/Old')} onDone={onDone} onClose={vi.fn()} />);
    expect(screen.getByText(t('sidebar.deleteFolderConfirm', { name: 'Old' }))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('common.delete') }));
    await flush();
    expect(calls('mobile.folders.delete')[1]).toEqual({ accountId: 'a1', path: 'Trash/Old', permanent: true });
  });

  it('a refusal stays on the sheet', async () => {
    daemonCall.mockRejectedValueOnce(Object.assign(new Error('NETWORK'), { code: 'INTERNAL' }));
    const onDone = vi.fn();
    render(<FolderOpSheet op="create" accountId="a1" folder={null} onDone={onDone} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(t('sidebar.folderName')), { target: { value: 'Q1' } });
    fireEvent.click(screen.getByRole('button', { name: t('common.create') }));
    await flush();
    expect(onDone).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeTruthy();
  });
});
