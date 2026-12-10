// @vitest-environment jsdom
// The phone's Settings opens in Regular: Appearance, Mail, Accounts, Premium and Help, then the
// "Show advanced settings" switch. On, the first screen is today's, with Advanced tags. Search
// finds everything either way; an Advanced result opens as a peek under a banner. The open Duo
// (the split screen) shows the menu and a page side by side.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act, within } from '@testing-library/react';
import { t } from '../i18n.js';
import {
  settingsSections, footerTabs, tabsById, navEntryOnPhone,
} from '../../components/settings/settingsManifest';

const engine = vi.hoisted(() => ({ prefs: {}, settings: {} }));

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    switch (method) {
      case 'mobile.settings.get':
        return { notifications: 'off', notificationPreview: true, ...engine.settings };
      case 'mobile.settings.set':
        engine.settings = { ...engine.settings, ...params };
        return { notifications: 'off', notificationPreview: true, ...engine.settings };
      case 'mobile.prefs.get':
        return { ...engine.prefs };
      case 'mobile.prefs.set':
        engine.prefs = { ...engine.prefs, ...params };
        return { ...engine.prefs };
      case 'mobile.accountSettings.get':
        return { accountId: params.accountId, notify: true };
      case 'mobile.folders.list':
        return { folders: [] };
      default:
        throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
    }
  }),
  listen: vi.fn(() => () => {}),
  storeProducts: vi.fn(async () => []),
  storePurchase: vi.fn(async () => ({ status: 'cancelled' })),
  storeRestore: vi.fn(async () => []),
  requestNotificationPermission: vi.fn(async () => ({ granted: true })),
  notificationPermission: vi.fn(async () => ({ granted: true })),
}));

const { default: Settings } = await import('../Settings.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');
const { SPLIT_QUERY } = await import('../layout.js');

const A1 = { id: 'a1', email: 'ada@example.test', displayName: 'Ada', needsAuth: false };
const realMatchMedia = window.matchMedia;

function media(split) {
  window.matchMedia = vi.fn((query) => ({
    matches: split && query === SPLIT_QUERY, media: query,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
}

beforeEach(() => {
  engine.prefs = { ...PREF_DEFAULTS, settingsAdvanced: false };
  engine.settings = {};
  useMobileStore.setState({ accounts: [A1], activeAccountId: 'a1', reauthState: null, prefs: { ...PREF_DEFAULTS, settingsAdvanced: false } });
  media(false);
});
afterEach(() => { cleanup(); window.matchMedia = realMatchMedia; });

const menu = () => screen.getByRole('navigation', { name: t('mobile.settings.title') });
const names = () => [...menu().querySelectorAll('.settings-nav-item')].map((item) => item.querySelector('.text-sm')?.textContent);
const advancedSwitch = () => screen.getByRole('switch', { name: t('settings.mode.showAdvanced') });

describe('the phone settings, Regular', () => {
  it('lists the everyday pages and the Advanced switch', () => {
    render(<Settings onClose={() => {}} />);
    expect(names()).toEqual([t('settings.appearance.appearance'), t('settings.mode.mail'), t('settings.tab.accounts'), t('common.premium'), t('settings.tab.help')]);
    expect(advancedSwitch().getAttribute('aria-checked')).toBe('false');
  });

  it('turns Advanced on: the full first screen, Advanced pages tagged', async () => {
    render(<Settings onClose={() => {}} />);
    await act(async () => { fireEvent.click(advancedSwitch()); });
    expect(engine.prefs.settingsAdvanced).toBe(true);
    expect(useMobileStore.getState().prefs.settingsAdvanced).toBe(true);
    const today = [
      ...settingsSections.flatMap((section) => [...section.tabs, ...(section.ids.includes('mail-preferences') ? [tabsById.language] : [])]),
      ...footerTabs,
    ].filter(navEntryOnPhone).map((tab) => t(tab.labelKey));
    expect(names()).toEqual(today);
    const views = [...menu().querySelectorAll('.settings-nav-item')].find((item) => item.dataset.mvSettingsPage === 'views');
    expect(within(views).getByText(t('settings.mode.advancedTag'))).toBeTruthy();
    const appearance = [...menu().querySelectorAll('.settings-nav-item')].find((item) => item.dataset.mvSettingsPage === 'appearance');
    expect(within(appearance).queryByText(t('settings.mode.advancedTag'))).toBeNull();
  });

  it('finds an Advanced setting and peeks at it', async () => {
    render(<Settings onClose={() => {}} />);
    fireEvent.change(screen.getByRole('searchbox', { name: t('settings.navigation.searchSetting') }), { target: { value: 'swipe' } });
    const first = menu().querySelector('.settings-search-result');
    expect(within(first).getByText(t('settings.mode.advancedTag'))).toBeTruthy();
    await act(async () => { fireEvent.click(first); });
    expect(screen.getByText(t('settings.mode.peekBanner'))).toBeTruthy();
    expect(useMobileStore.getState().prefs.settingsAdvanced).toBe(false);
  });

  it('shows the menu and a page side by side on a split screen', async () => {
    media(true);
    render(<Settings onClose={() => {}} />);
    expect(names()[0]).toBe(t('settings.appearance.appearance'));
    expect(screen.getAllByText(t('settings.appearance.theme')).length).toBeGreaterThan(0);
    const mail = [...menu().querySelectorAll('.settings-nav-item')].find((item) => item.dataset.mvSettingsPage === 'mail-preferences');
    await act(async () => { fireEvent.click(mail); });
    expect(names()[0]).toBe(t('settings.appearance.appearance'));
    expect(screen.queryByText(t('settings.appearance.theme'))).toBeNull();
    expect(screen.getAllByText(t('settings.behavior.sendDelay')).length).toBeGreaterThan(0);
  });

  it('calls Billing Premium over its page, as the menu does', async () => {
    render(<Settings onClose={() => {}} />);
    const premium = [...menu().querySelectorAll('.settings-nav-item')].find((item) => item.dataset.mvSettingsPage === 'billing');
    await act(async () => { fireEvent.click(premium); });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('common.premium'));
  });

  it('leaves Move to another computer to Advanced on the Accounts page', async () => {
    render(<Settings onClose={() => {}} page="accounts" />);
    await act(async () => {});
    // Devices (the phone, another computer) is an Advanced section.
    expect(screen.queryByText(t('settings.transfer.title'))).toBeNull();
    await act(async () => { useMobileStore.setState({ prefs: { ...useMobileStore.getState().prefs, settingsAdvanced: true } }); });
    expect(screen.getByText(t('settings.transfer.title'))).toBeTruthy();
  });

  it('goes to the first page when Advanced goes off beside an Advanced-only page on a split screen', async () => {
    media(true);
    engine.prefs = { ...PREF_DEFAULTS, settingsAdvanced: true };
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, settingsAdvanced: true } });
    render(<Settings onClose={() => {}} page="views" />);
    expect(document.querySelector('.mv-settings__page-head h2').textContent).toBe(t(tabsById.views.labelKey));
    await act(async () => { fireEvent.click(advancedSwitch()); });
    expect(useMobileStore.getState().prefs.settingsAdvanced).toBe(false);
    expect(document.querySelector('.mv-settings__page-head h2').textContent).toBe(t('settings.appearance.appearance'));
    expect(screen.getAllByText(t('settings.appearance.theme')).length).toBeGreaterThan(0);
  });
});
