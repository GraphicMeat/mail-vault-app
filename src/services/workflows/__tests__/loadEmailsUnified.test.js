// @vitest-environment jsdom
// loadEmails() asked while All Inboxes is on screen. 'UNIFIED' is no folder any account can
// open: the launch catch-up asks for the inbox, the view moves to All Inboxes under it, and the
// call then stopped the unified load at its first rows ("96 emails", "In your vault: 0").
import { describe, it, expect, beforeEach, vi } from 'vitest';

const status = vi.fn().mockResolvedValue({ exists: 0, uidNext: 1, highestModseq: 1 });
vi.mock('../../db', () => ({
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  getEmailHeadersMeta: async () => null,
  getEmailHeadersPartial: async () => ({ emails: [], totalEmails: 0 }),
  readLocalEmailIndex: async () => null,
  getArchivedEmails: async () => [],
  saveEmailHeaders: async () => {},
}));
vi.mock('../../api', () => ({ checkMailboxStatus: (...a) => status(...a), fetchEmails: async () => ({ emails: [], total: 0 }), searchAllUids: async () => [] }));
vi.mock('../../authUtils', () => ({
  hasValidCredentials: () => true,
  resolveServerAccount: async (id, account) => ({ ok: true, account }),
}));

const { useMailStore } = await import('../../../stores/mailStore');
await import('../bindStoreActions');
const { loadEmails } = await import('../loadEmails');

let unified;
beforeEach(() => {
  status.mockClear();
  unified = vi.fn().mockResolvedValue(undefined);
  useMailStore.setState({
    accounts: [{ id: 'a', email: 'me@mock.test', password: 'pw' }], activeAccountId: 'a',
    activeMailbox: 'INBOX', mailboxScope: null, unifiedInbox: false, unifiedFolder: 'INBOX',
    emails: [{ uid: 1, flags: [] }], loadUnifiedInbox: unified,
  });
});

describe('loadEmails while All Inboxes is on screen', () => {
  it('reloads All Inboxes in its folder and asks no server for UNIFIED', async () => {
    useMailStore.setState({ activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedFolder: 'Sent' });
    await loadEmails();
    expect(unified).toHaveBeenCalledWith(null, 'Sent');
    expect(status).not.toHaveBeenCalled();
  });

  it('hands over to the unified load when the view moved under the call', async () => {
    const asked = loadEmails({ rereadFlags: true });
    useMailStore.setState({ activeMailbox: 'UNIFIED', unifiedInbox: true });
    await asked;
    expect(unified).toHaveBeenCalledWith(null, 'INBOX');
    expect(status).not.toHaveBeenCalled();
  });
});
