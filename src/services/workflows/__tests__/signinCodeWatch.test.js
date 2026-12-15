// @vitest-environment jsdom
/**
 * The Premium sign-in code is read out of the user's own mail and filled in for them. The
 * daemon does the looking (message.signin_watch.*, src-daemon/src/signin_watch.rs); the app
 * only says which of its accounts receive the address, aliases included.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const api = {
  signinWatchStart: vi.fn().mockResolvedValue({ watching: true }),
  signinWatchStop: vi.fn().mockResolvedValue({ stopped: true }),
  signinWatchStatus: vi.fn().mockResolvedValue(null),
  signinWatchClaim: vi.fn().mockResolvedValue({ code: '806375' }),
};
vi.mock('../../api', () => api);
let heard;
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (name, cb) => { heard = { name, cb }; return () => { heard = null; }; }) }));

const { useMailStore } = await import('../../../stores/mailStore');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { startSigninWatch, stopSigninWatch, signinWatchStatus, claimSigninCode, onSigninWatch, newRequestRef } = await import('../signinCodeWatch');

const PAYER = { id: 'a1', email: 'payer@mock.test' };
const OTHER = { id: 'a2', email: 'other@mock.test' };

beforeEach(() => {
  vi.clearAllMocks();
  useMailStore.setState({ accounts: [PAYER, OTHER] });
  useSettingsStore.setState({ aliases: {}, sendAsAddresses: {} });
});

describe('signinCodeWatch', () => {
  it('hands the daemon only the accounts that receive the address', async () => {
    await startSigninWatch({ email: 'payer@mock.test', since: 1, startedAt: 2 });
    expect(api.signinWatchStart).toHaveBeenCalledWith({ email: 'payer@mock.test', since: 1, startedAt: 2, accounts: [PAYER], requestIds: [] });
  });

  it('looks in the account an alias belongs to', async () => {
    useSettingsStore.setState({ aliases: { a2: [{ address: 'shop@mock.test' }] } });
    await startSigninWatch({ email: 'Shop@mock.test', since: 1, startedAt: 1 });
    expect(api.signinWatchStart.mock.calls[0][0].accounts).toEqual([OTHER]);
  });

  it('starts nothing for an address no account receives', async () => {
    await startSigninWatch({ email: 'nobody@mock.test', since: 1, startedAt: 1 });
    expect(api.signinWatchStart).not.toHaveBeenCalled();
  });

  it('stops, reads the status and claims through the daemon, and never throws', async () => {
    await stopSigninWatch();
    expect(api.signinWatchStop).toHaveBeenCalled();
    expect(await claimSigninCode('payer@mock.test')).toBe('806375');
    expect(api.signinWatchClaim).toHaveBeenCalledWith('payer@mock.test');
    api.signinWatchStatus.mockRejectedValueOnce(new Error('daemon down'));
    expect(await signinWatchStatus()).toBeNull();
    api.signinWatchClaim.mockRejectedValueOnce(new Error('daemon down'));
    expect(await claimSigninCode('payer@mock.test')).toBeNull();
  });

  it('passes on what the daemon tells every window', async () => {
    const cb = vi.fn();
    const stop = onSigninWatch(cb);
    await vi.waitFor(() => expect(heard?.name).toBe('signin-code-watch'));
    heard.cb({ payload: { email: 'payer@mock.test', state: 'found' } });
    expect(cb).toHaveBeenCalledWith({ email: 'payer@mock.test', state: 'found' });
    stop();
    await vi.waitFor(() => expect(heard).toBeNull());
  });

  it('names the requests whose mail it may read', async () => {
    await startSigninWatch({ email: 'payer@mock.test', since: 1, startedAt: 2, requestIds: ['K7Q2', 'AB3C'] });
    expect(api.signinWatchStart).toHaveBeenCalledWith({ email: 'payer@mock.test', since: 1, startedAt: 2, accounts: [PAYER], requestIds: ['K7Q2', 'AB3C'] });
  });

  it('makes request refs of 4 unambiguous chars with a letter, at random', () => {
    const made = new Set(Array.from({ length: 200 }, () => newRequestRef()));
    for (const r of made) expect(r).toMatch(/^(?=.*[A-Z])[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/);
    expect(made.size).toBeGreaterThan(150);
  });
});
