//! seal-client: the client side of the pool (docs/SPEC.md §1, §2, §4, §6, §7): note files, the JSON
//! witnesses of transact and consolidation proofs, proving them, and the pool calldata. The
//! CLI (`seal-stark transact`, `seal-stark consolidate`) and the browser prover (`seal-wasm`) are thin
//! layers over this module, so both take the same witnesses and produce the same proofs. `sdk`
//! holds the synchronous helpers the browser prover also exports (keys, commitments, nullifiers);
//! `membership` where a witness says its inputs sit (every leaf, or the root and their paths).

pub mod codec;
pub mod consolidate;
pub mod membership;
pub mod memo;
pub mod notes;
pub mod sdk;
pub mod transact;
pub mod words;

#[cfg(test)]
mod tests_rng;
