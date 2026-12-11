// @vitest-environment jsdom
// Desktop's folder modes and Customize Sidebar on the phone: `sidebarFolders` (desktop's name)
// `tabs` puts a chip row above the list (FolderTabs.jsx: Inbox, the pinned folders, the system
// folders, and All folders opening the drawer); `pinned` draws Inbox and the pinned folders with
// the rest behind More folders; `sidebarHidden` (desktop's map) hides the drawer's shortcuts.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
vi.mock('../transport.js', () => ({ daemonCall: vi.fn(async () => ({})), listen: vi.fn(async () => () => {}) }));

const { default: FolderTabs } = await import('../FolderTabs.jsx');
const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { default: DrawerCustomize } = await import('../drawer/DrawerCustomize.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');
const { t } = await import('../i18n.js');

const folders = [
  { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', unseen: 3, depth: 0 },
  { path: 'Projects', name: 'Projects', depth: 0 },
  { path: 'Receipts', name: 'Receipts', depth: 0 },
  { path: 'Sent', name: 'Sent', specialUse: '\\Sent', depth: 0 },
  { path: 'Trash', name: 'Trash', specialUse: '\\Trash', depth: 0 },
];
const account = { id: 'a1', email: 'me@x.test' };

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('mv.mobile.pinnedFolders', JSON.stringify({ a1: ['Receipts'] }));
  useMobileStore.setState({ prefs: { ...PREF_DEFAULTS } });
});
afterEach(cleanup);

describe('FolderTabs', () => {
  it('chips Inbox, the pins and the system folders; All folders opens the drawer', () => {
    const onSelect = vi.fn();
    const onAll = vi.fn();
    render(<FolderTabs folders={folders} accountId="a1" activeFolder="INBOX" onSelect={onSelect} onAll={onAll} />);
    const nav = screen.getByRole('navigation', { name: t('workspace.sidebarFolders') });
    const names = [...nav.querySelectorAll('[data-mv-folder-tab]')].map((b) => b.getAttribute('data-mv-folder-tab'));
    expect(names).toEqual(['INBOX', 'Receipts', 'Sent', 'Trash']);
    fireEvent.click(nav.querySelector('[data-mv-folder-tab="Sent"]'));
    expect(onSelect).toHaveBeenCalledWith('Sent');
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.allFolders') }));
    expect(onAll).toHaveBeenCalled();
  });

  it('keeps the open folder as a chip even when it is none of those', () => {
    render(<FolderTabs folders={folders} accountId="a1" activeFolder="Projects" onSelect={vi.fn()} onAll={vi.fn()} />);
    expect(document.querySelector('[data-mv-folder-tab="Projects"]').getAttribute('aria-current')).toBe('true');
  });
});

describe('drawer folder modes', () => {
  it('pinned only draws Inbox and the pins, the rest behind More folders', () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, sidebarFolders: 'pinned' } });
    render(<FolderDrawer account={account} folders={folders} activeFolder="INBOX" onSelect={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByText('Projects')).toBe(null);
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.moreFolders', { count: 3 }) }));
    expect(screen.getByText('Projects')).toBeTruthy();
    expect(screen.getByRole('button', { name: t('sidebar.fewerFolders') })).toBeTruthy();
  });

  it('customize hides the views shortcut', () => {
    const onSave = vi.fn();
    render(<DrawerCustomize hidden={{}} available={['views']} onSave={onSave} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('switch', { name: t('views.section') }));
    expect(onSave).toHaveBeenCalledWith({ views: true });
  });

  it('a hidden views shortcut leaves the drawer', () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, sidebarHidden: { views: true } } });
    render(<FolderDrawer account={account} folders={folders} activeFolder="INBOX" onSelect={vi.fn()} onClose={vi.fn()} views={[{ id: 'v', name: 'V' }]} onView={vi.fn()} onSettings={vi.fn()} />);
    expect(document.querySelector('[data-mv-views]')).toBe(null);
    expect(screen.getByRole('button', { name: t('sidebar.customize.open') })).toBeTruthy();
  });
});
