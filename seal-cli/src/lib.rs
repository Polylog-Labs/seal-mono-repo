//! `seal`, the account CLI of the hash-based pool (docs/hash-based/SPEC.md): keys from the 24
//! recovery words, notes rebuilt from the pool's logs, proofs made natively and checked before
//! they are sent.

mod abi;
mod action;
mod address;
mod chain;
mod cli;
mod config;
mod memo;
mod ops;
pub mod rpc;
mod store;
mod util;
mod wallet;
mod words;
mod xwing;

pub use cli::run;
