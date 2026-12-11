//! What the batch route costs and when a batch pays for itself.
//!
//! A slot is priced at its share of a batch of its tier `k` (4, 8 or 16): `ceil(cost(k) / k)`,
//! so tier 16 is the cheapest, plus what its own payout adds (an ERC-20 or Aave withdrawal) and
//! its fee note's share of the claim that later spends it, with `batch.marginBps` on top, at the
//! start price (`start_price`). `cost(n)` is the gas of the four-transaction route for `n` slots
//! (`Config::batch_fixed_gas` + `BATCH_SLOT_GAS · n`, each slot's payout allowance) plus one
//! `commitRoot` allowance: a batch commits at most one root, the pool's current one, for all of
//! its `newRoot` slots. A batch can start only while the fees of its live slots cover
//! `cost(n) · (1 + margin)` at the start price: `k` slots of tier `k` do at the price they were
//! quoted at, fewer only once gas is cheaper than it was; `engine` says when it does start. Once
//! a transaction of it is mined, the rest is sent only while the live fees cover what is left.

use crate::{
    config::{
        BATCH_AAVE_PAYOUT_GAS, BATCH_SLOT_GAS, BATCH_SLOTS, BATCH_TOKEN_PAYOUT_GAS, Config,
        PoolPosition,
    },
    domain::quote::{self, Priced, add, muldiv},
    transport::rpc::{Head, Rpc},
};
use alloy::primitives::U256;
use anyhow::Result;

/// The fewest slots `BatchSettlement.settle` takes. A lone slot rarely pays for the route, but
/// one that does may settle.
pub const MIN_SLOTS: usize = 1;
/// At most this many slots of a batch may pay out of an Aave position (`SealPool`'s
/// `BATCH_MAX_AAVE_PAYOUTS`); a third reverts the whole batch.
pub const MAX_AAVE_PAYOUTS: usize = 2;
/// How much higher than the next base fee a batch is priced to start at, in basis points: one
/// block of the base fee's fastest rise (12.5%), since a batch's transactions follow one another
/// block by block.
pub const START_BUFFER_BPS: u64 = 1250;

/// The price a batch must pay for itself at to start, and a slot is quoted at: the next base fee
/// raised by `START_BUFFER_BPS`, plus the tip.
pub fn start_price(next_base_fee: U256, priority: U256) -> U256 {
    muldiv(
        next_base_fee,
        U256::from(10_000 + START_BUFFER_BPS),
        U256::from(10_000),
        true,
    )
    .unwrap_or(U256::MAX)
    .saturating_add(priority)
}

/// What a slot's payout adds to `settle`: two ERC-20 transfers, and a withdrawal from Aave.
/// Payments and claims pay nothing out.
pub fn payout_gas(operation: &str, position: &PoolPosition) -> u64 {
    if operation != "withdraw" {
        return 0;
    }
    let token = if position.token.is_zero() {
        0
    } else {
        BATCH_TOKEN_PAYOUT_GAS
    };
    let aave = if position.mode == "aave" {
        BATCH_AAVE_PAYOUT_GAS
    } else {
        0
    };
    token + aave
}

/// Gas of the four-transaction route for `n` slots whose payouts add `payouts`, with an allowance
/// for `commits` root commits, and at least one (a batch sends at most one).
pub fn route_gas(config: &Config, n: u64, commits: u64, payouts: u64) -> u64 {
    config
        .batch_fixed_gas()
        .saturating_add(BATCH_SLOT_GAS.saturating_mul(n))
        .saturating_add(payouts)
        .saturating_add(config.root_commit_gas().0.saturating_mul(commits.max(1)))
}

/// A slot's share of a batch of `tier` slots at `price` (`start_price`), and its own payout's
/// gas: the gas it pays for and its network cost, its fee note's claim share included, as a
/// direct quote's `networkCost` reports them.
pub async fn slot_cost(
    config: &Config,
    rpc: &Rpc,
    head: &Head,
    price: U256,
    operation: &str,
    position: &PoolPosition,
    tier: u8,
) -> Result<(u64, Priced)> {
    let slots = u64::from(tier).clamp(1, BATCH_SLOTS);
    let full = route_gas(config, slots, 1, 0);
    let own = payout_gas(operation, position);
    let (execution, l1, operator) = rpc
        .costs_at(config, head, price, full, config.unsigned_bytes)
        .await?;
    let share = |wei: U256| muldiv(wei, U256::from(1), U256::from(slots), true);
    let claim = quote::network_cost(config, rpc, head, price, operation, 1, 0)
        .await?
        .claim_wei;
    let payout = U256::from(own).saturating_mul(price);
    Ok((
        full.div_ceil(slots) + own,
        Priced {
            execution: add(add(share(execution)?, claim)?, payout)?,
            l1: share(l1)?,
            operator: share(operator)?,
            claim_wei: claim,
        },
    ))
}

/// What a batch costs in wei: `gas` at `price`, and `notes` fee notes' claim shares.
pub fn cost(gas: u64, price: U256, notes: u64, claim: U256) -> U256 {
    U256::from(gas)
        .saturating_mul(price)
        .saturating_add(claim.saturating_mul(U256::from(notes)))
}

/// Whether `value` covers `cost` with `margin_bps` on top.
pub fn covers(value: U256, cost: U256, margin_bps: u64) -> bool {
    value.saturating_mul(U256::from(10_000)) >= cost.saturating_mul(U256::from(10_000 + margin_bps))
}

/// The highest price per gas at which `value` still covers `gas` and `notes` claim shares with
/// the margin, and pays `limit` gas outright: the fee cap a batch transaction is signed with, so
/// it can never cost more than its slots pay.
pub fn covered_price(
    value: U256,
    gas: u64,
    limit: u64,
    notes: u64,
    claim: U256,
    margin_bps: u64,
) -> U256 {
    let budget = value.saturating_mul(U256::from(10_000)) / U256::from(10_000 + margin_bps);
    let budget = budget.saturating_sub(claim.saturating_mul(U256::from(notes)));
    let marginal = budget / U256::from(gas.max(1));
    let outright = value / U256::from(limit.max(1));
    marginal.min(outright)
}

/// A queued slot as the settle rule sees it.
#[derive(Clone, Debug)]
pub struct Candidate {
    /// What its fee is worth now, in wei.
    pub value: U256,
    pub fee_note: bool,
    /// Its root is to be committed for it (a `newRoot` quote).
    pub commit: bool,
    /// It pays out of an Aave position.
    pub aave: bool,
    /// What its payout adds to `settle` (`payout_gas`).
    pub payout_gas: u64,
}

/// The slots to settle now, as indices into `candidates` (in the order the engine ranks them), or
/// none: the first sixteen, at most two of them Aave payouts, when their fees cover the route at
/// `price` (the start price) with `margin_bps`. Never fewer than `MIN_SLOTS`.
pub fn choose(
    config: &Config,
    candidates: &[Candidate],
    price: U256,
    claim: U256,
    margin_bps: u64,
) -> Option<Vec<usize>> {
    let mut chosen = Vec::new();
    let mut aave = 0;
    for (index, candidate) in candidates.iter().enumerate() {
        if chosen.len() == BATCH_SLOTS as usize {
            break;
        }
        if candidate.aave {
            if aave == MAX_AAVE_PAYOUTS {
                continue;
            }
            aave += 1;
        }
        chosen.push(index);
    }
    (chosen.len() >= MIN_SLOTS && settles(config, &chosen, candidates, price, claim, margin_bps))
        .then_some(chosen)
}

/// The settle rule for `chosen`: their value covers `cost(n)` with `margin_bps` at `price`.
pub fn settles(
    config: &Config,
    chosen: &[usize],
    candidates: &[Candidate],
    price: U256,
    claim: U256,
    margin_bps: u64,
) -> bool {
    let value = chosen.iter().fold(U256::ZERO, |sum, &i| {
        sum.saturating_add(candidates[i].value)
    });
    let notes = chosen.iter().filter(|&&i| candidates[i].fee_note).count() as u64;
    let commits = u64::from(chosen.iter().any(|&i| candidates[i].commit));
    let payouts = chosen.iter().map(|&i| candidates[i].payout_gas).sum();
    let gas = route_gas(config, chosen.len() as u64, commits, payouts);
    covers(value, cost(gas, price, notes, claim), margin_bps)
}
