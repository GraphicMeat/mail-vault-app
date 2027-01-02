// @vitest-environment jsdom
// The build sold on the website: a plan that ended, or a computer removed from it, is noticed without
// Billing ever being opened.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import React from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';

vi.mock('../../services/billingActivation', () => ({ announceActivation: vi.fn(), startActivationBridge: () => ({ stop() {} }) }));
vi.mock('../../stores/focusStore', async (real) => ({ ...(await real()), notify: vi.fn() }));
const { usePremiumBridges } = await import('../usePremiumBridges');
const { notify } = await import('../../stores/focusStore');
const { hasPremiumAccess, useSettingsStore } = await import('../../stores/settingsStore');

const DAY = 864e5;
const profile = { customerId: 'cus_1', customerEmail: 'a@example.com', hasSubscription: true, status: 'active', premiumAccess: true, clientAccessGranted: true, currentPeriodEnd: new Date(Date.now() - 200 * DAY).toISOString() };
const premium = () => hasPremiumAccess(useSettingsStore.getState().billingProfile);
const settle = () => act(async () => { await new Promise((r) => { setTimeout(r, 50); }); });
let asked;
let answer;
beforeEach(async () => {
  await useSettingsStore.persist.rehydrate();
  asked = [];
  notify.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (url) => { asked.push(new URL(url)); return answer(); }));
  useSettingsStore.setState({ billingEmail: 'a@example.com', billingProfile: profile, billingLastChecked: Date.now() - 200 * DAY });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('ends Premium at the start, says so, and takes no device seat by asking', async () => {
  answer = () => new Response(JSON.stringify({ ...profile, status: 'canceled', premiumAccess: false, clientAccessGranted: false }), { status: 200 });
  renderHook(() => usePremiumBridges());
  await settle();
  expect(premium()).toBe(false);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(asked).toHaveLength(1);
  expect(asked[0].searchParams.get('register')).toBeNull();
});

it('keeps Premium while the server cannot be reached, and does not ask at every return', async () => {
  answer = () => { throw new TypeError('offline'); };
  renderHook(() => usePremiumBridges());
  await settle();
  const first = asked.length;
  expect(first).toBeGreaterThan(0);
  window.dispatchEvent(new Event('focus'));
  await settle();
  expect(premium()).toBe(true);
  expect(asked).toHaveLength(first);
  expect(notify).not.toHaveBeenCalled();
});
