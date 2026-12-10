// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SettingsTabs } from '../../ui/SettingsTabs';
import { ColorSchemeSettings } from '../ColorSchemeSettings';
import { useThemeStore } from '../../../stores/themeStore';
import { useMailStore } from '../../../stores/mailStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { SettingsPage } from '../../SettingsPage';
import { t } from '../../../i18n';
import '../../../services/workflows/bindStoreActions';

// Account settings stay real; reading cached folders is the disk boundary.
vi.mock('../../../services/db', () => ({ getCachedMailboxes: async () => [], saveAccount: async () => {} }));
// The Aliases section asks the daemon for the account's aliases when it opens.
vi.mock('../../../services/aliases', () => ({
  refreshAliases: vi.fn(async () => ({ added: [], suggestions: [], providerStatus: 'unsupported' })),
  addAlias: vi.fn(async () => ({ ok: true })),
  removeAlias: vi.fn(async () => true),
}));

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useMailStore.setState({ accounts: [], activeAccountId: null });
  // Today's full settings (Advanced): what an existing install keeps.
  useSettingsStore.setState({ settingsAdvanced: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('uses arrow keys and Home/End to navigate settings tabs', () => {
  function Example() {
    const [value, setValue] = useState('first');
    return <SettingsTabs label="Example" value={value} onChange={setValue}
      tabs={[{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }]}>{value}</SettingsTabs>;
  }
  render(<Example />);
  const first = screen.getByRole('tab', { name: 'First' });
  const second = screen.getByRole('tab', { name: 'Second' });
  first.focus();
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(second);
  expect(second.getAttribute('aria-selected')).toBe('true');
  expect(first.tabIndex).toBe(-1);
  expect(screen.getByRole('tabpanel', { name: 'Second' }).textContent).toBe('second');
  fireEvent.keyDown(second, { key: 'Home' });
  expect(document.activeElement).toBe(first);
});

// Quick actions' surface tabs (Message rows, Selection bar, Reader) sit halfway
// down Appearance: picking one threw the page back to its top.
it('keeps the page where it is when a tab set inside it changes, and starts a new page at the top', () => {
  function Nested() {
    const [page, setPage] = useState('first');
    const [surface, setSurface] = useState('row');
    return <div className="settings-content">
      <SettingsTabs label="Page" value={page} onChange={setPage}
        tabs={[{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }]}>
        <SettingsTabs label="Surface" value={surface} onChange={setSurface}
          tabs={[{ id: 'row', label: 'Message rows' }, { id: 'selection', label: 'Selection bar' }]}>{surface}</SettingsTabs>
      </SettingsTabs>
    </div>;
  }
  const { container } = render(<Nested />);
  const scroller = container.querySelector('.settings-content');
  let top = 300;
  const writes = [];
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: value => { writes.push(value); top = value; } });
  fireEvent.click(screen.getByRole('tab', { name: 'Selection bar' }));
  expect(screen.getByRole('tab', { name: 'Selection bar' }).getAttribute('aria-selected')).toBe('true');
  expect(writes).toEqual([]);
  expect(top).toBe(300);
  fireEvent.click(screen.getByRole('tab', { name: 'Second' }));
  expect(top).toBe(0);
});

it('applies the palette independently of light and dark mode', () => {
  useThemeStore.setState({ theme: 'dark', palette: 'indigo' });
  render(<ColorSchemeSettings />);
  const graphite = screen.getByRole('button', { name: /Graphite/ });
  fireEvent.click(graphite);
  expect(document.documentElement.dataset.palette).toBe('graphite');
  expect(graphite.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Light', exact: true }));
  expect(document.documentElement.dataset.theme).toBe('light');
  expect(useThemeStore.getState().palette).toBe('graphite');
  useThemeStore.getState().initTheme();
  expect(document.documentElement.dataset.palette).toBe('graphite');
});

describe('settings page search', () => {
  it('hands the selected destination to a detached Settings window', () => {
    const onDetach = vi.fn();
    render(<SettingsPage initialTab="appearance" onClose={() => {}} onDetach={onDetach} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Reading', exact: true }));
    fireEvent.click(screen.getByTestId('settings-detach'));
    expect(onDetach).toHaveBeenCalledWith({ tab: 'appearance', accountId: undefined, section: 'reading', peek: false });
  });
  it('opens a mail setting from its own label and lets the user change it', () => {
    render(<SettingsPage onClose={() => {}} />);
    const search = within(screen.getByRole('navigation', { name: 'Settings' })).getByRole('textbox', { name: 'Find a setting' });
    fireEvent.change(search, { target: { value: 'send delay' } });
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Settings' })).getByRole('button', { name: /Send Delay/ }));
    const delay = screen.getByRole('combobox', { name: 'Send Delay' });
    fireEvent.change(delay, { target: { value: '30' } });
    expect(useSettingsStore.getState().sendDelay).toBe(30);
    expect(search.value).toBe('');
    expect(screen.getByRole('tab', { name: 'Behavior' }).getAttribute('aria-selected')).toBe('true');
  });
  it('shows recovery copy for a search with no matching page', () => {
    render(<SettingsPage onClose={() => {}} />);
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }));
    fireEvent.change(nav.getByRole('textbox', { name: 'Find a setting' }), { target: { value: 'zzzzzz' } });
    expect(nav.getByRole('status').textContent).toBe('0 results');
    expect(nav.getByText(/Search by setting/)).toBeTruthy();
    fireEvent.click(nav.getByRole('button', { name: 'Clear' }));
    expect(screen.getByRole('button', { name: 'Accounts', exact: true })).toBeTruthy();
  });

  it.each([
    ['conversation', 'Conversations', 'Reading'],
    ['toolbar', 'Action button style', 'Reading'],
    ['date', 'Date Format', 'Date & time'],
    ['reading pane', 'Reading pane', 'Window'],
    ['account switcher', 'Sidebar accounts', 'Sidebar'],
    ['folders under account', 'Sidebar folders', 'Sidebar'],
    ['backup icon', 'Backup status location', 'Sidebar'],
  ])('finds %s and opens its Appearance section', async (query, result, section) => {
    render(<SettingsPage onClose={() => {}} />);
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }));
    fireEvent.change(nav.getByRole('textbox', { name: 'Find a setting' }), { target: { value: query } });
    fireEvent.click(nav.getByRole('button', { name: new RegExp(`^${result}`) }));
    expect(screen.getByRole('tab', { name: section, exact: true }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Appearance' })).toBeTruthy();
    // Focus lands on the found setting's control, inside the opened section.
    await waitFor(() => expect(screen.getByRole('tabpanel', { name: section, exact: true }).contains(document.activeElement)).toBe(true));
  });

  it('retains legacy General entry and remembers the Appearance section when returning from another page', () => {
    render(<SettingsPage initialTab="general" onClose={() => {}} />);
    expect(screen.getByRole('tab', { name: 'Colors', exact: true }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Reading', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Mail preferences', exact: true }));
    expect(screen.getByRole('combobox', { name: 'Send Delay' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Appearance', exact: true }));
    expect(screen.getByRole('tab', { name: 'Reading', exact: true }).getAttribute('aria-selected')).toBe('true');
  });

  it.each(['export', 'import', 'transfer', 'move'])('finds the account transfer section by "%s"', term => {
    useMailStore.setState({ accounts: [{ id: 'studio', name: 'Studio', email: 'studio@example.test', imapHost: 'imap.example.test' }], activeAccountId: 'studio' });
    render(<SettingsPage initialTab="appearance" onClose={() => {}} onExportAccounts={() => {}} onImportAccounts={() => {}} />);
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }));
    fireEvent.change(nav.getByRole('textbox', { name: 'Find a setting' }), { target: { value: term } });
    fireEvent.click(nav.getByRole('button', { name: /^Move to another computer/ }));
    expect(screen.getByRole('button', { name: 'Export…' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Import…' })).toBeTruthy();
  });

  it('takes password and signature searches to the correct account sections', () => {
    useMailStore.setState({ accounts: [{ id: 'studio', name: 'Studio', email: 'studio@example.test', password: 'saved', imapHost: 'imap.example.test' }], activeAccountId: 'studio' });
    render(<SettingsPage onClose={() => {}} />);
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }));
    fireEvent.change(nav.getByRole('textbox', { name: 'Find a setting' }), { target: { value: 'password' } });
    fireEvent.click(nav.getByRole('button', { name: /^Password/ }));
    expect(screen.getByRole('tab', { name: 'Connection', exact: true }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: 'Update', exact: true })).toBeTruthy();
    fireEvent.change(nav.getByRole('textbox', { name: 'Find a setting' }), { target: { value: 'signature' } });
    fireEvent.click(nav.getByRole('button', { name: /^Email Signature/ }));
    expect(screen.getByRole('tab', { name: 'Profile', exact: true }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Email Signature' })).toBeTruthy();
  });

  it.each(['alias', 'send as', 'proxy'])('finds the account aliases by "%s" and opens Accounts > Aliases', async term => {
    useMailStore.setState({ accounts: [{ id: 'studio', name: 'Studio', email: 'studio@example.test', password: 'saved', imapHost: 'imap.example.test' }], activeAccountId: 'studio' });
    render(<SettingsPage onClose={() => {}} />);
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }));
    fireEvent.change(nav.getByRole('textbox', { name: 'Find a setting' }), { target: { value: term } });
    fireEvent.click(nav.getAllByRole('button', { name: new RegExp(`^${t('settings.accounts.aliases.addAddress')}`) })[0]);
    expect(screen.getByRole('tab', { name: t('settings.accounts.sectionAliases'), exact: true }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('alias-add-input')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('aliases-status').getAttribute('data-status')).toBe('unsupported'));
  });

  it('reopens the searched account section after manual tab changes, including repeated searches', () => {
    useMailStore.setState({ accounts: [{ id: 'studio', name: 'Studio', email: 'studio@example.test', password: 'saved', imapHost: 'imap.example.test' }], activeAccountId: 'studio' });
    render(<SettingsPage initialTab="accounts" onClose={() => {}} />);
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }));
    for (const [manualSection, query, result, targetSection] of [
      ['Advanced', 'signature', /^Email Signature/, 'Profile'],
      ['Advanced', 'signature', /^Email Signature/, 'Profile'],
      ['Advanced', 'password', /^Password/, 'Connection'],
      ['Profile', 'password', /^Password/, 'Connection'],
    ]) {
      fireEvent.click(screen.getByRole('tab', { name: manualSection, exact: true }));
      fireEvent.change(nav.getByRole('textbox', { name: 'Find a setting' }), { target: { value: query } });
      fireEvent.click(nav.getByRole('button', { name: result }));
      expect(screen.getByRole('tab', { name: targetSection, exact: true }).getAttribute('aria-selected')).toBe('true');
    }
  });

  it('finds Software updates by "update" or "nightly" and opens it under Mail preferences > Behavior', () => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Macintosh)', configurable: true });
    render(<SettingsPage onClose={() => {}} />);
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }));
    for (const query of ['update', 'nightly']) {
      fireEvent.change(nav.getByRole('textbox', { name: 'Find a setting' }), { target: { value: query } });
      fireEvent.click(nav.getByRole('button', { name: /^Software updates/ }));
      expect(screen.getByRole('tab', { name: 'Behavior' }).getAttribute('aria-selected')).toBe('true');
      expect(screen.getByRole('heading', { name: 'Mail preferences' })).toBeTruthy();
      expect(screen.getByTestId('update-track-select')).toBeTruthy();
    }
  });

  it('finds the per-view timeline toggle by "timeline" and opens Views', () => {
    render(<SettingsPage onClose={() => {}} />);
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }));
    fireEvent.change(nav.getByRole('textbox', { name: 'Find a setting' }), { target: { value: 'timeline' } });
    fireEvent.click(nav.getByRole('button', { name: /^Show timeline/ }));
    expect(screen.getByRole('heading', { name: 'Views' })).toBeTruthy();
  });

  it('changes pages through the narrow-window navigation and searches there too', () => {
    const { container } = render(<SettingsPage onClose={() => {}} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Settings', exact: true }), { target: { value: 'mail-preferences' } });
    expect(screen.getByRole('tab', { name: 'Behavior' }).getAttribute('aria-selected')).toBe('true');
    const mobileSearch = within(container.querySelector('.settings-mobile-search'));
    fireEvent.change(mobileSearch.getByRole('textbox', { name: 'Find a setting' }), { target: { value: 'toolbar' } });
    fireEvent.click(mobileSearch.getByRole('button', { name: /^Action button style/ }));
    expect(screen.getByRole('combobox', { name: 'Action button style' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Settings', exact: true }).value).toBe('appearance');
  });
});
