import { expect, it, vi } from 'vitest';
import { daemonCall as rpc } from '../../mobile/transport';
import { sentHeaders } from '../transport';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(), DaemonError: Error }));

// The desktop list threads INBOX with the account's Sent mail (getChatEmails): the phone's
// workspace hands it each account's Sent headers, placed in their own folder.
it('reads each account\'s Sent folder as rows the INBOX threads merge in', async () => {
  const accounts = [{ id: 'a', email: 'me@a.example' }, { id: 'b', email: 'me@b.example' }];
  const mailboxes = {
    a: [{ path: 'INBOX' }, { path: 'Sent Items', specialUse: '\\Sent' }],
    b: [{ path: 'INBOX' }],
  };
  rpc.mockResolvedValueOnce({ rows: [{ uid: 1, dateMs: 5, subject: 'Re: Plans', fromAddress: 'me@a.example', messageId: '<s@x>', inReplyTo: '<p@x>' }] });
  const rows = await sentHeaders(accounts, mailboxes);
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc).toHaveBeenCalledWith('mobile.messages.page', expect.objectContaining({ accountId: 'a', folder: 'Sent Items' }));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ uid: 1, _accountId: 'a', _mailbox: 'Sent Items', _fromSentFolder: true, messageId: '<s@x>', inReplyTo: '<p@x>' });
});
