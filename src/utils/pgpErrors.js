// OpenPGP key and decryption failures -> catalog key.
//
// The engine and the daemon answer a refused key or message with a stable
// `E_PGP_*` code (src-core/src/pgp.rs); only that code picks what the page
// shows. Anything else (a keychain error, a picker failure, the phone engine's
// own words) reads as the generic message: the raw text can carry library or
// keychain internals and never reaches the screen (CASA 4.1.4 / 6.2.1).

const BY_CODE = {
  E_PGP_NOT_A_KEY: 'errors.pgpNotAKey',
  E_PGP_PASSPHRASE: 'errors.pgpPassphrase',
  E_PGP_DAMAGED: 'errors.pgpDamaged',
  E_PGP_DECRYPT: 'errors.pgpDecrypt',
  E_PGP_NO_KEY: 'errors.pgpNoKey',
  E_PGP_NOT_ENCRYPTED: 'errors.pgpNotEncrypted',
};

/** The catalog key for a rejected `pgp.*` / `mobile.pgp.*` call. */
export function pgpErrorKey(err) {
  const message = String(err?.message ?? err ?? '');
  const code = message.match(/\bE_PGP_[A-Z_]+/)?.[0];
  return BY_CODE[code] ?? 'errors.pgpGeneric';
}
