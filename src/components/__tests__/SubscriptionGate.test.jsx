// @vitest-environment jsdom
// A build an app store sells opens only with a subscription, its trial, or a login to one.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { t } from '../../i18n/index.js';

const flags = vi.hoisted(() => ({ store: true }));
vi.mock('../../utils/buildFlags', () => ({ IS_APPSTORE_BUILD: true, storeSells: () => flags.store, storeLocks: () => flags.store }));
const heard = vi.hoisted(() => ({}));
const links = vi.hoisted(() => []);
// The hook's imports of the Tauri modules come out real here, mocked or not: its bridge gets a shell instead.
vi.mock('../../services/billingActivation', async (orig) => {
  const own = await orig();
  const listen = async (name, fn) => { heard[name] = fn; return () => {}; };
  return { ...own, startActivationBridge: ({ onResult }) => own.startActivationBridge({ invoke: async () => links.splice(0), listen, onResult }) };
});
const shop = vi.hoisted(() => ({ storeProducts: vi.fn(), storePurchase: vi.fn(), storeRestore: vi.fn() }));
vi.mock('../../mobile/transport', async (orig) => ({ ...(await orig()), ...shop }));
const web = vi.hoisted(() => ({ signinStart: vi.fn(), signinWait: vi.fn(), signinVerify: vi.fn(), redeemActivation: vi.fn(), fetchSubscriptionStatus: vi.fn(), getClientInfo: vi.fn() }));
vi.mock('../../services/billingApi', async (orig) => ({ ...(await orig()), ...web }));

const { useSettingsStore } = await import('../../stores/settingsStore');
await import('../../services/workflows/bindStoreActions');
const { SubscriptionGate } = await import('../SubscriptionGate');

const YEARLY = 'com.mailvault.app.premium.yearly';
const ON = { premium: true, source: 'apple', expiresMs: Date.now() + 9e8, store: { productId: YEARLY, trial: true, autoRenew: true } };
const OFF = { premium: false, source: null, expiresMs: null };
const PLAN = { hasSubscription: true, premiumAccess: true, clientAccessGranted: true, customerId: 'cus_1', customerEmail: 'reader@example.test', status: 'active', currentPeriodEnd: new Date(Date.now() + 9e8).toISOString() };
const invoke = vi.fn();
const reload = vi.fn();
let held; // what the App Store says this account holds

beforeEach(() => {
  flags.store = true;
  held = OFF;
  for (const f of [invoke, reload, ...Object.values(shop), ...Object.values(web)]) f.mockReset();
  invoke.mockImplementation(async (command) => (command === 'store_premium_refresh' ? held : null));
  window.__TAURI__ = { core: { invoke } };
  // storePremium.js listens through the real event module.
  window.__TAURI_INTERNALS__ = { transformCallback: () => 1, invoke: async () => 1 };
  vi.stubGlobal('location', { ...window.location, reload });
  shop.storeProducts.mockResolvedValue([{ id: YEARLY, title: 'Y', price: '€59.99', priceMicros: 59_990_000, currency: 'EUR', period: 'P1Y', introOffer: { price: '€0.00', period: 'P2W', paymentMode: 'freeTrial', periodCount: 1 } }]);
  web.getClientInfo.mockResolvedValue({ clientId: 'c1', clientName: 'Mac' });
  useSettingsStore.setState({ billingProfile: null, billingEmail: '', billingLastChecked: null, billingLastPremiumEmail: null, shareGrant: null, onboardingComplete: false });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete window.__TAURI__; });

const mounted = vi.fn();
const Mail = () => { React.useEffect(() => { mounted(); }, []); return <p>mail</p>; };
const open = () => render(<SubscriptionGate><Mail /></SubscriptionGate>);

it('without a subscription nothing of the app is there, and the free trial opens it', async () => {
  mounted.mockClear();
  open();
  expect(await screen.findByText(t('gate.intro'))).toBeTruthy();
  expect(mounted).not.toHaveBeenCalled();
  shop.storePurchase.mockImplementation(async () => {
    const { takeStoreStatus } = await import('../../hooks/storePremium');
    act(() => takeStoreStatus(ON));
    return { status: 'purchased', premium: ON };
  });
  const buy = await screen.findByTestId('store-buy');
  expect(buy.textContent).toContain(t('settings.billing.startFreeTrial'));
  fireEvent.click(buy);
  expect(await screen.findByText('mail')).toBeTruthy();
  expect(reload).not.toHaveBeenCalled();
});

it('a subscriber never sees the subscribe screen, also when the plan renewed while the app was closed', async () => {
  held = ON;
  const seen = vi.fn();
  const watch = new MutationObserver(() => { if (screen.queryByTestId('subscribe-screen')) seen(); });
  watch.observe(document.body, { childList: true, subtree: true });
  open();
  expect(screen.getByTestId('subscription-checking')).toBeTruthy();
  expect(await screen.findByText('mail')).toBeTruthy();
  watch.disconnect();
  expect(seen).not.toHaveBeenCalled();
});

it('logs in with the code mailed to the address of a website plan', async () => {
  web.signinStart.mockResolvedValue({});
  web.signinVerify.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'code_wrong' })).mockResolvedValue('cus_1');
  web.fetchSubscriptionStatus.mockResolvedValue(PLAN);
  open();
  fireEvent.change(await screen.findByLabelText(t('account.emailAddress')), { target: { value: ' Reader@Example.test ' } });
  fireEvent.submit(screen.getByTestId('subscribe-login'));
  const code = await screen.findByLabelText(t('settings.billing.code'));
  const [address, , ref] = web.signinStart.mock.calls[0];
  expect(address).toBe('reader@example.test');
  fireEvent.change(code, { target: { value: '111111' } });
  fireEvent.submit(screen.getByTestId('subscribe-login'));
  expect(await screen.findByText(t('settings.billing.codeWrong'))).toBeTruthy();
  fireEvent.change(screen.getByLabelText(t('settings.billing.code')), { target: { value: '493817' } });
  fireEvent.submit(screen.getByTestId('subscribe-login'));
  expect(await screen.findByText('mail')).toBeTruthy();
  expect(web.signinVerify).toHaveBeenLastCalledWith('reader@example.test', '493817', [ref]);
  expect(web.fetchSubscriptionStatus).toHaveBeenLastCalledWith(expect.objectContaining({ customerId: 'cus_1', clientId: 'c1', register: true }));
  expect(useSettingsStore.getState().billingEmail).toBe('reader@example.test');
});

// The mail's link opens the app: nothing to type.
it('the link in the mail logs in by itself, and an old one says so', async () => {
  const link = 'mailvault://activate?token=abcdefghijklmnopabcdefghijklmnop';
  // It launched the app, and is spent before the screen is there.
  links.push(link);
  web.redeemActivation.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 410 })).mockResolvedValue({ customerId: 'cus_1', customerEmail: 'reader@example.test' });
  web.fetchSubscriptionStatus.mockResolvedValue(PLAN);
  open();
  expect(await screen.findByText(t('gate.linkExpired'))).toBeTruthy();
  web.signinStart.mockResolvedValue({});
  fireEvent.change(screen.getByLabelText(t('account.emailAddress')), { target: { value: 'reader@example.test' } });
  fireEvent.submit(screen.getByTestId('subscribe-login'));
  expect(await screen.findByText(t('gate.mailSent', { email: 'reader@example.test' }))).toBeTruthy();
  expect(screen.queryByText(t('gate.linkExpired'))).toBeNull();
  links.push(link);
  act(() => heard['activation-open']());
  expect(await screen.findByText('mail')).toBeTruthy();
  expect(web.signinVerify).not.toHaveBeenCalled();
  expect(useSettingsStore.getState().billingEmail).toBe('reader@example.test');
});

it('the mail opened on another device logs this one in, which says who it is', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  web.signinStart.mockResolvedValue({ ref: 'K7Q2' });
  web.signinWait.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null).mockResolvedValue('cus_1');
  web.fetchSubscriptionStatus.mockResolvedValue(PLAN);
  open();
  fireEvent.change(await screen.findByLabelText(t('account.emailAddress')), { target: { value: 'reader@example.test' } });
  fireEvent.submit(screen.getByTestId('subscribe-login'));
  expect(await screen.findByText('K7Q2')).toBeTruthy();
  expect(web.signinWait).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(8500));
  expect(web.signinWait.mock.calls).toEqual([[['K7Q2']], [['K7Q2']]]);
  expect(screen.queryByText('mail')).toBeNull();
  // Back from the mail app it asks at once.
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(await screen.findByText('mail')).toBeTruthy();
  await vi.advanceTimersByTimeAsync(9000);
  expect(web.signinWait).toHaveBeenCalledTimes(3);
  expect(web.fetchSubscriptionStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ customerId: 'cus_1', register: true }));
  vi.useRealTimers();
});

it('a login without an active plan stays on the subscribe screen and says why', async () => {
  web.signinStart.mockResolvedValue({});
  web.signinVerify.mockResolvedValue('cus_1');
  web.fetchSubscriptionStatus.mockResolvedValue({ ...PLAN, premiumAccess: false, clientAccessGranted: false, status: 'canceled' });
  open();
  fireEvent.change(await screen.findByLabelText(t('account.emailAddress')), { target: { value: 'reader@example.test' } });
  fireEvent.submit(screen.getByTestId('subscribe-login'));
  fireEvent.change(await screen.findByLabelText(t('settings.billing.code')), { target: { value: '493817' } });
  fireEvent.submit(screen.getByTestId('subscribe-login'));
  expect(await screen.findByText(t('settings.billing.subscriptionEnded'))).toBeTruthy();
  expect(screen.queryByText('mail')).toBeNull();
});

it('closes the app when the plan ends, and starts it over when it is back', async () => {
  const { takeStoreStatus } = await import('../../hooks/storePremium');
  held = ON;
  open();
  await screen.findByText('mail');
  useSettingsStore.setState({ onboardingComplete: true });
  act(() => takeStoreStatus(OFF));
  expect(screen.queryByText('mail')).toBeNull();
  expect(await screen.findByText(t('gate.returning'))).toBeTruthy();
  act(() => takeStoreStatus(ON));
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
});

it('asks the website again about an old answer: a plan that ended there locks too', async () => {
  useSettingsStore.setState({ billingProfile: PLAN, billingEmail: 'reader@example.test', billingLastChecked: Date.now() - 13 * 3_600_000 });
  web.fetchSubscriptionStatus.mockResolvedValue({ ...PLAN, status: 'canceled', premiumAccess: false, clientAccessGranted: false });
  open();
  expect(screen.getByText('mail')).toBeTruthy();
  expect(await screen.findByTestId('subscribe-screen')).toBeTruthy();
  expect(web.fetchSubscriptionStatus.mock.calls[0][0].register).toBeUndefined();
});

it('the website build keeps its free version', () => {
  flags.store = false;
  open();
  expect(screen.getByText('mail')).toBeTruthy();
});
