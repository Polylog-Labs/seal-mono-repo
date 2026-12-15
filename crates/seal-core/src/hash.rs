//! Full unkeyed BLAKE3. Every digest is exactly 32 bytes, including the high bits.
use crate::F;
use p3_field::{PrimeCharacteristicRing, PrimeField32};
pub use seal_air::params::{BLOCK_LIMBS, DEPTH, DIGEST};
use std::sync::LazyLock;

/// On-disk root keys must not cross hash suites. The EVM statement remains
/// sixteen Keccak limbs, so its width alone cannot identify a compatible key.
pub const ROOT_KEY_HEADER: &[u8] = b"SEAL-ROOT-BLAKE3\x01";

pub type Digest = [F; DIGEST];
pub type Block = [F; BLOCK_LIMBS];

/// Split a canonical field element before using it in a byte string or public input.
pub fn words(x: F) -> [F; 2] {
    seal_air::trace::blake3::pair(x.as_canonical_u32())
}
pub fn write_words(dst: &mut [F], src: &[F]) {
    assert_eq!(dst.len(), src.len() * 2);
    for (pair, word) in dst.chunks_exact_mut(2).zip(src) {
        pair.copy_from_slice(&words(*word));
    }
}

pub fn digest_word(d: &Digest) -> [u8; 32] {
    let mut result = [0; 32];
    for (bytes, limb) in result.chunks_exact_mut(2).zip(d) {
        let x = u16::try_from(limb.as_canonical_u32()).expect("digest limb must fit in 16 bits");
        bytes.copy_from_slice(&x.to_le_bytes());
    }
    result
}

pub fn from_bytes(w: &[u8; 32]) -> Digest {
    core::array::from_fn(|i| F::from_u16(u16::from_le_bytes([w[2 * i], w[2 * i + 1]])))
}

pub fn hash_block(input: &Block) -> Digest {
    let mut bytes = [0; 64];
    for (b, half) in bytes.chunks_exact_mut(32).zip(input.chunks_exact(DIGEST)) {
        b.copy_from_slice(&digest_word(half.try_into().unwrap()));
    }
    from_bytes(blake3::hash(&bytes).as_bytes())
}

pub fn compress(l: &Digest, r: &Digest) -> Digest {
    let mut block = [F::ZERO; BLOCK_LIMBS];
    block[..DIGEST].copy_from_slice(l);
    block[DIGEST..].copy_from_slice(r);
    hash_block(&block)
}

pub static ZEROS: LazyLock<[Digest; DEPTH + 1]> = LazyLock::new(|| {
    let mut z = [[F::ZERO; DIGEST]; DEPTH + 1];
    for i in 0..DEPTH {
        z[i + 1] = compress(&z[i], &z[i]);
    }
    z
});
