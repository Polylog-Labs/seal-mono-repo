//! seal-core: witnesses and traces, proof configurations, proving, the Rust mirror of the EVM
//! verifiers and the Solidity generators of the pool's direct proofs (docs/SPEC.md).
//!
//! Features: `prover` (proving, traces, keys, generators) and `verifier` (`verify`: the native
//! verifier of the direct proofs, SPEC §5.7), both default, and `hash` (`hash`, `note`,
//! `pending`, `statement`: Poseidon1 and the note functions, SPEC §0.2, §1.4–§1.7), which
//! `prover` includes. A relayer takes `default-features = false, features = ["verifier"]` to
//! verify, and adds `"hash"` to recompute a commitment or a nullifier.

// Field arithmetic over parallel arrays reads clearer with explicit indices.
#![allow(clippy::needless_range_loop)]

pub mod config;
#[cfg(feature = "prover")]
pub mod demo;
#[cfg(feature = "prover")]
pub mod domains;
pub mod evm;
#[cfg(feature = "hash")]
pub mod hash;
#[cfg(feature = "prover")]
pub mod keys;
#[cfg(feature = "hash")]
pub mod note;
#[cfg(feature = "hash")]
pub mod pending;
#[cfg(feature = "prover")]
pub mod prove;
#[cfg(feature = "prover")]
pub mod recover;
#[cfg(feature = "prover")]
pub mod soundness;
#[cfg(feature = "hash")]
pub mod statement;
#[cfg(feature = "prover")]
pub mod trace;
/// `TransactAir` (docs/SPEC.md §2), re-exported from `seal-air`.
pub mod transact {
    pub use seal_air::transact::*;
}
/// `ConsolidateAir` (docs/SPEC.md §6), re-exported from `seal-air`.
pub mod consolidate {
    pub use seal_air::consolidate::*;
}
#[cfg(feature = "prover")]
pub mod tree;
#[cfg(feature = "verifier")]
pub mod verify;

use p3_field::extension::QuinticTrinomialExtensionField;

/// The base field, KoalaBear (docs/SPEC.md §0.2).
pub use seal_air::F;
/// The quintic extension of the challenges and out-of-domain values (docs/SPEC.md §0.6).
pub type EF = QuinticTrinomialExtensionField<F>;

#[cfg(test)]
mod tests_consolidate;
#[cfg(test)]
mod tests_transact;
#[cfg(test)]
mod tests_zk;

#[cfg(test)]
mod tests_rng;
