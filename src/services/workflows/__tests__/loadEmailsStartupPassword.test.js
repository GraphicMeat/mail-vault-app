// @vitest-environment jsdom
// At launch the accounts come from the file, without passwords, before the keychain has been read.
// A reload in that moment (the scheduler, a sync event) judged the row it had: "Password not found"
// stood in the sidebar for good, though the password was there.
import { beforeEach, expect, it, vi } from 'vitest';

const resolve = vi.fn();
vi.mock('../../authUtils', async (original) => ({ ...(await original()), resolveServerAccount: (...a) => resolve(...a) }));
vi.mock('../../db', () => ({
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  getEmailHeadersMeta: vi.fn().mockResolvedValue({ totalEmails: 0, totalCached: 0 }),
  getEmailHeadersPartial: vi.fn().mockResolvedValue({ emails: [], totalEmails: 0 }),
  listCachedUids: vi.fn().mockResolvedValue({ uids: [], changed: [] }),
  getEmailHeadersByUids: vi.fn().mockResolvedValue([]),
}));

const { useMailStore } = await import('../../../stores/mailStore');
await import('../bindStoreActions');
const account = { id: 'a1', email: 'luke@mock.test' };
const reload = () => useMailStore.getState().loadEmails();

beforeEach(() => {
  resolve.mockReset();
  useMailStore.setState({ accounts: [account], activeAccountId: 'a1', activeMailbox: 'INBOX', mailboxScope: null, emails: [],
    connectionStatus: 'disconnected', connectionError: null, connectionErrorType: null });
});

it('asks the keychain before it says a password is missing', async () => {
  resolve.mockResolvedValue({ ok: true, account: { ...account, password: 'pw' } });
  await reload().catch(() => {});
  expect(resolve).toHaveBeenCalledWith('a1', expect.objectContaining({ id: 'a1' }));
  expect(useMailStore.getState().connectionErrorType).not.toBe('passwordMissing');
});

it('says so when the keychain has none', async () => {
  resolve.mockResolvedValue({ ok: false });
  await reload();
  expect(useMailStore.getState().connectionErrorType).toBe('passwordMissing');
});

it('says nothing about an account that is no longer shown', async () => {
  resolve.mockImplementation(async () => { useMailStore.setState({ activeAccountId: 'a2' }); return { ok: false }; });
  await reload();
  expect(useMailStore.getState().connectionErrorType).toBeNull();
});
