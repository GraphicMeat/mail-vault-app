// @vitest-environment jsdom
// Settings opens in Regular: six destinations with their everyday controls, a "Show advanced
// settings" switch under the menu, and search that still finds every setting. An Advanced result
// (or a deep link Regular cannot show) opens as a peek: the full page under a banner, Advanced
// still off, until the user picks another page or closes Settings.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { SettingsPage } from '../SettingsPage';
import { t } from '../../i18n';
import '../../services/workflows/bindStoreActions';

vi.mock('../../services/db', () => ({ getCachedMailboxes: async () => [], saveAccount: async () => {} }));
vi.mock('../../services/aliases', () => ({
  refreshAliases: vi.fn(async () => ({ added: [], suggestions: [], providerStatus: 'unsupported' })),
  addAlias: vi.fn(async () => ({ ok: true })),
  removeAlias: vi.fn(async () => true),
}));

const ACCOUNT = { id: 'studio', name: 'Studio', email: 'studio@example.test' };

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useMailStore.setState({ accounts: [ACCOUNT], activeAccountId: 'studio', activeMailbox: 'INBOX', mailboxes: [], connectionStatus: 'connected', connectionError: null, connectionErrorType: null });
  useSettingsStore.setState({ settingsAdvanced: false });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const nav = () => within(screen.getByRole('navigation', { name: 'Settings' }));
const navNames = () => [...screen.getByRole('navigation', { name: 'Settings' }).querySelectorAll('.settings-nav-item')]
  .map(item => item.querySelector('.text-sm')?.textContent || item.textContent);
const search = value => fireEvent.change(nav().getByRole('textbox', { name: t('settings.navigation.searchSetting') }), { target: { value } });
const banner = () => screen.queryByRole('status', { name: t('settings.mode.peekBanner') }) || screen.queryByText(t('settings.mode.peekBanner'));
const advancedSwitch = () => screen.getByRole('switch', { name: t('settings.mode.showAdvanced') });

describe('Regular settings', () => {
  it('lists six destinations and no Advanced page', () => {
    render(<SettingsPage onClose={() => {}} />);
    expect(navNames()).toEqual(['Appearance', 'Mail', 'Accounts', t('settings.tab.backup'), 'Billing', t('settings.tab.help')]);
    expect(nav().queryByRole('button', { name: /Views/ })).toBeNull();
    expect(advancedSwitch().getAttribute('aria-checked')).toBe('false');
  });

  it('shows the everyday Appearance controls and a way into Advanced', () => {
    render(<SettingsPage onClose={() => {}} />);
    const content = within(screen.getByTestId('settings-content'));
    for (const label of ['Theme', 'Color palette', 'Text size', 'Language']) expect(content.getAllByText(label).length).toBeGreaterThan(0);
    expect(content.queryByText(t('settings.appearance.emailViewerTheme'))).toBeNull();
    const more = content.getByRole('button', { name: /more in Advanced settings/ });
    fireEvent.click(more);
    expect(useSettingsStore.getState().settingsAdvanced).toBe(true);
    const views = nav().getByRole('button', { name: /Views/ });
    expect(within(views).getByText(t('settings.mode.advancedTag'))).toBeTruthy();
    // It stays on Appearance, now the full page.
    expect(screen.getByTestId('settings-content').dataset.page).toBe('appearance');
    expect(screen.getByRole('tab', { name: 'Sidebar', exact: true })).toBeTruthy();
  });

  it('finds an Advanced setting and peeks at it without turning Advanced on', () => {
    render(<SettingsPage onClose={() => {}} />);
    search('swipe');
    const first = nav().getAllByRole('button').find(button => button.classList.contains('settings-search-result'));
    expect(within(first).getByText(t('settings.mode.advancedTag'))).toBeTruthy();
    fireEvent.click(first);
    expect(banner()).toBeTruthy();
    expect(screen.getAllByText(t('settings.behavior.swipe.title')).length).toBeGreaterThan(0);
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
    fireEvent.click(nav().getByRole('button', { name: 'Accounts' }));
    expect(banner()).toBeNull();
  });

  it('keeps Advanced on from the banner', () => {
    render(<SettingsPage onClose={() => {}} />);
    search('swipe');
    fireEvent.click(nav().getAllByRole('button').find(button => button.classList.contains('settings-search-result')));
    fireEvent.click(screen.getByRole('button', { name: t('settings.mode.keepAdvanced') }));
    expect(useSettingsStore.getState().settingsAdvanced).toBe(true);
    expect(banner()).toBeNull();
  });

  it('lands a Regular search result on the Regular page', () => {
    render(<SettingsPage onClose={() => {}} />);
    search('theme');
    const theme = nav().getAllByRole('button').find(button => button.classList.contains('settings-search-result') && button.textContent.startsWith('Theme'));
    expect(within(theme).queryByText(t('settings.mode.advancedTag'))).toBeNull();
    fireEvent.click(theme);
    expect(banner()).toBeNull();
    expect(screen.getByTestId('settings-content').dataset.page).toBe('appearance');
    expect(screen.queryByRole('tab', { name: 'Sidebar', exact: true })).toBeNull();
  });

  it('leaves an Advanced-only page for the first Regular page when Advanced goes off', () => {
    useSettingsStore.setState({ settingsAdvanced: true });
    render(<SettingsPage initialTab="views" onClose={() => {}} />);
    expect(screen.getByTestId('settings-content').dataset.page).toBe('views');
    fireEvent.click(advancedSwitch());
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
    expect(screen.getByTestId('settings-content').dataset.page).toBe('appearance');
  });

  it('opens an Advanced-only destination as a peek', () => {
    render(<SettingsPage initialTab="views" onClose={() => {}} />);
    expect(banner()).toBeTruthy();
    expect(screen.getByTestId('settings-content').dataset.page).toBe('views');
  });

  it('peeks at a section the Regular page leaves out, and opens a section it shows', () => {
    render(<SettingsPage initialTab="appearance" initialSection="sidebar" onClose={() => {}} />);
    expect(banner()).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Sidebar', exact: true }).getAttribute('aria-selected')).toBe('true');
    cleanup();
    render(<SettingsPage initialTab="accounts" initialSection="connection" initialAccountId="studio" onClose={() => {}} />);
    expect(banner()).toBeNull();
    expect(screen.getByRole('tab', { name: t('settings.accounts.sectionConnection') }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('tab', { name: t('settings.accounts.sectionAliases') })).toBeNull();
    expect(screen.queryByRole('tab', { name: t('settings.groups.tabGroups') })).toBeNull();
  });

  it('opens an account\'s backup (the sidebar\'s backup status) as a peek at its schedule', () => {
    render(<SettingsPage initialTab="backup" initialAccountId="studio" onClose={() => {}} />);
    expect(banner()).toBeTruthy();
    expect(screen.getByRole('tab', { name: t('settings.backup.backupSchedule') }).getAttribute('aria-selected')).toBe('true');
  });

  it('finds the switch itself', () => {
    render(<SettingsPage onClose={() => {}} />);
    search('advanced');
    expect(nav().getAllByRole('button').some(button => button.classList.contains('settings-search-result')
      && button.textContent.includes(t('settings.mode.showAdvanced')))).toBe(true);
  });
});
