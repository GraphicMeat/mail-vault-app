import { expect, it } from 'vitest';
import { connection } from '../transport';

it('routes Fastmail to native JMAP without manufacturing IMAP fields', () => {
  const account = { email: 'a@example.test', password: 'sample', name: 'A',
    jmapSessionUrl: 'https://example.test/jmap/session', jmapAuth: 'bearer' };
  expect(connection(account)).toEqual({ kind: 'jmap', email: account.email,
    password: 'sample', displayName: 'A', jmapUrl: account.jmapSessionUrl });
});
