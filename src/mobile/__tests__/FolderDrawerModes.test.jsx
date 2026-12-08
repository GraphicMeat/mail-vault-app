// @vitest-environment jsdom
// Folding and pinning in the phone's folder drawer. Fold and pin are kept on the device (drawer/
// folderState.js, localStorage like the open sections): the phone has no group store, no
// `sidebarFolders` preference and no `folders.activity`, so Pinned only, Smart, Tabs and Account
// tree are an engine gap (settingsManifest.js), asserted here so the gap stays written down.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, within, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';
import { ALL_INBOXES } from '../folders.js';

const engine = vi.hoisted(() => ({
  folders: {
    a1: [
      { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', unseen: 3, depth: 0 },
      { path: 'Sent', name: 'Sent', specialUse: '\\sent', unseen: 0, depth: 0 },
      { path: 'Projects', name: 'Projects', specialUse: null, unseen: 0, depth: 0 },
    ],
    a2: [
      { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', unseen: 1, depth: 0 },
      { path: 'Bin', name: 'Bin', specialUse: '\\trash', unseen: 0, depth: 0 },
      { path: 'Clients', name: 'Clients', specialUse: null, unseen: 0, depth: 0 },
    ],
  },
}));

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    if (method === 'mobile.folders.list') return { folders: (engine.folders[params.accountId] || []).map((f) => ({ ...f })) };
    return {};
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');
const { MOBILE_SETTINGS } = await import('../../components/settings/settingsManifest.js');

const a1 = { id: 'a1', email: 'ada@example.test', displayName: 'Ada' };
const a2 = { id: 'a2', email: 'bo@example.test', displayName: 'Bo' };

beforeEach(() => {
  try { window.localStorage.clear(); } catch { /* none */ }
  useMobileStore.setState({ prefs: { ...PREF_DEFAULTS }, unread: { a1: 3, a2: 1 } });
});
afterEach(cleanup);

const rowOf = (name) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
const hasRow = (name) => screen.queryByRole('button', { name: new RegExp(`^${name}`) }) !== null;
const draw = (props = {}) => render(
  <FolderDrawer account={a1} accounts={[a1]} folders={engine.folders.a1} activeFolder="INBOX" onSelect={() => {}} onClose={() => {}} onSwitchAccount={() => {}} {...props} />,
);
const pinProjects = () => {
  fireEvent.contextMenu(rowOf('Projects'));
  const sheet = screen.getByRole('dialog', { name: t('sidebar.folderIconColor') });
  fireEvent.click(within(sheet).getByRole('button', { name: t('sidebar.pinFolder') }));
};
const foldButton = () => screen.getByRole('button', { name: /^(Hide|Show) folders of/ });

describe('pinning a folder', () => {
  it('a held folder offers Pin, and the pinned row wears the pin', () => {
    draw();
    expect(rowOf('Projects').hasAttribute('data-mv-pinned')).toBe(false);
    pinProjects();
    expect(screen.queryByRole('dialog', { name: t('sidebar.folderIconColor') })).toBeNull();
    expect(rowOf('Projects').hasAttribute('data-mv-pinned')).toBe(true);
  });

  it('a pinned folder offers Unpin, and the pin is kept on the device', () => {
    const first = draw();
    pinProjects();
    first.unmount();
    draw();
    expect(rowOf('Projects').hasAttribute('data-mv-pinned')).toBe(true);
    fireEvent.contextMenu(rowOf('Projects'));
    const sheet = screen.getByRole('dialog', { name: t('sidebar.folderIconColor') });
    fireEvent.click(within(sheet).getByRole('button', { name: t('sidebar.unpinFolder') }));
    expect(rowOf('Projects').hasAttribute('data-mv-pinned')).toBe(false);
  });

  it('the colour palette is still in the same sheet', () => {
    draw();
    fireEvent.contextMenu(rowOf('Projects'));
    const sheet = screen.getByRole('dialog', { name: t('sidebar.folderIconColor') });
    expect(within(sheet).getByRole('button', { name: t('sidebar.folderIconColorDefault') })).toBeTruthy();
  });
});

describe('folding the account in front', () => {
  it('fold hides folders and keeps pinned and the open one', () => {
    draw();
    pinProjects();
    expect(foldButton().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(foldButton());
    expect(foldButton().getAttribute('aria-expanded')).toBe('false');
    expect(hasRow('Projects')).toBe(true);
    expect(hasRow(t('sidebar.inbox'))).toBe(true);
    expect(hasRow('Sent')).toBe(false);
    fireEvent.click(foldButton());
    expect(hasRow('Sent')).toBe(true);
  });

  it('a folded account stays folded on the next launch', () => {
    const first = draw();
    fireEvent.click(foldButton());
    first.unmount();
    draw();
    expect(hasRow('Sent')).toBe(false);
    expect(foldButton().getAttribute('aria-expanded')).toBe('false');
  });

  it('each account folds on its own', () => {
    const first = draw();
    fireEvent.click(foldButton());
    first.unmount();
    draw({ account: a2, folders: engine.folders.a2 });
    expect(hasRow('Clients')).toBe(true);
  });
});

describe('All Inboxes sections', () => {
  const unified = () => draw({ activeFolder: ALL_INBOXES, accounts: [a1, a2] });

  it('a closed section still draws its pinned folders', async () => {
    window.localStorage.setItem('mv.mobile.pinnedFolders', JSON.stringify({ a2: ['Clients'] }));
    unified();
    await waitFor(() => expect(hasRow('Clients')).toBe(true));
    expect(hasRow('Bin')).toBe(false);
    expect(hasRow(t('sidebar.inbox'))).toBe(false);
  });

  it('a section with no pin reads no folders until it opens', () => {
    unified();
    expect(hasRow('Clients')).toBe(false);
  });
});

describe('the modes the phone does not have', () => {
  it('Pinned only, Smart, Tabs and Account tree are a written engine gap', () => {
    expect(MOBILE_SETTINGS['workspace.sidebarFolders']).toMatch(/^engine: .*Pinned only.*Smart.*Tabs/);
  });
});
