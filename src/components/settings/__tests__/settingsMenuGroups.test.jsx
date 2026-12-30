// @vitest-environment jsdom
//
// The Settings menu: four headed groups, a closing group in the same scroll, and host entries
// that fold related pages under one tab row. Every folded page keeps its own
// id as a destination (deep links, search, the detached window).
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useMailStore } from '../../../stores/mailStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { IS_APPSTORE_BUILD } from '../../../utils/buildFlags';
import * as api from '../../../services/api';
import { SettingsPage } from '../../SettingsPage';
import '../../../services/workflows/bindStoreActions';

vi.mock('../../../services/db', () => ({ getCachedMailboxes: async () => [], saveAccount: async () => {} }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  // No daemon here: its late refusal reached the Data usage page after the test had ended.
  vi.spyOn(api, 'getTransferStats').mockReturnValue(new Promise(() => {}));
  useMailStore.setState({ accounts: [], activeAccountId: null });
  // Today's full settings (Advanced): what an existing install keeps.
  useSettingsStore.setState({ settingsAdvanced: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const nav = () => screen.getByRole('navigation', { name: 'Settings' });
const page = () => screen.getByTestId('settings-content').dataset.page;
// A page's name, without the Advanced tag its item wears in Advanced.
const current = () => nav().querySelector('.settings-nav-item[aria-current="page"] .settings-nav-label')?.textContent;
const selectedTab = () => screen.getAllByRole('tab').filter(tab => tab.getAttribute('aria-selected') === 'true').map(tab => tab.textContent);

it('lists the groups, their entries in order, and the closing group in the same scroll', () => {
  render(<SettingsPage onClose={() => {}} />);
  const groups = [...nav().querySelectorAll('.settings-nav-pages > :not(.settings-nav-footer)')]
    .map(el => el.matches('.settings-nav-heading') ? `# ${el.textContent}` : el.querySelector('.settings-nav-label').textContent);
  expect(groups).toEqual([
    '# General', 'Appearance', 'Mail preferences',
    '# Accounts & import', 'Accounts', 'Devices', 'Templates', 'Migration',
    '# Organize', 'Views', 'Auto Tags', 'AI', 'Unsubscribe', 'Email Cleanup',
    '# Vault & privacy', 'Storage', 'Backup & Restore', ...(IS_APPSTORE_BUILD ? [] : ['Portable']), 'Time Capsule', 'Privacy & security',
  ]);
  // Billing, Diagnostics and Help scroll with the list, not pinned below it.
  expect([...nav().querySelectorAll('.settings-nav-pages > .settings-nav-footer:last-child .settings-nav-item')].map(el => el.querySelector('.settings-nav-label').textContent))
    .toEqual(['Billing', 'Diagnostics', 'Help & Support']);
});

it('opens Privacy & security on its first tab and switches pages through its tab row', () => {
  render(<SettingsPage onClose={() => {}} />);
  fireEvent.click(within(nav()).getByRole('button', { name: 'Privacy & security' }));
  expect(screen.getByRole('tablist', { name: 'Privacy & security' })).toBeTruthy();
  expect(within(screen.getByRole('tablist', { name: 'Privacy & security' })).getAllByRole('tab').map(tab => tab.textContent))
    .toEqual(['Security', 'Tracker Blocking', 'Encryption', 'Network Activity']);
  expect(page()).toBe('security');
  expect(screen.getByRole('heading', { name: 'Privacy & security' })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: 'Encryption' }));
  expect(page()).toBe('encryption');
  expect(current()).toBe('Privacy & security');
});

it('opens a folded page id on its host with that tab selected', () => {
  render(<SettingsPage initialTab="tracking" onClose={() => {}} />);
  expect(current()).toBe('Privacy & security');
  expect(selectedTab()).toEqual(['Tracker Blocking']);
  expect(page()).toBe('tracking');
});

it('opens the old Language page as a Mail preferences tab', () => {
  render(<SettingsPage initialTab="language" onClose={() => {}} />);
  expect(current()).toBe('Mail preferences');
  expect(selectedTab()).toEqual(['Language']);
  expect(page()).toBe('mail-preferences');
  expect(screen.getByRole('radiogroup', { name: 'App language' })).toBeTruthy();
});

it('sends the old Appearance language section to the same Mail preferences tab', () => {
  render(<SettingsPage initialTab="appearance" initialSection="language" onClose={() => {}} />);
  expect(current()).toBe('Mail preferences');
  expect(selectedTab()).toEqual(['Language']);
  expect(screen.getByRole('radiogroup', { name: 'App language' })).toBeTruthy();
});

it('opens the old Appearance layout section on Sidebar, and the breadcrumb names it', () => {
  const labels = [];
  render(<SettingsPage initialTab="appearance" initialSection="layout" onClose={() => {}} onNavigationLabelChange={label => labels.push(label)} />);
  expect(current()).toBe('Appearance');
  expect(selectedTab()).toEqual(['Sidebar']);
  expect(labels.at(-1)).toBe('Appearance · Sidebar');
});

it('finds Language through search and opens it in Mail preferences', () => {
  render(<SettingsPage onClose={() => {}} />);
  fireEvent.change(screen.getAllByRole('textbox', { name: 'Find a setting' })[0], { target: { value: 'translation issue' } });
  fireEvent.click(screen.getAllByRole('button').find(button => /Report a translation issue|translation/i.test(button.textContent) && button.classList.contains('settings-search-result')));
  expect(current()).toBe('Mail preferences');
  expect(selectedTab()).toEqual(['Language']);
});

it('opens Data Usage under Storage', () => {
  render(<SettingsPage initialTab="data-usage" onClose={() => {}} />);
  expect(current()).toBe('Storage');
  expect(selectedTab()).toEqual(['Data Usage']);
  expect(page()).toBe('data-usage');
  // The narrow-window menu names the host, not the folded page.
  expect(screen.getByRole('combobox', { name: 'Settings', exact: true }).value).toBe('storage');
});
