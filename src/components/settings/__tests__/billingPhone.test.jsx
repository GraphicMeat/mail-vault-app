// @vitest-environment jsdom
// Billing on the phone: the engine holds the website account (preview/billing.js), so a profile has no
// customer id. Billing took that for an old sign-in by address and asked for a code again.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { t } from '../../../i18n/index.js';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('../../../mobile/transport', async (orig) => ({ ...(await orig()), daemonCall: rpc }));
vi.mock('../../../services/api', () => ({ sendNotification: vi.fn() }));

const { useSettingsStore, hasPremiumAccess } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');
await import('../../../services/workflows/bindStoreActions');
const { BillingSettings } = await import('../BillingSettings');

const EMAIL = 'reader@example.test';
const ON = { premium: true, source: 'web', expiresMs: Date.now() + 9e8, web: { email: EMAIL, status: 'active', interval: 'year', cancelAtPeriodEnd: false, currentPeriodEnd: Date.now() + 9e8 } };
const OFF = { premium: false, source: null, expiresMs: null };
let engine;
beforeEach(() => {
  vi.stubEnv('ARIA_PHONE', 'true');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  engine = OFF;
  rpc.mockReset().mockImplementation(async (method) => {
    if (method === 'mobile.premium.webSignIn.verify') engine = ON;
    if (method === 'mobile.premium.webSignOut') engine = OFF;
    return method === 'mobile.premium.devices' ? { available: false } : engine;
  });
  useMailStore.setState({ accounts: [{ id: 'a1', email: EMAIL }] });
  useSettingsStore.setState({ billingProfile: null, billingEmail: '', billingLastChecked: null, shareGrant: null });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const premium = () => hasPremiumAccess(useSettingsStore.getState().billingProfile);

it('signs in with the mailed code and out again, all through the engine', async () => {
  render(<BillingSettings />);
  fireEvent.click(screen.getByText(t('settings.billing.signPremium')));
  fireEvent.change(await screen.findByLabelText(t('settings.billing.code')), { target: { value: '493817' } });
  fireEvent.submit(screen.getByTestId('billing-code-form'));
  await waitFor(() => expect(premium()).toBe(true));
  expect(screen.queryByText(t('settings.billing.manageNeedsCode'))).toBeNull();
  expect(screen.queryByTestId('billing-code-form')).toBeNull();

  fireEvent.click(screen.getByText(t('settings.billing.signOutPremiumDevice')));
  const buttons = await waitFor(() => {
    const all = screen.getAllByRole('button').filter((b) => b.closest('[role="dialog"],[role="alertdialog"]'));
    expect(all.length).toBeGreaterThan(0);
    return all;
  });
  fireEvent.click(buttons.at(-1));
  await waitFor(() => expect(premium()).toBe(false));
  expect(rpc).toHaveBeenCalledWith('mobile.premium.webSignOut', {});
});
