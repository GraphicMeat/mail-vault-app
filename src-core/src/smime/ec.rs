//! The keys a certificate can hold, and what S/MIME does with an elliptic curve one: ECDSA
//! signatures, and ECDH key agreement in place of RSA's key transport (RFC 5753).
//!
//! shortcut: P-256 and P-384, the two curves S/MIME (RFC 8551) asks for; add P-521 or Brainpool
//! when a user has such a certificate.

use super::asn1::{read, tlv, Node, INTEGER, OCTETS, OID, SEQUENCE};
use super::{failed, Hash, E_CIPHER, E_DAMAGED, E_KEY_TYPE, E_NO_KEY, E_SIGN, OID_AES_PREFIX, OID_RSA};
use p256::ecdsa::signature::hazmat::PrehashSigner;
use p256::elliptic_curve::Generate;
use rsa::pkcs8::{DecodePrivateKey, DecodePublicKey};
use rsa::{Pkcs1v15Encrypt, Pkcs1v15Sign, PrivateKey, PublicKey};
use sha2_11::Sha256;

pub(super) const OID_EC_KEY: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1];
const OID_ECDSA_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2];
/// dhSinglePass-stdDH-sha1kdf and -cofactorDH-sha1kdf: this prefix, then 2 or 3. Both curves have
/// cofactor 1, so the two are the same sum.
const OID_ECDH_SHA1_PREFIX: &[u8] = &[0x2b, 0x81, 0x05, 0x10, 0x86, 0x48, 0x3f, 0];
/// dhSinglePass-stdDH-sha*kdf (11) and -cofactorDH-sha*kdf (14); the last byte names the hash.
const OID_ECDH_PREFIX: &[u8] = &[0x2b, 0x81, 0x04, 1];
const OID_ECDH_SHA256: &[u8] = &[0x2b, 0x81, 0x04, 1, 11, 1];
const OID_AES256_WRAP: &[u8] = &[0x60, 0x86, 0x48, 1, 0x65, 3, 4, 1, 45];

pub(super) enum Private {
    Rsa(Box<PrivateKey>),
    P256(p256::SecretKey),
    P384(p384::SecretKey),
}

#[derive(PartialEq)]
pub(super) enum Public {
    Rsa(PublicKey),
    P256(p256::PublicKey),
    P384(p384::PublicKey),
}

impl Private {
    pub fn from_der(der: &[u8]) -> Result<Private, String> {
        PrivateKey::from_pkcs8_der(der)
            .map(|k| Private::Rsa(Box::new(k)))
            .or_else(|_| p256::SecretKey::from_pkcs8_der(der).map(Private::P256))
            .or_else(|_| p384::SecretKey::from_pkcs8_der(der).map(Private::P384))
            .map_err(|e| failed(E_KEY_TYPE, e))
    }

    pub fn public(&self) -> Public {
        match self {
            Private::Rsa(k) => Public::Rsa(PublicKey::from(&**k)),
            Private::P256(k) => Public::P256(k.public_key()),
            Private::P384(k) => Public::P384(k.public_key()),
        }
    }

    /// The signature algorithm (an AlgorithmIdentifier) and the signature of a SHA-256 digest.
    pub fn sign(&self, digest: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
        let ecdsa = tlv(SEQUENCE, &[&tlv(OID, &[OID_ECDSA_SHA256])]);
        match self {
            Private::Rsa(k) => {
                let made = k.sign_with_rng(&mut rand10::rng(), Pkcs1v15Sign::new::<Sha256>(), digest);
                Ok((super::algorithm(OID_RSA), made.map_err(|e| failed(E_SIGN, e))?))
            }
            Private::P256(k) => {
                let made: p256::ecdsa::DerSignature = p256::ecdsa::SigningKey::from(k).sign_prehash(digest).map_err(|e| failed(E_SIGN, e))?;
                Ok((ecdsa, made.as_bytes().to_vec()))
            }
            Private::P384(k) => {
                let made: p384::ecdsa::DerSignature = p384::ecdsa::SigningKey::from(k).sign_prehash(digest).map_err(|e| failed(E_SIGN, e))?;
                Ok((ecdsa, made.as_bytes().to_vec()))
            }
        }
    }

    /// The secret shared with the holder of an elliptic curve point.
    fn agree(&self, point: &[u8]) -> Result<Vec<u8>, String> {
        let wrong = |e| failed(E_NO_KEY, e);
        match self {
            Private::Rsa(_) => Err(E_NO_KEY.to_string()),
            Private::P256(k) => Ok(k.diffie_hellman(&p256::PublicKey::from_sec1_bytes(point).map_err(wrong)?).raw_secret_bytes().to_vec()),
            Private::P384(k) => Ok(k.diffie_hellman(&p384::PublicKey::from_sec1_bytes(point).map_err(wrong)?).raw_secret_bytes().to_vec()),
        }
    }

    /// The content key a KeyAgreeRecipientInfo holds for the certificate `is_mine` knows by its
    /// identifier. `None`: it is not for that certificate.
    pub fn open(&self, info: &Node, is_mine: impl Fn(&Node) -> bool) -> Option<Result<Vec<u8>, String>> {
        let fields = info.children()?;
        let mut fields = fields.iter().skip(1).peekable();
        let originator = read(fields.next()?.body)?.0;
        let ukm = fields.next_if(|n| n.tag == 0xa1);
        let algorithm = fields.next()?.children()?;
        let keys = fields.next()?.children()?;
        let wrapped = keys.iter().filter_map(|k| k.children()).find(|k| k.first().is_some_and(&is_mine))?.get(1)?.body;
        Some(self.unwrap(&originator, ukm.map(|n| n.body), &algorithm, wrapped))
    }

    fn unwrap(&self, originator: &Node, ukm: Option<&[u8]>, algorithm: &[Node], wrapped: &[u8]) -> Result<Vec<u8>, String> {
        let [scheme, wrap, ..] = algorithm else { return Err(E_DAMAGED.to_string()) };
        let hash = match scheme.body.strip_prefix(OID_ECDH_SHA1_PREFIX) {
            Some([2 | 3]) => Some(Hash::Sha1),
            _ => match scheme.body.strip_prefix(OID_ECDH_PREFIX) {
                Some([11 | 14, 1]) => Some(Hash::Sha256),
                Some([11 | 14, 2]) => Some(Hash::Sha384),
                Some([11 | 14, 3]) => Some(Hash::Sha512),
                _ => None,
            },
        };
        let wrap_oid = wrap.children().and_then(|w| w.first().map(|n| n.body.to_vec())).ok_or(E_DAMAGED)?;
        let size = match wrap_oid.strip_prefix(OID_AES_PREFIX) {
            Some([5]) => 16,
            Some([25]) => 24,
            Some([45]) => 32,
            _ => return Err(failed(E_CIPHER, "key wrap")),
        };
        let hash = hash.ok_or_else(|| failed(E_CIPHER, "key agreement"))?;
        // The sender's one-time key. A fixed one, named by a certificate, is not used for mail.
        if originator.tag != 0xa1 {
            return Err(failed(E_CIPHER, "originator"));
        }
        let point = originator.children().and_then(|c| c.get(1).map(|n| n.body)).and_then(|b| b.strip_prefix(&[0])).ok_or(E_DAMAGED)?;
        let kek = derive(hash, &self.agree(point)?, wrap.raw, ukm, size);
        let mut out = vec![0; wrapped.len()];
        macro_rules! unwrap {
            ($cipher:ty) => {
                <$cipher>::new_from_slice(&kek).map_err(|e| failed(E_DAMAGED, e))?.unwrap_key(wrapped, &mut out).map(<[u8]>::to_vec).map_err(|e| failed(E_NO_KEY, e))
            };
        }
        use aes_kw::{KeyInit, KwAes128, KwAes192, KwAes256};
        match size {
            16 => unwrap!(KwAes128),
            24 => unwrap!(KwAes192),
            _ => unwrap!(KwAes256),
        }
    }
}

/// The X9.63 key derivation over ECC-CMS-SharedInfo (RFC 5753, 7.2). `wrap`: the key wrap's
/// AlgorithmIdentifier as the message writes it.
fn derive(hash: Hash, secret: &[u8], wrap: &[u8], ukm: Option<&[u8]>, size: usize) -> Vec<u8> {
    let ukm = ukm.map(|u| tlv(0xa0, &[u])).unwrap_or_default();
    let bits = (size as u32 * 8).to_be_bytes();
    let shared = tlv(SEQUENCE, &[wrap, &ukm, &tlv(0xa2, &[&tlv(OCTETS, &[&bits])])]);
    let mut out = Vec::new();
    for counter in 1u32.. {
        if out.len() >= size {
            break;
        }
        out.extend(hash.digest(&[secret, &counter.to_be_bytes(), &shared].concat()));
    }
    out.truncate(size);
    out
}

impl Public {
    pub fn from_der(spki: &[u8]) -> Result<Public, String> {
        PublicKey::from_public_key_der(spki)
            .map(Public::Rsa)
            .or_else(|_| p256::PublicKey::from_public_key_der(spki).map(Public::P256))
            .or_else(|_| p384::PublicKey::from_public_key_der(spki).map(Public::P384))
            .map_err(|e| failed(E_KEY_TYPE, e))
    }

    /// The RecipientInfo that gives the holder of this key, whose certificate is `id`
    /// (IssuerAndSerialNumber), the content key.
    pub fn recipient(&self, id: &[u8], key: &[u8]) -> Result<Vec<u8>, String> {
        // A new key for every message and recipient: nobody can open the mail with the sender's.
        let (point, secret) = match self {
            Public::Rsa(k) => {
                let wrapped = k.encrypt(&mut rand10::rng(), Pkcs1v15Encrypt, key).map_err(|e| failed(E_KEY_TYPE, e))?;
                return Ok(tlv(SEQUENCE, &[&[INTEGER, 1, 0], id, &super::algorithm(OID_RSA), &tlv(OCTETS, &[&wrapped])]));
            }
            Public::P256(k) => {
                let once = p256::SecretKey::generate();
                (once.public_key().to_sec1_bytes(), once.diffie_hellman(k).raw_secret_bytes().to_vec())
            }
            Public::P384(k) => {
                let once = p384::SecretKey::generate();
                (once.public_key().to_sec1_bytes(), once.diffie_hellman(k).raw_secret_bytes().to_vec())
            }
        };
        use aes_kw::{KeyInit, KwAes256};
        let wrap = tlv(SEQUENCE, &[&tlv(OID, &[OID_AES256_WRAP])]);
        let kek = derive(Hash::Sha256, &secret, &wrap, None, 32);
        let mut out = vec![0; key.len() + 8];
        let wrapped = KwAes256::new_from_slice(&kek).map_err(|e| failed(E_KEY_TYPE, e))?.wrap_key(key, &mut out).map_err(|e| failed(E_KEY_TYPE, e))?;
        let originator = tlv(0xa1, &[&tlv(SEQUENCE, &[&tlv(OID, &[OID_EC_KEY])]), &tlv(0x03, &[&[0], &point])]);
        Ok(tlv(0xa1, &[
            &[INTEGER, 1, 3],
            &tlv(0xa0, &[&originator]),
            &tlv(SEQUENCE, &[&tlv(OID, &[OID_ECDH_SHA256]), &wrap]),
            &tlv(SEQUENCE, &[&tlv(SEQUENCE, &[id, &tlv(OCTETS, &[wrapped])])]),
        ]))
    }
}
