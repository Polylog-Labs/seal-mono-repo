//! Native verification of the pool's direct proofs, for a relayer (docs/SPEC.md §5.7).
//!
//! The inputs are what `SealPool` receives: the proof bytes (SPEC §0.8) and the public values,
//! 124 for a transact proof (§2.2) and 173 for a consolidation (§6.2). The check is the flat
//! verifier `evm::Verifier` at P100T, the executable specification of
//! `TransactVerifierP100T` / `ConsolidateVerifierP100T` (§0.9, §5.2): a proof it accepts, the
//! deployed verifier accepts, and a proof it rejects reverts there. The pool's own checks (a
//! committed root, unspent nullifiers, the ctx fields, the expiry) are not part of it.
//!
//! Each verifier (shape, symbolic constraints, periodic columns) is built once per process and
//! shared by every thread.

use std::sync::OnceLock;

use p3_field::integers::QuotientMap;

use crate::F;
use crate::config::{P100T, Profile};
use crate::evm::verify::{Verifier, VerifyError};

/// The profile of the deployed direct verifiers (SPEC §5.6).
pub const PROFILE: Profile = P100T;

/// Bytes of one ABI `uint256` public value.
pub const WORD: usize = 32;

/// The `TransactAir<2, 3>` verifier at `PROFILE`, built on first use.
fn transact_verifier() -> &'static Verifier {
    static V: OnceLock<Verifier> = OnceLock::new();
    V.get_or_init(|| Verifier::transact(&PROFILE))
}

/// The `ConsolidateAir<8, 1>` verifier at `PROFILE`, built on first use.
fn consolidate_verifier() -> &'static Verifier {
    static V: OnceLock<Verifier> = OnceLock::new();
    V.get_or_init(|| Verifier::consolidate(&PROFILE))
}

/// Public values as field elements: each must be canonical (`< p`), as the Solidity verifiers
/// require (`VerifyFailed(3)`, SPEC §0.9).
fn field_values(pv: &[u32]) -> Result<Vec<F>, VerifyError> {
    pv.iter()
        .map(|&x| F::from_canonical_checked(x).ok_or(VerifyError::PublicValues))
        .collect()
}

/// Verifies a transact proof (`TransactAir<2, 3>`, P100T) against its 124 public values, as
/// `TransactVerifierP100T.verify(proof, pv)` does.
pub fn verify_transact(proof: &[u8], pv: &[u32]) -> Result<(), VerifyError> {
    transact_verifier().verify(proof, &field_values(pv)?)?;
    Ok(())
}

/// Verifies a consolidation proof (`ConsolidateAir<8, 1>`, P100T) against its 173 public values,
/// as `ConsolidateVerifierP100T.verify(proof, pv)` does.
pub fn verify_consolidate(proof: &[u8], pv: &[u32]) -> Result<(), VerifyError> {
    consolidate_verifier().verify(proof, &field_values(pv)?)?;
    Ok(())
}

/// The public values of an ABI `uint256[]` (big-endian 32-byte words, as `SealPool.transact`
/// and `consolidate` take them, concatenated). A word of 2^32 or more is rejected here; one in
/// `[p, 2^32)` is rejected by `verify_transact` / `verify_consolidate`.
pub fn public_values(words: &[u8]) -> Result<Vec<u32>, VerifyError> {
    if !words.len().is_multiple_of(WORD) {
        return Err(VerifyError::PublicValues);
    }
    words
        .chunks_exact(WORD)
        .map(|w| {
            let (high, low) = w.split_at(WORD - 4);
            if high.iter().any(|&b| b != 0) {
                return Err(VerifyError::PublicValues);
            }
            Ok(u32::from_be_bytes(low.try_into().expect("4 bytes")))
        })
        .collect()
}
