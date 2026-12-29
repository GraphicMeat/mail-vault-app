// S/MIME failures -> catalog key. The daemon and the phone engine answer with a
// stable `E_SMIME_*` code (src-core/src/smime); only that code, and the
// addresses after `E_SMIME_NO_CERT`, reach the screen. No imports here:
// i18n/index.js reads this file.
const BY_CODE = {
  E_SMIME_NOT_A_CERT: 'errors.smimeNotACert',
  E_SMIME_PASSWORD: 'errors.smimePassword',
  E_SMIME_NO_PRIVATE_KEY: 'errors.smimeNoPrivateKey',
  E_SMIME_KEY_TYPE: 'errors.smimeKeyType',
  E_SMIME_NO_EMAIL: 'errors.smimeNoEmail',
  E_SMIME_NO_CERT: 'errors.smimeNoCert',
  E_SMIME_NO_IDENTITY: 'errors.smimeNoIdentity',
  E_SMIME_BCC: 'errors.smimeBcc',
};

/** `{key, vars}` for an `E_SMIME_*` failure, wherever in the text its code sits; null for any other. */
export function smimeError(raw) {
  const m = /\b(E_SMIME_[A-Z_]+)(?::\s*(.*))?/.exec(String(raw ?? ''));
  if (!m) return null;
  return { key: BY_CODE[m[1]] ?? 'errors.pgpGeneric', vars: { who: m[2] || '' } };
}
