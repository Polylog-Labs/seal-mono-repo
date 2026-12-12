//! Encodings of the client side: hex, 32-byte ABI words, digests (docs/SPEC.md §0.3: limb 0 in
//! the top 32 bits) and the pool's leaves. Shared by the CLI and the browser prover.

use std::array;

use anyhow::{Context, Result, anyhow, bail};
use p3_field::PrimeField32;
use sha3::{Digest as _, Keccak256};

use seal_core::F;
use seal_core::evm::sol;
use seal_core::hash::Digest;
pub use seal_core::hash::{digest_word, word_digest};
use seal_core::tree::Tree;

pub fn hex(b: &[u8]) -> String {
    format!("0x{}", sol::hex(b))
}

pub fn unhex(s: &str) -> Result<Vec<u8>> {
    let t = s.trim().trim_start_matches("0x");
    if !t.len().is_multiple_of(2) {
        bail!("odd hex length: {s}");
    }
    (0..t.len() / 2)
        .map(|i| u8::from_str_radix(&t[2 * i..2 * i + 2], 16).with_context(|| format!("hex {s}")))
        .collect()
}

/// A 32-byte word from hex (left-padded when shorter).
pub fn word(s: &str) -> Result<[u8; 32]> {
    let t = s.trim().trim_start_matches("0x");
    if t.len() > 64 {
        bail!("more than 32 bytes: {s}");
    }
    let b = unhex(&format!("{t:0>64}"))?;
    Ok(b.try_into().expect("32 bytes"))
}

pub fn addr(s: &str) -> Result<[u8; 20]> {
    let b = unhex(s)?;
    b.try_into()
        .map_err(|_| anyhow!("address must be 20 bytes: {s}"))
}

/// A digest from its bytes32 form, every limb canonical.
pub fn digest_of(w: &[u8; 32]) -> Result<Digest> {
    word_digest(w).ok_or_else(|| anyhow!("non-canonical digest limb"))
}

/// A digest from hex.
pub fn digest(s: &str) -> Result<Digest> {
    digest_of(&word(s)?).with_context(|| format!("digest {s}"))
}

pub fn digest_hex(d: &Digest) -> String {
    hex(&digest_word(d))
}

/// The digest at public value `at`, as hex.
pub fn pv_digest(pv: &[F], at: usize) -> String {
    digest_hex(&array::from_fn(|i| pv[at + i]))
}

/// Canonical values, comma-separated.
pub fn fe_list(xs: &[F]) -> String {
    xs.iter()
        .map(|x| x.as_canonical_u32().to_string())
        .collect::<Vec<_>>()
        .join(",")
}

pub fn keccak(data: &[u8]) -> [u8; 32] {
    Keccak256::digest(data).into()
}

/// A `uint256` ABI word.
pub fn u_word(x: u128) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[16..].copy_from_slice(&x.to_be_bytes());
    w
}

/// An `address` ABI word.
pub fn addr_word(a: &[u8; 20]) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(a);
    w
}

/// The pool's leaves from `INDEX CM [CM...]` lines (the CMs at INDEX, INDEX + 1, ...; the index
/// in decimal or 0x hex; blank lines skipped), in any order; every index below the largest must
/// be present exactly once. The lines come from the pool's `Deposit`, `Transact` and
/// `Consolidate` events (`scripts/e2e.sh`, `sync`).
pub fn parse_leaves<'a>(lines: impl IntoIterator<Item = &'a str>) -> Result<Vec<Digest>> {
    let mut at: Vec<(u64, Digest)> = Vec::new();
    for line in lines.into_iter().map(str::trim).filter(|l| !l.is_empty()) {
        let mut it = line.split_whitespace();
        let i = it.next().expect("non-empty");
        let first = match i.strip_prefix("0x") {
            Some(h) => u64::from_str_radix(h, 16),
            None => i.parse::<u64>(),
        }
        .with_context(|| format!("leaf index {i}"))?;
        for (k, cm) in it.enumerate() {
            at.push((first + k as u64, digest(cm)?));
        }
    }
    at.sort_by_key(|x| x.0);
    for (k, (i, _)) in at.iter().enumerate() {
        if *i != k as u64 {
            bail!("leaf {k} missing or duplicated (found index {i})");
        }
    }
    Ok(at.into_iter().map(|x| x.1).collect())
}

/// The tree of `leaves`.
pub fn tree_of(leaves: &[Digest]) -> Tree {
    let mut tree = Tree::new();
    for l in leaves {
        tree.insert(*l);
    }
    tree
}

/// An optional address (zero when absent).
pub fn opt_addr(s: Option<&str>) -> Result<[u8; 20]> {
    s.map_or(Ok([0; 20]), addr)
}

/// An optional 32-byte word (zero when absent).
pub fn opt_word(s: Option<&str>) -> Result<[u8; 32]> {
    s.map_or(Ok([0; 32]), word)
}

/// An optional decimal amount (zero when absent).
pub fn opt_amount(s: Option<&str>, key: &str) -> Result<u128> {
    s.map_or(Ok(0), |x| {
        x.parse::<u128>().with_context(|| key.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use p3_field::PrimeCharacteristicRing;
    use rand::{Rng, RngExt};

    /// `bytes32 ↔ 8 limbs` (docs/SPEC.md §0.3): a canonical digest survives the word and back;
    /// a word decodes exactly when its eight big-endian limbs are < p, and then re-encodes to
    /// itself. So each digest has one word and each accepted word one digest.
    #[test]
    fn digest_word_round_trips() {
        let mut rng = crate::tests_rng::seeded(0x5eed_0044);
        for _ in 0..2000 {
            let d: Digest = array::from_fn(|_| F::new(rng.random_range(0..F::ORDER_U32)));
            assert_eq!(digest_of(&digest_word(&d)).unwrap(), d);
            let mut w = [0u8; 32];
            rng.fill_bytes(&mut w);
            // Push about half the limbs to the top of the range, some past p.
            for i in 0..8 {
                if rng.random::<bool>() {
                    w[4 * i] |= 0x7f;
                }
            }
            let canonical = (0..8).all(|i| {
                u32::from_be_bytes(w[4 * i..4 * i + 4].try_into().unwrap()) < F::ORDER_U32
            });
            match digest_of(&w) {
                Ok(d) => {
                    assert!(canonical);
                    assert_eq!(digest_word(&d), w);
                }
                Err(_) => assert!(!canonical),
            }
        }
        let top = digest_word(&[F::NEG_ONE; 8]);
        assert_eq!(digest_of(&top).unwrap(), [F::NEG_ONE; 8]);
    }

    #[test]
    fn leaves_parse_by_index() {
        let a = digest_hex(&[F::ONE; 8]);
        let b = digest_hex(&[F::TWO; 8]);
        let text = format!("0x1 {b} {a}\n\n0 {a}\n");
        let l = parse_leaves(text.lines()).unwrap();
        assert_eq!(l, vec![[F::ONE; 8], [F::TWO; 8], [F::ONE; 8]]);
        assert!(parse_leaves([format!("1 {b}").as_str()]).is_err());
        assert!(parse_leaves([format!("0 {a}").as_str(), format!("0 {b}").as_str()]).is_err());
    }

    #[test]
    fn words_and_digests_round_trip() {
        let d = [
            F::new(7),
            F::ONE,
            F::TWO,
            F::ZERO,
            F::ONE,
            F::TWO,
            F::new(3),
            F::new(9),
        ];
        assert_eq!(digest(&digest_hex(&d)).unwrap(), d);
        assert!(digest(&hex(&[0xff; 32])).is_err());
        assert_eq!(word("0x1").unwrap(), u_word(1));
        assert!(addr("0x01").is_err());
    }
}
