/// Independent intents or route quotes examined at once by one executor or solver pass.
/// All of their requests still acquire the RPC client's shared rate limit.
const CONCURRENT_CHECKS: usize = 4;

pub(crate) mod archive;
pub(crate) mod backup;
pub(crate) mod book;
pub(crate) mod child;
pub(crate) mod deposit_screening;
pub(crate) mod deposit_sweeps;
pub(crate) mod diagnostics;
pub(crate) mod direct;
mod gap;
pub(crate) mod history;
pub(crate) mod maker;
pub(crate) mod mirror;
pub(crate) mod networks;
pub(crate) mod nonce;
pub(crate) mod order_peers;
pub(crate) mod postgres;
pub(crate) mod priority;
pub(crate) mod public_check;
pub(crate) mod reset;
pub(crate) mod restart;
pub(crate) mod solver;
pub(crate) mod sponsored_deposits;
pub(crate) mod standalone;
pub(crate) mod submitter;
pub(crate) mod treasury;
pub(crate) mod worker;
