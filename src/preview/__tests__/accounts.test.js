import { expect, it } from 'vitest';
import { connection, phoneAccount } from '../transport';

it('routes Fastmail to native JMAP without manufacturing IMAP fields', () => {
  const account = { email: 'a@example.test', password: 'sample', name: 'A',
    jmapSessionUrl: 'https://example.test/jmap/session', jmapAuth: 'bearer' };
  expect(connection(account)).toEqual({ kind: 'jmap', email: account.email,
    password: 'sample', displayName: 'A', jmapUrl: account.jmapSessionUrl });
});

// The Add Account form keeps the Security choice in `imapSecurity`; `imapSecure` is true beside it
// whatever was picked. A STARTTLS server was dialled with TLS and never answered.
it.each(['ssl', 'starttls', 'none'])('asks for the security picked in the form: %s', (imapSecurity) => {
  expect(connection({ email: 'a@example.test', password: 'pw', imapHost: 'mail.example.test', imapPort: 143,
    imapSecure: true, imapSecurity, smtpHost: 'mail.example.test', smtpPort: 587, smtpSecure: false }).security)
    .toBe(imapSecurity);
});

// A JMAP server whose login is not the address: the user name typed under Advanced was dropped.
it('sends the JMAP user name', () => {
  expect(connection({ email: 'a@example.test', password: 'pw', jmapSessionUrl: 'https://example.test/jmap', jmapUsername: 'alice' }).jmapUsername).toBe('alice');
});

// Settings and the Graph to IMAP banner read the desktop's sign-in fields: without them a Microsoft
// or Google account asked for a password, and Outlook could not leave Graph.
it('gives an account that signs in through a provider the sign-in fields of the desktop', () => {
  expect(phoneAccount({ id: 'o', email: 'o@outlook.com', kind: 'graph', provider: 'microsoft', oauth: true }))
    .toMatchObject({ authType: 'oauth2', oauth2Provider: 'microsoft', oauth2Transport: 'graph' });
  expect(phoneAccount({ id: 'g', email: 'g@gmail.com', kind: 'imap', provider: 'google', oauth: true }))
    .toMatchObject({ authType: 'oauth2', oauth2Provider: 'google', oauth2Transport: 'imap' });
  expect(phoneAccount({ id: 'p', email: 'p@example.test', kind: 'imap', oauth: false })).not.toHaveProperty('authType');
});
