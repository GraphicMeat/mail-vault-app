import { t } from '../i18n/index.js';
import { jmapErrorKey } from './jmapErrors.js';
// Turns a backend connection failure into something a person can act on.
//
// The Rust side returns strings like "Connection test failed: AUTHENTICATIONFAILED
// Invalid credentials (Failure)" or "Connection test timed out for me@x.com",
// and the account form used to render whichever one arrived, verbatim, as the
// whole message. That is the first thing a new user sees when setup fails, and
// it names neither the problem in their words nor anything they can do next.
//
// The SMTP path already does this in Rust (`friendly_smtp_error` in
// src-tauri/src/smtp.rs). This is the same idea for everything that reaches
// the account form, done where it can ship without a rebuild.
//
// Order matters: auth is checked before the generic network branches because
// an IMAP refusal often carries both a status word and a socket error.

/** Whether a refusal arrived already worded: the catalog key of a mail server's answer. */
export const isConnectionErrorKey = value => typeof value === 'string' && /^errors\.conn\./.test(value);

const RULES = () => ([
  // Before the password rule: the reply rides on "XOAUTH2 auth failed", yet
  // the sign-in succeeded and Outlook.com only refuses the mailbox while
  // "Let devices and apps use IMAP" is off. `outlookImap` asks the form for
  // the steps.
  {
    match: (s) => s.includes('authenticated but not connected'),
    problemKey: 'errors.conn.problem.outlookImapOff',
    recoveryKey: 'errors.conn.recovery.turnOnOutlookImap',
    flags: { outlookImap: true },
  },
  {
    match: (s) => s.includes('authenticationfailed') || s.includes('invalid credentials')
      || s.includes('login failed') || (s.includes('auth') && s.includes('fail')),
    problemKey: 'errors.conn.problem.serverRejectedEmailAddressPassword',
    recoveryKey: 'errors.conn.recovery.checkBothTyposIfProvider',
  },
  {
    match: (s) => s.includes('oauth') || (s.includes('token') && (s.includes('expired') || s.includes('invalid'))),
    problemKey: 'errors.conn.problem.signProviderExpired',
    recoveryKey: 'errors.conn.recovery.signAgainReconnectAccount',
  },
  {
    match: (s) => s.includes('timed out') || s.includes('timeout'),
    problemKey: 'errors.conn.problem.serverDidAnswerTime',
    recoveryKey: 'errors.conn.recovery.checkHostPortThenTry',
  },
  {
    match: (s) => s.includes('dns') || s.includes('resolve') || s.includes('lookup')
      || s.includes('not known') || s.includes('nodename'),
    problemKey: 'errors.conn.problem.serverNameCouldFound',
    recoveryKey: 'errors.conn.recovery.checkSpellingImapHostUse',
  },
  {
    match: (s) => s.includes('refused') || s.includes('unreachable') || s.includes('reset by peer'),
    problemKey: 'errors.conn.problem.serverRefusedConnectionPort',
    recoveryKey: 'errors.conn.recovery.mostServersUse993Ssl',
  },
  {
    match: (s) => s.includes('certificate') || s.includes('tls') || s.includes('ssl')
      || s.includes('handshake'),
    problemKey: 'errors.conn.serverSSecurityCertificateCould',
    recoveryKey: 'errors.conn.recovery.checkEncryptionSettingMatchesPort',
  },
  {
    match: (s) => s.includes('offline') || s.includes('network is down')
      || s.includes('no route to host'),
    problemKey: 'errors.conn.problem.computerOnline',
    recoveryKey: 'errors.conn.recovery.reconnectInternetTryAgain',
  },
]);

// The daemon's `errorCode` (mailvault_core::net::classify_connection_error),
// which a failed connection test carries (api.js). When it is there it picks
// the message and the string rules above are not consulted: the daemon saw
// the failure, this file only sees its text. "other" has no entry, so the
// text rules still get a go.
const BY_CODE = {
  dns: {
    problemKey: 'errors.conn.problem.serverNameCouldFound',
    recoveryKey: 'errors.conn.recovery.checkSpellingImapHostUse',
  },
  refused: {
    problemKey: 'errors.conn.problem.serverRefusedConnectionPort',
    recoveryKey: 'errors.conn.recovery.mostServersUse993Ssl',
  },
  blocked_or_timeout: {
    problemKey: 'errors.conn.problem.portBlocked',
    recoveryKey: 'errors.conn.recovery.askItToOpenPort',
  },
  tls: {
    problemKey: 'errors.conn.serverSSecurityCertificateCould',
    recoveryKey: 'errors.conn.recovery.checkEncryptionSettingMatchesPort',
  },
  auth: {
    problemKey: 'errors.conn.problem.serverRejectedEmailAddressPassword',
    recoveryKey: 'errors.conn.recovery.checkBothTyposIfProvider',
  },
  imap_disabled: {
    problemKey: 'errors.conn.problem.outlookImapOff',
    recoveryKey: 'errors.conn.recovery.turnOnOutlookImap',
    flags: { outlookImap: true },
  },
  throttled: {
    problemKey: 'errors.conn.problem.providerThrottling',
    recoveryKey: 'errors.conn.recovery.waitCloseOtherMailApps',
  },
  offline: {
    problemKey: 'errors.conn.problem.computerOnline',
    recoveryKey: 'errors.conn.recovery.reconnectInternetTryAgain',
  },
};

// A blocked port with no host to name: the timeout wording, which already
// mentions a firewall or VPN.
const BLOCKED_NO_HOST = {
  problemKey: 'errors.conn.problem.serverDidAnswerTime',
  recoveryKey: 'errors.conn.recovery.checkHostPortThenTry',
};

// The sidebar's one-line notice for a failed sync, by the same code. The
// notice sits under the account, so it names the host and port itself.
const STATUS_BY_CODE = {
  dns: 'sidebar.conn.dns',
  refused: 'sidebar.conn.refused',
  blocked_or_timeout: 'sidebar.conn.blocked',
  tls: 'sidebar.conn.tls',
  auth: 'sidebar.conn.auth',
  throttled: 'sidebar.conn.throttled',
  offline: 'sidebar.noInternet',
};

/**
 * The sidebar notice for a sync that failed with the daemon's `errorCode`.
 * @param {string|null|undefined} code
 * @param {{ imapHost?: string, imapPort?: number|string }} [account]
 * @returns {{ key: string, params: object }|null}  null for "other" and no
 *   code: the caller keeps its generic notice.
 */
export function connectionFailureStatus(code, account) {
  const key = STATUS_BY_CODE[code];
  if (!key) return null;
  const host = account?.imapHost;
  if (code === 'blocked_or_timeout' && !host) return { key: 'sidebar.conn.blockedNoHost', params: {} };
  return { key, params: { host, port: account?.imapPort || 993 } };
}

/**
 * @param {unknown} err  whatever the Tauri command or store rejected with
 * @returns {{ message: string, outlookImap?: boolean }}
 *   `message` is what to show, always catalog text. The raw backend string is
 *   never part of the result: it can carry TLS library state, server replies
 *   and other internals (CASA 4.1.4 / 6.2.1), so it stays in the log the
 *   caller writes, never on screen.
 */
export function describeConnectionError(err) {
  const raw = (typeof err === 'string' ? err : err?.message || String(err ?? '')).trim();

  // The daemon refused the account itself: nothing was wrong with the server.
  // `mobile.error.*`: the phone engine's code as its catalog key (preview/transport.js refusal).
  const refused = /(errors\.(accounts\w+|duplicateAccount|accountNotFound)|mobile\.error\.\w+)$/.exec(err?.errorCode || raw);
  if (refused) return { message: t(refused[0]) };

  // A JMAP account's failure (jmapErrors.js JMAP_BY_CODE), by its code or the
  // code its message starts with. Before RULES: "E_JMAP_AUTH: authentication
  // failed" would read as the IMAP app-password problem there.
  // A server fault (E_JMAP_PROTOCOL: a URL that is not a JMAP session, say) is
  // left to the generic rules below: in this form "check the settings above"
  // is the useful advice.
  const jmapKey = jmapErrorKey(err?.errorCode) || jmapErrorKey(raw);
  if (jmapKey && jmapKey !== 'errors.jmapServerFault') return { message: t(jmapKey) };

  const byCode = BY_CODE[err?.errorCode];
  if (byCode) {
    const rule = err.errorCode === 'blocked_or_timeout' && !err.host ? BLOCKED_NO_HOST : byCode;
    const vars = { host: err.host, port: err.port };
    return { message: `${t(rule.problemKey, vars)} ${t(rule.recoveryKey, vars)}`, ...rule.flags };
  }

  if (!raw) {
    return { message: t('errors.conn.couldReachMailServerCheck') };
  }

  const lower = raw.toLowerCase();
  const rule = RULES().find(r => r.match(lower));
  if (rule) {
    return { message: `${t(rule.problemKey)} ${t(rule.recoveryKey)}`, ...rule.flags };
  }

  // Nothing matched. Still lead with what the user can do; the raw text is
  // in the caller's log line.
  return { message: t('errors.conn.couldConnectMailServerCheck') };
}
