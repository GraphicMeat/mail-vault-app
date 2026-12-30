// @vitest-environment jsdom
// A lesson's "More like this in Settings" can point at a page only Advanced has. For someone in
// Regular, Settings opens in Advanced for that visit (`initialSessionAdvanced`), says so in a line
// at the top, and is back in Regular the next time it opens. The saved choice
// (`settingsAdvanced`) is never written. Someone already in Advanced sees nothing new.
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
const REGULAR_NAV = ['Appearance', 'Mail', 'Accounts', 'Devices', t('settings.tab.backup'), 'Billing', t('settings.tab.help')];
const sessionLine = () => screen.queryByText(t('settings.mode.sessionBanner'));
const peekLine = () => screen.queryByText(t('settings.mode.peekBanner'));
const advancedSwitch = () => nav().getByRole('switch', { name: t('settings.mode.showAdvanced') });
const pageShown = () => screen.getByTestId('settings-content').dataset.page;
const openFromLesson = (props = {}) => render(<SettingsPage initialTab="appearance" initialSection="sidebar" initialSessionAdvanced
  onClose={() => {}} {...props} />);

describe('Settings opened from a lesson at an Advanced page', () => {
  it('opens in Advanced for this visit and says so at the top', () => {
    expect(t('settings.mode.sessionBanner')).not.toBe('settings.mode.sessionBanner');
    openFromLesson();
    expect(sessionLine()).toBeTruthy();
    expect(peekLine()).toBeNull();
    expect(pageShown()).toBe('appearance');
    expect(screen.getByRole('tab', { name: 'Sidebar', exact: true }).getAttribute('aria-selected')).toBe('true');
    // The whole of Advanced, not one page: Views is in the menu.
    expect(nav().getByRole('button', { name: /Views/ })).toBeTruthy();
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
  });

  it('stays in Advanced while you move between pages', () => {
    openFromLesson();
    fireEvent.click(nav().getByRole('button', { name: /Views/ }));
    expect(pageShown()).toBe('views');
    expect(sessionLine()).toBeTruthy();
    fireEvent.click(nav().getByRole('button', { name: 'Accounts' }));
    expect(sessionLine()).toBeTruthy();
    // Billing has nothing advanced to announce.
    fireEvent.click(nav().getByRole('button', { name: 'Billing' }));
    expect(sessionLine()).toBeNull();
    expect(nav().getByRole('button', { name: /Views/ })).toBeTruthy();
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
  });

  it('is back in Regular when Settings opens again', () => {
    openFromLesson();
    expect(sessionLine()).toBeTruthy();
    cleanup();
    render(<SettingsPage onClose={() => {}} />);
    expect(navNames()).toEqual(REGULAR_NAV);
    expect(sessionLine()).toBeNull();
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
  });

  it('keeps Advanced on for good from the line, if you want it', () => {
    openFromLesson();
    fireEvent.click(screen.getByRole('button', { name: t('settings.mode.keepAdvanced') }));
    expect(useSettingsStore.getState().settingsAdvanced).toBe(true);
    expect(sessionLine()).toBeNull();
  });

  it('goes back to Regular from the switch', () => {
    openFromLesson();
    expect(advancedSwitch()).toBeChecked();
    fireEvent.click(advancedSwitch());
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
    expect(navNames()).toEqual(REGULAR_NAV);
    expect(sessionLine()).toBeNull();
  });

  it('hands the visit to a detached window', () => {
    const onDetach = vi.fn();
    openFromLesson({ onDetach });
    fireEvent.click(screen.getByTestId('settings-detach'));
    expect(onDetach).toHaveBeenCalledWith(expect.objectContaining({ tab: 'appearance', section: 'sidebar', sessionAdvanced: true }));
  });

  it('changes nothing for someone already in Advanced', () => {
    useSettingsStore.setState({ settingsAdvanced: true });
    openFromLesson();
    expect(sessionLine()).toBeNull();
    expect(peekLine()).toBeNull();
    expect(advancedSwitch()).toBeChecked();
    expect(useSettingsStore.getState().settingsAdvanced).toBe(true);
  });
});
