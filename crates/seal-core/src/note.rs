//! Keys, notes and nullifiers, natively (docs/SPEC.md §1).

use p3_field::PrimeCharacteristicRing;
use rand::RngExt;
use seal_air::params::{
    ASSET_LIMB_BITS, ASSET_LIMBS, BLIND_LEN, LIMB_BITS, SHARE_LIMBS, SK_LEN, TAG_NF, TAG_NF_DUMMY,
    TAG_NOTE, TAG_PK, TAG_PRE,
};

use crate::F;
use crate::hash::{Block, DIGEST, Digest, compress, from_bytes, hash_block, write_words};
pub use crate::statement::Scope;
use seal_air::params::{ASSET_WORDS, BLOCK_LIMBS, DOMAIN_LIMBS, SK_WORDS};
use seal_air::trace::blake3::pair;

pub type Sk = [F; SK_LEN];
pub type Asset = [F; ASSET_LIMBS];

/// Hash the full 64-byte input.
pub fn out(x: Block) -> Digest {
    hash_block(&x)
}

fn random_elems<const N: usize, R: rand::Rng>(rng: &mut R) -> [F; N] {
    core::array::from_fn(|_| F::new(rng.random_range(0..0x7f00_0001u32)))
}

/// A fresh spending key from `rng` (OS randomness in wallets).
pub fn random_sk<R: rand::Rng>(rng: &mut R) -> Sk {
    random_elems(rng)
}

pub fn random_digest<R: rand::Rng>(rng: &mut R) -> Digest {
    from_bytes(&rng.random())
}

/// The first four bytes are the domain tag in ASCII.
pub fn tagged(tag: u32) -> Block {
    let mut block = [F::ZERO; BLOCK_LIMBS];
    block[..DOMAIN_LIMBS].copy_from_slice(&pair(tag.swap_bytes()));
    block
}
pub fn pk_input(sk: &Sk) -> Block {
    let mut block = tagged(TAG_PK);
    write_words(&mut block[DOMAIN_LIMBS..][..SK_WORDS], sk);
    block
}

pub fn owner_input(tag: u32, pk: &Digest, blind: &[F; BLIND_LEN]) -> Block {
    let mut block = tagged(tag);
    block[DOMAIN_LIMBS..][..DIGEST].copy_from_slice(pk);
    write_words(&mut block[DOMAIN_LIMBS + DIGEST..], blind);
    block
}
/// `pk = out(TAG_PK ‖ sk ‖ 0^7)`.
pub fn pk(sk: &Sk) -> Digest {
    out(pk_input(sk))
}

/// Position modes (docs/SPEC.md §1.3).
pub const MODE_IDLE: u8 = 0;
pub const MODE_AAVE: u8 = 1;

/// The asset id of a position: `positionId = uint160(token) | mode << 160` (162 bits; bit
/// 161 reserved, 0) in little-endian 27-bit limbs, `asset[i] = (positionId >> 27 i) mod 2^27`.
pub fn position_id(token: &[u8; 20], mode: u8) -> Asset {
    assert!(
        mode <= 1,
        "mode is 0 (idle) or 1 (Aave); bit 161 is reserved"
    );
    // Bit b of positionId.
    let bit = |b: usize| -> u64 {
        if b < 160 {
            ((token[19 - b / 8] >> (b % 8)) & 1) as u64
        } else if b == 160 {
            mode as u64
        } else {
            0
        }
    };
    core::array::from_fn(|m| {
        F::from_u64(
            (0..ASSET_LIMB_BITS)
                .map(|j| bit(ASSET_LIMB_BITS * m + j) << j)
                .sum(),
        )
    })
}

/// The idle position of a token.
pub fn asset_id(token: &[u8; 20]) -> Asset {
    position_id(token, MODE_IDLE)
}

/// `shares[k] = (x >> 16 k) mod 2^16`.
pub fn share_limbs(x: u128) -> [F; SHARE_LIMBS] {
    core::array::from_fn(|k| F::from_u32(((x >> (LIMB_BITS * k)) & 0xffff) as u32))
}

/// The opening of a precommitment: the owner's `pk` and a blinding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Owner {
    pub pk: Digest,
    pub blind: [F; BLIND_LEN],
}

impl Owner {
    pub fn new<R: rand::Rng>(pk: Digest, rng: &mut R) -> Self {
        Owner {
            pk,
            blind: random_elems(rng),
        }
    }

    /// `TAG_PRE ‖ pk ‖ blind`.
    pub fn pre_input(&self) -> Block {
        owner_input(TAG_PRE, &self.pk, &self.blind)
    }

    /// `pre = out(TAG_PRE ‖ pk ‖ blind)`.
    pub fn pre(&self) -> Digest {
        out(self.pre_input())
    }
}

pub fn cm1_input(pre: &Digest, asset: &Asset) -> Block {
    let mut block = tagged(TAG_NOTE);
    block[DOMAIN_LIMBS..][..DIGEST].copy_from_slice(pre);
    write_words(&mut block[DOMAIN_LIMBS + DIGEST..][..ASSET_WORDS], asset);
    block
}

pub fn share_block(shares: u128) -> Digest {
    let mut words = [F::ZERO; DIGEST];
    write_words(&mut words, &share_limbs(shares));
    words
}
/// `cm = compress(out(TAG_NOTE ‖ pre ‖ asset ‖ 0), shares)`.
pub fn commitment(pre: &Digest, asset: &Asset, shares: u128) -> Digest {
    compress(&out(cm1_input(pre, asset)), &share_block(shares))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Note {
    pub asset: Asset,
    pub shares: u128,
    pub owner: Owner,
}

impl Note {
    pub fn commitment(&self) -> Digest {
        commitment(&self.owner.pre(), &self.asset, self.shares)
    }
}

/// First lane of the scope in a nullifier key's input (after tag, key and the two index lanes).
pub const SCOPE_LANE: usize = DOMAIN_LIMBS + SK_WORDS + 4;

pub fn index_words(index: u32) -> [F; 4] {
    let [lo, hi] = pair(index);
    [lo, F::ZERO, hi, F::ZERO]
}
pub fn nk_input(tag: u32, key: &Sk, index: u32, scope: &Scope) -> Block {
    let mut block = tagged(tag);
    write_words(&mut block[DOMAIN_LIMBS..][..SK_WORDS], key);
    block[DOMAIN_LIMBS + SK_WORDS..SCOPE_LANE].copy_from_slice(&index_words(index));
    write_words(&mut block[SCOPE_LANE..], scope);
    block
}

/// Nullifier of a note: `compress(cm, out(TAG_NF ‖ sk ‖ index ‖ scope))` (docs/SPEC.md §1.6).
pub fn nullifier(sk: &Sk, cm: &Digest, index: u32, scope: &Scope) -> Digest {
    compress(cm, &out(nk_input(TAG_NF, sk, index, scope)))
}

/// Dummy nullifier of a disabled input:
/// `compress(rho, out(TAG_NF_DUMMY ‖ sk ‖ index ‖ scope))`.
pub fn nullifier_dummy(sk: &Sk, rho: &Digest, index: u32, scope: &Scope) -> Digest {
    compress(rho, &out(nk_input(TAG_NF_DUMMY, sk, index, scope)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use p3_field::PrimeField32;
    use rand::Rng;

    #[test]
    fn position_limbs_are_27_bits_of_token_and_mode() {
        let mut a = [0u8; 20];
        a[19] = 0x01; // bit 0
        assert_eq!(asset_id(&a)[0], F::ONE);
        let a = [0xffu8; 20];
        let id = asset_id(&a);
        assert!(
            id[..5]
                .iter()
                .all(|x| x.as_canonical_u32() == (1 << 27) - 1)
        );
        assert_eq!(id[5].as_canonical_u32(), (1 << 25) - 1); // bits 135..160
        let aave = position_id(&a, MODE_AAVE);
        assert_eq!(aave[..5], id[..5]);
        assert_eq!(aave[5].as_canonical_u32(), (1 << 26) - 1); // the mode bit is bit 25 of limb 5
        assert_eq!(asset_id(&[0; 20]), [F::ZERO; 6]);
        assert_eq!(
            position_id(&[0; 20], MODE_AAVE)[5].as_canonical_u32(),
            1 << 25
        );
    }

    /// `positionId → 6 × 27-bit` limbs (docs/SPEC.md §1.3), over random tokens and both modes:
    /// every limb is < 2^27 < p, and the limbs reassemble `token | mode << 160` with bit 161
    /// clear, so the map is injective. `share_limbs`: 16-bit limbs that reassemble the amount.
    #[test]
    fn position_and_share_limbs_round_trip() {
        let mut rng = crate::tests_rng::seeded(0x5eed_0044);
        for _ in 0..2000 {
            let mut token = [0u8; 20];
            rng.fill_bytes(&mut token);
            for mode in [MODE_IDLE, MODE_AAVE] {
                let a = position_id(&token, mode);
                assert!(
                    a.iter()
                        .all(|x| x.as_canonical_u32() < 1 << ASSET_LIMB_BITS)
                );
                // Bit b of the reassembled id, from limb b / 27.
                let bit = |b: usize| {
                    (a[b / ASSET_LIMB_BITS].as_canonical_u32() >> (b % ASSET_LIMB_BITS)) & 1
                };
                let mut got = [0u8; 21];
                for b in 0..ASSET_LIMBS * ASSET_LIMB_BITS {
                    if b >= 168 {
                        assert_eq!(bit(b), 0, "bit {b} above the position id");
                    } else {
                        got[20 - b / 8] |= (bit(b) as u8) << (b % 8);
                    }
                }
                assert_eq!(got[1..], token);
                assert_eq!(got[0], mode, "bit 160 is the mode, bit 161 reserved");
            }
            let x = (rng.next_u64() as u128) << 64 | rng.next_u64() as u128;
            let l = share_limbs(x);
            assert!(l.iter().all(|y| y.as_canonical_u32() < 1 << LIMB_BITS));
            let back = l.iter().rev().fold(0u128, |acc, y| {
                acc << LIMB_BITS | y.as_canonical_u32() as u128
            });
            assert_eq!(back, x);
        }
    }

    #[test]
    fn dummy_and_note_nullifiers_are_domain_separated() {
        let mut rng = rand::make_rng::<rand::rngs::StdRng>();
        let sk = random_sk(&mut rng);
        let note = Note {
            asset: asset_id(&[7; 20]),
            shares: 5,
            owner: Owner::new(pk(&sk), &mut rng),
        };
        let cm = note.commitment();
        // A dummy with rho = cm, the same key and index, still differs from the real nullifier.
        let scope = [F::ZERO; seal_air::params::SCOPE_LEN];
        assert_ne!(
            nullifier_dummy(&sk, &cm, 3, &scope),
            nullifier(&sk, &cm, 3, &scope)
        );
    }

    /// Reference vectors of scoped nullifiers (docs/SPEC.md §1.6, issue #9): a fixed note in
    /// two pools (Ethereum and Base, the same pool address), at the same index.
    #[test]
    fn scope_vectors() {
        use crate::statement::scope;
        let sk: Sk = core::array::from_fn(|i| F::from_u32(1000 + i as u32));
        let owner = Owner {
            pk: pk(&sk),
            blind: core::array::from_fn(|i| F::from_u32(2000 + i as u32)),
        };
        let note = Note {
            asset: asset_id(&[0x11; 20]),
            shares: 1_000_000,
            owner,
        };
        let cm = note.commitment();
        let pool = [0x22; 20];
        let (eth, base) = (scope(1, &pool), scope(8453, &pool));
        let hex = |d: &[F]| -> std::string::String {
            d.iter()
                .map(|x| std::format!("{:08x}", x.as_canonical_u32()))
                .collect()
        };
        let digest = |d: &Digest| -> String {
            crate::hash::digest_word(d)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        let nf_eth = nullifier(&sk, &cm, 7, &eth);
        let nf_base = nullifier(&sk, &cm, 7, &base);
        std::eprintln!(
            "scope_vectors: scope(1) {} scope(8453) {} cm {} nf(1) {} nf(8453) {}",
            hex(&eth),
            hex(&base),
            digest(&cm),
            digest(&nf_eth),
            digest(&nf_base)
        );
        // Identical notes at identical indices in two scopes: different nullifiers.
        assert_eq!(
            digest(&cm),
            "3db53253b76f2182ede08704cd2546c538a2646d840ce73f5d27b5dc90fc0d47"
        );
        assert_ne!(nf_eth, nf_base);
        // The scope reaches the nullifier only through the key's five free lanes.
        assert_eq!(nf_eth, compress(&cm, &out(nk_input(TAG_NF, &sk, 7, &eth))));
        assert_eq!(hex(&eth), SCOPE_ETH);
        assert_eq!(hex(&base), SCOPE_BASE);
        assert_eq!(digest(&nf_eth), NF_ETH);
        assert_eq!(digest(&nf_base), NF_BASE);
    }
    const SCOPE_ETH: &str = "0ec87e903e845cb108d097840e91d56e2908093e";
    const SCOPE_BASE: &str = "118de93725cc61dc11b97f031a84effc1eea9dfc";
    const NF_ETH: &str = "b6807e045b7b7f2038b699822d2c4c628a7824fd5e426c385b5e1786b204ac84";
    const NF_BASE: &str = "4406b5464669946eb8a956b6efcf151621c4ad0466f4b71cf6ba6ebc82141d2d";
}
