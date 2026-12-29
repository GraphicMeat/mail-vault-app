import { send } from './transport';

// S/MIME certificates (src-daemon/src/handlers/smime.rs). The list and the
// four changes answer `{identities, contacts}`; a certificate is `{fingerprint,
// name, emails, issuer, notBefore, notAfter, canSign, canEncrypt}`. `file` is base64.
export const smimeList = () => send('smime.list', {});
export const smimeImportIdentity = (file, password = '') => send('smime.import_identity', { file, password });
export const smimeRemoveIdentity = fingerprint => send('smime.remove_identity', { fingerprint });
export const smimeImportContact = file => send('smime.import_contact', { file });
export const smimeRemoveContact = fingerprint => send('smime.remove_contact', { fingerprint });
/** What compose can offer: `{canSign, canEncrypt, missing}` (`missing`: recipients with no certificate). */
export const smimeCheck = (from, to) => send('smime.check', { from, to });
