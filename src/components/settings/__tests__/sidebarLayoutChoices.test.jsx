// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { WorkspaceSettings } from '../WorkspaceSettings';
import { useSettingsStore } from '../../../stores/settingsStore';

// Keep this structural test independent of asynchronously loaded catalogs.

vi.mock('../../../i18n/index.js', async importOriginal => ({ ...(await importOriginal()), useT: () => key => key }));

beforeEach(() => {
  useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarDensity: 'comfortable', sidebarStyle: 'list', viewStyle: 'list', layoutMode: 'three-column', emailListStyle: 'compact' });
});
afterEach(cleanup);

const accountsGroup = () => screen.getByRole('group', { name: 'workspace.sidebarAccounts' });
const foldersGroup = () => screen.getByRole('group', { name: 'workspace.sidebarFolders' });
const sampleOf = button => button.querySelector('[data-sidebar-preview-accounts]');

it('shows accounts and folders as two rows, each choice with its own sample', () => {
  render(<WorkspaceSettings windowIsNarrow={false} />);
  expect(screen.queryByRole('group', { name: 'workspace.sidebarLayout' })).toBeNull();
  const accounts = within(accountsGroup()).getAllByRole('button');
  const folders = within(foldersGroup()).getAllByRole('button');
  expect(accounts.map(button => button.getAttribute('aria-label'))).toEqual(['workspace.sidebarAccountsList', 'workspace.sidebarAccountsSwitcher']);
  expect(folders.map(button => button.getAttribute('aria-label'))).toEqual(['workspace.sidebarFoldersShared', 'workspace.sidebarFoldersTree', 'workspace.sidebarFoldersSeparate', 'workspace.sidebarFoldersNested', 'workspace.sidebarFoldersPinned', 'workspace.sidebarFoldersSmart', 'workspace.sidebarFoldersTabs']);
  for (const button of [...accounts, ...folders]) expect(sampleOf(button).querySelectorAll('.sidebar-layout-sample-row').length).toBeGreaterThan(3);
  expect(accounts[0].getAttribute('aria-pressed')).toBe('true');
  expect(folders[0].getAttribute('aria-pressed')).toBe('true');
});

it('draws each sample as the sidebar that choice would give with the other row as set', () => {
  useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
  render(<WorkspaceSettings windowIsNarrow={false} />);
  const pair = button => [sampleOf(button).dataset.sidebarPreviewAccounts, sampleOf(button).dataset.sidebarPreviewFolders];
  expect(within(accountsGroup()).getAllByRole('button').map(pair)).toEqual([['list', 'separate'], ['switcher', 'separate']]);
  expect(within(foldersGroup()).getAllByRole('button').slice(0, 3).map(pair)).toEqual([['switcher', 'shared'], ['list', 'tree'], ['switcher', 'separate']]);
});

it('changes one part and leaves the other, folder style and reading preferences alone', () => {
  render(<WorkspaceSettings windowIsNarrow={false} />);
  for (const [name, value] of [['workspace.sidebarFoldersSeparate', 'separate'], ['workspace.sidebarFoldersNested', 'nested'], ['workspace.sidebarFoldersPinned', 'pinned'], ['workspace.sidebarFoldersSmart', 'smart'], ['workspace.sidebarFoldersTabs', 'tabs'], ['workspace.sidebarFoldersTree', 'tree'], ['workspace.sidebarFoldersShared', 'shared']]) {
    fireEvent.click(within(foldersGroup()).getByRole('button', { name }));
    expect(useSettingsStore.getState()).toMatchObject({ sidebarFolders: value, sidebarAccounts: 'list', sidebarStyle: 'list', layoutMode: 'three-column' });
    expect(within(foldersGroup()).getByRole('button', { name }).getAttribute('aria-pressed')).toBe('true');
  }
  fireEvent.click(within(accountsGroup()).getByRole('button', { name: 'workspace.sidebarAccountsSwitcher' }));
  expect(useSettingsStore.getState()).toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'shared' });
  fireEvent.click(screen.getByRole('button', { name: 'workspace.navigationBubbles' }));
  expect(useSettingsStore.getState()).toMatchObject({ sidebarStyle: 'tagcloud', sidebarAccounts: 'switcher', sidebarFolders: 'shared' });
});

it('turns off the account tree with the switcher, as nested, and says why; the other new modes stay on', () => {
  useSettingsStore.setState({ sidebarFolders: 'tree' });
  render(<WorkspaceSettings windowIsNarrow={false} />);
  fireEvent.click(within(accountsGroup()).getByRole('button', { name: 'workspace.sidebarAccountsSwitcher' }));
  const pressed = () => within(foldersGroup()).getAllByRole('button').filter(button => button.getAttribute('aria-pressed') === 'true').map(button => button.getAttribute('aria-label'));
  expect(pressed()).toEqual(['workspace.sidebarFoldersSeparate']);
  const tree = within(foldersGroup()).getByRole('button', { name: 'workspace.sidebarFoldersTree' });
  expect(tree.disabled).toBe(true);
  expect(document.getElementById(tree.getAttribute('aria-describedby'))?.textContent).toBe('workspace.sidebarFoldersNeedsList');
  for (const name of ['Pinned', 'Smart', 'Tabs']) expect(within(foldersGroup()).getByRole('button', { name: `workspace.sidebarFolders${name}` }).disabled).toBe(false);
  fireEvent.click(within(foldersGroup()).getByRole('button', { name: 'workspace.sidebarFoldersTabs' }));
  expect(useSettingsStore.getState()).toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'tabs' });
});

it('gives the account tree back when the account list returns', () => {
  useSettingsStore.setState({ sidebarFolders: 'tree' });
  render(<WorkspaceSettings windowIsNarrow={false} />);
  fireEvent.click(within(accountsGroup()).getByRole('button', { name: 'workspace.sidebarAccountsSwitcher' }));
  fireEvent.click(within(accountsGroup()).getByRole('button', { name: 'workspace.sidebarAccountsList' }));
  expect(within(foldersGroup()).getByRole('button', { name: 'workspace.sidebarFoldersTree' }).getAttribute('aria-pressed')).toBe('true');
});

it('turns off folders under the account while the switcher is chosen, and says why', () => {
  useSettingsStore.setState({ sidebarFolders: 'nested' });
  render(<WorkspaceSettings windowIsNarrow={false} />);
  fireEvent.click(within(accountsGroup()).getByRole('button', { name: 'workspace.sidebarAccountsSwitcher' }));
  const nested = within(foldersGroup()).getByRole('button', { name: 'workspace.sidebarFoldersNested' });
  expect(nested.disabled).toBe(true);
  expect(document.getElementById(nested.getAttribute('aria-describedby'))?.textContent).toBe('workspace.sidebarFoldersNeedsList');
  fireEvent.click(within(accountsGroup()).getByRole('button', { name: 'workspace.sidebarAccountsList' }));
  expect(within(foldersGroup()).getByRole('button', { name: 'workspace.sidebarFoldersNested' }).disabled).toBe(false);
});

it('keeps sidebar choices usable in Chat and explains every option', () => {
  useSettingsStore.setState({ viewStyle: 'chat' });
  render(<WorkspaceSettings windowIsNarrow />);
  for (const [group, prefix, labels] of [[accountsGroup(), 'workspace.sidebarAccounts', ['List', 'Switcher']],
    [foldersGroup(), 'workspace.sidebarFolders', ['Shared', 'Separate', 'Nested', 'Pinned', 'Smart', 'Tabs', 'Tree']]]) {
    for (const label of labels) {
      const button = within(group).getByRole('button', { name: `${prefix}${label}` });
      expect(button.disabled).toBe(false);
      expect(document.getElementById(button.getAttribute('aria-describedby'))?.textContent).toBe(`${prefix}${label}Hint`);
    }
  }
});

it('lets users change density independently of their layout and folder style', () => {
  useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'separate', sidebarStyle: 'tagcloud', viewStyle: 'chat' });
  render(<WorkspaceSettings windowIsNarrow />);
  const group = screen.getByRole('group', { name: 'workspace.sidebarDensity' });
  const compact = within(group).getByRole('button', { name: 'workspace.sidebarDensityCompact' });
  fireEvent.click(compact);
  expect(useSettingsStore.getState().sidebarDensity).toBe('compact');
  expect(compact.getAttribute('aria-pressed')).toBe('true');
  expect(useSettingsStore.getState().sidebarFolders).toBe('separate');
  expect(useSettingsStore.getState().sidebarStyle).toBe('tagcloud');
  fireEvent.click(within(group).getByRole('button', { name: 'workspace.sidebarDensityComfortable' }));
  expect(useSettingsStore.getState().sidebarDensity).toBe('comfortable');
});
