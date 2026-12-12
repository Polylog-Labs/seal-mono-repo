//! The context a direct proof is bound to (docs/SPEC.md §2.2), as `SealPool.sol` computes it.
//!
//! `ctx[i] = (h >> 30 i) mod 2^30` for `h = keccak256(abi.encode(CTX_TAG, chainId, pool,
//! recipient, relayer, fee, actionHash, memoHash, hint, expiry))` read as a big-endian integer: 240
//! bits of the hash, each limb < 2^30 < p. The AIR does not constrain `ctx`; it is a public
//! value, so the Fiat-Shamir transcript binds it and any change to a bound field invalidates
//! the proof.
//!
//! Both preimages are fixed-width `abi.encode` of static types, one 32-byte word per field, so
//! the fields are recoverable from the preimage (the encoding is injective) and two preimages of
//! one length differ in word 0, their domain (docs/SPEC.md §1.1). Binding then rests on the
//! premise named K240 in docs/SPEC.md §2.2: keccak256 kept to its low 240 bits
//! (`OPEN_QUESTIONS.md` Q1).

use p3_field::PrimeCharacteristicRing;
use seal_air::params::{SCOPE_LEN, SCOPE_LIMB_BITS};
use sha3::{Digest as _, Keccak256};

use crate::F;

fn word_u64(x: u64) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[24..].copy_from_slice(&x.to_be_bytes());
    w
}

fn word_addr(a: &[u8; 20]) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(a);
    w
}

/// Limbs of `ctx` (and the first [`SCOPE_LEN`] of a scope).
pub const CTX_LIMBS: usize = 8;
/// Bits per limb: 8 × 30 = 240 bits of the hash, each limb < 2^30 < p.
pub const CTX_LIMB_BITS: usize = SCOPE_LIMB_BITS;

/// Limbs of a 256-bit big-endian hash: limb i is bits [30 i, 30 i + 30).
pub fn ctx_from_hash(h: &[u8; 32]) -> [F; CTX_LIMBS] {
    core::array::from_fn(|i| {
        let mut v: u32 = 0;
        for b in 0..CTX_LIMB_BITS {
            let bit = CTX_LIMB_BITS * i + b; // bit index from the least significant end
            let byte = h[31 - bit / 8];
            v |= (((byte >> (bit % 8)) & 1) as u32) << b;
        }
        F::from_u32(v)
    })
}

/// A short ASCII string as a left-aligned `bytes32`, as Solidity's `bytes32("...")`.
pub const fn bytes32(s: &[u8]) -> [u8; 32] {
    let mut t = [0u8; 32];
    let mut i = 0;
    while i < s.len() {
        t[i] = s[i];
        i += 1;
    }
    t
}

/// `bytes32("seal/transact-ctx-hint")` (docs/SPEC.md §2.2).
pub const CTX_TAG: [u8; 32] = bytes32(b"seal/transact-ctx-hint");

/// `bytes32("seal/scope")` (docs/SPEC.md §1.6).
pub const SCOPE_TAG: [u8; 32] = bytes32(b"seal/scope");

/// A pool's scope: five 30-bit limbs of a keccak hash (docs/SPEC.md §1.6).
pub type Scope = [F; SCOPE_LEN];

/// ABI words of the scope preimage: `SCOPE_TAG, chainId, pool`.
pub const SCOPE_WORDS: usize = 3;

/// `abi.encode(SCOPE_TAG, chainId, pool)`.
pub fn scope_preimage(chain_id: u64, pool: &[u8; 20]) -> [u8; 32 * SCOPE_WORDS] {
    let mut b = [0u8; 32 * SCOPE_WORDS];
    for (w, word) in [SCOPE_TAG, word_u64(chain_id), word_addr(pool)]
        .iter()
        .enumerate()
    {
        b[32 * w..32 * w + 32].copy_from_slice(word);
    }
    b
}

/// `scope = limbs 0..5 of keccak256(abi.encode(SCOPE_TAG, chainId, pool))`.
pub fn scope(chain_id: u64, pool: &[u8; 20]) -> Scope {
    let limbs = ctx_from_hash(&Keccak256::digest(scope_preimage(chain_id, pool)).into());
    core::array::from_fn(|i| limbs[i])
}

/// ABI words of the ctx preimage: `CTX_TAG` and the nine fields of [`TransactCtx`].
pub const CTX_WORDS: usize = 10;

/// What a transact proof is bound to besides its statement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TransactCtx {
    pub chain_id: u64,
    pub pool: [u8; 20],
    pub recipient: [u8; 20],
    pub relayer: [u8; 20],
    pub fee: u128,
    pub action_hash: [u8; 32],
    pub memo_hash: [u8; 32],
    pub hint: [u8; 32],
    pub expiry: u64,
}

impl TransactCtx {
    /// `abi.encode(CTX_TAG, chainId, pool, recipient, relayer, fee, actionHash, memoHash,
    /// hint, expiry)`: ten words, each field right-aligned in its own (`uint256`, `address`,
    /// `bytes32`).
    pub fn preimage(&self) -> [u8; 32 * CTX_WORDS] {
        let mut fee = [0u8; 32];
        fee[16..].copy_from_slice(&self.fee.to_be_bytes());
        let words = [
            CTX_TAG,
            word_u64(self.chain_id),
            word_addr(&self.pool),
            word_addr(&self.recipient),
            word_addr(&self.relayer),
            fee,
            self.action_hash,
            self.memo_hash,
            self.hint,
            word_u64(self.expiry),
        ];
        let mut b = [0u8; 32 * CTX_WORDS];
        for (w, word) in words.iter().enumerate() {
            b[32 * w..32 * w + 32].copy_from_slice(word);
        }
        b
    }

    /// `keccak256(abi.encode(CTX_TAG, chainId, pool, recipient, relayer, fee, actionHash,
    /// memoHash, hint, expiry))` in 30-bit limbs.
    pub fn limbs(&self) -> [F; CTX_LIMBS] {
        ctx_from_hash(&Keccak256::digest(self.preimage()).into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p3_field::PrimeField32;
    use rand::rngs::StdRng;
    use rand::{Rng, RngExt};

    /// Property tests' cases and seed.
    const CASES: usize = 2000;
    const SEED: u64 = 0x5eed_0044;

    fn random_ctx(rng: &mut StdRng) -> TransactCtx {
        let mut b = |n: usize| -> Vec<u8> { (0..n).map(|_| rng.random()).collect() };
        TransactCtx {
            chain_id: u64::from_be_bytes(b(8).try_into().unwrap()),
            pool: b(20).try_into().unwrap(),
            recipient: b(20).try_into().unwrap(),
            relayer: b(20).try_into().unwrap(),
            fee: u128::from_be_bytes(b(16).try_into().unwrap()),
            action_hash: b(32).try_into().unwrap(),
            memo_hash: b(32).try_into().unwrap(),
            hint: b(32).try_into().unwrap(),
            expiry: u64::from_be_bytes(b(8).try_into().unwrap()),
        }
    }

    /// The inverse of [`TransactCtx::preimage`] on its image: every field is read back from its
    /// own word, and every padding byte is zero. Its existence is the injectivity argument.
    fn decode_ctx(b: &[u8; 32 * CTX_WORDS]) -> Option<TransactCtx> {
        let w = |i: usize| -> &[u8] { &b[32 * i..32 * i + 32] };
        let zero = |x: &[u8]| x.iter().all(|&y| y == 0);
        let uint = |i: usize, n: usize| zero(&w(i)[..32 - n]).then(|| &w(i)[32 - n..]);
        if w(0) != CTX_TAG {
            return None;
        }
        Some(TransactCtx {
            chain_id: u64::from_be_bytes(uint(1, 8)?.try_into().ok()?),
            pool: uint(2, 20)?.try_into().ok()?,
            recipient: uint(3, 20)?.try_into().ok()?,
            relayer: uint(4, 20)?.try_into().ok()?,
            fee: u128::from_be_bytes(uint(5, 16)?.try_into().ok()?),
            action_hash: w(6).try_into().ok()?,
            memo_hash: w(7).try_into().ok()?,
            hint: w(8).try_into().ok()?,
            expiry: u64::from_be_bytes(uint(9, 8)?.try_into().ok()?),
        })
    }

    /// The vector `TransactPV.t.sol::test_ctx_matches_rust` checks in Solidity.
    #[test]
    fn ctx_vector_matches_solidity() {
        let c = TransactCtx {
            chain_id: 31_337,
            pool: [0xaa; 20],
            recipient: [0xbb; 20],
            relayer: [0xcc; 20],
            fee: 12_345,
            action_hash: [0; 32],
            memo_hash: [0x5a; 32],
            hint: [0; 32],
            expiry: 1_700_000_000,
        };
        let want = [
            479_077_109,
            978_772_987,
            659_544_844,
            712_182_628,
            846_538_264,
            293_894_259,
            189_618_706,
            821_846_603,
        ];
        assert_eq!(c.limbs().map(|x| x.as_canonical_u32()), want);
    }

    /// The ctx preimage is fixed-width `abi.encode`: 320 bytes, `CTX_TAG` in word 0, and the
    /// fields come back from it, so distinct contexts have distinct preimages (docs/SPEC.md
    /// §2.2). The limbs are `ctx_from_hash` of its keccak256.
    #[test]
    fn ctx_preimage_is_injective_abi_encode() {
        let mut rng = crate::tests_rng::seeded(SEED);
        for _ in 0..CASES {
            let c = random_ctx(&mut rng);
            let b = c.preimage();
            assert_eq!(b.len(), 32 * CTX_WORDS);
            assert_eq!(decode_ctx(&b), Some(c));
            assert_eq!(c.limbs(), ctx_from_hash(&Keccak256::digest(b).into()));
        }
    }

    /// The scope preimage is `abi.encode(SCOPE_TAG, chainId, pool)`: three words, the pool
    /// right-aligned, and never the length of a ctx preimage.
    #[test]
    fn scope_preimage_is_abi_encode() {
        let mut rng = crate::tests_rng::seeded(SEED);
        for _ in 0..CASES {
            let chain_id: u64 = rng.random();
            let pool: [u8; 20] = core::array::from_fn(|_| rng.random());
            let b = scope_preimage(chain_id, &pool);
            assert_eq!(b[..32], SCOPE_TAG);
            assert_eq!(b[32..56], [0; 24]);
            assert_eq!(b[56..64], chain_id.to_be_bytes());
            assert_eq!(b[64..76], [0; 12]);
            assert_eq!(b[76..], pool);
        }
        assert_ne!(SCOPE_WORDS, CTX_WORDS);
    }

    /// Premise K240's map: the eight limbs are exactly bits 0..240 of the hash, each < 2^30 < p,
    /// so `ctx_from_hash(h) = ctx_from_hash(h')` iff `h ≡ h' mod 2^240` (docs/SPEC.md §2.2).
    #[test]
    fn ctx_limbs_are_the_low_240_bits() {
        let mut rng = crate::tests_rng::seeded(SEED);
        for _ in 0..CASES {
            let mut h = [0u8; 32];
            rng.fill_bytes(&mut h);
            let l = ctx_from_hash(&h);
            assert!(l.iter().all(|x| x.as_canonical_u32() < 1 << 30));
            // Reassemble bits 0..240 (big-endian bytes 2..32) from the limbs.
            let mut low = [0u8; 32];
            for (i, x) in l.iter().enumerate() {
                for b in 0..30 {
                    let bit = 30 * i + b;
                    low[31 - bit / 8] |= (((x.as_canonical_u32() >> b) & 1) as u8) << (bit % 8);
                }
            }
            assert_eq!(low[2..], h[2..]);
            assert_eq!(low[..2], [0, 0]);
            // The top 16 bits are dropped.
            let mut g = h;
            g[0] ^= 0x80;
            g[1] ^= 0x01;
            assert_eq!(ctx_from_hash(&g), l);
        }
    }

    #[test]
    fn transact_ctx_binds_every_field() {
        let base = TransactCtx {
            chain_id: 1,
            pool: [1; 20],
            recipient: [2; 20],
            relayer: [3; 20],
            fee: 4,
            action_hash: [5; 32],
            memo_hash: [6; 32],
            hint: [0; 32],
            expiry: 7,
        };
        let c = base.limbs();
        let variants = [
            TransactCtx {
                chain_id: 2,
                ..base
            },
            TransactCtx {
                pool: [9; 20],
                ..base
            },
            TransactCtx {
                recipient: [9; 20],
                ..base
            },
            TransactCtx {
                relayer: [9; 20],
                ..base
            },
            TransactCtx { fee: 5, ..base },
            TransactCtx {
                action_hash: [9; 32],
                ..base
            },
            TransactCtx {
                memo_hash: [9; 32],
                ..base
            },
            TransactCtx {
                hint: [9; 32],
                ..base
            },
            TransactCtx { expiry: 8, ..base },
        ];
        for v in variants {
            assert_ne!(v.limbs(), c);
        }
    }

    #[test]
    fn limbs_cover_the_low_240_bits() {
        let mut h = [0u8; 32];
        h[31] = 0x01; // bit 0
        h[0] = 0x80; // bit 255, dropped
        let c = ctx_from_hash(&h);
        assert_eq!(c[0].as_canonical_u32(), 1);
        assert!(c[1..].iter().all(|x| x.as_canonical_u32() == 0));
        let c = ctx_from_hash(&[0xff; 32]);
        assert!(c.iter().all(|x| x.as_canonical_u32() == (1 << 30) - 1));
    }
}
