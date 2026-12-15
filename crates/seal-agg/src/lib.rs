//! seal batch path (docs/SPEC.md §A): client proofs under the salted-ZK D5 BLAKE3 inner
//! config, and their trusted aggregation into one keccak root proof whose statement is the
//! ordered public values of the 16 slots.

// Field arithmetic over parallel arrays reads clearer with explicit indices.
#![allow(clippy::needless_range_loop)]

pub mod batch;
pub mod blake3;
mod blake3_table;
pub mod cfg;
pub mod child;
pub mod evm;
pub mod layer;
mod memory;
pub mod recair;
pub mod shape;
mod serialize;
