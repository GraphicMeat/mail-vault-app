// ── transfer/transferErrors — account transfer error -> catalog key ──
//
// Every transfer failure reaches the UI as a message starting with its E_*
// code: the daemon's own text, a keychain code from the app, or a bare string
// from a Tauri command (invoke rejects an Err(String) with the string itself).

export const TRANSFER_PASSWORD_MIN = 12;

const BY_PREFIX = [
  ['E_TRANSFER_DECRYPT', 'settings.transfer.errors.decrypt'],
  ['E_TRANSFER_FORMAT', 'settings.transfer.errors.format'],
  ['E_TRANSFER_READ', 'settings.transfer.errors.read'],
  ['E_KEYCHAIN_UNAVAILABLE', 'settings.transfer.errors.keychain'],
  ['E_KEYCHAIN_WRITE', 'settings.transfer.errors.keychainWrite'],
  ['E_TRANSFER_PASSWORD', 'settings.transfer.passwordHint'],
  // The phone set-up code: more accounts than the phone's frame limit, or a frame the QR
  // library refused.
  ['E_PHONE_FRAME_TOO_LARGE', 'settings.transfer.errors.phoneTooLarge'],
  ['E_PHONE_QR', 'settings.transfer.errors.phoneQr'],
  // The Tauri layer (daemon_rpc) rejects with these as the literal message,
  // already a catalog key under `errors.*` (see transport.js) — map to
  // themselves instead of falling to the generic "Something went wrong: ..."
  // wrapper, which would show the raw key untranslated.
  ['errors.daemonUnavailable', 'errors.daemonUnavailable'],
  ['errors.daemonOutdated', 'errors.daemonOutdated'],
];

/**
 * `{ key, values }` for `t()`. With `applying`, the error came from
 * applyImport: past its keychain check the accounts may already be saved, so
 * anything but an unavailable keychain or a failed keychain write maps to
 * `errors.partial`, never to a message that implies nothing happened.
 */
// Only the stable `E_…` code reaches the UI, never the raw text after it (CASA 4.1.4 / 6.2.1).
function errorCode(message) {
  return message.match(/^E_[A-Z_]+/)?.[0] ?? 'E_UNKNOWN';
}

export function transferErrorKey(err, { applying = false } = {}) {
  const message = String(err?.message ?? err ?? '');
  const hit = BY_PREFIX.find(([prefix]) => message.startsWith(prefix));
  if (applying && !['E_KEYCHAIN_UNAVAILABLE', 'E_KEYCHAIN_WRITE'].includes(hit?.[0])) {
    return { key: 'settings.transfer.errors.partial', values: { message: errorCode(message) } };
  }
  if (message.startsWith('E_TRANSFER_INCOMPLETE')) {
    const colon = message.indexOf(':');
    return { key: 'settings.transfer.errors.incomplete', values: { emails: colon < 0 ? '' : message.slice(colon + 1).trim() } };
  }
  if (hit?.[0] === 'E_TRANSFER_PASSWORD') return { key: hit[1], values: { count: TRANSFER_PASSWORD_MIN } };
  if (hit) return { key: hit[1], values: {} };
  return { key: 'settings.transfer.errors.generic', values: { message: errorCode(message) } };
}
