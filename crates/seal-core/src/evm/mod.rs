//! EVM verifier reference: calldata encoding of a direct proof and a flat verifier over it.
//!
//! `verify::Verifier` is the executable specification of the Solidity verifier; it is checked
//! byte-for-byte (transcript) and verdict-for-verdict against `p3_uni_stark::verify`.

#[cfg(feature = "prover")]
pub mod blake3_sol;
pub mod constraints;
pub mod encode;
#[cfg(feature = "prover")]
pub mod program;
pub mod shape;
#[cfg(feature = "prover")]
pub mod sol;
pub mod transcript;
#[cfg(feature = "prover")]
pub mod verifier_sol;
pub mod verify;
#[cfg(feature = "prover")]
mod yul_runs;

#[cfg(test)]
mod tests;

#[cfg(feature = "prover")]
pub use encode::encode_proof;
pub use shape::Shape;
pub use verify::{Trace, Verifier, VerifyError};

#[cfg(test)]
mod tests_transact;

#[cfg(test)]
mod tests_consolidate;
