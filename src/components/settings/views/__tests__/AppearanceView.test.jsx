// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { AppearanceSettings } from '../../AppearanceSettings';
import { GeneralSettings } from '../../GeneralSettings';
import { APPEARANCE_SECTIONS, validAppearanceSection } from '../AppearanceView';
import { LIST_ROWS, SIDEBAR_ROWS, WINDOW_ROWS, WORKSPACE_ROWS, WorkspaceView } from '../WorkspaceView';
import { SIDEBAR_FOLDERS } from '../../../../utils/sidebarLayouts';
import { useSettingsStore } from '../../../../stores/settingsStore';

vi.mock('../../QuickActionsSettings', () => ({ QuickActionsSettings: () => <div data-testid="quick-actions-settings" /> }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'shared', viewStyle: 'list' });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const tabNames = () => screen.getAllByRole('tab').map(tab => tab.textContent);
const selectedTab = () => screen.getAllByRole('tab').filter(tab => tab.getAttribute('aria-selected') === 'true').map(tab => tab.textContent);
const rowLabels = () => [...document.querySelectorAll('.setting-row-copy > :first-child')].map(label => label.textContent);

describe('Appearance sections', () => {
  it('tabs are window sidebar message list', () => {
    render(<AppearanceSettings />);
    expect(tabNames()).toEqual(['Colors', 'Text', 'Window', 'Sidebar', 'Message list', 'Reading', 'Date & time', 'Quick actions']);
    expect(APPEARANCE_SECTIONS.map(section => section.id)).toEqual(['colors', 'text', 'window', 'sidebar', 'message-list', 'reading', 'date-time', 'quick-actions']);
  });

  it('layout deep link opens sidebar', () => {
    expect(validAppearanceSection('layout')).toBe('sidebar');
    render(<AppearanceSettings initialSection="layout" />);
    expect(selectedTab()).toEqual(['Sidebar']);
    expect(screen.getByRole('group', { name: 'Sidebar folders' })).toBeTruthy();
  });

  it('language not in appearance', () => {
    render(<AppearanceSettings initialSection="language" />);
    expect(tabNames()).not.toContain('Language');
    expect(selectedTab()).toEqual(['Colors']);
    expect(validAppearanceSection('language')).toBe('colors');
  });

  it('window tab holds the mail experience, reading pane, navigation and nothing of the sidebar or list', () => {
    render(<AppearanceSettings initialSection="window" />);
    expect(rowLabels()).toEqual(['Mail view', 'Reading pane', 'Folder navigation']);
    expect(WINDOW_ROWS).toEqual(['viewStyle', 'layoutMode', 'sidebarStyle', 'showMenuBar']);
  });

  it('sidebar tab splits Structure from Look', () => {
    render(<AppearanceSettings initialSection="sidebar" />);
    const heads = screen.getAllByRole('heading', { level: 5 }).map(head => head.textContent);
    expect(heads).toEqual(['Structure', 'Look']);
    const labels = rowLabels();
    expect(labels.slice(0, 6)).toEqual(['Sidebar accounts', 'Sidebar folders', 'Sidebar items', 'Folders under a view', 'Sidebar density', 'View counts']);
    expect(labels).toContain('Folder icons');
    expect(labels).not.toContain('Message list density');
    expect(labels).not.toContain('Mail view');
    // Structure comes before Look in the document.
    const [structure, look] = screen.getAllByRole('heading', { level: 5 });
    expect(structure.compareDocumentPosition(look) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(SIDEBAR_ROWS).toEqual(['sidebarAccounts', 'sidebarFolders', 'sidebarItems', 'viewFolderMode', 'sidebarDensity', 'viewCountMode', 'folderIconStyle', 'sidebarGroupStyle', 'sidebarBackupStatusLocation']);
  });

  it('message list tab holds density, preview lines, message rows and account marks', () => {
    render(<AppearanceSettings initialSection="message-list" />);
    expect(rowLabels()).toEqual(['Message list density', 'Preview lines', 'Message rows', 'Account marks']);
    expect(LIST_ROWS).toEqual(['listDensity', 'listPreviewLines', 'emailListStyle', 'accountRowMarks']);
    expect([...WORKSPACE_ROWS].sort()).toEqual([...new Set([...WINDOW_ROWS, ...SIDEBAR_ROWS, ...LIST_ROWS])].sort());
  });
});

// Three switches: the row tinted in its account's colour, a thin bar in that colour down its left
// edge, and the sidebar account lit while a row is pointed at. Any mix, or none.
describe('Account marks', () => {
  const sample = () => screen.getByRole('figure', { name: 'Example: Account marks', exact: true });
  const toggle = name => screen.getByRole('switch', { name });

  it('switches each mark on its own and saves it', () => {
    useSettingsStore.setState({ accountRowMarks: { tint: true, bar: false, sidebar: false } });
    render(<AppearanceSettings initialSection="message-list" />);
    expect(toggle('Tint rows in the account color').getAttribute('aria-checked')).toBe('true');
    expect(toggle('Color bar on the left edge').getAttribute('aria-checked')).toBe('false');
    expect(toggle('Highlight the account in the sidebar').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle('Color bar on the left edge'));
    expect(useSettingsStore.getState().accountRowMarks).toEqual({ tint: true, bar: true, sidebar: false });
    fireEvent.click(toggle('Tint rows in the account color'));
    expect(useSettingsStore.getState().accountRowMarks).toEqual({ tint: false, bar: true, sidebar: false });
  });

  it.each([
    [{ tint: false, bar: false, sidebar: false }],
    [{ tint: true, bar: false, sidebar: false }],
    [{ tint: false, bar: true, sidebar: false }],
    [{ tint: false, bar: false, sidebar: true }],
    [{ tint: true, bar: true, sidebar: true }],
  ])('the sample draws %o', (marks) => {
    useSettingsStore.setState({ accountRowMarks: marks });
    render(<AppearanceSettings initialSection="message-list" />);
    expect(sample().querySelectorAll('[data-sample-account-tint]').length > 0).toBe(marks.tint);
    expect(sample().querySelectorAll('[data-sample-account-bar]').length > 0).toBe(marks.bar);
    expect(!!sample().querySelector('.sidebar-account-pointed')).toBe(marks.sidebar);
  });
});

describe('General holds Language', () => {
  it('GeneralSettings shows language', () => {
    render(<GeneralSettings accounts={[]} />);
    expect(tabNames()).toEqual(expect.arrayContaining(['Language']));
    fireEvent.click(screen.getByRole('tab', { name: 'Language' }));
    expect(screen.getByRole('radiogroup', { name: 'App language' })).toBeTruthy();
  });

  it('opens on language when asked', () => {
    render(<GeneralSettings accounts={[]} initialSubTab="language" />);
    expect(selectedTab()).toEqual(['Language']);
  });
});

describe('folder mode cards', () => {
  const values = { sidebarAccounts: 'list', sidebarFolders: 'shared', viewStyle: 'list', layoutMode: 'three-column', listDensity: 'comfortable', listPreviewLines: 1 };
  const cards = () => within(screen.getByRole('group', { name: 'Sidebar folders' })).getAllByRole('button');

  it('offers every folder mode, Account tree included', () => {
    expect(SIDEBAR_FOLDERS).toEqual(['shared', 'separate', 'nested', 'pinned', 'smart', 'tabs', 'tree']);
    render(<WorkspaceView values={values} onChange={() => {}} rows={['sidebarFolders']} />);
    expect(cards().map(card => card.getAttribute('aria-label')))
      .toEqual(['With accounts', 'Own section', 'Under the account', 'Pinned only', 'Smart', 'Tabs', 'Account tree']);
  });

  it('folder mode cards render sample folder names', () => {
    render(<WorkspaceView values={values} onChange={() => {}} rows={['sidebarFolders']} />);
    for (const card of cards()) {
      const sample = card.querySelector('[data-sidebar-preview-folders]');
      const text = sample.textContent;
      // Real sample mail: the cast's account, a folder with its unread count, and message rows.
      expect(text, card.getAttribute('aria-label')).toContain('Prime Cut Studio');
      expect(text, card.getAttribute('aria-label')).toContain('Inbox');
      expect(text, card.getAttribute('aria-label')).toContain('Rack & Rind');
      expect(sample.querySelectorAll('.sidebar-layout-sample-count').length, card.getAttribute('aria-label')).toBeGreaterThan(0);
      expect(sample.querySelectorAll('.sidebar-layout-sample-message').length, card.getAttribute('aria-label')).toBeGreaterThanOrEqual(3);
      expect(sample.querySelectorAll('.sidebar-layout-sample-row').length, card.getAttribute('aria-label')).toBeGreaterThan(3);
    }
  });

  it('each mode draws what it does', () => {
    render(<WorkspaceView values={values} onChange={() => {}} rows={['sidebarFolders']} />);
    const sample = name => cards().find(card => card.getAttribute('aria-label') === name).querySelector('[data-sidebar-preview-folders]');
    expect(sample('Pinned only').textContent).toMatch(/More folders \(\d+\)/);
    expect(sample('Pinned only').querySelector('.sidebar-layout-sample-pin')).not.toBeNull();
    expect(sample('Smart').textContent).toMatch(/Quiet folders \(\d+\)/);
    expect(sample('Tabs').querySelector('.sidebar-layout-sample-chips')).not.toBeNull();
    expect(sample('Tabs').textContent).not.toContain('Drafts');
    expect(sample('Account tree').querySelectorAll('.sidebar-layout-sample-chevron').length).toBeGreaterThanOrEqual(2);
    expect(sample('Own section').querySelector('.sidebar-layout-sample-chips')).toBeNull();
  });

  it('picking Smart calls onChange(sidebarFolders, smart)', () => {
    const onChange = vi.fn();
    render(<WorkspaceView values={values} onChange={onChange} rows={['sidebarFolders']} />);
    fireEvent.click(screen.getByRole('button', { name: 'Smart' }));
    expect(onChange).toHaveBeenCalledWith('sidebarFolders', 'smart');
  });

  it('marks the chosen card and outlines only that one', () => {
    render(<WorkspaceView values={{ ...values, sidebarFolders: 'tabs' }} onChange={() => {}} rows={['sidebarFolders']} />);
    expect(cards().filter(card => card.getAttribute('aria-pressed') === 'true').map(card => card.getAttribute('aria-label'))).toEqual(['Tabs']);
  });

  it('turns off the two modes that need the account list while the switcher is chosen', () => {
    render(<WorkspaceView values={{ ...values, sidebarAccounts: 'switcher', sidebarFolders: 'tree' }} onChange={() => {}} rows={['sidebarFolders']} />);
    const disabled = cards().filter(card => card.disabled).map(card => card.getAttribute('aria-label'));
    expect(disabled).toEqual(['Under the account', 'Account tree']);
    expect(cards().find(card => card.getAttribute('aria-label') === 'Account tree').getAttribute('aria-pressed')).toBe('false');
    expect(cards().find(card => card.getAttribute('aria-label') === 'Own section').getAttribute('aria-pressed')).toBe('true');
  });
});
