// @vitest-environment jsdom
// Settings > Billing (desktop's Billing views), always in the footer where desktop has it;
// the store's own manage page for a store subscription (none for a website one); the website account's devices,
// this phone marked, the others removable by their opaque key; and the translation report under
// Appearance's language row.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor, act, within } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], devices: null, remove: null, signinState: null, refresh: null }));
const fail = (code) => Object.assign(new Error(code), { code });

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    const run = (v) => {
      const out = typeof v === 'function' ? v(params) : v;
      if (out instanceof Error) throw out;
      return out;
    };
    switch (method) {
      case 'mobile.settings.get': return { notifications: 'off', notificationPreview: true };
      case 'mobile.premium.devices': return run(engine.devices);
      case 'mobile.premium.removeDevice': return run(engine.remove);
      case 'mobile.premium.webSignIn.state': return run(engine.signinState);
      case 'mobile.premium.refresh': return run(engine.refresh);
      case 'mobile.premium.webSignIn.start': return { ok: true };
      default: throw fail('UNSUPPORTED');
    }
  }),
  listen: vi.fn(() => () => {}),
  storeProducts: vi.fn(async () => []),
  storePurchase: vi.fn(async () => ({ status: 'cancelled' })),
  storeRestore: vi.fn(async () => []),
  notificationPermission: vi.fn(async () => ({ granted: true })),
  requestNotificationPermission: vi.fn(async () => ({ granted: true })),
}));

const { default: Settings } = await import('../Settings.jsx');
const { useMobileStore } = await import('../store.js');
const { seenAgo } = await import('../billing/Billing.jsx');

const NOW = Date.now();
const PHONE = { key: 'k-phone', name: 'MailVault for iPhone', platform: 'ios', appVersion: '2.23.0', lastSeenMs: NOW, current: true };
const MAC = { key: 'k-mac', name: 'Mac', platform: 'macos', appVersion: '2.22.1', lastSeenMs: NOW - 2 * 3_600_000, current: false };

function premiumOn(source) {
  useMobileStore.setState({ premium: { premium: true, source, expiresMs: NOW + 86_400_000 }, premiumLost: null });
}

beforeEach(() => {
  engine.calls = [];
  engine.devices = { available: false };
  engine.remove = null;
  engine.signinState = null;
  engine.refresh = null;
  useMobileStore.setState({ accounts: [], premium: { premium: false, source: null, expiresMs: null }, premiumLost: null,
    prefs: { ...useMobileStore.getState().prefs, settingsAdvanced: true } });
});
afterEach(cleanup);

const billingRow = () => document.querySelector('[data-mv-settings-page="billing"]');
/** Where clicking `el` sends the app: the link it hands to the system browser. */
function opens(el) {
  const opened = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function record() { opened.push(this.href); });
  fireEvent.click(el);
  click.mockRestore();
  return opened;
}
const devices = () => document.querySelector('[data-mv-devices]');
// One detail line per device: its platform and version.
const deviceRows = () => (devices() ? within(devices()).queryAllByText(/ · v\d/) : []);
const removeButton = (name) => screen.queryByRole('button', { name: `${t('settings.billing.removeDevice')}: ${name}` });

describe('Billing', () => {
  it('is offered in the footer with or without Premium, and opens under its own title', async () => {
    render(<Settings onClose={() => {}} />);
    expect(billingRow()).toBeTruthy();
    act(() => premiumOn('apple'));
    expect(billingRow()).toBeTruthy();
    await act(async () => { fireEvent.click(billingRow()); });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('settings.tab.billing'));
  });

  it('sends an App Store subscription to Apple and a Play one to Play', async () => {
    premiumOn('apple');
    render(<Settings page="billing" onClose={() => {}} />);
    await waitFor(() => expect(engine.calls.some(([m]) => m === 'mobile.premium.devices')).toBe(true));
    expect(document.querySelector('[data-mv-manage]').textContent).toBe(t('settings.billing.manageSubscription'));
    expect(opens(document.querySelector('[data-mv-manage]'))).toEqual(['https://apps.apple.com/account/subscriptions']);
    cleanup();
    premiumOn('google');
    render(<Settings page="billing" onClose={() => {}} />);
    expect(opens(document.querySelector('[data-mv-manage]'))).toEqual(['https://play.google.com/store/account/subscriptions']);
  });

  // Sign in with an account: the phone's accounts are offered as the billing address, as desktop's
  // address picker does, and the sign-in is there while a store subscription is on too.
  it('signs in with one of the phone\'s accounts, or another address', async () => {
    useMobileStore.setState({ accounts: [{ id: 'a1', email: 'ada@example.test' }, { id: 'a2', email: 'bo@example.test' }] });
    render(<Settings page="billing" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: t('mobile.premium.web.prompt') }));
    const pick = screen.getByRole('combobox', { name: t('mobile.premium.web.email') });
    expect([...pick.options].map((o) => o.value)).toEqual(['ada@example.test', 'bo@example.test', '']);
    expect(pick.value).toBe('ada@example.test');
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.change(pick, { target: { value: 'bo@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: t('mobile.premium.web.sendCode') }));
    await waitFor(() => expect(engine.calls.find(([m]) => m === 'mobile.premium.webSignIn.start')?.[1].email).toBe('bo@example.test'));
  });

  it('another address is typed in', async () => {
    useMobileStore.setState({ accounts: [{ id: 'a1', email: 'ada@example.test' }] });
    render(<Settings page="billing" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: t('mobile.premium.web.prompt') }));
    fireEvent.change(screen.getByRole('combobox', { name: t('mobile.premium.web.email') }), { target: { value: '' } });
    const typed = screen.getByRole('textbox', { name: t('mobile.premium.web.otherAddress') });
    fireEvent.change(typed, { target: { value: 'billing@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: t('mobile.premium.web.sendCode') }));
    await waitFor(() => expect(engine.calls.find(([m]) => m === 'mobile.premium.webSignIn.start')?.[1].email).toBe('billing@example.test'));
  });

  it('offers the website sign-in while a store subscription is on', async () => {
    premiumOn('apple');
    render(<Settings page="billing" onClose={() => {}} />);
    expect(await screen.findByRole('button', { name: t('mobile.premium.web.prompt') })).toBeTruthy();
  });

  it('offers no link for a website subscription', async () => {
    premiumOn('web');
    render(<Settings page="billing" onClose={() => {}} />);
    await waitFor(() => expect(engine.calls.some(([m]) => m === 'mobile.premium.devices')).toBe(true));
    expect(document.querySelector('[data-mv-manage]')).toBeNull();
    expect(document.querySelector('a[href*="stripe"], a[href*="mailvaultapp.com"]')).toBeNull();
  });

  // Desktop's Billing page: who is signed in, the plan, and when it renews or ends.
  it('a website subscription shows who is signed in, the plan and when it renews or ends', async () => {
    const end = NOW + 30 * 86_400_000;
    const web = { email: 'payer@example.test', status: 'active', interval: 'year', cancelAtPeriodEnd: false, currentPeriodEnd: end };
    // As the engine's status reaches the page (premium.js, WebSignIn).
    act(() => useMobileStore.getState().setPremium({ premium: true, source: 'web', expiresMs: end, web }));
    render(<Settings page="billing" onClose={() => {}} />);
    const account = document.querySelector('[data-mv-web-account]');
    expect(account?.textContent).toBe(t('mobile.premium.web.signedInAs', { email: 'payer@example.test' }));
    expect(document.querySelector('[data-mv-web-plan]')?.textContent).toBe(t('settings.billing.premium', { billingProfile: t('settings.billing.yearly') }));
    const renewal = document.querySelector('[data-mv-web-renewal]')?.textContent || '';
    expect(renewal.startsWith(t('settings.billing.renews', { formatDate: '' }).trim())).toBe(true);
    cleanup();
    act(() => useMobileStore.getState().setPremium({ premium: true, source: 'web', expiresMs: end, web: { ...web, cancelAtPeriodEnd: true } }));
    render(<Settings page="billing" onClose={() => {}} />);
    expect((document.querySelector('[data-mv-web-renewal]')?.textContent || '').startsWith(t('settings.billing.accessUntil', { formatDate: '' }).trim())).toBe(true);
  });

  // A store subscription can be what keeps Premium on while a website account is signed in too:
  // that account can still be signed out here.
  it('offers the website sign-out whenever a website account is signed in, store or not', async () => {
    const web = { email: 'payer@example.test', status: 'active', interval: 'month', cancelAtPeriodEnd: false, currentPeriodEnd: NOW + 86_400_000 };
    act(() => useMobileStore.getState().setPremium({ premium: true, source: 'apple', expiresMs: NOW + 86_400_000, web }));
    render(<Settings page="billing" onClose={() => {}} />);
    expect(document.querySelector('[data-mv-web-sign-out]')).toBeTruthy();
  });

  it('checks the subscription with the server on demand, as desktop\'s refresh does', async () => {
    premiumOn('web');
    engine.refresh = () => ({ premium: true, source: 'web', expiresMs: NOW + 2 * 86_400_000 });
    render(<Settings page="billing" onClose={() => {}} />);
    const button = document.querySelector('[data-mv-premium-refresh]');
    expect(button?.textContent).toBe(t('settings.billing.refreshSubscriptionStatus'));
    await act(async () => { fireEvent.click(button); });
    expect(engine.calls.find(([m]) => m === 'mobile.premium.refresh')?.[1]).toEqual({ force: true });
    await waitFor(() => expect(useMobileStore.getState().premium.expiresMs).toBe(NOW + 2 * 86_400_000));
  });

  // The desktop's QR set Premium up and signed another device out: Billing says which one.
  it('names the device a QR import signed out', async () => {
    premiumOn('web');
    engine.signinState = { email: null, active: false, found: false, replacedClient: { clientName: 'Old iPhone', platform: 'ios', lastSeenMs: 1 } };
    render(<Settings page="billing" onClose={() => {}} />);
    expect((await screen.findByText(t('mobile.premium.web.replaced', { name: 'Old iPhone' }))).textContent).toBeTruthy();
  });

  it('lists the devices, marks this phone, and removes another by its key', async () => {
    premiumOn('web');
    engine.devices = { available: true, limit: 5, devices: [PHONE, MAC] };
    engine.remove = { available: true, limit: 5, devices: [PHONE] };
    render(<Settings page="billing" onClose={() => {}} />);
    await waitFor(() => expect(deviceRows()).toHaveLength(2));
    expect(devices().textContent).toContain('2 / 5');
    expect(screen.getByText(PHONE.name).textContent).toContain(t('settings.billing.thisDeviceParen'));
    expect(removeButton(PHONE.name)).toBeNull();
    const other = deviceRows()[1];
    expect(other.parentElement.textContent).toContain('Mac');
    expect(other.textContent).toContain('v2.22.1');
    expect(other.textContent).toContain(t('settings.billing.hAgo', { hrs: 2 }));

    await act(async () => { fireEvent.click(removeButton('Mac')); });
    expect(engine.calls.filter(([m]) => m === 'mobile.premium.removeDevice')).toEqual([['mobile.premium.removeDevice', { key: 'k-mac' }]]);
    await waitFor(() => expect(deviceRows()).toHaveLength(1));
  });

  it('says why a removal failed and keeps the list', async () => {
    premiumOn('web');
    engine.devices = { available: true, limit: 5, devices: [PHONE, MAC] };
    engine.remove = fail('NETWORK');
    render(<Settings page="billing" onClose={() => {}} />);
    await waitFor(() => expect(deviceRows()).toHaveLength(2));
    await act(async () => { fireEvent.click(removeButton('Mac')); });
    expect(screen.getByRole('alert').textContent).toBe(t('mobile.error.NETWORK'));
    expect(deviceRows()).toHaveLength(2);
  });

  it('shows no device list without a website account, and a retry when the list fails', async () => {
    premiumOn('apple');
    render(<Settings page="billing" onClose={() => {}} />);
    await waitFor(() => expect(engine.calls.some(([m]) => m === 'mobile.premium.devices')).toBe(true));
    expect(document.querySelector('[data-mv-devices]')).toBeNull();
    cleanup();
    engine.devices = fail('RATE_LIMITED');
    render(<Settings page="billing" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(t('mobile.error.RATE_LIMITED')));
    engine.devices = { available: true, limit: 5, devices: [PHONE] };
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('common.retry') })); });
    await waitFor(() => expect(deviceRows()).toHaveLength(1));
  });

  it('words the last-seen time as desktop does', () => {
    expect(seenAgo(t, NOW, NOW)).toBe(t('settings.billing.justNow'));
    expect(seenAgo(t, NOW - 5 * 60_000, NOW)).toBe(t('settings.billing.mAgo', { mins: 5 }));
    expect(seenAgo(t, NOW - 3 * 86_400_000, NOW)).toBe(t('settings.billing.dAgo', { Math: 3 }));
  });
});

describe('translation report', () => {
  it('sits under the language list and opens a prefilled discussion once both texts are given', async () => {
    // Desktop's report (TranslationIssueReportView), on the Language page; the link goes out as
    // a plain https anchor, which the shell hands to the system browser.
    const opened = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function record() {
      opened.push({ href: this.href, target: this.target });
    });
    render(<Settings onClose={() => {}} page="language" />);
    const submit = () => screen.getByTestId('tr-submit');
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByTestId('tr-lang'), { target: { value: 'de' } });
    fireEvent.change(screen.getByTestId('tr-wrong'), { target: { value: 'Alle Posteingang' } });
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByTestId('tr-fix'), { target: { value: 'Alle Posteingänge' } });
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    click.mockRestore();
    expect(opened).toHaveLength(1);
    expect(opened[0].target).toBe('_blank');
    const url = new URL(opened[0].href);
    expect(url.origin + url.pathname).toBe('https://github.com/GraphicMeat/mail-vault-app/discussions/new');
    expect(url.searchParams.get('category')).toBe('bug-reports');
    expect(url.searchParams.get('title')).toBe('[i18n de] Alle Posteingang');
    expect(url.searchParams.get('body')).toContain('Alle Posteingänge');
    // Sent: the texts clear.
    expect(screen.getByTestId('tr-wrong').value).toBe('');
  });
});
