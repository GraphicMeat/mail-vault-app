// A key or certificate file the user picked, read in the app: the daemon never
// opens a user-chosen path.

/** The file's bytes as base64. */
export async function fileBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * An OpenPGP key file as text. A binary one (`gpg --export-secret-keys` without
 * `--armor`) is wrapped as its text form: every OpenPGP packet starts with the
 * high bit set, which no armored text does. 0xEF is a UTF-8 byte order mark.
 */
export async function pgpKeyText(file) {
  const [first] = new Uint8Array(await file.slice(0, 1).arrayBuffer());
  if (!(first & 0x80) || first === 0xef) return file.text();
  return `-----BEGIN PGP PRIVATE KEY BLOCK-----\n\n${await fileBase64(file)}\n-----END PGP PRIVATE KEY BLOCK-----`;
}
