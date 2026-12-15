// @vitest-environment jsdom
/**
 * After "Sign In to Premium" mails the code, the daemon watches this account's Inbox and Spam
 * for it (signinCodeWatch -> message.signin_watch.*) and, when it arrives, Billing fills it in
 * and signs in: no typing. The watch outlives the window: closing or detaching Settings keeps
 * it, and the Billing that opens next picks it up.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../../../services/api', () => ({ sendNotification: vi.fn().mockResolvedValue(undefined) }));
const billing = {
  fetchSubscriptionStatus: vi.fn(),
  fetchPricing: vi.fn().mockResolvedValue({ currency: 'eur', plans: [] }),
  createCheckoutSession: vi.fn(),
  createPortalSession: vi.fn(),
  unregisterBillingClient: vi.fn(),
  signinStart: vi.fn().mockResolvedValue({ ok: true }),
  signinVerify: vi.fn().mockResolvedValue('cus_9'),
  openInBrowser: vi.fn(),
  getClientInfo: vi.fn().mockResolvedValue({ clientId: 'client-1', clientName: 'Mac', platform: 'macos', appVersion: '2.25.1', osVersion: '26' }),
  isBillingRateLimited: () => false,
  getBillingRateLimitedUntil: () => 0,
  BillingRateLimitError: class BillingRateLimitError extends Error {},
};
vi.mock('../../../services/billingApi', () => billing);
let tellWindows = () => {};
const watch = {
  startSigninWatch: vi.fn().mockResolvedValue(undefined),
  stopSigninWatch: vi.fn().mockResolvedValue(undefined),
  signinWatchStatus: vi.fn().mockResolvedValue(null),
  claimSigninCode: vi.fn().mockResolvedValue(null),
  onSigninWatch: vi.fn((cb) => { tellWindows = cb; return () => {}; }),
  // The real one draws at random; distinct valid refs stand in for it.
  newRequestRef: (() => { let n = 0; return () => ['K7Q2', 'AB3C', 'ZZ99', 'M2N3'][n++ % 4]; })(),
};
vi.mock('../../../services/workflows/signinCodeWatch', () => watch);
vi.mock('../../../services/workflows/billingSeat', () => ({ refreshAddressSignIn: vi.fn().mockResolvedValue(null) }));

const { useSettingsStore, hasPremiumAccess } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');
await import('../../../services/workflows/bindStoreActions');
const { BillingSettings } = await import('../BillingSettings');

beforeEach(() => {
  vi.clearAllMocks();
  watch.signinWatchStatus.mockResolvedValue(null);
  watch.claimSigninCode.mockResolvedValue(null);
  useMailStore.setState({ accounts: [{ id: 'a1', email: 'payer@mock.test' }] });
  useSettingsStore.setState({ billingProfile: null, billingEmail: '', billingLastChecked: null, billingCodeSignInNeeded: false, shareGrant: null });
  billing.fetchSubscriptionStatus.mockResolvedValue({
    customerId: 'cus_9', customerEmail: 'payer@mock.test', hasSubscription: true, status: 'active',
    premiumAccess: true, clientAccessGranted: true, activeClients: [],
  });
});
afterEach(cleanup);

const addressSignedIn = () => useSettingsStore.setState({
  billingEmail: 'payer@mock.test',
  billingProfile: { customerId: null, customerEmail: 'payer@mock.test', hasSubscription: true, status: 'active', premiumAccess: true, clientAccessGranted: true, activeClients: [] },
  billingLastChecked: Date.now(),
});

async function codeArrives(code = '806375') {
  watch.claimSigninCode.mockResolvedValueOnce(code);
  await tellWindows({ email: 'payer@mock.test', state: 'found' });
}

describe('Billing code sign-in fills the code in', () => {
  it('signs in with the code the daemon found in the mail', async () => {
    render(<BillingSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Sign In to Premium/i }));
    await screen.findByTestId('billing-code-form');
    expect(watch.startSigninWatch).toHaveBeenCalledWith(expect.objectContaining({ email: 'payer@mock.test', since: expect.any(Number), startedAt: expect.any(Number) }));
    screen.getByText(/checking your Inbox and Spam/i);

    await codeArrives();
    await waitFor(() => expect(billing.signinVerify).toHaveBeenCalledWith('payer@mock.test', '806375', expect.any(Array)));
    expect(watch.claimSigninCode).toHaveBeenCalledWith('payer@mock.test');
    await waitFor(() => expect(hasPremiumAccess(useSettingsStore.getState().billingProfile)).toBe(true));
    expect(billing.fetchSubscriptionStatus).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cus_9' }));
  });

  it('stops watching when the code form is cancelled', async () => {
    render(<BillingSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Sign In to Premium/i }));
    await screen.findByTestId('billing-code-form');
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));
    expect(watch.stopSigninWatch).toHaveBeenCalled();
  });

  it('keeps watching when Settings closes or moves to its own window', async () => {
    const { unmount } = render(<BillingSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Sign In to Premium/i }));
    await screen.findByTestId('billing-code-form');
    unmount();
    expect(watch.stopSigninWatch).not.toHaveBeenCalled();
  });

  it('a Billing opened while the code is on its way shows the code form and signs in with it', async () => {
    const now = Date.now();
    watch.signinWatchStatus.mockResolvedValue({ email: 'payer@mock.test', since: now - 60_000, startedAt: now - 30_000, active: true, found: false });
    render(<BillingSettings />);
    await screen.findByTestId('billing-code-form');
    screen.getByText(/checking your Inbox and Spam/i);
    expect(watch.startSigninWatch).not.toHaveBeenCalled();
    await codeArrives();
    await waitFor(() => expect(billing.signinVerify).toHaveBeenCalledWith('payer@mock.test', '806375', expect.any(Array)));
  });

  it('a Billing opened after the code arrived signs in with it', async () => {
    const now = Date.now();
    watch.signinWatchStatus.mockResolvedValue({ email: 'payer@mock.test', since: now - 60_000, startedAt: now - 60_000, active: false, found: true });
    watch.claimSigninCode.mockResolvedValue('806375');
    render(<BillingSettings />);
    await waitFor(() => expect(billing.signinVerify).toHaveBeenCalledWith('payer@mock.test', '806375', expect.any(Array)));
  });

  it('stops saying it is looking once the 10 minutes are up, and keeps the form for typing', async () => {
    render(<BillingSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Sign In to Premium/i }));
    await screen.findByTestId('billing-code-form');
    screen.getByText(/checking your Inbox and Spam/i);
    await act(async () => { await tellWindows({ email: 'payer@mock.test', state: 'expired' }); });
    expect(screen.queryByText(/checking your Inbox and Spam/i)).toBeNull();
    screen.getByTestId('billing-code-form');
  });

  it('a code the other window claimed is not tried here', async () => {
    render(<BillingSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Sign In to Premium/i }));
    await screen.findByTestId('billing-code-form');
    await tellWindows({ email: 'payer@mock.test', state: 'found' });
    await waitFor(() => expect(watch.claimSigninCode).toHaveBeenCalled());
    expect(billing.signinVerify).not.toHaveBeenCalled();
  });

  it('Premium sign-out stops the watch', async () => {
    addressSignedIn();
    render(<BillingSettings />);
    fireEvent.click(screen.getByRole('button', { name: /Email me a code/i }));
    await screen.findByTestId('billing-code-form');
    fireEvent.click(screen.getByRole('button', { name: /Sign out/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Sign Out$/ }));
    await waitFor(() => expect(watch.stopSigninWatch).toHaveBeenCalled());
  });

  // A 2.25.0 address sign-in stays signed in, but the billing portal and the device list need
  // the Stripe id: Billing offers the code for those instead of a Manage button that fails.
  it('a computer signed in by address gets the code offer for managing its plan', async () => {
    addressSignedIn();
    render(<BillingSettings />);
    screen.getByText(/manage your plan or devices here/i);
    fireEvent.click(screen.getByRole('button', { name: /Email me a code/i }));
    await waitFor(() => expect(billing.signinStart).toHaveBeenCalledWith('payer@mock.test', expect.anything(), expect.any(String)));
    await screen.findByTestId('billing-code-form');
  });

  // A focus refresh just before the code arrives must not swallow the sign-in with its
  // cooldown: the code is spent by then, and the user would be left signed out, silently.
  it('signs in with a fresh code even right after a refresh', async () => {
    addressSignedIn();
    render(<BillingSettings />);
    fireEvent.click(screen.getByRole('button', { name: /Email me a code/i }));
    await screen.findByTestId('billing-code-form');
    window.dispatchEvent(new Event('focus'));
    await codeArrives();
    await waitFor(() => expect(billing.fetchSubscriptionStatus).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cus_9' })));
    await waitFor(() => expect(useSettingsStore.getState().billingProfile?.customerId).toBe('cus_9'));
  });

  it('after Send a new code, still reads the mail sent for the first request', async () => {
    render(<BillingSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Sign In to Premium/i }));
    await screen.findByTestId('billing-code-form');
    const first = watch.startSigninWatch.mock.calls.at(-1)[0];
    await new Promise(r => setTimeout(r, 5));
    fireEvent.click(screen.getByRole('button', { name: /Send a new code/i }));
    await waitFor(() => expect(billing.signinStart).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(watch.startSigninWatch.mock.calls.at(-1)[0].startedAt).toBeGreaterThan(first.since));
    expect(watch.startSigninWatch.mock.calls.at(-1)[0].since).toBe(first.since);
  });

  // Several devices can wait for a code for one address: each request carries a ref of its own,
  // the watch reads only mail naming one of this computer's refs, and verify names them, so the
  // server never takes another device's code here (nor spends it).
  it('names each request, watches and verifies with this computer\'s refs only', async () => {
    const REF = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
    render(<BillingSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Sign In to Premium/i }));
    await screen.findByTestId('billing-code-form');
    const first = billing.signinStart.mock.calls[0][2];
    expect(first).toMatch(REF);
    expect(watch.startSigninWatch.mock.calls.at(-1)[0].requestIds).toEqual([first]);
    fireEvent.click(screen.getByRole('button', { name: /Send a new code/i }));
    await waitFor(() => expect(billing.signinStart).toHaveBeenCalledTimes(2));
    const second = billing.signinStart.mock.calls[1][2];
    expect(second).toMatch(REF);
    expect(second).not.toBe(first);
    await waitFor(() => expect(watch.startSigninWatch.mock.calls.at(-1)[0].requestIds).toEqual([first, second]));
    await codeArrives();
    await waitFor(() => expect(billing.signinVerify).toHaveBeenCalledWith('payer@mock.test', '806375', [first, second]));
  });

  it('a Billing reopened after the code arrived verifies with the refs the watch kept', async () => {
    const now = Date.now();
    watch.signinWatchStatus.mockResolvedValue({ email: 'payer@mock.test', since: now - 60_000, startedAt: now - 60_000, active: false, found: true, requestIds: ['K7Q2'] });
    watch.claimSigninCode.mockResolvedValue('806375');
    render(<BillingSettings />);
    await waitFor(() => expect(billing.signinVerify).toHaveBeenCalledWith('payer@mock.test', '806375', ['K7Q2']));
  });

  // Each request's code works 10 minutes from its own start: a code asked for 6 minutes after the
  // first stays live after the first expired, and the watch still reads its mail.
  it('keeps each request for its own 10 minutes', async () => {
    const MIN = 60_000;
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      render(<BillingSettings />);
      fireEvent.click(await screen.findByRole('button', { name: /Sign In to Premium/i }));
      await screen.findByTestId('billing-code-form');
      now += 6 * MIN;
      fireEvent.click(screen.getByRole('button', { name: /Send a new code/i }));
      await waitFor(() => expect(billing.signinStart).toHaveBeenCalledTimes(2));
      const second = billing.signinStart.mock.calls[1][2];
      now += 5 * MIN;
      fireEvent.click(screen.getByRole('button', { name: /Send a new code/i }));
      await waitFor(() => expect(billing.signinStart).toHaveBeenCalledTimes(3));
      const third = billing.signinStart.mock.calls[2][2];
      await waitFor(() => expect(watch.startSigninWatch).toHaveBeenCalledTimes(3));
      const ask = watch.startSigninWatch.mock.calls[2][0];
      expect(ask.requestIds).toEqual([second, third]);
      expect(ask.since).toBe(now - 5 * MIN);
    } finally {
      clock.mockRestore();
    }
  });
});

