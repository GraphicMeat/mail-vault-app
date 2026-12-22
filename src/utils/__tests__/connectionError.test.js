import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describeConnectionError, connectionFailureStatus } from '../connectionError';
import { t } from '../../i18n';

// The rule this file protects: the raw backend string never reaches the UI.
// `message` always names a problem in the user's words and something they can
// do about it, and nothing in the result carries the backend text (CASA 4.1.4).

const RAW = {
  auth: 'Connection test failed: AUTHENTICATIONFAILED Invalid credentials (Failure)',
  timeout: 'Connection test timed out for me@example.com',
  dns: 'Connection test failed: failed to lookup address information: nodename nor servname provided',
  refused: 'Connection test failed: Connection refused (os error 61)',
  tls: 'Connection test failed: invalid peer certificate: UnknownIssuer',
  oauth: 'OAuth2 token expired for this account',
  weird: 'Connection test failed: EPROTO 0A000102',
};

describe('describeConnectionError', () => {
  // The daemon refused the account itself; the server was never the problem.
  it.each([
    [Object.assign(new Error(t('errors.duplicateAccount')), { errorCode: 'errors.duplicateAccount' }), 'errors.duplicateAccount'],
    [new Error('E_KEYCHAIN_WRITE: errors.accountsInvalid'), 'errors.accountsInvalid'],
    [new Error('E_KEYCHAIN_WRITE: errors.accountsConflict'), 'errors.accountsConflict'],
  ])('names a refused account, not a connection problem (%s)', (err, key) => {
    expect(describeConnectionError(err).message).toBe(t(key));
  });

  it('never returns the raw backend string as the message', () => {
    for (const raw of Object.values(RAW)) {
      const { message } = describeConnectionError(raw);
      expect(message).not.toBe(raw);
      expect(message).not.toMatch(/AUTHENTICATIONFAILED|os error|EPROTO|UnknownIssuer/);
    }
  });

  it('carries no part of the raw backend string anywhere in the result', () => {
    const samples = [
      ...Object.values(RAW),
      ...Object.values(RAW).map(raw => new Error(raw)),
      ...['dns', 'refused', 'blocked_or_timeout', 'tls', 'auth', 'throttled', 'offline', 'imap_disabled', 'other']
        .map(errorCode => Object.assign(new Error('TLS handshake with imap.example.test failed: invalid peer certificate: UnknownIssuer'), { errorCode, host: 'imap.example.test', port: 993 })),
      Object.assign(new Error('E_JMAP_AUTH: authentication failed'), { errorCode: 'E_JMAP_AUTH' }),
      Object.assign(new Error('E_JMAP_PROTOCOL: no apiUrl in {"secret":1}'), { errorCode: 'E_JMAP_PROTOCOL' }),
    ];
    for (const err of samples) {
      const got = describeConnectionError(err);
      expect(Object.keys(got).filter(k => k !== 'message' && k !== 'outlookImap')).toEqual([]);
      expect(JSON.stringify(got)).not.toMatch(/AUTHENTICATIONFAILED|os error|EPROTO|UnknownIssuer|nodename|Connection test|E_JMAP|apiUrl|secret|me@example/);
    }
  });

  it('names a recovery in every message', () => {
    for (const raw of Object.values(RAW)) {
      const { message } = describeConnectionError(raw);
      // Every branch ends in something the user can do next.
      expect(message).toMatch(/check|try again|sign in|enter|retry|reconnect/i);
    }
  });

  it('routes an authentication failure to the app-password hint', () => {
    expect(describeConnectionError(RAW.auth).message).toMatch(/app password/i);
  });

  it('classifies a refused connection as a port problem, not a password one', () => {
    const { message } = describeConnectionError(RAW.refused);
    expect(message).toMatch(/port/i);
    expect(message).not.toMatch(/password/i);
  });

  it('reads the message off an Error as well as a string', () => {
    expect(describeConnectionError(new Error(RAW.timeout)).message).toMatch(/did not answer in time/);
  });

  it('still says something useful with nothing to go on', () => {
    for (const empty of [undefined, null, '', '   ']) {
      const got = describeConnectionError(empty);
      expect(got.message).toMatch(/try again/i);
      expect(got.detail).toBeUndefined();
    }
  });

  // The TLS rule named its text `problem:` instead of `problemKey:`, so a
  // certificate failure read "undefined Check that the encryption setting...".
  it('words a certificate failure instead of printing undefined', () => {
    const { message } = describeConnectionError(RAW.tls);
    expect(message.startsWith(t('errors.conn.serverSSecurityCertificateCould'))).toBe(true);
    expect(message).not.toMatch(/undefined/);
  });
});

// The daemon classifies (mailvault_core::net::classify_connection_error) and
// the error carries its code; the app only maps the code to a message.
describe('describeConnectionError with the daemon\'s errorCode', () => {
  const failed = (errorCode, extra = {}) => Object.assign(
    new Error('TCP connect to imap.example.test:993 failed: operation timed out'),
    { errorCode, host: 'imap.example.test', port: 993, ...extra },
  );

  it('names the blocked host and port, so the user can tell IT what to open', () => {
    const got = describeConnectionError(failed('blocked_or_timeout'));
    expect(got.message).toContain('imap.example.test');
    expect(got.message).toContain('993');
    expect(got.message).toMatch(/firewall|VPN/);
    expect(JSON.stringify(got)).not.toMatch(/TCP connect|operation timed out/);
  });

  it('still reads when a blocked port comes without a host', () => {
    const { message } = describeConnectionError(failed('blocked_or_timeout', { host: null, port: null }));
    expect(message).not.toMatch(/\{\{|null|undefined/);
  });

  it('tells a throttled user to wait and close other mail apps', () => {
    const { message } = describeConnectionError(failed('throttled'));
    expect(message).toBe(`${t('errors.conn.problem.providerThrottling')} ${t('errors.conn.recovery.waitCloseOtherMailApps')}`);
  });

  it('trusts the code over the text', () => {
    // The raw text says "timed out"; the daemon knew the name did not resolve.
    const { message } = describeConnectionError(failed('dns'));
    expect(message.startsWith(t('errors.conn.problem.serverNameCouldFound'))).toBe(true);
  });

  it('gives every code a message of its own', () => {
    for (const code of ['dns', 'refused', 'blocked_or_timeout', 'tls', 'auth', 'throttled', 'offline']) {
      const { message } = describeConnectionError(failed(code));
      expect(message, code).not.toBe(t('errors.conn.couldConnectMailServerCheck'));
      expect(message, code).not.toMatch(/undefined|\{\{/);
    }
  });

  it('falls back to the text rules for "other"', () => {
    const err = Object.assign(new Error(RAW.refused), { errorCode: 'other' });
    expect(describeConnectionError(err).message).toMatch(/port/i);
  });
});

describe('connectionFailureStatus (the sidebar notice)', () => {
  const account = { imapHost: 'imap.example.test', imapPort: 993 };

  it('names the host and port of a blocked connection', () => {
    const status = connectionFailureStatus('blocked_or_timeout', account);
    expect(status.key).toBe('sidebar.conn.blocked');
    expect(t(status.key, status.params)).toContain('imap.example.test');
    expect(t(status.key, status.params)).toContain('993');
  });

  it('defaults the port to 993 when the account leaves it out', () => {
    const status = connectionFailureStatus('blocked_or_timeout', { imapHost: 'imap.example.test' });
    expect(status.params.port).toBe(993);
  });

  it('has a host-less wording when the account has no IMAP host', () => {
    expect(connectionFailureStatus('blocked_or_timeout', {}).key).toBe('sidebar.conn.blockedNoHost');
  });

  it('maps every other code to its own notice', () => {
    expect(connectionFailureStatus('dns', account).key).toBe('sidebar.conn.dns');
    expect(connectionFailureStatus('refused', account).key).toBe('sidebar.conn.refused');
    expect(connectionFailureStatus('tls', account).key).toBe('sidebar.conn.tls');
    expect(connectionFailureStatus('auth', account).key).toBe('sidebar.conn.auth');
    expect(connectionFailureStatus('throttled', account).key).toBe('sidebar.conn.throttled');
  });

  it('leaves the generic notice to the caller for "other" and no code', () => {
    expect(connectionFailureStatus('other', account)).toBeNull();
    expect(connectionFailureStatus(null, account)).toBeNull();
    expect(connectionFailureStatus(undefined, account)).toBeNull();
  });
});

// A JMAP account's failures, by the daemon's code (a failed connection test)
// or the code a message starts with (everything else).
describe('describeConnectionError on a JMAP account', () => {
  const fail = (message, errorCode) => Object.assign(new Error(message), { errorCode, host: 'api.fastmail.com', port: 443 });

  it('names a refused token by its code, not as the IMAP app-password problem', () => {
    const got = describeConnectionError(fail('E_JMAP_AUTH: authentication failed', 'E_JMAP_AUTH'));
    expect(got.message).toBe(t('errors.jmapAuthFailed'));
    expect(got.message).not.toMatch(/app password/i);
    expect(got.detail).toBeUndefined();
  });

  it('maps each connection-test code', () => {
    expect(describeConnectionError(fail('E_JMAP_TRANSPORT: connect timed out', 'E_JMAP_TRANSPORT')).message).toBe(t('errors.jmapConnect'));
    expect(describeConnectionError(fail('E_JMAP_FOREIGN_HOST: evil.example', 'E_JMAP_FOREIGN_HOST')).message).toBe(t('errors.jmapForeignHost'));
  });

  it('reads the code off the message when there is no errorCode', () => {
    expect(describeConnectionError('E_JMAP_NO_SUBMISSION: the server does not let a@x send').message).toBe(t('errors.jmapNoSubmission'));
  });

  it('points at no form: the generic message also shows as the main window toast', () => {
    for (const locale of ['de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'pt-BR', 'zh-Hans']) {
      const text = JSON.parse(readFileSync(resolve(process.cwd(), `src/i18n/locales/${locale}.json`), 'utf8'))['errors.conn.couldConnectMailServerCheck'];
      expect(text, locale).not.toMatch(/\babove\b|\boben\b|de arriba|ci-dessus|qui sopra|上の|위의|acima|上方/);
    }
  });

  it('leaves a JMAP code it has no words for to the generic rules', () => {
    const { message } = describeConnectionError(fail('E_JMAP_PROTOCOL: no apiUrl', 'E_JMAP_PROTOCOL'));
    expect(message).toBe(t('errors.conn.couldConnectMailServerCheck'));
  });
});

// Outlook.com accepts the Microsoft sign-in, then refuses the mailbox while
// "Let devices and apps use IMAP" is off. That is not a wrong password.
describe('describeConnectionError: Outlook.com with IMAP turned off', () => {
  const RAW_OFF = 'XOAUTH2 auth failed for me@outlook.com: no response: code: None, info: Some("User is authenticated but not connected.")';

  it('says to turn IMAP on, not to check the password, and flags the Outlook help', () => {
    const got = describeConnectionError(RAW_OFF);
    expect(got.message).toBe(`${t('errors.conn.problem.outlookImapOff')} ${t('errors.conn.recovery.turnOnOutlookImap')}`);
    expect(got.outlookImap).toBe(true);
    expect(JSON.stringify(got)).not.toMatch(/XOAUTH2|me@outlook\.com|authenticated but not connected/);
  });

  it('the daemon\'s imap_disabled code reads the same, raw text or not', () => {
    const got = describeConnectionError(Object.assign(new Error('errors.conn.couldReachMailServerCheck'), { errorCode: 'imap_disabled' }));
    expect(got.message).toBe(`${t('errors.conn.problem.outlookImapOff')} ${t('errors.conn.recovery.turnOnOutlookImap')}`);
    expect(got.outlookImap).toBe(true);
  });

  it('a wrong password is not flagged', () => {
    expect(describeConnectionError(RAW.auth).outlookImap).toBeUndefined();
  });
});

// The phone's engine answers a code, which the phone bridge turns into its catalog key.
describe('a phone engine refusal', () => {
  it('says what the catalog says for its key', () => {
    const { message } = describeConnectionError(new Error('mobile.error.DUPLICATE'));
    expect(message).toBe(t('mobile.error.DUPLICATE'));
    expect(message).toMatch(/already/);
  });
});
