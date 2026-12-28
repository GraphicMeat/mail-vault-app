// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../utils/buildFlags', () => ({ IS_APPSTORE_BUILD: true, storeSells: () => true }));
const { refreshStorePremium, takeStoreStatus, watchStorePremium } = await import('../storePremium');
const { hasPremiumAccess, useSettingsStore } = await import('../../stores/settingsStore');

const END = Date.now() + 86_400_000;
const on = { premium: true, source: 'apple', expiresMs: END, store: { productId: 'com.mailvault.app.premium.yearly', trial: true, autoRenew: false } };
const off = { premium: false, source: null, expiresMs: null };
const profile = () => useSettingsStore.getState().billingProfile;
const invoke = vi.fn();

beforeEach(() => {
  useSettingsStore.setState({ billingProfile: null });
  invoke.mockReset();
  window.__TAURI__ = { core: { invoke } };
});

it('a store subscription is the billing profile until the store holds none', () => {
  takeStoreStatus(on);
  expect(profile()).toMatchObject({ store: 'apple', status: 'trialing', interval: 'year', cancelAtPeriodEnd: true, currentPeriodEnd: END });
  expect(hasPremiumAccess(profile())).toBe(true);
  takeStoreStatus(off);
  expect(hasPremiumAccess(profile())).toBe(false);
});

it('leaves a website plan alone, on and off', () => {
  const web = { hasSubscription: true, premiumAccess: true, clientAccessGranted: true, customerId: 'cus_1' };
  useSettingsStore.setState({ billingProfile: web });
  takeStoreStatus(on);
  takeStoreStatus(off);
  expect(profile()).toMatchObject(web);
  // One that lost its seat or ended does not stand in the way of the store's.
  useSettingsStore.setState({ billingProfile: { ...web, clientAccessGranted: false } });
  takeStoreStatus(on);
  expect(profile().store).toBe('apple');
});

it('no answer changes nothing, and the next return asks again', async () => {
  takeStoreStatus(on);
  invoke.mockRejectedValue({ code: 'INTERNAL', message: 'x' });
  await refreshStorePremium({ now: true });
  expect(profile().store).toBe('apple');
  invoke.mockResolvedValue(off);
  await refreshStorePremium();
  expect(profile().store).toBeUndefined();
  // Answered: not again at once.
  await refreshStorePremium();
  expect(invoke.mock.calls.filter(([cmd]) => cmd === 'store_premium_refresh')).toHaveLength(2);
});

it('watches from the start and hears a renewal', async () => {
  invoke.mockResolvedValue(off);
  let heard;
  const unlisten = vi.fn();
  const stop = watchStorePremium({ listen: async (name, fn) => { expect(name).toBe('store-premium-changed'); heard = fn; return unlisten; } });
  expect(invoke).toHaveBeenCalledWith('store_premium_refresh');
  heard({ payload: on });
  expect(profile().store).toBe('apple');
  stop();
  await vi.waitFor(() => expect(unlisten).toHaveBeenCalled());
});
