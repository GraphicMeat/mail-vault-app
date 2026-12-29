import { send } from './transport';

// S/MIME certificates (src-daemon/src/handlers/smime.rs). The list and the
// changes answer `{identities, contacts, issuers}`; a certificate is `{fingerprint,
// name, emails, issuer, notBefore, notAfter, canSign, canEncrypt}`, an issuer the user
// trusts `{fingerprint, name, domain, notAfter}`. `file` is base64.
export const smimeList = () => send('smime.list', {});
export const smimeImportIdentity = (file, password = '') => send('smime.import_identity', { file, password });
export const smimeRemoveIdentity = fingerprint => send('smime.remove_identity', { fingerprint });
export const smimeImportContact = file => send('smime.import_contact', { file });
export const smimeRemoveContact = fingerprint => send('smime.remove_contact', { fingerprint });
/** `trust`: what a signature with reason `issuer` offers. Its issuer counts for that one mail domain. */
export const smimeTrustIssuer = ({ issuer, signer, domain }) => send('smime.trust_issuer', { issuer, signer, domain });
export const smimeDistrustIssuer = (fingerprint, domain) => send('smime.distrust_issuer', { fingerprint, domain });
/** What compose can offer: `{canSign, canEncrypt, missing}` (`missing`: recipients with no certificate). */
export const smimeCheck = (from, to) => send('smime.check', { from, to });
