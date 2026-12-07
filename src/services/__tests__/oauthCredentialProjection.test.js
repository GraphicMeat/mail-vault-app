import { describe, it, expect, vi, beforeEach } from 'vitest';

const handlers = vi.hoisted(() => ({}));
const store = vi.hoisted(() => {
  let state = { accounts: [] };
  return {
    getState: () => state,
    setState: (update) => {
      const next = typeof update === 'function' ? update(state) : update;
      state = { ...state, ...next };
    },
    reset: (accounts) => { state = { accounts }; },
  };
});
const credentials = vi.hoisted(() => ({ current: {} }));

vi.mock('../../stores/mailStore', () => ({ useMailStore: store }));
vi.mock('../db/keychain.js', () => ({
  readCurrentCredentials: vi.fn(async () => credentials.current),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name, cb) => { handlers[name] = cb; return () => {}; }),
}));

import { initOAuthCredentialProjection, __resetForTests } from '../oauthCredentialProjection.js';

const account = {
  id: 'g', email: 'me@gmail.test', authType: 'oauth2', oauth2Transport: 'imap',
  oauth2ClientId: 'client', oauth2RefreshToken: 'synthetic-rt',
  oauth2AccessToken: 'synthetic-at', oauth2ExpiresAt: 1000,
};

async function changed(stored) {
  credentials.current = { g: JSON.stringify(stored) };
  await handlers['credentials-changed']({ payload: { ids: ['g'] } });
  return store.getState().accounts[0];
}

describe('oauthCredentialProjection', () => {
  beforeEach(async () => {
    __resetForTests();
    store.reset([{ ...account }]);
    await initOAuthCredentialProjection();
  });

  it('drops the app copy of a grant whose stored tokens were deleted', async () => {
    const after = await changed({
      ...account, oauth2RefreshToken: null, oauth2AccessToken: null, oauth2ExpiresAt: null,
    });
    expect(after.oauth2AccessToken).toBeUndefined();
    expect(after.oauth2RefreshToken).toBeUndefined();
    expect(after.oauth2ExpiresAt).toBeUndefined();
    expect(after.email).toBe('me@gmail.test');
    expect(after.authType).toBe('oauth2');
  });

  it('takes a refreshed token of the same grant', async () => {
    const after = await changed({ ...account, oauth2AccessToken: 'synthetic-at-2', oauth2ExpiresAt: 2000 });
    expect(after.oauth2AccessToken).toBe('synthetic-at-2');
    expect(after.oauth2ExpiresAt).toBe(2000);
  });

  it('leaves a different grant (a new sign-in) to the next account read', async () => {
    const after = await changed({
      ...account, oauth2RefreshToken: 'synthetic-rt-new', oauth2AccessToken: 'synthetic-at-new', oauth2ExpiresAt: 3000,
    });
    expect(after).toEqual(account);
  });

  it('leaves a password account and a missing record alone', async () => {
    const after = await changed({ id: 'g', authType: 'password' });
    expect(after).toEqual(account);
    credentials.current = {};
    await handlers['credentials-changed']({ payload: { ids: ['g'] } });
    expect(store.getState().accounts[0]).toEqual(account);
  });
});
