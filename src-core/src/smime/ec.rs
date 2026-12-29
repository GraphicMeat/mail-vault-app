//! The keys a certificate can hold, and what S/MIME does with an elliptic curve one: ECDSA
//! signatures, and ECDH key agreement in place of RSA's key transport (RFC 5753). The curves are
//! NIST's P-256, P-384 and P-521, and the Brainpool ones German authorities use.

use super::asn1::{read, tlv, Node, INTEGER, OCTETS, OID, SEQUENCE};
use super::{failed, Hash, E_CIPHER, E_DAMAGED, E_KEY_TYPE, E_NO_KEY, E_SIGN, OID_AES_PREFIX, OID_RSA};
use super::bp512::BrainpoolP512r1;
use bp256::BrainpoolP256r1;
use bp384::BrainpoolP384r1;
use ecdsa::elliptic_curve::sec1::{FromSec1Point, ModulusSize, ToSec1Point};
use ecdsa::elliptic_curve::{AffinePoint, CurveArithmetic, FieldBytesSize, Generate, PublicKey as Point, SecretKey};
use ecdsa::hazmat::{sign_prehashed_rfc6979, verify_prehashed};
use ecdsa::EcdsaCurve;
use p256::NistP256;
use p384::NistP384;
use p521::NistP521;
use rsa::pkcs8::{DecodePrivateKey, DecodePublicKey};
use rsa::{Pkcs1v15Encrypt, Pkcs1v15Sign, PrivateKey, PublicKey};
use rustls_pki_types::{AlgorithmIdentifier, InvalidSignature, SignatureVerificationAlgorithm};
use sha2_11::{Sha256, Sha512};

pub(super) const OID_EC_KEY: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1];
const OID_ECDSA_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2];
const OID_ECDSA_SHA512: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 4];
/// dhSinglePass-stdDH-sha1kdf and -cofactorDH-sha1kdf: this prefix, then 2 or 3. Every curve here has
/// cofactor 1, so the two are the same sum.
const OID_ECDH_SHA1_PREFIX: &[u8] = &[0x2b, 0x81, 0x05, 0x10, 0x86, 0x48, 0x3f, 0];
/// dhSinglePass-stdDH-sha*kdf (11) and -cofactorDH-sha*kdf (14); the last byte names the hash.
const OID_ECDH_PREFIX: &[u8] = &[0x2b, 0x81, 0x04, 1];
const OID_ECDH_SHA256: &[u8] = &[0x2b, 0x81, 0x04, 1, 11, 1];
const OID_AES256_WRAP: &[u8] = &[0x60, 0x86, 0x48, 1, 0x65, 3, 4, 1, 45];

pub(super) enum Private {
    Rsa(Box<PrivateKey>),
    P256(SecretKey<NistP256>),
    P384(SecretKey<NistP384>),
    P521(SecretKey<NistP521>),
    Bp256(SecretKey<BrainpoolP256r1>),
    Bp384(SecretKey<BrainpoolP384r1>),
    Bp512(SecretKey<BrainpoolP512r1>),
}

#[derive(PartialEq)]
pub(super) enum Public {
    Rsa(PublicKey),
    P256(Point<NistP256>),
    P384(Point<NistP384>),
    P521(Point<NistP521>),
    Bp256(Point<BrainpoolP256r1>),
    Bp384(Point<BrainpoolP384r1>),
    Bp512(Point<BrainpoolP512r1>),
}

/// `$then` with the key of whichever curve `$key` is on.
macro_rules! on_curve {
    ($key:expr, $kind:ident, $rsa:ident => $rsa_then:expr, $k:ident => $then:expr) => {
        match $key {
            $kind::Rsa($rsa) => $rsa_then,
            $kind::P256($k) => $then,
            $kind::P384($k) => $then,
            $kind::P521($k) => $then,
            $kind::Bp256($k) => $then,
            $kind::Bp384($k) => $then,
            $kind::Bp512($k) => $then,
        }
    };
}

/// ECDSA over a digest, DER.
fn ecdsa_sign<C: EcdsaCurve + CurveArithmetic>(key: &SecretKey<C>, digest: &[u8]) -> Vec<u8>
where
    ecdsa::der::MaxSize<C>: ecdsa::elliptic_curve::array::ArraySize,
    <FieldBytesSize<C> as std::ops::Add>::Output: std::ops::Add<ecdsa::der::MaxOverhead> + ecdsa::elliptic_curve::array::ArraySize,
    FieldBytesSize<C>: std::ops::Add,
{
    let (signature, _) = sign_prehashed_rfc6979::<C, Sha512>(&key.to_nonzero_scalar(), digest, &[]);
    signature.to_der().as_bytes().to_vec()
}

/// The secret `key` shares with the holder of `point`.
fn shared<C: CurveArithmetic>(key: &SecretKey<C>, point: &[u8]) -> Result<Vec<u8>, String>
where
    AffinePoint<C>: FromSec1Point<C> + ToSec1Point<C>,
    FieldBytesSize<C>: ModulusSize,
{
    let point = Point::<C>::from_sec1_bytes(point).map_err(|e| failed(E_NO_KEY, e))?;
    Ok(key.diffie_hellman(&point).raw_secret_bytes().to_vec())
}

/// A one-time key for the holder of `to`: its point, and the secret it shares with them.
fn one_time<C: CurveArithmetic>(to: &Point<C>) -> (Vec<u8>, Vec<u8>)
where
    AffinePoint<C>: FromSec1Point<C> + ToSec1Point<C>,
    FieldBytesSize<C>: ModulusSize,
{
    let once = SecretKey::<C>::generate();
    (once.public_key().to_sec1_point(false).as_bytes().to_vec(), once.diffie_hellman(to).raw_secret_bytes().to_vec())
}

impl Private {
    pub fn from_der(der: &[u8]) -> Result<Private, String> {
        PrivateKey::from_pkcs8_der(der)
            .map(|k| Private::Rsa(Box::new(k)))
            .or_else(|_| SecretKey::from_pkcs8_der(der).map(Private::P256))
            .or_else(|_| SecretKey::from_pkcs8_der(der).map(Private::P384))
            .or_else(|_| SecretKey::from_pkcs8_der(der).map(Private::P521))
            .or_else(|_| SecretKey::from_pkcs8_der(der).map(Private::Bp256))
            .or_else(|_| SecretKey::from_pkcs8_der(der).map(Private::Bp384))
            .or_else(|_| SecretKey::from_pkcs8_der(der).map(Private::Bp512))
            .map_err(|e| failed(E_KEY_TYPE, e))
    }

    pub fn public(&self) -> Public {
        match self {
            Private::Rsa(k) => Public::Rsa(PublicKey::from(&**k)),
            Private::P256(k) => Public::P256(k.public_key()),
            Private::P384(k) => Public::P384(k.public_key()),
            Private::P521(k) => Public::P521(k.public_key()),
            Private::Bp256(k) => Public::Bp256(k.public_key()),
            Private::Bp384(k) => Public::Bp384(k.public_key()),
            Private::Bp512(k) => Public::Bp512(k.public_key()),
        }
    }

    /// The digest to sign: SHA-256, which every client reads, but for the two curves that are
    /// stronger than SHA-384 the one their own readers expect.
    pub fn digest(&self) -> Hash {
        match self {
            Private::P521(_) | Private::Bp512(_) => Hash::Sha512,
            _ => Hash::Sha256,
        }
    }

    /// The signature algorithm (an AlgorithmIdentifier) and the signature of a digest [`Self::digest`]
    /// made.
    pub fn sign(&self, digest: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
        let ecdsa = tlv(SEQUENCE, &[&tlv(OID, &[if self.digest() == Hash::Sha512 { OID_ECDSA_SHA512 } else { OID_ECDSA_SHA256 }])]);
        on_curve!(self, Private,
            k => {
                let made = k.sign_with_rng(&mut rand10::rng(), Pkcs1v15Sign::new::<Sha256>(), digest);
                Ok((super::algorithm(OID_RSA), made.map_err(|e| failed(E_SIGN, e))?))
            },
            k => Ok((ecdsa, ecdsa_sign(k, digest)))
        )
    }

    /// The secret shared with the holder of an elliptic curve point.
    fn agree(&self, point: &[u8]) -> Result<Vec<u8>, String> {
        on_curve!(self, Private, _k => Err(E_NO_KEY.to_string()), k => shared(k, point))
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
            .or_else(|_| Point::from_public_key_der(spki).map(Public::P256))
            .or_else(|_| Point::from_public_key_der(spki).map(Public::P384))
            .or_else(|_| Point::from_public_key_der(spki).map(Public::P521))
            .or_else(|_| Point::from_public_key_der(spki).map(Public::Bp256))
            .or_else(|_| Point::from_public_key_der(spki).map(Public::Bp384))
            .or_else(|_| Point::from_public_key_der(spki).map(Public::Bp512))
            .map_err(|e| failed(E_KEY_TYPE, e))
    }

    /// The RecipientInfo that gives the holder of this key, whose certificate is `id`
    /// (IssuerAndSerialNumber), the content key.
    pub fn recipient(&self, id: &[u8], key: &[u8]) -> Result<Vec<u8>, String> {
        // A new key for every message and recipient: nobody can open the mail with the sender's.
        let (point, secret) = on_curve!(self, Public,
            k => {
                let wrapped = k.encrypt(&mut rand10::rng(), Pkcs1v15Encrypt, key).map_err(|e| failed(E_KEY_TYPE, e))?;
                return Ok(tlv(SEQUENCE, &[&[INTEGER, 1, 0], id, &super::algorithm(OID_RSA), &tlv(OCTETS, &[&wrapped])]));
            },
            k => one_time(k)
        );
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

// ── Signatures `ring` does not check ────────────────────────────────────────

/// ECDSA on one curve with one digest, for `webpki` to check mail and certificates with.
struct Ecdsa {
    /// The contents of the key's and the signature's AlgorithmIdentifier.
    key: &'static [u8],
    hash: Hash,
    verify: fn(&[u8], &[u8], &[u8]) -> bool,
}

impl std::fmt::Debug for Ecdsa {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Ecdsa({:02x?}, {:?})", self.key, self.hash)
    }
}

fn verify<C: EcdsaCurve + CurveArithmetic>(point: &[u8], digest: &[u8], signature: &[u8]) -> bool
where
    AffinePoint<C>: FromSec1Point<C> + ToSec1Point<C>,
    FieldBytesSize<C>: ModulusSize,
    ecdsa::der::MaxSize<C>: ecdsa::elliptic_curve::array::ArraySize,
    <FieldBytesSize<C> as std::ops::Add>::Output: std::ops::Add<ecdsa::der::MaxOverhead> + ecdsa::elliptic_curve::array::ArraySize,
    FieldBytesSize<C>: std::ops::Add,
{
    let (Ok(point), Ok(signature)) = (Point::<C>::from_sec1_bytes(point), ecdsa::Signature::<C>::from_der(signature)) else { return false };
    verify_prehashed::<C>(&point.to_projective(), digest, &signature).is_ok()
}

impl SignatureVerificationAlgorithm for Ecdsa {
    fn verify_signature(&self, public_key: &[u8], message: &[u8], signature: &[u8]) -> Result<(), InvalidSignature> {
        (self.verify)(public_key, &self.hash.digest(message), signature).then_some(()).ok_or(InvalidSignature)
    }

    fn public_key_alg_id(&self) -> AlgorithmIdentifier {
        AlgorithmIdentifier::from_slice(self.key)
    }

    fn signature_alg_id(&self) -> AlgorithmIdentifier {
        AlgorithmIdentifier::from_slice(match self.hash {
            Hash::Sha384 => &[OID, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 3],
            Hash::Sha512 => &[OID, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 4],
            _ => &[OID, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2],
        })
    }
}

/// An id-ecPublicKey AlgorithmIdentifier's contents, for a curve.
macro_rules! ec_key {
    ($($curve:expr),+) => { &[OID, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1, OID, $($curve),+] };
}
const P256: &[u8] = ec_key!(8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 3, 1, 7);
const P384: &[u8] = ec_key!(5, 0x2b, 0x81, 4, 0, 34);
const P521: &[u8] = ec_key!(5, 0x2b, 0x81, 4, 0, 35);
const BP256: &[u8] = ec_key!(9, 0x2b, 0x24, 3, 3, 2, 8, 1, 1, 7);
const BP384: &[u8] = ec_key!(9, 0x2b, 0x24, 3, 3, 2, 8, 1, 1, 11);
const BP512: &[u8] = ec_key!(9, 0x2b, 0x24, 3, 3, 2, 8, 1, 1, 13);

macro_rules! ecdsa {
    ($($key:ident $curve:ty: $($hash:ident)+;)+) => { &[$($(&Ecdsa { key: $key, hash: Hash::$hash, verify: verify::<$curve> },)+)+] };
}
static MORE: &[&Ecdsa] = ecdsa! {
    P256 NistP256: Sha512;
    P384 NistP384: Sha512;
    P521 NistP521: Sha256 Sha384 Sha512;
    BP256 BrainpoolP256r1: Sha256 Sha384 Sha512;
    BP384 BrainpoolP384r1: Sha256 Sha384 Sha512;
    BP512 BrainpoolP512r1: Sha256 Sha384 Sha512;
};

/// The ones here for ECDSA with `hash`.
pub(super) fn verifiers(hash: Hash) -> impl Iterator<Item = &'static dyn SignatureVerificationAlgorithm> {
    MORE.iter().filter(move |a| a.hash == hash).map(|a| *a as _)
}

/// Every algorithm a certificate's own signature may use.
pub(super) fn all_verifiers() -> &'static [&'static dyn SignatureVerificationAlgorithm] {
    static ALL: std::sync::OnceLock<Vec<&'static dyn SignatureVerificationAlgorithm>> = std::sync::OnceLock::new();
    ALL.get_or_init(|| webpki::ALL_VERIFICATION_ALGS.iter().copied().chain(MORE.iter().map(|a| *a as _)).collect())
}
