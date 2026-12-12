//! X-Wing (seal-pool-mono's suite, docs/hash-based/SPEC.md §4.13), the only module that uses
//! `x-wing`. Every stored or derived 32-byte secret is a parent: the keys below are expanded from
//! it, and it is used for nothing else.

use anyhow::{Result, anyhow, ensure};
use hkdf::Hkdf;
use sha2::Sha256;
use x_wing::{
    Ciphertext, DecapsulationKeyRejectNonContrib, Decapsulator, EncapsulationKey, KeyExport,
    TryDecapsulate,
};
use x25519_dalek::StaticSecret;
use zeroize::{Zeroize, Zeroizing};

use crate::util::random_bytes;

/// The suite identifier, the first byte of an address and of a hybrid envelope.
pub const SUITE: u8 = 2;
pub const EK_BYTES: usize = x_wing::ENCAPSULATION_KEY_SIZE;
pub const CT_BYTES: usize = x_wing::CIPHERTEXT_SIZE;

/// What a parent's X-Wing key is for: the `use` of its seed's label.
#[derive(Clone, Copy)]
pub enum Use {
    Viewing,
}

fn expand(parent: &[u8; 32], purpose: &str) -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(b"seal.xwing"), parent)
        .expand(format!("seal.xwing|{purpose}").as_bytes(), out.as_mut())
        .expect("32-byte HKDF output");
    out
}

fn seed(parent: &[u8; 32], purpose: Use) -> Zeroizing<[u8; 32]> {
    expand(
        parent,
        match purpose {
            Use::Viewing => "viewing",
        },
    )
}

/// A 1,216-byte X-Wing encapsulation key that passed the checks of SPEC section 4.5.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicKey(Box<[u8; EK_BYTES]>);

impl PublicKey {
    /// Reads an encapsulation key: its length, the ML-KEM modulus check, and an X25519 half that
    /// is canonical and not of low order.
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let bytes: [u8; EK_BYTES] = bytes
            .try_into()
            .map_err(|_| anyhow!("invalid X-Wing key length"))?;
        EncapsulationKey::try_from(bytes.as_slice()).map_err(|_| anyhow!("invalid X-Wing key"))?;
        let pk_x: [u8; 32] = bytes[EK_BYTES - 32..].try_into()?;
        // Below 2^255 - 19, with the top bit clear: little-endian ed ff … ff 7f.
        let canonical = pk_x[31] < 0x7f
            || (pk_x[31] == 0x7f
                && (pk_x[0] < 0xed || pk_x[1..31].iter().any(|byte| *byte != 0xff)));
        ensure!(canonical, "invalid X-Wing key");
        // Scalars are multiples of the cofactor, so any scalar gives one answer.
        ensure!(
            StaticSecret::from([1; 32])
                .diffie_hellman(&pk_x.into())
                .was_contributory(),
            "invalid X-Wing key"
        );
        Ok(Self(Box::new(bytes)))
    }

    pub fn as_bytes(&self) -> &[u8; EK_BYTES] {
        &self.0
    }

    /// Encapsulates with 64 fresh bytes from the operating system.
    pub fn encapsulate(&self) -> Shared {
        self.encapsulate_with(&Zeroizing::new(random_bytes()))
    }

    pub(crate) fn encapsulate_with(&self, eseed: &[u8; 64]) -> Shared {
        let key = EncapsulationKey::try_from(self.0.as_slice()).expect("a checked key");
        let (ct, mut ss) = key.encapsulate_deterministic(eseed.into());
        let shared = Shared::new(&ct, self, &ss);
        ss.as_mut_slice().zeroize();
        shared
    }
}

/// The decapsulation key of a parent secret. It expands the seed at every use; `x-wing` wipes it.
pub struct SecretKey {
    key: DecapsulationKeyRejectNonContrib,
    public: PublicKey,
}

impl SecretKey {
    pub fn derive(parent: &[u8; 32], purpose: Use) -> Self {
        Self::from_seed(&seed(parent, purpose))
    }

    fn from_seed(seed: &[u8; 32]) -> Self {
        let key = DecapsulationKeyRejectNonContrib::from(*seed);
        let mut bytes = Box::new([0u8; EK_BYTES]);
        bytes.copy_from_slice(&key.encapsulation_key().to_bytes());
        Self {
            key,
            public: PublicKey(bytes),
        }
    }

    pub fn public(&self) -> &PublicKey {
        &self.public
    }

    /// The secret shared by `ct`, or `None` for an all-zero X25519 result, an ordinary non-match.
    /// Any other ciphertext gives some secret, so only an opened message says that it matched.
    pub fn decapsulate(&self, ct: &[u8; CT_BYTES]) -> Option<Shared> {
        let ct: &Ciphertext = ct.into();
        let mut ss = self.key.try_decapsulate(ct).ok()?;
        let shared = Shared::new(ct, &self.public, &ss);
        ss.as_mut_slice().zeroize();
        Some(shared)
    }
}

/// A KEM ciphertext and its shared secret, from which keys are expanded with `ct || EK` as salt.
pub struct Shared {
    salt: Vec<u8>,
    ss: Zeroizing<[u8; 32]>,
}

impl Shared {
    fn new(ct: &[u8], ek: &PublicKey, ss: &[u8]) -> Self {
        let mut secret = Zeroizing::new([0u8; 32]);
        secret.copy_from_slice(ss);
        Self {
            salt: [ct, ek.as_bytes()].concat(),
            ss: secret,
        }
    }

    pub fn ct(&self) -> &[u8] {
        &self.salt[..CT_BYTES]
    }

    pub fn key(&self, info: &str) -> Zeroizing<[u8; 32]> {
        let mut out = Zeroizing::new([0u8; 32]);
        Hkdf::<Sha256>::new(Some(&self.salt), self.ss.as_ref())
            .expand(info.as_bytes(), out.as_mut())
            .expect("32-byte HKDF output");
        out
    }
}

#[cfg(test)]
pub(crate) mod tests;
