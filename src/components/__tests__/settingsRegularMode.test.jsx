// @vitest-environment jsdom
// Settings opens in Regular: seven destinations with their everyday controls, a "Show advanced
// settings" switch under the menu, and search that still finds every setting. An Advanced result
// (or a deep link Regular cannot show) opens as a peek: the full page under a banner, Advanced
// still off, until the user picks another page or closes Settings.
import '@testing-library/jest-dom/vitest';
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
// The sidebar's switch (a narrow window has another in its header, see below).
const advancedSwitch = () => nav().getByRole('switch', { name: t('settings.mode.showAdvanced') });
const pageShown = () => screen.getByTestId('settings-content').dataset.page;
const narrowPicker = () => document.querySelector('.settings-mobile-navigation select');

describe('Regular settings', () => {
  it('lists seven destinations and no Advanced page', () => {
    render(<SettingsPage onClose={() => {}} />);
    expect(navNames()).toEqual(['Appearance', 'Mail', 'Accounts', 'Devices', t('settings.tab.backup'), 'Billing', t('settings.tab.help')]);
    expect(nav().queryByRole('button', { name: /Views/ })).toBeNull();
    expect(advancedSwitch()).not.toBeChecked();
  });

  it('shows the everyday Appearance controls and a way into Advanced', () => {
    render(<SettingsPage onClose={() => {}} />);
    const content = within(screen.getByTestId('settings-content'));
    for (const label of ['Theme', 'Color palette', 'Text size', 'Language']) expect(content.getAllByText(label).length).toBeGreaterThan(0);
    expect(content.queryByText(t('settings.appearance.emailViewerTheme'))).toBeNull();
    const more = content.getByRole('button', { name: /more in Advanced settings/ });
    // The sections it names read as a list, not run together.
    expect(more.textContent).toMatch(/Sidebar, Message list/);
    fireEvent.click(more);
    expect(useSettingsStore.getState().settingsAdvanced).toBe(true);
    expect(nav().getByRole('button', { name: /Views/ })).toBeTruthy();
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

  it('peeks at an Advanced page that Billing\'s feature list opens', () => {
    render(<SettingsPage initialTab="billing" onClose={() => {}} />);
    fireEvent.click(within(screen.getByTestId('premium-feature-cleanup')).getByRole('button', { name: t('common.open') }));
    expect(pageShown()).toBe('cleanup');
    expect(banner()).toBeTruthy();
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
  });

  it('peeks at the section a Billing feature lives in when the Regular page leaves it out', () => {
    render(<SettingsPage initialTab="billing" onClose={() => {}} />);
    fireEvent.click(within(screen.getByTestId('premium-feature-attachment-reminder')).getByRole('button', { name: t('common.open') }));
    expect(pageShown()).toBe('mail-preferences');
    expect(banner()).toBeTruthy();
    expect(screen.getByText(t('settings.behavior.attachmentReminder'))).toBeTruthy();
    cleanup();
    render(<SettingsPage initialTab="billing" onClose={() => {}} />);
    fireEvent.click(within(screen.getByTestId('premium-feature-backup-schedule')).getByRole('button', { name: t('common.open') }));
    expect(pageShown()).toBe('backup');
    expect(banner()).toBeTruthy();
    expect(screen.getByRole('tab', { name: t('settings.backup.backupSchedule') }).getAttribute('aria-selected')).toBe('true');
  });

  it('focuses the switch the window shows when search finds it (the narrow header\'s, sidebar hidden)', () => {
    render(<SettingsPage onClose={() => {}} />);
    const header = document.querySelector('.settings-mobile-navigation');
    const shown = within(header).getByRole('switch', { name: t('settings.mode.showAdvanced') });
    // jsdom lays nothing out: the narrow window hides the sidebar, so only the header's switch has a box.
    const sidebarRow = nav().getByRole('switch', { name: t('settings.mode.showAdvanced') }).closest('.settings-mode-toggle');
    const headerRow = shown.closest('.settings-mode-toggle');
    Object.defineProperty(sidebarRow, 'offsetParent', { configurable: true, get: () => null });
    Object.defineProperty(headerRow, 'offsetParent', { configurable: true, get: () => document.body });
    search('advanced');
    fireEvent.click(nav().getAllByRole('button').find(button => button.classList.contains('settings-search-result')
      && button.textContent.includes(t('settings.mode.showAdvanced'))));
    expect(document.activeElement).toBe(shown);
  });

  it('lists a peeked page in the narrow window\'s page picker, so Appearance can be picked again', () => {
    render(<SettingsPage initialTab="views" onClose={() => {}} />);
    const current = [...narrowPicker().options].find(option => option.value === 'views');
    expect(current?.disabled).toBe(true);
    expect(narrowPicker().value).toBe('views');
    fireEvent.change(narrowPicker(), { target: { value: 'appearance' } });
    expect(pageShown()).toBe('appearance');
    expect(banner()).toBeNull();
  });

  it('has the Advanced switch beside the narrow window\'s page picker', () => {
    useSettingsStore.setState({ settingsAdvanced: true });
    render(<SettingsPage initialTab="views" onClose={() => {}} />);
    const header = document.querySelector('.settings-mobile-navigation');
    const narrowSwitch = within(header).queryByRole('switch', { name: t('settings.mode.showAdvanced') });
    expect(narrowSwitch).toBeChecked();
    fireEvent.click(narrowSwitch);
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
    expect(pageShown()).toBe('appearance');
  });

  it('hands a peek to a detached window, which opens on the same peek', () => {
    const onDetach = vi.fn();
    render(<SettingsPage onClose={() => {}} onDetach={onDetach} />);
    search('app icon');
    // App icon is Advanced, on a section Regular Appearance shows (Colors).
    fireEvent.click(nav().getAllByRole('button').find(button => button.classList.contains('settings-search-result')
      && button.textContent.startsWith(t('settings.icons.title'))));
    expect(banner()).toBeTruthy();
    fireEvent.click(screen.getByTestId('settings-detach'));
    expect(onDetach).toHaveBeenCalledWith(expect.objectContaining({ tab: 'appearance', section: 'colors', peek: true }));
    cleanup();
    render(<SettingsPage initialTab="appearance" initialSection="colors" initialPeek onClose={() => {}} />);
    expect(banner()).toBeTruthy();
    expect(screen.getByRole('tab', { name: t('settings.appearance.section.colors'), exact: true }).getAttribute('aria-selected')).toBe('true');
  });

  it('tags the few expert pages only, by their name alone, the tag their description', () => {
    useSettingsStore.setState({ settingsAdvanced: true });
    render(<SettingsPage onClose={() => {}} />);
    const tagged = [...document.querySelectorAll('.settings-nav-item')].filter(item => item.querySelector('.settings-adv-tag'));
    expect(tagged.length).toBeGreaterThan(0);
    expect(tagged.length).toBeLessThan(4);
    expect(nav().getByRole('button', { name: 'Views' }).getAttribute('aria-describedby')).toBeNull();
    const views = tagged[0];
    const tag = document.getElementById(views.getAttribute('aria-describedby'));
    expect(tag?.textContent).toBe(t('settings.mode.advancedTag'));
    expect(tag.getAttribute('aria-hidden')).toBe('true');
    expect(views.querySelector('.settings-nav-label').textContent).not.toMatch(t('settings.mode.advancedTag'));
  });

  it('describes each Advanced result by a tag of its own, in the sidebar and the narrow window alike', () => {
    render(<SettingsPage onClose={() => {}} />);
    search('swipe');
    const ids = [...document.querySelectorAll('.settings-adv-tag')].map(tag => tag.id);
    expect(ids.length).toBeGreaterThan(1);
    expect(new Set(ids).size).toBe(ids.length);
    for (const result of document.querySelectorAll('.settings-search-result')) {
      const id = result.getAttribute('aria-describedby');
      if (id) expect(result.contains(document.getElementById(id))).toBe(true);
    }
  });
});
