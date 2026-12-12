//! One-time deposit addresses (`SealDepositAddressFactory`, docs/hash-based/SPEC.md §4.12): an
//! exchange pays an ordinary-looking address, and anyone may then sweep it into its owner's note
//! for a fee its own terms cap. This relayer sweeps the addresses the app registers with it, for
//! that fee.
//!
//! The relayer is handed only the address's terms, never an address: it computes the address
//! itself (`address_of`, the factory's `addressOf`), after checking once per factory that its
//! computation agrees with the deployment (`transport::deposit_addresses`). The terms are what
//! every sweep publishes in its calldata: the position, the owner's note precommitment, the
//! deposit hint the pool emits with the note (SPEC §4.13), the two fee caps and the rescuer's
//! address. They carry nothing else about the owner, and each address has its own
//! precommitment, hint and rescuer, so two addresses of one owner share no value.
//!
//! Everything here is pure: the terms' checks, the address, the fee cap, the profitability rule
//! and how one watched address moves on from what the chain shows. `runtime::deposit_sweeps`
//! reads the chain and sends the sweeps; `storage::deposit_addresses` keeps the watch list.

use crate::{
    config::{Config, uint},
    domain::{deposit::canonical, quote, stark},
};
use alloy::{
    primitives::{Address, B256, U256, address, hex, keccak256},
    sol,
    sol_types::{SolCall, SolValue},
};
use anyhow::Result;
use serde::{Deserialize, Serialize};

pub use crate::domain::abi::{
    SealDepositAddress::rescueNonceCall,
    SealDepositAddressFactory::{DepositTerms, addressOfCall, quoteCall, sweepCall},
};

/// The factory's `MAX_FEE_BPS`: no address may pay more than 10% of a sweep as its fee.
pub const MAX_FEE_BPS: u16 = 1000;
/// Multicall3, at the same address on every chain this service serves (and on a mainnet fork):
/// one `eth_call` reads every due address at once.
pub const MULTICALL3: Address = address!("cA11bde05977b3631167028862bE2a173976CA11");
/// Sweeps of one address that may fail before it is reported `failed`. It is still retried, less
/// often.
pub const MAX_ATTEMPTS: u32 = 3;
/// A sweep with no receipt after this long was dropped or replaced: the address is read again.
pub const SEND_TIMEOUT_SECONDS: u64 = 600;
/// A sent sweep's receipt is looked for this often.
pub const RECEIPT_SECONDS: u64 = 12;
/// A failed address is tried again this often.
pub const FAILED_SECONDS: u64 = 1_800;
/// The most gas a sweep may take. A real one takes far less (`docs/operations/SIMPLE_RELAYER.md`);
/// an estimate above this is not a sweep worth sending.
pub const MAX_SWEEP_GAS: u64 = 2_000_000;

sol! {
    struct Call3 { address target; bool allowFailure; bytes callData; }
    struct Result3 { bool success; bytes returnData; }
    function aggregate3(Call3[] calls) external payable returns (Result3[] returnData);
}

/// An address's terms as the app sends them: the position and the two digests as `bytes32` hex,
/// `maxFee` as a decimal string.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Terms {
    /// `uint160(token) | mode << 160`; token zero is ETH.
    pub position: B256,
    pub precommitment: B256,
    pub hint: B256,
    pub max_fee: String,
    pub max_fee_bps: u16,
    pub rescuer: Address,
}

/// Why terms are refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The factory would refuse them: no address has these terms.
    Invalid,
    /// This relayer does not serve the position, or cannot value its token.
    Unsupported,
    /// One of the caps is zero, so a sweep could never pay a fee.
    NoFee,
}
impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::Invalid => "invalid_terms",
            Self::Unsupported => "unsupported_position",
            Self::NoFee => "no_fee",
        }
    }
    pub fn message(self) -> &'static str {
        match self {
            Self::Invalid => "These deposit-address terms are invalid.",
            Self::Unsupported => "This relayer does not sweep deposit addresses of this position.",
            Self::NoFee => "This deposit address pays no fee, so this relayer does not sweep it.",
        }
    }
}

impl Terms {
    /// The terms as the factory takes them, after the checks of its `argsOf` that need no chain
    /// read: a nonzero canonical precommitment (SPEC §1.4), a fee rate within `MAX_FEE_BPS`, a
    /// rescuer and a position id (mode idle or Aave). `maxFee` must be a canonical decimal, so one
    /// address has one stored form.
    pub fn checked(&self) -> Result<DepositTerms, Refusal> {
        let max_fee = uint(&self.max_fee).map_err(|_| Refusal::Invalid)?;
        let position = U256::from_be_bytes(self.position.0);
        if self.precommitment.is_zero()
            || !canonical(self.precommitment)
            || self.max_fee_bps > MAX_FEE_BPS
            || self.rescuer.is_zero()
            || stark::position_parts(position).is_err()
            || max_fee >= U256::from(1) << 128
        {
            return Err(Refusal::Invalid);
        }
        if max_fee.is_zero() || self.max_fee_bps == 0 {
            return Err(Refusal::NoFee);
        }
        Ok(DepositTerms {
            position,
            precommitment: self.precommitment,
            hint: self.hint,
            maxFee: max_fee.to::<u128>(),
            maxFeeBps: self.max_fee_bps,
            rescuer: self.rescuer,
        })
    }
    /// The token the address takes (zero for ETH): the position's, when it is one of the pool's
    /// registered positions this relayer lists, this relayer can value what a sweep pays it, and
    /// (on Ethereum, where the factory takes nothing else) it is an idle position.
    pub fn token(&self, config: &Config) -> Result<Address, Refusal> {
        let position = config
            .positions
            .iter()
            .find(|position| position.id == self.position)
            .ok_or(Refusal::Unsupported)?;
        if config.chain_id == 1 && position.mode_number() != 0 {
            return Err(Refusal::Unsupported);
        }
        let asset = config
            .assets
            .get(&position.token)
            .ok_or(Refusal::Unsupported)?;
        let valued = asset.native_wrapped
            || position.token.is_zero()
            || config.mode != "profitable"
            || (!asset.usd.is_empty() && !config.native_usd.is_empty());
        if !valued {
            return Err(Refusal::Unsupported);
        }
        Ok(position.token)
    }
}

/// The implementation every address clones: the factory's first `CREATE`.
pub fn implementation(factory: Address) -> Address {
    factory.create(1)
}

/// The address with `terms`, deployed or not: the factory's `addressOf`, an OpenZeppelin 5.2
/// clone with immutable arguments `abi.encode(terms)` (192 bytes) at the CREATE2 salt zero.
pub fn address_of(factory: Address, terms: &DepositTerms) -> Address {
    let args = terms.abi_encode();
    let mut code = Vec::with_capacity(args.len() + 55);
    code.push(0x61);
    code.extend_from_slice(&((args.len() + 45) as u16).to_be_bytes());
    code.extend_from_slice(&hex!("3d81600a3d39f3363d3d373d3d3d363d73"));
    code.extend_from_slice(implementation(factory).as_slice());
    code.extend_from_slice(&hex!("5af43d82803e903d91602b57fd5bf3"));
    code.extend_from_slice(&args);
    factory.create2(B256::ZERO, keccak256(code))
}

/// Terms the startup check reads `addressOf` for: valid for the factory (a registered position of
/// `config`, idle where Ethereum requires it), so the deployment answers with an address.
pub fn probe_terms(config: &Config) -> Option<DepositTerms> {
    let position = config
        .positions
        .iter()
        .find(|position| config.chain_id != 1 || position.mode_number() == 0)?;
    Some(DepositTerms {
        position: position.id(),
        precommitment: B256::with_last_byte(1),
        hint: B256::repeat_byte(0x5e),
        maxFee: 1,
        maxFeeBps: 1,
        rescuer: Address::with_last_byte(1),
    })
}

/// The largest fee a sweep of `amount` may pay: the smaller of `maxFee` and `maxFeeBps` of it,
/// rounded down, as the contract's `depositFeeCap` computes it (without overflow for any amount).
pub fn fee_cap(amount: U256, terms: &DepositTerms) -> U256 {
    let bps = U256::from(terms.maxFeeBps);
    let ten_thousand = U256::from(10_000);
    let rate = amount / ten_thousand * bps + amount % ten_thousand * bps / ten_thousand;
    rate.min(U256::from(terms.maxFee))
}

/// The two calls one address takes in a Multicall3 read: the factory's `quote` of its terms, and
/// the address's own `rescueNonce`, which answers 32 bytes once it has code and nothing before.
pub fn read_calls(factory: Address, address: Address, terms: &DepositTerms) -> [Call3; 2] {
    [
        Call3 {
            target: factory,
            allowFailure: true,
            callData: quoteCall {
                terms: terms.clone(),
            }
            .abi_encode()
            .into(),
        },
        Call3 {
            target: address,
            allowFailure: true,
            callData: rescueNonceCall {}.abi_encode().into(),
        },
    ]
}

/// One address's reading from its two calls' results, or `None` when the factory did not answer
/// or computed another address for its terms: such an address is never swept.
pub fn reading(address: Address, quoted: &Result3, nonce: &Result3) -> Option<Reading> {
    if !quoted.success {
        return None;
    }
    let quoted = quoteCall::abi_decode_returns(&quoted.returnData).ok()?;
    (quoted.account == address).then_some(Reading {
        amount: quoted.amount,
        cap: quoted.cap,
        deployed: nonce.success && nonce.returnData.len() == 32,
    })
}

/// What a sweep must earn to be sent: `cost`, the gas it is estimated to take at the next block's
/// price (with Base's L1 and operator fees), plus this relayer's markup on it and its profit
/// floor. It is the formula every quote charges, so a sweep earns what any relayed action does.
pub fn required_wei(cost: U256, markup_bps: u64, floor: U256) -> Result<U256> {
    Ok(quote::marked_up(cost, markup_bps, floor)?.1)
}

/// Where one watched address stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    /// Nothing has arrived.
    Watching,
    /// Funds wait to be swept: being prepared, or not yet worth a sweep (`reason`).
    Received,
    /// This relayer sent a sweep and waits for its receipt.
    Sweeping,
    /// Swept into the owner's note, by this relayer or by someone else.
    Swept,
    /// This relayer's sweeps failed `MAX_ATTEMPTS` times. It still tries again, less often.
    Failed,
}
impl State {
    pub fn name(self) -> &'static str {
        match self {
            Self::Watching => "watching",
            Self::Received => "received",
            Self::Sweeping => "sweeping",
            Self::Swept => "swept",
            Self::Failed => "failed",
        }
    }
    pub fn parse(name: &str) -> Option<Self> {
        [
            Self::Watching,
            Self::Received,
            Self::Sweeping,
            Self::Swept,
            Self::Failed,
        ]
        .into_iter()
        .find(|state| state.name() == name)
    }
}

/// What the chain shows of one address now, as the factory's `quote` reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reading {
    /// Its balance of the position's token, plus its ETH when that token is WETH.
    pub amount: U256,
    /// The largest fee a sweep of `amount` may pay.
    pub cap: U256,
    /// It has code: someone swept or rescued it at least once.
    pub deployed: bool,
}

/// How this relayer's last sweep of an address ended, as far as its receipt shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sent {
    Succeeded,
    /// Mined and failed: it moved nothing but gas.
    Reverted,
    /// No receipt yet, or none could be read.
    Pending,
}

/// The next step for one address, from its state, the chain and its last sweep's receipt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// Nothing changed.
    Wait,
    /// Its funds are gone and this relayer did not sweep them: someone else swept it (it has
    /// code), or a reorg took the deposit back (it has none).
    Gone { swept: bool },
    /// Funds wait: sweep them if the fee pays for it.
    Sweep,
    /// This relayer's sweep was mined.
    Swept,
    /// This relayer's sweep reverted or was dropped. The address is read again; after
    /// `MAX_ATTEMPTS` it is reported failed.
    Retry { failed: bool, reason: &'static str },
}

/// Moves one address on. Repeating a step changes nothing, so a check that runs twice, a lane
/// that reads an address another lane swept, a reorg or a restart are all safe: only funds that
/// are still there are ever swept, and never while this relayer's own sweep of them is pending.
pub fn step(
    state: State,
    attempts: u32,
    sent_at: Option<u64>,
    reading: &Reading,
    sent: Option<Sent>,
    now: u64,
) -> Step {
    if state == State::Sweeping {
        let failed = attempts + 1 >= MAX_ATTEMPTS;
        return match sent {
            Some(Sent::Succeeded) => Step::Swept,
            Some(Sent::Reverted) => Step::Retry {
                failed,
                reason: "sweep_reverted",
            },
            _ if now.saturating_sub(sent_at.unwrap_or(0)) >= SEND_TIMEOUT_SECONDS => Step::Retry {
                failed,
                reason: "sweep_unconfirmed",
            },
            _ => Step::Wait,
        };
    }
    if !reading.amount.is_zero() {
        // A first deposit, the rest of a partial one, a second one after a sweep, or a deposit a
        // reorg gave back after the sweep that took it.
        return Step::Sweep;
    }
    match state {
        State::Received | State::Failed => Step::Gone {
            swept: reading.deployed,
        },
        // Swept by someone else between two checks, such as the owner from a wallet.
        State::Watching if reading.deployed => Step::Gone { swept: true },
        _ => Step::Wait,
    }
}

/// When an address in `state` is read again. Addresses registered (or registered again) in the
/// last day, `fresh`, are checked every `poll` seconds; older ones a tenth as often.
pub fn next_check(state: State, fresh: bool, poll: u64, now: u64) -> u64 {
    now + match state {
        State::Sweeping => RECEIPT_SECONDS,
        State::Failed => FAILED_SECONDS,
        State::Received => poll,
        State::Watching | State::Swept if fresh => poll,
        State::Watching | State::Swept => poll * 10,
    }
}
