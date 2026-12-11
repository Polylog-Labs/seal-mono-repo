//! Poseidon1-16 over KoalaBear and the statement's hash functions (docs/SPEC.md §0.2).

use std::sync::LazyLock;

use p3_field::{PrimeCharacteristicRing, PrimeField32};
use p3_koala_bear::{Poseidon1KoalaBear, default_koalabear_poseidon1_16};
use p3_symmetric::Permutation;

use crate::F;

pub use seal_air::params::{DEPTH, DIGEST};

pub type Digest = [F; DIGEST];

static PERM: LazyLock<Poseidon1KoalaBear<16>> = LazyLock::new(default_koalabear_poseidon1_16);

/// The Poseidon1-16 permutation with Plonky3's KoalaBear constants (8 full + 20 partial rounds).
pub fn permute(state: [F; 16]) -> [F; 16] {
    PERM.permute(state)
}

/// Truncated permutation: `H(l ‖ r)[0..8]`. Merkle node compression.
pub fn compress(l: &Digest, r: &Digest) -> Digest {
    let mut s = [F::ZERO; 16];
    s[..DIGEST].copy_from_slice(l);
    s[DIGEST..].copy_from_slice(r);
    truncate(&permute(s))
}

/// The `bytes32` encoding of a digest: eight big-endian 32-bit limbs, limb 0 first
/// (docs/SPEC.md §0.3).
pub fn digest_word(d: &Digest) -> [u8; 32] {
    let mut w = [0u8; 32];
    for (i, x) in d.iter().enumerate() {
        w[4 * i..4 * i + 4].copy_from_slice(&x.as_canonical_u32().to_be_bytes());
    }
    w
}

/// The digest of a `bytes32` (the inverse of [`digest_word`]), or `None` when a limb is not
/// canonical (≥ p).
pub fn word_digest(w: &[u8; 32]) -> Option<Digest> {
    let mut d = [F::ZERO; DIGEST];
    for (i, x) in d.iter_mut().enumerate() {
        let v = u32::from_be_bytes(w[4 * i..4 * i + 4].try_into().expect("4 bytes"));
        if v >= F::ORDER_U32 {
            return None;
        }
        *x = F::new(v);
    }
    Some(d)
}

pub fn truncate(state: &[F; 16]) -> Digest {
    state[..DIGEST].try_into().unwrap()
}

/// `zeros[0]` is the empty leaf (eight zeros); `zeros[i + 1] = compress(zeros[i], zeros[i])`.
pub static ZEROS: LazyLock<[Digest; DEPTH + 1]> = LazyLock::new(|| {
    let mut z = [[F::ZERO; DIGEST]; DEPTH + 1];
    for i in 0..DEPTH {
        z[i + 1] = compress(&z[i], &z[i]);
    }
    z
});
