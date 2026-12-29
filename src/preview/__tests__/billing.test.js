// @vitest-environment jsdom
import { beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useSettingsStore, hasPremiumAccess } from '../../stores/settingsStore';
import { watchPremium } from '../billing';
import * as api from '../../services/billingApi';

// Premium on the phone is the engine's: bought in the store, signed in, or brought by a desktop's
// QR code. The page never read it, so nothing it unlocks opened, and the notes about Premium stayed
// away from a phone whose plan was over.
const DAY = 86_400_000;
const web = (over = {}) => ({ email: 'reader@example.test', status: 'active', interval: 'year', cancelAtPeriodEnd: false, currentPeriodEnd: Date.now() + 30 * DAY, ...over });
const ON = { premium: true, source: 'web', expiresMs: Date.now() + 30 * DAY, web: web() };
const OFF = { premium: false, source: null, expiresMs: null };
const ENDED = { ...OFF, web: web({ status: 'canceled', currentPeriodEnd: Date.now() - 2 * DAY }) };
const DEVICES = { available: true, limit: 5, devices: [
  { key: 'k-phone', name: 'MailVault for iPhone', platform: 'ios', appVersion: '2.28.0', lastSeenMs: 1000, current: true },
  { key: 'k-mac', name: 'Mac', platform: 'macos', appVersion: '2.28.0', lastSeenMs: 2000, current: false }] };

const calls = [];
const answers = {};
const refuse = (code) => () => { throw { code, message: code }; };
const premium = () => hasPremiumAccess(useSettingsStore.getState().billingProfile);
let invoke;
beforeAll(() => {
  installMockEngine();
  invoke = window.__TAURI__.core.invoke;
});
beforeEach(() => {
  vi.stubEnv('ARIA_PHONE', 'true');
  calls.length = 0;
  for (const key of Object.keys(answers)) delete answers[key];
  Object.assign(answers, { status: () => OFF, refresh: () => OFF, devices: () => DEVICES });
  window.__TAURI__.core.invoke = async (command, args) => {
    const method = args?.method?.startsWith('mobile.premium.') && args.method.slice('mobile.premium.'.length);
    if (command !== 'daemon_rpc' || !method) return invoke(command, args);
    calls.push([method, args.params]);
    return answers[method](args.params);
  };
  useSettingsStore.setState({ billingProfile: null, billingEmail: '', billingLastChecked: null });
});
afterEach(() => vi.unstubAllEnvs());

it('opens with the Premium the engine holds, and asks the server again', async () => {
  answers.status = answers.refresh = () => ON;
  await watchPremium();
  expect(premium()).toBe(true);
  expect(useSettingsStore.getState().billingEmail).toBe('reader@example.test');
  expect(useSettingsStore.getState().billingProfile).toMatchObject({ status: 'active', interval: 'year', cancelAtPeriodEnd: false });
  expect(calls.map(([m]) => m)).toEqual(['status', 'refresh']);
  expect(calls[1][1]).toEqual({});
});

it('a plan that ended leaves the app free and signed out, its end known', async () => {
  answers.status = () => ON;
  answers.refresh = () => ENDED;
  await watchPremium();
  expect(premium()).toBe(false);
  expect(useSettingsStore.getState().billingEmail).toBe('');
  expect(useSettingsStore.getState().billingProfile).toMatchObject({ hasSubscription: true, status: 'canceled' });
});

it('keeps what the engine holds when the server cannot be asked', async () => {
  answers.status = () => ON;
  answers.refresh = refuse('NETWORK');
  await watchPremium();
  expect(premium()).toBe(true);
});

it('follows a purchase, or a QR import checked later, while the app is open', async () => {
  await watchPremium();
  expect(premium()).toBe(false);
  window.__MV_MOCK.emit('mobile.premium.changed', { premium: true, source: 'apple', expiresMs: Date.now() + DAY });
  expect(premium()).toBe(true);
  // Bought in the store: no website account is signed in.
  expect(useSettingsStore.getState().billingEmail).toBe('');
  window.__MV_MOCK.emit('mobile.premium.changed', OFF);
  expect(premium()).toBe(false);
});

it('signs in through the engine, which keeps the account', async () => {
  answers['webSignIn.start'] = () => ({ ok: true });
  answers['webSignIn.verify'] = () => ON;
  answers.refresh = () => ON;
  await api.signinStart('reader@example.test', 'de', 'AB12');
  expect(calls.at(-1)).toEqual(['webSignIn.start', { email: 'reader@example.test', lang: 'de' }]);
  expect(await api.signinVerify('reader@example.test', '493817', ['AB12'])).toBeTruthy();
  expect(calls.at(-1)).toEqual(['webSignIn.verify', { email: 'reader@example.test', code: '493817' }]);
  const profile = await api.fetchSubscriptionStatus({ email: 'reader@example.test' });
  expect(hasPremiumAccess(profile)).toBe(true);
  expect(profile.customerEmail).toBe('reader@example.test');
  expect(profile.activeClients.map((c) => [c.clientId, c.clientName])).toEqual([['k-phone', 'MailVault for iPhone'], ['k-mac', 'Mac']]);
  expect(profile).toMatchObject({ currentClientId: 'k-phone', clientLimit: 5, activeClientCount: 2 });
});

it('says a wrong and an expired code as Billing knows them', async () => {
  answers['webSignIn.verify'] = refuse('CODE_WRONG');
  await expect(api.signinVerify('a@b.test', '1')).rejects.toMatchObject({ code: 'code_wrong' });
  answers['webSignIn.verify'] = refuse('CODE_EXPIRED');
  await expect(api.signinVerify('a@b.test', '1')).rejects.toMatchObject({ code: 'code_expired' });
  answers['webSignIn.start'] = refuse('RATE_LIMITED');
  await expect(api.signinStart('a@b.test')).rejects.toBeInstanceOf(api.BillingRateLimitError);
  answers.refresh = refuse('NETWORK');
  await expect(api.fetchSubscriptionStatus({ email: 'a@b.test' })).rejects.toThrow(/reach/i);
});

it('a phone that lost its place reads as Premium that is not on here', async () => {
  answers.refresh = refuse('DEVICE_REPLACED');
  const profile = await api.fetchSubscriptionStatus({ email: 'a@b.test' });
  expect(profile).toMatchObject({ hasSubscription: true, premiumAccess: true, clientAccessGranted: false });
  expect(hasPremiumAccess(profile)).toBe(false);
});

it('removes another device by its key, and this one by signing out', async () => {
  answers.removeDevice = () => ({ ...DEVICES, devices: DEVICES.devices.slice(0, 1) });
  answers.webSignOut = () => OFF;
  expect(await api.unregisterBillingClient({ clientId: 'k-mac' })).toMatchObject({ activeClientCount: 1 });
  expect(calls.at(-1)).toEqual(['removeDevice', { key: 'k-mac' }]);
  await api.unregisterBillingClient({ clientId: (await api.getClientInfo()).clientId });
  expect(calls.at(-1)[0]).toBe('webSignOut');
});

// The link in the sign-in mail: nothing to type, and the engine keeps the customer.
it('a sign-in link signs in through the engine', async () => {
  const { activateWithToken } = await import('../../services/billingActivation');
  answers['webSignIn.verify'] = () => ON;
  answers.refresh = () => ON;
  expect(await activateWithToken('abcdefghijklmnopabcdefghijklmnop')).toMatchObject({ ok: true });
  expect(calls[0]).toEqual(['webSignIn.verify', { token: 'abcdefghijklmnopabcdefghijklmnop' }]);
  expect(premium()).toBe(true);
  expect(useSettingsStore.getState().billingEmail).toBe('reader@example.test');
  for (const [code, reason] of [['CODE_EXPIRED', 'expired'], ['NETWORK', 'unreachable']]) {
    answers['webSignIn.verify'] = refuse(code);
    expect(await activateWithToken('abcdefghijklmnopabcdefghijklmnop')).toEqual({ ok: false, reason });
  }
});

// The mail opened on the computer: its button there signs this phone in.
it('the mail opened on another device signs in through the engine', async () => {
  answers['webSignIn.start'] = () => ({ ok: true, ref: 'K7Q2' });
  expect((await api.signinStart('reader@example.test', 'en', 'ZZZZ')).ref).toBe('K7Q2');
  answers['webSignIn.wait'] = () => ({ waiting: true });
  expect(await api.signinWait(['K7Q2'])).toBe(null);
  answers['webSignIn.wait'] = refuse('NETWORK');
  await expect(api.signinWait(['K7Q2'])).rejects.toThrow();
  answers['webSignIn.wait'] = () => ({ ...ON, replacedClient: { clientName: 'Old iPhone' } });
  answers.refresh = () => ON;
  const customerId = await api.signinWait(['K7Q2']);
  expect(customerId).toBeTruthy();
  expect(await api.fetchSubscriptionStatus({ customerId })).toMatchObject({ premiumAccess: true, replacedClient: { clientName: 'Old iPhone' } });
  answers['webSignIn.wait'] = refuse('DEVICE_REPLACED');
  expect(await api.signinWait(['K7Q2'])).toBe(customerId);
});
