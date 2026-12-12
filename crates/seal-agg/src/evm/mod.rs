//! EVM verifier reference for the batch root proof: its key, calldata encoding and a flat
//! verifier over the calldata (the executable specification of the Solidity root verifier).

pub mod compile;
pub mod encode;
pub mod key;
pub mod model;
pub mod sol;
pub mod verify;

pub use encode::{Layout, encode_root};
pub use key::RootKey;
pub use verify::{Trace, Verifier, VerifyError};
