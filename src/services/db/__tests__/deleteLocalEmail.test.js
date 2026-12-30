import { beforeEach, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../transport.js', () => ({ send }));
vi.mock('../accounts.js', () => ({ initDB: async () => {}, initBasic: async () => {}, accountDir: vi.fn(), dataPath: vi.fn() }));
const { deleteLocalEmail } = await import('../emails.js');

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
beforeEach(() => { send.mockReset(); });

it('deletes the one copy its id names', async () => {
  send.mockResolvedValue(null);
  await deleteLocalEmail(`${ACCOUNT}-INBOX-7`);
  expect(send).toHaveBeenCalledWith('maildir_delete', { accountId: ACCOUNT, mailbox: 'INBOX', uid: 7 });
});

it('a copy the vault kept, or could not find by its id, rejects', async () => {
  send.mockRejectedValue(new Error('E_VAULT_UNAVAILABLE: x'));
  await expect(deleteLocalEmail(`${ACCOUNT}-INBOX-7`)).rejects.toThrow('E_VAULT_UNAVAILABLE');
  await expect(deleteLocalEmail('7')).rejects.toThrow('unparseable');
});
