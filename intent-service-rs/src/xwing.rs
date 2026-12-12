//! X-Wing (draft-connolly-cfrg-xwing-kem-11) as SEAL uses it: SPEC 4.5. The only module that uses
//! the `x-wing` and `ml-kem` crates.
//!
//! A stored 32-byte secret is a parent: it is expanded with HKDF before any use and is never an
//! X-Wing seed itself.

use anyhow::{Result, ensure};
use hkdf::Hkdf;
#[cfg(test)]
use rand::{RngCore, rngs::OsRng};
use sha2::Sha256;
use std::sync::Arc;
use x_wing::{Decapsulator, KeyExport, TryDecapsulate};
use x25519_dalek::StaticSecret;
use zeroize::{Zeroize, Zeroizing};

/// The suite identifier: X-Wing with the formats of SPEC 4.3, 16, 19.4 and 19.7.
pub const SUITE: u8 = 2;
pub const PUBLIC_KEY_BYTES: usize = x_wing::ENCAPSULATION_KEY_SIZE;
pub const CIPHERTEXT_BYTES: usize = x_wing::CIPHERTEXT_SIZE;
pub const ENCAPSULATION_SEED_BYTES: usize = x_wing::ENCAPSULATION_RANDOMNESS_SIZE;
const _: () =
    assert!(PUBLIC_KEY_BYTES == 1216 && CIPHERTEXT_BYTES == 1120 && ENCAPSULATION_SEED_BYTES == 64);
const ML_KEM_KEY_BYTES: usize = 1184;

/// What a 32-byte secret's X-Wing key is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Use {
    /// Viewing-key derivation domain in the shared X-Wing vectors.
    #[cfg_attr(not(test), allow(dead_code))]
    Viewing,
    /// Mailbox-key derivation domain in the shared X-Wing vectors.
    #[cfg_attr(not(test), allow(dead_code))]
    Rfq,
    Submission,
}

impl Use {
    fn name(self) -> &'static [u8] {
        match self {
            Self::Viewing => b"viewing",
            Self::Rfq => b"rfq",
            Self::Submission => b"submission",
        }
    }
}

fn expand(secret: &[u8], salt: &[u8], info: &[&[u8]]) -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(Some(salt), secret)
        .expand_multi_info(info, out.as_mut())
        .expect("32 bytes of HKDF-SHA256");
    out
}

fn from_parent(secret: &[u8], purpose: &[u8]) -> Zeroizing<[u8; 32]> {
    expand(secret, b"seal.xwing", &[b"seal.xwing|", purpose])
}

/// The key of the HMAC that names a job's reserved nullifiers, from the submission seed.
pub fn queue_mac_key(submission_seed: &[u8; 32]) -> Zeroizing<[u8; 32]> {
    from_parent(submission_seed, b"submission-mac")
}

/// The key of deterministic sealing, from the quote key: the API process seals, and does not hold
/// the submission seed that opens.
#[cfg_attr(not(test), allow(dead_code))]
pub fn queue_seal_key(quote_key: &[u8]) -> Zeroizing<[u8; 32]> {
    from_parent(quote_key, b"submission-seal")
}

/// An encapsulation key that passed SPEC 4.5's key check.
#[derive(Clone, Debug)]
pub struct PublicKey {
    #[cfg_attr(not(test), allow(dead_code))]
    key: x_wing::EncapsulationKey,
    bytes: Box<[u8; PUBLIC_KEY_BYTES]>,
}

impl PartialEq for PublicKey {
    fn eq(&self, other: &Self) -> bool {
        self.bytes == other.bytes
    }
}
impl Eq for PublicKey {}

impl PublicKey {
    /// The key check: the length, ML-KEM's modulus check, and an X25519 half that is canonical and
    /// not of low order.
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        ensure!(bytes.len() == PUBLIC_KEY_BYTES, "Invalid encryption key");
        let key = x_wing::EncapsulationKey::try_from(bytes)
            .map_err(|_| anyhow::anyhow!("Invalid encryption key"))?;
        let half: [u8; 32] = bytes[ML_KEM_KEY_BYTES..].try_into()?;
        ensure!(
            canonical(&half)
                && StaticSecret::from([1; 32])
                    .diffie_hellman(&half.into())
                    .was_contributory(),
            "Invalid encryption key"
        );
        Ok(Self {
            key,
            bytes: Box::new(bytes.try_into()?),
        })
    }
    /// 2,432 lowercase hex digits, without `0x`.
    pub fn from_hex(text: &str) -> Result<Self> {
        Self::parse(&lower_hex(text, PUBLIC_KEY_BYTES)?)
    }
    /// `0x` and 2,432 lowercase hex digits.
    pub fn from_prefixed(text: &str) -> Result<Self> {
        Self::from_hex(
            text.strip_prefix("0x")
                .ok_or_else(|| anyhow::anyhow!("Invalid encryption key"))?,
        )
    }
    #[cfg(test)]
    pub fn as_bytes(&self) -> &[u8; PUBLIC_KEY_BYTES] {
        &self.bytes
    }
    pub fn hex(&self) -> String {
        hex::encode(self.bytes.as_slice())
    }
    pub fn prefixed(&self) -> String {
        format!("0x{}", self.hex())
    }
}

/// Whether an X25519 key is below 2^255 - 19, little-endian.
fn canonical(key: &[u8; 32]) -> bool {
    const P: [u8; 32] = {
        let mut p = [0xff; 32];
        p[0] = 0xed;
        p[31] = 0x7f;
        p
    };
    key.iter().rev().lt(P.iter().rev())
}

/// `bytes` bytes of lowercase hex, without a prefix.
pub fn lower_hex(text: &str, bytes: usize) -> Result<Vec<u8>> {
    ensure!(
        text.len() == bytes * 2
            && text
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "Invalid hex value"
    );
    Ok(hex::decode(text)?)
}

/// The keys one 32-byte parent secret gives for one use.
#[derive(Clone)]
pub struct SecretKey {
    key: Arc<x_wing::DecapsulationKeyRejectNonContrib>,
    public: PublicKey,
}

impl SecretKey {
    pub fn new(parent: &[u8; 32], purpose: Use) -> Self {
        let seed = from_parent(parent, purpose.name());
        let key = x_wing::DecapsulationKeyRejectNonContrib::from(*seed);
        let public = PublicKey {
            bytes: Box::new(key.encapsulation_key().to_bytes().0),
            key: key.encapsulation_key().clone(),
        };
        Self {
            key: Arc::new(key),
            public,
        }
    }
    pub fn public(&self) -> &PublicKey {
        &self.public
    }
    /// The shared secret of a ciphertext, or nothing when its length is wrong or its X25519 half
    /// gives an all-zero result: both are ordinary non-matches. A ciphertext for another key gives
    /// an unrelated secret, so only an opened message means anything.
    pub fn decapsulate(&self, ciphertext: &[u8]) -> Option<SharedSecret> {
        let ct: [u8; CIPHERTEXT_BYTES] = ciphertext.try_into().ok()?;
        let mut shared = self.key.try_decapsulate(&ct.into()).ok()?;
        let secret = Zeroizing::new(shared.0);
        shared.0.zeroize();
        Some(SharedSecret::new(secret, &ct, &self.public))
    }
}

/// A shared secret with the ciphertext and receiver key it is bound to. Wiped when dropped.
pub struct SharedSecret {
    secret: Zeroizing<[u8; 32]>,
    salt: Vec<u8>,
}

impl SharedSecret {
    fn new(
        secret: Zeroizing<[u8; 32]>,
        ciphertext: &[u8; CIPHERTEXT_BYTES],
        public: &PublicKey,
    ) -> Self {
        Self {
            secret,
            salt: [ciphertext.as_slice(), public.bytes.as_slice()].concat(),
        }
    }
    pub fn expand(&self, info: &[u8]) -> Zeroizing<[u8; 32]> {
        expand(self.secret.as_slice(), &self.salt, &[info])
    }
    #[cfg(test)]
    pub fn bytes(&self) -> &[u8; 32] {
        &self.secret
    }
}

/// Encapsulates with 64 fresh operating-system bytes.
#[cfg(test)]
pub fn encapsulate(public: &PublicKey) -> ([u8; CIPHERTEXT_BYTES], SharedSecret) {
    let mut seed = Zeroizing::new([0; ENCAPSULATION_SEED_BYTES]);
    OsRng.fill_bytes(seed.as_mut());
    encapsulate_from(public, &seed)
}

/// Encapsulates from a given seed. A seed used for two messages breaks both: only `encapsulate`
/// and `crypto::seal_deterministic` call this.
#[cfg(test)]
pub(crate) fn encapsulate_from(
    public: &PublicKey,
    seed: &Zeroizing<[u8; ENCAPSULATION_SEED_BYTES]>,
) -> ([u8; CIPHERTEXT_BYTES], SharedSecret) {
    let mut randomness = (**seed).into();
    let (ciphertext, mut shared) = public.key.encapsulate_deterministic(&randomness);
    randomness.zeroize();
    let secret = Zeroizing::new(shared.0);
    shared.0.zeroize();
    let ciphertext = ciphertext.0;
    let bound = SharedSecret::new(secret, &ciphertext, public);
    (ciphertext, bound)
}

#[cfg(test)]
pub(crate) mod vectors {
    use super::*;
    use serde_json::Value;

    /// The frozen vectors the SDK checks too.
    pub fn load() -> Value {
        serde_json::from_str(include_str!(
            "../../seal-pool/packages/sdk/test/fixtures/xwing-vectors.json"
        ))
        .unwrap()
    }
    pub fn text<'a>(value: &'a Value, name: &str) -> &'a str {
        value[name].as_str().unwrap_or_else(|| panic!("{name}"))
    }
    pub fn bytes(value: &Value, name: &str) -> Vec<u8> {
        crate::crypto::decode(text(value, name)).unwrap()
    }
    pub fn fixed<const N: usize>(value: &Value, name: &str) -> [u8; N] {
        bytes(value, name).try_into().unwrap()
    }

    fn raw(seed: [u8; 32]) -> SecretKey {
        let key = x_wing::DecapsulationKeyRejectNonContrib::from(seed);
        let public = PublicKey::parse(&key.encapsulation_key().to_bytes()).unwrap();
        SecretKey {
            key: Arc::new(key),
            public,
        }
    }

    #[test]
    fn the_drafts_vectors_hold() {
        let v = load();
        for case in v["xwing"]["vectors"].as_array().unwrap() {
            let secret = raw(fixed(case, "seed"));
            assert_eq!(secret.public().hex(), text(case, "pk"));
            let seed = Zeroizing::new(fixed(case, "eseed"));
            let (ct, shared) = encapsulate_from(secret.public(), &seed);
            assert_eq!(hex::encode(ct), text(case, "ct"));
            assert_eq!(hex::encode(shared.bytes()), text(case, "ss"));
            let opened = secret.decapsulate(&ct).unwrap();
            assert_eq!(opened.bytes(), shared.bytes());
        }
        let decapsulation = &v["xwing"]["decapsulation"];
        for case in decapsulation["unrelated"].as_array().unwrap() {
            let shared = raw(fixed(case, "seed"))
                .decapsulate(&bytes(case, "ct"))
                .unwrap();
            assert_eq!(
                hex::encode(shared.bytes()),
                text(case, "ss"),
                "{}",
                case["name"]
            );
        }
        for case in decapsulation["nonMatch"].as_array().unwrap() {
            assert!(
                raw(fixed(case, "seed"))
                    .decapsulate(&bytes(case, "ct"))
                    .is_none(),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn each_encapsulation_is_fresh() {
        let secret = raw([7; 32]);
        let (first, one) = encapsulate(secret.public());
        let (second, two) = encapsulate(secret.public());
        assert_ne!(first, second);
        assert_ne!(one.bytes(), two.bytes());
        assert_eq!(secret.decapsulate(&first).unwrap().bytes(), one.bytes());
    }

    #[test]
    fn every_rejected_key_is_rejected() {
        let v = load();
        let cases = v["xwing"]["rejectedKeys"].as_array().unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            assert!(
                PublicKey::parse(&bytes(case, "ek")).is_err(),
                "{}",
                case["name"]
            );
        }
        let good = text(&v["keys"]["submission"], "ek");
        assert!(PublicKey::from_hex(good).is_ok());
        assert!(PublicKey::from_hex(&good.to_uppercase()).is_err());
        assert!(PublicKey::from_hex(&format!("0x{good}")).is_err());
        assert!(PublicKey::from_prefixed(good).is_err());
        assert!(PublicKey::from_prefixed(&format!("0x{good}")).is_ok());
    }

    #[test]
    fn every_parent_gives_its_key() {
        let v = load();
        let keys = &v["keys"];
        let single = [
            "account",
            "link",
            "rfqReply",
            "maker",
            "submission",
            "feeViewing",
        ];
        let receive = keys["receive"].as_array().unwrap().iter();
        for case in single.iter().map(|name| &keys[*name]).chain(receive) {
            let purpose = match text(case, "use") {
                "viewing" => Use::Viewing,
                "rfq" => Use::Rfq,
                "submission" => Use::Submission,
                other => panic!("{other}"),
            };
            let parent: [u8; 32] = fixed(case, "secret");
            assert_eq!(
                hex::encode(*from_parent(&parent, purpose.name())),
                text(case, "seed")
            );
            assert_eq!(
                SecretKey::new(&parent, purpose).public().hex(),
                text(case, "ek")
            );
        }
        assert_eq!(
            hex::encode(*queue_mac_key(&fixed(&keys["submission"], "secret"))),
            text(&keys["submission"], "queueMacKey")
        );
        let deterministic = &v["relay"]["deterministic"];
        assert_eq!(
            hex::encode(*queue_seal_key(&bytes(deterministic, "quoteKey"))),
            text(deterministic, "queueSealKey")
        );
    }
}
