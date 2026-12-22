import { expect, it } from 'vitest';
import { connection } from '../transport';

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
