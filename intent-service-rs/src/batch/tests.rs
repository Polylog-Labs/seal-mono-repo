//! The batch route's rules: its price, the settle rule, admission's refusals, the commit of a
//! `newRoot` slot's root at admission, a batch's life through aggregation and its four transactions, a restart in the middle, the
//! abort when its fees stop covering it, and settlements read from the chain whoever sent them.

use super::{
    Slot, Status, Statuses,
    admission::{self, Admission},
    engine::Engine,
    host::{Host, Price, Simulated},
    pricing::{self, Candidate},
    settlement::{self, Side},
    store::Store,
};
use crate::{
    config::{BATCH_SLOT_GAS, BATCH_SLOTS, Config},
    domain::{
        quote::{self, Quote},
        relay::{self, Action, Route, WireError},
        stark::TransactValues,
    },
    runtime::{
        direct::{BatchCall, BatchCommand, BatchSent},
        nonce,
    },
    tests::{relay_wire, support},
    transport::admission::{AdmissionError, Enqueue},
};
use alloy::primitives::{Address, B256, Bytes, U256, keccak256};
use alloy_sol_types::SolCall;
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};

const SETTLEMENT: Address = Address::new([
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x09, 0x03,
]);
const GWEI: u64 = 1_000_000_000;

fn config() -> Config {
    let mut c = support::config();
    c.batch_settlement = Some(SETTLEMENT);
    c.max_fee_per_gas_wei = (1000 * GWEI).to_string();
    c
}

#[tokio::test]
async fn batch_route_requires_the_release_key_before_consulting_the_chain() {
    let mut c = config();
    c.chain_id = 1;
    c.mode = "profitable".into();
    c.pause_signing = false;
    let (rpc, _chain, _server) = support::mock_for(&c).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("operator.key");
    c.batch.seal_stark = Some(std::env::current_exe().unwrap());
    c.batch.root_key = Some(path.clone());
    assert_eq!(super::unavailable(&c, &rpc).await, Some("root_key_missing"));

    let key =
        include_bytes!("../../../seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key");
    let mut changed = key.to_vec();
    changed[0] ^= 1;
    let extended = [key.as_slice(), &[0]].concat();
    for bytes in [&changed[..], &key[..key.len() - 1], &extended[..], &[]] {
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(
            super::unavailable(&c, &rpc).await,
            Some("root_key_mismatch")
        );
    }
    std::fs::write(&path, key).unwrap();
    assert_eq!(super::unavailable(&c, &rpc).await, None);

    // A file replaced after startup must fail before starting the prover.
    std::fs::write(&path, changed).unwrap();
    c.batch.seal_stark = Some(dir.path().join("absent-prover"));
    let error = super::prover::aggregate(&c, &[], dir.path(), false)
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), "root_key_mismatch");
}

#[test]
fn only_the_configured_sepolia_settlement_gets_a_state_gas_reserve() {
    use super::host::{gas_ceiling, gas_limit};
    let mut c = config();
    c.gas_headroom_bps = 12_000;
    let settle = settlement::settleCall::SELECTOR;
    let cap = 1 << 24;
    for id in [1, 31337, 31338, 31339] {
        c.chain_id = id;
        assert_eq!(gas_ceiling(&c, SETTLEMENT, &settle), cap);
        assert!(gas_limit(&c, SETTLEMENT, &settle, cap + 1).is_err());
    }
    c.chain_id = 11155111;
    for input in [
        &settlement::authenticateCompactCall::SELECTOR[..],
        &settlement::certifyCall::SELECTOR,
        &[],
    ] {
        assert_eq!(gas_ceiling(&c, SETTLEMENT, input), cap);
    }
    assert_eq!(gas_ceiling(&c, Address::ZERO, &settle), cap);
    assert_eq!(gas_ceiling(&c, SETTLEMENT, &settle), 24_000_000);
    // Geth 1.17.11 on the eight-member mixed fixture under Amsterdam.
    assert_eq!(
        gas_limit(&c, SETTLEMENT, &settle, 19_770_340).unwrap(),
        23_724_408
    );
    assert_eq!(
        gas_limit(&c, SETTLEMENT, &settle, 21_000_000).unwrap(),
        24_000_000
    );
    for invalid in [0, 24_000_001, u64::MAX] {
        assert!(gas_limit(&c, SETTLEMENT, &settle, invalid).is_err());
    }
}

#[tokio::test]
async fn the_sepolia_settlement_uses_the_transaction_estimate_at_the_selected_head() {
    use super::host::simulate_at;
    use std::sync::atomic::Ordering;
    let mut c = config();
    c.chain_id = 11155111;
    let (rpc, chain, server) = support::mock_for(&c).await;
    let head = rpc.head(&c).await.unwrap();
    // Geth 1.17.11 on the mixed fixture returns an estimate, but eth_call reverts.
    chain.revert.store(true, Ordering::SeqCst);
    chain.estimate.store(19_770_340, Ordering::SeqCst);
    let settle = Bytes::copy_from_slice(&settlement::settleCall::SELECTOR);
    let certify = Bytes::copy_from_slice(&settlement::certifyCall::SELECTOR);
    assert_eq!(
        simulate_at(&c, &rpc, &head, c.executor, SETTLEMENT, &settle)
            .await
            .unwrap(),
        Simulated::Gas(19_770_340)
    );
    let params = chain.estimate_params.lock().unwrap().clone();
    assert_eq!(params[1], head.at());
    assert_eq!(params[0]["gas"], format!("0x{:x}", 24_000_000));
    assert_eq!(params[0]["to"], json!(SETTLEMENT));
    assert_eq!(params[0]["data"], json!(settle));
    assert!(matches!(
        simulate_at(&c, &rpc, &head, c.executor, SETTLEMENT, &certify)
            .await
            .unwrap(),
        Simulated::Reverts(_)
    ));
    c.chain_id = 1;
    assert!(matches!(
        simulate_at(&c, &rpc, &head, c.executor, SETTLEMENT, &settle)
            .await
            .unwrap(),
        Simulated::Reverts(_)
    ));
    server.abort();
}

/// The start price when the next block costs `price` with a one-wei tip, as the fake host has it.
fn start(price: U256) -> U256 {
    pricing::start_price(price - U256::from(1), U256::from(1))
}

/// What a slot's fee is worth when it was quoted with the next block at `price`: its share of a
/// full batch at the start price with the margin, as `pricing::slot_cost` and the quote's markup
/// make it (no fee-note claim here).
fn quoted_value(c: &Config, price: U256) -> U256 {
    let full = U256::from(pricing::route_gas(c, BATCH_SLOTS, 0)) * start(price);
    let share = quote::muldiv(full, U256::from(1), U256::from(BATCH_SLOTS), true).unwrap();
    quote::marked_up(share, c.batch.margin_bps, U256::ZERO)
        .unwrap()
        .1
}

fn candidates(n: usize, value: U256) -> Vec<Candidate> {
    (0..n)
        .map(|_| Candidate {
            value,
            fee_note: false,
            aave: false,
            payout_gas: 0,
        })
        .collect()
}

#[test]
fn route_gas_is_the_fixed_part_the_slots_their_payouts_and_one_root_commit() {
    let c = config();
    let root = c.root_commit_gas().0;
    let fixed = c.batch_fixed_gas().0;
    assert_eq!(
        pricing::route_gas(&c, 16, 0),
        fixed + 16 * BATCH_SLOT_GAS + root
    );
    assert_eq!(
        pricing::route_gas(&c, 3, 500),
        fixed + 3 * BATCH_SLOT_GAS + 500 + root
    );
    let mut slots = candidates(3, U256::from(1));
    let value = |price: U256| {
        U256::from(pricing::route_gas(&c, 3, 0)) * price * U256::from(11) / U256::from(30)
            + U256::from(1)
    };
    for slot in &mut slots {
        slot.value = value(U256::from(GWEI));
    }
    assert!(pricing::settles(
        &c,
        &[0, 1, 2],
        &slots,
        U256::from(GWEI),
        U256::ZERO,
        c.batch.margin_bps
    ));
}

#[test]
fn the_fixed_gas_is_the_measured_batch_less_its_rows_with_the_allowance() {
    let mut c = config();
    c.measured_gas = Some(crate::config::MeasuredGas {
        source_digest: String::new(),
        source_files: Default::default(),
        actions: Default::default(),
        variants: Default::default(),
        claim_batch: 8,
        consolidation: None,
        root_commit: None,
        batch: Some((3, 15_954_105)),
    });
    assert_eq!(
        c.batch_fixed_gas(),
        (
            crate::config::with_allowance(15_954_105 - 3 * BATCH_SLOT_GAS),
            crate::config::GasSource::Measured
        )
    );
    let fallback = (
        crate::config::BATCH_FIXED_GAS,
        crate::config::GasSource::Config,
    );
    c.measured_gas.as_mut().unwrap().batch = None;
    assert_eq!(c.batch_fixed_gas(), fallback);
    c.measured_gas = None;
    assert_eq!(c.batch_fixed_gas(), fallback);
}

#[test]
fn a_withdrawal_pays_for_its_own_token_or_aave_payout() {
    let mut position = config().positions[0].clone();
    position.token = Address::ZERO;
    position.mode = "idle".into();
    assert_eq!(pricing::payout_gas("withdraw", &position), 0);
    position.token = Address::with_last_byte(7);
    assert_eq!(
        pricing::payout_gas("withdraw", &position),
        crate::config::BATCH_TOKEN_PAYOUT_GAS
    );
    position.mode = "aave".into();
    assert_eq!(
        pricing::payout_gas("withdraw", &position),
        crate::config::BATCH_TOKEN_PAYOUT_GAS + crate::config::BATCH_AAVE_PAYOUT_GAS
    );
    assert_eq!(pricing::payout_gas("transfer", &position), 0);
}

#[test]
fn a_batch_starts_one_block_of_base_fee_rise_above_the_next_block() {
    assert_eq!(
        pricing::start_price(U256::from(8 * GWEI), U256::from(5)),
        U256::from(9 * GWEI + 5)
    );
    assert_eq!(
        pricing::start_price(U256::from(1), U256::ZERO),
        U256::from(2)
    );
}

#[tokio::test]
async fn a_batch_quote_charges_its_share_of_a_batch_of_its_tier_with_the_margin() {
    let c = config();
    let (rpc, _chain, _server) = support::mock_for(&c).await;
    let q = Quote::issue_priced(
        &c,
        &rpc,
        &support::QUOTE_KEY,
        &support::fee_key(),
        "transfer",
        support::position(),
        None,
        false,
        Route::Batch,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    assert_eq!(q.network_cost.gas_source.as_deref(), Some("config"));
    assert_eq!(q.network_cost.gas_variant, None);
    assert_eq!(q.route, Route::Batch);
    assert_eq!(q.size_class, relay::CLASS_BYTES[1]);
    assert_eq!(q.network_cost.pricing, quote::BATCH_PRICING);
    assert_eq!(q.network_cost.service_markup_bps, c.batch.margin_bps);
    assert_eq!(q.tier, Some(relay::DEFAULT_BATCH_TIER));
    let tier = u64::from(relay::DEFAULT_BATCH_TIER);
    assert_eq!(
        q.network_cost.gas,
        Some(pricing::route_gas(&c, tier, 0).div_ceil(tier))
    );
    // The first window unless the client asks for another.
    let window = relay::BATCH_WINDOWS[0];
    let deadline: u64 = q.deadline.parse().unwrap();
    let now = crate::transport::rpc::now();
    assert!((now + window - 5..=now + window).contains(&deadline));
    // The share of the full batch, rounded up, plus the fee note's claim share, at the start price.
    let next: U256 = q
        .network_cost
        .next_base_fee_wei
        .as_ref()
        .unwrap()
        .parse()
        .unwrap();
    let tip: U256 = q
        .network_cost
        .priority_fee_wei
        .as_ref()
        .unwrap()
        .parse()
        .unwrap();
    let price = U256::from(
        q.network_cost
            .gas_price_wei
            .as_ref()
            .unwrap()
            .parse::<u64>()
            .unwrap(),
    );
    assert_eq!(price, pricing::start_price(next, tip));
    let claim: U256 = q.network_cost.claim_wei.as_ref().unwrap().parse().unwrap();
    let full = U256::from(pricing::route_gas(&c, tier, 0)) * price;
    let share = quote::muldiv(full, U256::from(1), U256::from(tier), true).unwrap();
    assert_eq!(
        q.network_cost.execution_wei.parse::<U256>().unwrap(),
        share + claim
    );
    q.authenticate(&c, &support::QUOTE_KEY).unwrap();

    let fresh = Quote::issue_priced(
        &c,
        &rpc,
        &support::QUOTE_KEY,
        &support::fee_key(),
        "transfer",
        support::position(),
        None,
        true,
        Route::Batch,
        relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    fresh.authenticate(&c, &support::QUOTE_KEY).unwrap();
    // The slot's ordinary share already includes the shared batch allowance.
    // An immediate root for this member is priced separately, once.
    let root = c.root_commit_gas().0;
    assert_eq!(
        fresh.network_cost.gas,
        Some(q.network_cost.gas.unwrap() + root)
    );
    assert_eq!(fresh.network_cost.claim_wei, q.network_cost.claim_wei);
    assert_eq!(
        fresh.network_cost.total_wei,
        (share + claim + U256::from(root) * price).to_string()
    );
    assert!(fresh.fee.parse::<u128>().unwrap() > q.fee.parse::<u128>().unwrap());
}

#[tokio::test]
async fn tier_sixteen_quotes_the_lowest_fee_and_tier_four_the_highest() {
    let c = config();
    let (rpc, _chain, _server) = support::mock_for(&c).await;
    let mut fees = Vec::new();
    for tier in relay::BATCH_TIERS {
        let q = Quote::issue_priced(
            &c,
            &rpc,
            &support::QUOTE_KEY,
            &support::fee_key(),
            "withdraw",
            support::position(),
            None,
            false,
            Route::Batch,
            tier,
        )
        .await
        .unwrap();
        assert_eq!(q.tier, Some(tier));
        // The test relayer charges a fixed fee; the network cost it discloses is the tier's.
        fees.push(q.network_cost.execution_wei.parse::<U256>().unwrap());
    }
    assert!(fees[0] > fees[1] && fees[1] > fees[2], "{fees:?}");
    // A tier outside the three is refused.
    assert!(
        Quote::issue_priced(
            &c,
            &rpc,
            &support::QUOTE_KEY,
            &support::fee_key(),
            "withdraw",
            support::position(),
            None,
            false,
            Route::Batch,
            12,
        )
        .await
        .is_err()
    );
}

#[test]
fn upgraded_and_new_batch_settings_offer_only_feasible_windows() {
    let mut c = config();
    for (saved, timeout) in [
        (json!({}), 1800),
        (json!({"aggregateTimeoutSeconds":900}), 900),
    ] {
        c.batch = serde_json::from_value(saved).unwrap();
        assert_eq!(c.batch.aggregate_timeout_seconds, timeout);
        assert_eq!(c.batch.choice_seconds(), timeout + 48);
        assert_eq!(c.batch.admission_seconds(), timeout + 348);
        assert_eq!(c.batch.minimum_window_seconds(), timeout + 468);
        assert_eq!(super::windows(&c), relay::BATCH_WINDOWS);
    }
    c.batch.aggregate_timeout_seconds = 3132;
    assert_eq!(super::windows(&c), relay::BATCH_WINDOWS);
    c.batch.aggregate_timeout_seconds += 1;
    assert_eq!(super::windows(&c), [14400, 43200]);
    c.batch.aggregate_timeout_seconds = 3600;
    c.batch.quote_seconds = 14400;
    assert_eq!(super::info(&c, None)["windows"], json!([14400]));
    c.batch.quote_seconds -= 1;
    assert!(super::windows(&c).is_empty());
}

#[tokio::test]
async fn a_batch_quote_lasts_one_of_its_windows() {
    let c = config();
    let (rpc, _chain, _server) = support::mock_for(&c).await;
    let q = Quote::issue_priced(
        &c,
        &rpc,
        &support::QUOTE_KEY,
        &support::fee_key(),
        "transfer",
        support::position(),
        None,
        false,
        Route::Batch,
        relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    for window in relay::BATCH_WINDOWS {
        let slot = q
            .for_window(&c, &support::fee_key(), window, &support::QUOTE_KEY)
            .unwrap();
        slot.authenticate(&c, &support::QUOTE_KEY).unwrap();
        // Its own quote: a fresh id and fee note, the same fee and tier.
        assert_ne!(slot.id, q.id);
        assert_ne!(slot.fee_note, q.fee_note);
        assert_eq!(
            slot.fee_note.as_ref().unwrap().pre,
            support::fee_key().pre(&slot.id)
        );
        assert_eq!((&slot.fee, slot.tier), (&q.fee, q.tier));
        let deadline = slot.deadline.parse::<u64>().unwrap();
        assert!(
            (crate::transport::rpc::now() + window - 5..=crate::transport::rpc::now() + window)
                .contains(&deadline)
        );
    }
    for odd in [1, 600, 7200, 86_400] {
        assert!(
            q.for_window(&c, &support::fee_key(), odd, &support::QUOTE_KEY)
                .is_err()
        );
    }
    let mut slow = c.clone();
    slow.batch.aggregate_timeout_seconds = 3600;
    assert!(
        q.for_window(&slow, &support::fee_key(), 3600, &support::QUOTE_KEY)
            .is_err()
    );
    assert!(
        q.for_window(&slow, &support::fee_key(), 14400, &support::QUOTE_KEY)
            .is_ok()
    );
    let mut direct = q.clone();
    direct.route = Route::Direct;
    assert!(
        direct
            .for_window(&c, &support::fee_key(), 3600, &support::QUOTE_KEY)
            .is_err()
    );
}

/// One batch request answers every tier at every window this relayer offers, tier by tier: the
/// fee of a tier is the same at each window and the one a single quote of it has, each slot has
/// its own id and fee note, and its deadline is its window away.
#[tokio::test]
async fn a_batch_request_quotes_every_tier_at_every_window() {
    let c = config();
    let (rpc, _chain, _server) = support::mock_for(&c).await;
    let grid = crate::domain::fee_grid::FeeGrid::default();
    let quotes = grid
        .batch(
            &c,
            &rpc,
            &support::QUOTE_KEY,
            &support::fee_key(),
            "transfer",
            support::position(),
            false,
        )
        .await
        .unwrap();
    let windows = crate::batch::windows(&c);
    assert_eq!(quotes.len(), relay::BATCH_TIERS.len() * windows.len());
    let mut ids = std::collections::BTreeSet::new();
    for (i, slot) in quotes.iter().enumerate() {
        let tier = relay::BATCH_TIERS[i / windows.len()];
        assert_eq!(slot.window, windows[i % windows.len()]);
        assert_eq!(slot.quote.tier, Some(tier));
        assert_eq!(slot.quote.route, Route::Batch);
        slot.quote.authenticate(&c, &support::QUOTE_KEY).unwrap();
        assert!(ids.insert(slot.quote.id.clone()));
        assert_eq!(
            slot.quote.fee_note.as_ref().unwrap().pre,
            support::fee_key().pre(&slot.quote.id)
        );
        let deadline = slot.quote.deadline.parse::<u64>().unwrap();
        assert!(
            (crate::transport::rpc::now() + slot.window - 5
                ..=crate::transport::rpc::now() + slot.window)
                .contains(&deadline)
        );
        let single = Quote::issue_priced(
            &c,
            &rpc,
            &support::QUOTE_KEY,
            &support::fee_key(),
            "transfer",
            support::position(),
            None,
            false,
            Route::Batch,
            tier,
        )
        .await
        .unwrap();
        assert_eq!(slot.quote.fee, single.fee, "tier {tier}");
        assert_eq!(
            slot.quote.network_cost.execution_wei, single.network_cost.execution_wei,
            "tier {tier}"
        );
    }
    // The test relayer charges a fixed fee; the network cost it discloses is the tier's: tier 16
    // the cheapest, tier 4 the dearest.
    let cost = |tier: u8| {
        quotes
            .iter()
            .find(|slot| slot.quote.tier == Some(tier))
            .unwrap()
            .quote
            .network_cost
            .execution_wei
            .parse::<U256>()
            .unwrap()
    };
    assert!(cost(16) < cost(8) && cost(8) < cost(4));
    // Off the batch operations, nothing is quoted.
    assert!(
        grid.batch(
            &c,
            &rpc,
            &support::QUOTE_KEY,
            &support::fee_key(),
            "consolidate",
            support::position(),
            false,
        )
        .await
        .is_err()
    );
}

#[tokio::test]
async fn only_transfers_and_withdrawals_are_batched_and_only_where_batches_settle() {
    let mut c = config();
    let (rpc, _chain, _server) = support::mock_for(&c).await;
    let issue = |c: Config, operation: &'static str| {
        let rpc = rpc.clone();
        async move {
            Quote::issue_priced(
                &c,
                &rpc,
                &support::QUOTE_KEY,
                &support::fee_key(),
                operation,
                support::position(),
                None,
                false,
                Route::Batch,
                crate::domain::relay::DEFAULT_BATCH_TIER,
            )
            .await
        }
    };
    for operation in ["consolidate", "convert"] {
        let error = issue(c.clone(), operation).await.unwrap_err();
        assert_eq!(
            error.downcast_ref::<WireError>(),
            Some(&WireError::UnsupportedOperation)
        );
    }
    assert!(issue(c.clone(), "withdraw").await.is_ok());
    c.batch_settlement = None;
    let error = issue(c, "transfer").await.unwrap_err();
    assert_eq!(
        error.downcast_ref::<WireError>(),
        Some(&WireError::UnsupportedOperation)
    );
}

#[test]
fn sixteen_slots_settle_at_the_price_they_were_quoted_at() {
    let c = config();
    let price = U256::from(2 * GWEI);
    let value = quoted_value(&c, price);
    let chosen = pricing::choose(
        &c,
        &candidates(16, value),
        start(price),
        U256::ZERO,
        c.batch.margin_bps,
    )
    .unwrap();
    assert_eq!(chosen.len(), 16);
    // A seventeenth waits for the next batch.
    assert_eq!(
        pricing::choose(
            &c,
            &candidates(17, value),
            start(price),
            U256::ZERO,
            c.batch.margin_bps
        )
        .unwrap()
        .len(),
        16
    );
}

#[test]
fn fewer_slots_settle_only_once_gas_is_cheap_enough_to_cover_them() {
    let c = config();
    let quoted = U256::from(2 * GWEI);
    let value = quoted_value(&c, quoted);
    for n in 1..16 {
        assert!(
            pricing::choose(
                &c,
                &candidates(n, value),
                start(quoted),
                U256::ZERO,
                c.batch.margin_bps
            )
            .is_none()
        );
    }
    // At a tenth of the price four slots' fees pay for a batch of four.
    assert_eq!(
        pricing::choose(
            &c,
            &candidates(4, value),
            quoted / U256::from(10),
            U256::ZERO,
            c.batch.margin_bps
        )
        .unwrap()
        .len(),
        4
    );
    // One slot settles alone only when its fee pays for the whole route.
    assert_eq!(
        pricing::choose(
            &c,
            &candidates(1, value * U256::from(100)),
            quoted,
            U256::ZERO,
            c.batch.margin_bps
        ),
        Some(vec![0])
    );
}

#[test]
fn a_batch_is_never_chosen_unless_its_fees_cover_its_cost_with_the_margin() {
    let c = config();
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for _ in 0..2000 {
        let n = (next() % 20) as usize + 1;
        let price = U256::from(next() % (50 * GWEI) + 1);
        let claim = U256::from(next() % 1_000_000_000_000);
        let slots: Vec<Candidate> = (0..n)
            .map(|_| Candidate {
                value: U256::from(next() % 10_000_000_000_000_000),
                fee_note: next() % 2 == 0,
                aave: next() % 3 == 0,
                payout_gas: next() % 400_000,
            })
            .collect();
        let Some(chosen) = pricing::choose(&c, &slots, price, claim, c.batch.margin_bps) else {
            continue;
        };
        assert!(chosen.len() >= pricing::MIN_SLOTS && chosen.len() <= 16);
        assert!(chosen.iter().filter(|&&i| slots[i].aave).count() <= pricing::MAX_AAVE_PAYOUTS);
        let value = chosen
            .iter()
            .fold(U256::ZERO, |sum, &i| sum + slots[i].value);
        let notes = chosen.iter().filter(|&&i| slots[i].fee_note).count() as u64;
        let payouts = chosen.iter().map(|&i| slots[i].payout_gas).sum();
        let cost = pricing::cost(
            pricing::route_gas(&c, chosen.len() as u64, payouts),
            price,
            notes,
            claim,
        );
        assert!(value * U256::from(10_000) >= cost * U256::from(10_000 + c.batch.margin_bps));
    }
}

#[test]
fn a_batch_takes_at_most_two_aave_payouts() {
    let c = config();
    let price = U256::from(GWEI);
    let mut slots = candidates(5, quoted_value(&c, price) * U256::from(10));
    for slot in &mut slots[..3] {
        slot.aave = true;
    }
    let chosen = pricing::choose(&c, &slots, price, U256::ZERO, c.batch.margin_bps).unwrap();
    assert_eq!(chosen, vec![0, 1, 3, 4]);
}

#[test]
fn the_signing_cap_keeps_the_worst_case_within_the_fees() {
    let value = U256::from(10u64.pow(16));
    let (gas, limit, margin) = (20_000_000u64, 6_000_000u64, 1000);
    let cap = pricing::covered_price(value, gas, limit, 0, U256::ZERO, margin);
    assert!(pricing::covers(
        value,
        pricing::cost(gas, cap, 0, U256::ZERO),
        margin
    ));
    assert!(!pricing::covers(
        value,
        pricing::cost(gas, cap + U256::from(1), 0, U256::ZERO),
        margin
    ));
    assert!(cap * U256::from(limit) <= value);
}

#[test]
fn a_proofs_public_values_are_read_from_its_postcard_tail() {
    let pv: Vec<u32> = (0..76).map(|i| i * 1_000_003 % 0x7f00_0001).collect();
    let proof = relay_wire::batch_proof("tail", &pv);
    assert_eq!(admission::proof_values(&proof), Some(pv));
    assert_eq!(admission::proof_values(&proof[..100]), None);
}

#[test]
fn skipped_slots_are_read_from_the_settle_receipt() {
    let pool: Address = relay_wire::POOL.parse().unwrap();
    let log = |at: Address, slot: u64, reason: u64| {
        json!({"address":at,"topics":[<settlement::BatchSlotSkipped as alloy_sol_types::SolEvent>::SIGNATURE_HASH, B256::from(U256::from(slot))],
            "data":format!("0x{:064x}", reason)})
    };
    let logs = vec![log(pool, 3, 2), log(Address::ZERO, 4, 1), log(pool, 7, 4)];
    assert_eq!(
        settlement::skipped(&logs, pool),
        vec![(3, "spent".into()), (7, "refund_early".into())]
    );
}

// Admission.

struct Admitting {
    config: Config,
    chain: Arc<support::MockChain>,
    admission: Admission,
    _server: tokio::task::JoinHandle<()>,
    _dir: tempfile::TempDir,
    rpc: crate::transport::rpc::Rpc,
}

/// A batch admission on the mock chain, whose `seal-stark` answers `nullifiers` as
/// `batch-check` would for a valid proof.
async fn admitting(nullifiers: [B256; 2]) -> Admitting {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("seal-stark");
    std::fs::write(
        &script,
        format!("#!/bin/sh\necho \"{} {}\"\n", nullifiers[0], nullifiers[1]),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut c = config();
    c.batch.seal_stark = Some(script);
    let (rpc, chain, server) = support::mock_for(&c).await;
    let admission = Admission::new(
        c.clone(),
        rpc.clone(),
        support::QUOTE_KEY,
        support::submission_keys(),
        support::fee_key(),
        Store::memory(),
        Statuses::default(),
    );
    Admitting {
        config: c,
        chain,
        admission,
        _server: server,
        _dir: dir,
        rpc,
    }
}

async fn batch_quote(a: &Admitting, operation: &str) -> Quote {
    Quote::issue_priced(
        &a.config,
        &a.rpc,
        &support::QUOTE_KEY,
        &support::fee_key(),
        operation,
        support::position(),
        None,
        false,
        Route::Batch,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap()
}

/// The nullifiers a submission for `operation` spends (every test submission of one operation
/// spends the same notes).
fn nullifiers_of(operation: &str) -> [B256; 2] {
    let c = config();
    let mut q = relay_wire_quote(&c, operation);
    q.route = Route::Batch;
    let plain = relay_wire::submission(operation, &q, c.executor, Address::ZERO);
    let Action::Transact(t) = &plain.submission.request.actions[0] else {
        unreachable!()
    };
    TransactValues::new(t.pv.clone()).unwrap().nullifiers()
}

/// Any quote of `operation`: the nullifiers of a test submission do not depend on it.
fn relay_wire_quote(c: &Config, operation: &str) -> Quote {
    let mut value = json!({
        "id": "00".repeat(32), "operation": operation, "chainId": c.chain_id.to_string(),
        "pool": c.pool, "relayer": c.executor, "feePosition": support::position(), "fee": "10", "newRoot": false,
        "deadline": "4000000000", "sizeClass": relay::CLASS_BYTES[1], "transport": "private-queue",
        "submissionKey": c.submission_key, "signature": "",
        "networkCost": {"executionWei":"0","l1DataWei":"0","operatorWei":"0","totalWei":"0",
            "blockNumber":0,"blockHash":"0x","pricing":"x","priceHeadroomBps":0,"serviceMarkupBps":0,
            "serviceWei":"0","minimumUsdMicros":0,"minimumProfitWei":"0"}
    });
    if operation != "withdraw" {
        value["feeNote"] = json!({"pre": B256::repeat_byte(1)});
    }
    serde_json::from_value(value).unwrap()
}

/// A change to a submission before it is sealed.
type Change = Box<dyn FnOnce(&mut relay_wire::Plain)>;
/// What one batch's settled slots left: their fee notes and memos.
type Settled = (Vec<(String, String)>, Vec<(String, String)>);

fn submission(
    a: &Admitting,
    q: &Quote,
    change: impl FnOnce(&mut relay_wire::Plain),
) -> (Enqueue, Value) {
    let enqueue = support::enqueue_with(&a.config, q, change);
    let raw = serde_json::to_value(&enqueue).unwrap();
    (enqueue, raw)
}

fn refusal(error: anyhow::Error) -> AdmissionError {
    error
        .downcast::<AdmissionError>()
        .unwrap_or_else(|error| panic!("not a refusal: {error:#}"))
}

#[tokio::test]
async fn a_valid_slot_is_queued_and_its_retry_answers_the_same() {
    let a = admitting(nullifiers_of("transfer")).await;
    let q = batch_quote(&a, "transfer").await;
    let (enqueue, raw) = submission(&a, &q, |_| {});
    let status = a.admission.admit(&enqueue, &raw).await.unwrap();
    assert_eq!(status["state"], "queued");
    assert_eq!(status["route"], "batch");
    assert_eq!(a.admission.admit(&enqueue, &raw).await.unwrap(), status);
    let id = crate::storage::journal::id(&q.id).unwrap();
    let slot = a.admission.store.get(&id).await.unwrap().unwrap();
    assert_eq!(slot.nullifiers, nullifiers_of("transfer"));
    assert!(slot.fee_note.is_some() && !slot.commit && !slot.aave);
    // Another body under the same quote is a conflict.
    let mut other = raw.clone();
    other["envelope"]["nonce"] = json!(format!("0x{}", "00".repeat(24)));
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &other).await.unwrap_err()),
        AdmissionError::Conflict
    );
}

#[tokio::test]
async fn a_slot_spending_a_queued_note_is_refused() {
    let a = admitting(nullifiers_of("transfer")).await;
    let first = batch_quote(&a, "transfer").await;
    let (enqueue, raw) = submission(&a, &first, |_| {});
    a.admission.admit(&enqueue, &raw).await.unwrap();
    let second = batch_quote(&a, "transfer").await;
    let (enqueue, raw) = submission(&a, &second, |_| {});
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
        AdmissionError::InputsReserved
    );
}

#[tokio::test]
async fn a_slot_spending_a_spent_note_is_refused() {
    let nullifiers = nullifiers_of("withdraw");
    let a = admitting(nullifiers).await;
    a.chain.spent.lock().unwrap().insert(nullifiers[1]);
    let q = batch_quote(&a, "withdraw").await;
    let (enqueue, raw) = submission(&a, &q, |_| {});
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
        AdmissionError::SimulationFailed("NullifierSpent")
    );
}

#[tokio::test]
async fn a_slot_against_an_unknown_root_is_refused() {
    let a = admitting(nullifiers_of("transfer")).await;
    a.chain
        .root_unknown
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let q = batch_quote(&a, "transfer").await;
    let (enqueue, raw) = submission(&a, &q, |_| {});
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
        AdmissionError::SimulationFailed("UnknownRoot")
    );
}

#[tokio::test]
async fn a_slot_without_the_batch_tag_or_with_other_terms_is_refused() {
    let a = admitting(nullifiers_of("withdraw")).await;
    let q = batch_quote(&a, "withdraw").await;
    // Proved as a direct action: no batch tag.
    let mut direct = q.clone();
    direct.route = Route::Direct;
    let mut plain = relay_wire::submission(
        "withdraw",
        &direct,
        a.config.executor,
        Address::with_last_byte(0xb0),
    );
    plain.submission.quote = q.clone();
    let frame = plain.frame();
    let unframed = relay::unframe(&frame).unwrap();
    let deployment = relay::Deployment {
        chain_id: a.config.chain_id,
        pool: a.config.pool,
        relayer: a.config.executor,
        convert_adapter: None,
    };
    let error = relay::check(&unframed, &deployment, false).err().unwrap();
    assert!(error.to_string().contains("batch tag"), "{error}");
    let enqueue = Enqueue {
        quote: q.clone(),
        envelope: support::seal(&a.config, &q.id, &frame),
    };
    let raw = serde_json::to_value(&enqueue).unwrap();
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
        AdmissionError::Invalid
    );
    // Another fee, another deadline, or public values the proof does not carry.
    let changes: [Change; 3] = [
        Box::new(|plain| {
            if let Action::Transact(t) = &mut plain.submission.request.actions[0] {
                t.fee = "11".into();
            }
        }),
        Box::new(|plain| {
            if let Action::Transact(t) = &mut plain.submission.request.actions[0] {
                t.expiry = (t.expiry.parse::<u64>().unwrap() + 1).to_string();
            }
        }),
        Box::new(|plain| {
            let proof = &mut plain.attachments[0];
            let at = proof.len() - 4;
            proof[at] ^= 1;
        }),
    ];
    for change in changes {
        let q = batch_quote(&a, "withdraw").await;
        let (enqueue, raw) = submission(&a, &q, change);
        assert_eq!(
            refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
            AdmissionError::Invalid
        );
    }
}

#[tokio::test]
async fn a_slot_whose_proof_fails_batch_check_is_refused() {
    // `batch-check` answers other nullifiers than the submission's values carry.
    let a = admitting([B256::repeat_byte(1), B256::repeat_byte(2)]).await;
    let q = batch_quote(&a, "transfer").await;
    let (enqueue, raw) = submission(&a, &q, |_| {});
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
        AdmissionError::Invalid
    );
}

#[tokio::test]
async fn a_direct_quote_never_backs_a_batch_slot() {
    let a = admitting(nullifiers_of("transfer")).await;
    let q = support::quote(&a.config, &a.rpc, "transfer").await;
    let (enqueue, raw) = submission(&a, &q, |_| {});
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
        AdmissionError::Invalid
    );
}

// The engine.

#[derive(Default)]
struct Chain {
    now: u64,
    price: u64,
    spent: Vec<B256>,
    values: std::collections::BTreeMap<String, U256>,
    reverts: Option<String>,
    /// Only `settle` reverts.
    settle_reverts: bool,
    settle_estimate: Option<u64>,
    /// Slots whose payout the token refuses.
    refused: Vec<String>,
    aggregate_fails: bool,
    aggregate_error: Option<anyhow::Error>,
    /// The kernel kills the next aggregation for memory.
    aggregate_killed: bool,
    /// Whether each aggregation was asked to keep every large layer lazy.
    low_memory: Vec<bool>,
    /// Proofs `batch-check` now refuses.
    bad_proofs: Vec<String>,
    mine: bool,
    /// A pending transaction is in a block, short of its confirmations.
    confirming: bool,
    /// Slots `settle` skips, with the pool's reason codes.
    skips: Vec<(u64, u64)>,
    pending: Option<(BatchCall, B256, u64)>,
    mined: Option<BatchSent>,
    sent: Vec<BatchCall>,
    bumps: usize,
    cancels: usize,
    /// The next poll of a pending transaction finds its nonce taken by another.
    taken: bool,
    /// The executor's `Settled` record fails once.
    record_fails: bool,
    settled: Vec<Settled>,
    aggregated: Vec<usize>,
    /// The slots of the last aggregation, by their index in `run`.
    batch: Vec<usize>,
    /// Slots settled on chain, by the transaction that did.
    landed: std::collections::BTreeMap<String, B256>,
    /// Roots the pool does not know.
    unknown: Vec<B256>,
    current: B256,
    /// Root commits sent.
    commits: Vec<B256>,
    /// Of them, those mined: each committed the pool's current root as it was mined.
    commits_mined: usize,
    /// A note lands before each commit, which then commits a later root.
    commit_loses: bool,
    /// How many root commits the executor's `rootCommitBudgetWei` pays for today: past it,
    /// `commit_root` refuses (`root_commit_budget`).
    commit_budget: Option<usize>,
    /// Root commits the executor was told settled slots paid for.
    paid_commits: Vec<B256>,
    /// What every slot's fee was worth when its transactions were signed, less what they spent:
    /// never below zero while the batch is safe.
    spent_wei: U256,
}

#[derive(Clone)]
struct Fake {
    config: Config,
    chain: Arc<Mutex<Chain>>,
}

impl Chain {
    /// While blocks are mined, each root commit sent commits the pool's current root, or a later
    /// one when a note lands first (`commit_loses`).
    fn mine_commits(&mut self) {
        if !self.mine {
            return;
        }
        while self.commits_mined < self.commits.len() {
            self.commits_mined += 1;
            if self.commit_loses {
                self.current = B256::repeat_byte(0x77);
            } else {
                let current = self.current;
                self.unknown.retain(|root| *root != current);
            }
        }
    }
}

const STEP_GAS: u64 = 4_000_000;
const COMMIT_GAS: u64 = 1_000_000;

/// `SealPool.Transact` spending slot `i`'s notes into its outputs.
fn transact_log(pool: Address, i: usize) -> Value {
    use alloy_sol_types::SolEvent;
    let (nullifiers, commitments) = notes(i);
    let mut data = String::from("0x");
    for word in commitments.iter().chain(&[B256::ZERO; 3]) {
        data.push_str(&hex::encode(word));
    }
    json!({"address":pool,"topics":[crate::domain::abi::SealPool::Transact::SIGNATURE_HASH,
        nullifiers[0], nullifiers[1]],"data":data,"transactionHash":B256::repeat_byte(0xee)})
}

fn notes(i: usize) -> ([B256; 2], [B256; 3]) {
    (
        [
            keccak256(format!("slot{i}:0")),
            keccak256(format!("slot{i}:1")),
        ],
        [0, 1, 2].map(|j| keccak256(format!("slot{i}:cm{j}"))),
    )
}

impl Host for Fake {
    fn config(&self) -> &Config {
        &self.config
    }
    fn now(&self) -> u64 {
        self.chain.lock().unwrap().now
    }
    async fn price(&self) -> anyhow::Result<Price> {
        let price = U256::from(self.chain.lock().unwrap().price);
        Ok(Price {
            price,
            start: start(price),
            max_fee: price * U256::from(2),
            priority: U256::from(1),
            claim: U256::ZERO,
            block: 0,
            base_fee: price - U256::from(1),
            source: "chain",
        })
    }
    async fn spent(&self, nullifier: B256) -> anyhow::Result<bool> {
        Ok(self.chain.lock().unwrap().spent.contains(&nullifier))
    }
    async fn value(&self, slot: &Slot) -> anyhow::Result<U256> {
        let chain = self.chain.lock().unwrap();
        chain
            .values
            .get(&slot.id)
            .copied()
            .ok_or_else(|| anyhow::anyhow!("no price"))
    }
    async fn simulate(&self, _to: Address, data: &Bytes) -> anyhow::Result<Simulated> {
        let chain = self.chain.lock().unwrap();
        let settle = data.starts_with(&settlement::settleCall::SELECTOR);
        Ok(match &chain.reverts {
            Some(reason) => Simulated::Reverts(reason.clone()),
            None if settle && chain.settle_reverts => Simulated::Reverts("TokenCallFailed".into()),
            None if settle => Simulated::Gas(chain.settle_estimate.unwrap_or(STEP_GAS)),
            None => Simulated::Gas(STEP_GAS),
        })
    }
    async fn pays(&self, slot: &Slot) -> anyhow::Result<bool> {
        Ok(!self.chain.lock().unwrap().refused.contains(&slot.id))
    }
    fn ready(&self) -> bool {
        true
    }
    async fn transaction(&self, command: BatchCommand) -> anyhow::Result<BatchSent> {
        let mut chain = self.chain.lock().unwrap();
        let confirming = chain.confirming;
        let pending = move |call: &BatchCall, hash: B256, at: u64| BatchSent::Pending {
            hash,
            signed_at: at,
            gas: call.gas,
            max_fee: call.max_fee,
            priority: call.priority,
            confirming,
        };
        Ok(match command {
            BatchCommand::Send(call) => {
                anyhow::ensure!(
                    chain.pending.is_none() && chain.mined.is_none(),
                    nonce::Delay("batch_in_flight")
                );
                let hash = keccak256((chain.sent.len() as u64).to_be_bytes());
                let at = chain.now;
                chain.sent.push(call.clone());
                chain.pending = Some((call.clone(), hash, at));
                pending(&call, hash, at)
            }
            BatchCommand::Bump { max_fee, priority } => {
                let now = chain.now;
                let (call, hash, at) = chain.pending.as_mut().unwrap();
                call.max_fee = max_fee;
                call.priority = priority;
                *at = now;
                let sent = pending(call, *hash, *at);
                chain.bumps += 1;
                sent
            }
            BatchCommand::Cancel { max_fee, priority } => {
                let now = chain.now;
                let executor = self.config.executor;
                let (call, hash, at) = chain.pending.as_mut().unwrap();
                *call = BatchCall {
                    to: executor,
                    input: Bytes::new(),
                    gas: 21_000,
                    max_fee,
                    priority,
                };
                *hash = keccak256(hash.as_slice());
                *at = now;
                let sent = pending(call, *hash, *at);
                chain.cancels += 1;
                sent
            }
            BatchCommand::Poll => {
                if let Some(mined) = &chain.mined {
                    mined.clone()
                } else if let Some((call, hash, at)) = chain.pending.clone() {
                    if chain.taken {
                        chain.taken = false;
                        let mined = BatchSent::Mined {
                            hash,
                            success: false,
                            gas_used: 0,
                            logs: Vec::new(),
                            input: B256::ZERO,
                            fee_wei: U256::ZERO,
                        };
                        chain.mined = Some(mined.clone());
                        mined
                    } else if chain.mine {
                        let settle = call.input.starts_with(&settlement::settleCall::SELECTOR);
                        let pool = self.config.pool;
                        let mut logs: Vec<Value> = Vec::new();
                        if settle {
                            let skips = chain.skips.clone();
                            logs.extend(skips.iter().map(|(slot, reason)| json!({"address":pool,
                                "topics":[<settlement::BatchSlotSkipped as alloy_sol_types::SolEvent>::SIGNATURE_HASH, B256::from(U256::from(*slot))],
                                "data":format!("0x{reason:064x}")})));
                            for (row, i) in chain.batch.clone().into_iter().enumerate() {
                                let id = hex::encode(keccak256(format!("slot{i}")));
                                if skips.iter().any(|(s, _)| *s == row as u64)
                                    || chain.landed.contains_key(&id)
                                {
                                    continue;
                                }
                                logs.push(transact_log(pool, i));
                                chain.landed.insert(id, hash);
                                chain.spent.extend(notes(i).0);
                            }
                        }
                        let gas_used = if call.input.is_empty() {
                            21_000
                        } else {
                            STEP_GAS
                        };
                        let fee_wei = U256::from(gas_used) * U256::from(chain.price);
                        chain.spent_wei += fee_wei;
                        let mined = BatchSent::Mined {
                            hash,
                            success: true,
                            gas_used,
                            logs,
                            input: keccak256(&call.input),
                            fee_wei,
                        };
                        chain.mined = Some(mined.clone());
                        mined
                    } else {
                        pending(&call, hash, at)
                    }
                } else {
                    BatchSent::Idle
                }
            }
            BatchCommand::Finish(hash) => {
                if matches!(&chain.mined, Some(BatchSent::Mined { hash: h, .. }) if *h == hash) {
                    chain.mined = None;
                    chain.pending = None;
                }
                BatchSent::Idle
            }
            BatchCommand::Settled {
                fee_notes,
                memos,
                root_commits,
                ..
            } => {
                if chain.record_fails {
                    chain.record_fails = false;
                    anyhow::bail!("journal unavailable");
                }
                chain.settled.push((fee_notes, memos));
                chain.paid_commits.extend(root_commits);
                BatchSent::Idle
            }
        })
    }
    async fn fee_history(&self, _newest: u64, _count: u64) -> anyhow::Result<(u64, Vec<U256>)> {
        anyhow::bail!("No fee history")
    }
    async fn aggregate(
        &self,
        proofs: &[Vec<u8>],
        out: &Path,
        low_memory: bool,
    ) -> anyhow::Result<()> {
        let n = proofs.len();
        {
            let mut chain = self.chain.lock().unwrap();
            chain.low_memory.push(low_memory);
            if std::mem::take(&mut chain.aggregate_killed) {
                return Err(super::prover::Killed.into());
            }
            chain.aggregated.push(n);
            if let Some(error) = chain.aggregate_error.take() {
                return Err(error);
            }
            anyhow::ensure!(
                !chain.aggregate_fails,
                "seal-stark aggregate failed: killed"
            );
            chain.batch = proofs
                .iter()
                .map(|proof| {
                    std::str::from_utf8(proof).unwrap()["proof".len()..]
                        .parse()
                        .unwrap()
                })
                .collect();
        }
        let column = root_queries() * 32;
        std::fs::write(
            out.join("batch.json"),
            json!({"real":n,"slots":16,"digest":B256::repeat_byte(9)}).to_string(),
        )?;
        std::fs::write(out.join("slots.packed"), vec![1u8; 304 * (n + 1).min(16)])?;
        std::fs::write(
            out.join("root.inputs"),
            vec![0u8; 96 + column + 24 * column],
        )?;
        std::fs::write(out.join("root.fri"), vec![0u8; 256 + column + 8 * column])?;
        std::fs::write(
            out.join("root.prefix"),
            vec![7u8; settlement::ROOT16_PREFIX_BYTES],
        )?;
        Ok(())
    }
    async fn check(&self, _slot: &Slot, proof: &[u8]) -> anyhow::Result<bool> {
        let proof = String::from_utf8_lossy(proof).into_owned();
        Ok(!self.chain.lock().unwrap().bad_proofs.contains(&proof))
    }
    async fn known_root(&self, root: B256) -> anyhow::Result<bool> {
        let mut chain = self.chain.lock().unwrap();
        chain.mine_commits();
        Ok(!chain.unknown.contains(&root))
    }
    async fn current_root(&self) -> anyhow::Result<B256> {
        let mut chain = self.chain.lock().unwrap();
        chain.mine_commits();
        Ok(chain.current)
    }
    async fn commit_root(&self) -> anyhow::Result<B256> {
        let mut chain = self.chain.lock().unwrap();
        // The executor sends nothing while a transaction of its own is unmined.
        anyhow::ensure!(
            chain.commits_mined == chain.commits.len(),
            nonce::Delay("executor_busy")
        );
        anyhow::ensure!(
            chain
                .commit_budget
                .is_none_or(|budget| chain.commits.len() < budget),
            nonce::Delay("root_commit_budget")
        );
        let hash = keccak256(format!("commit{}", chain.commits.len()));
        chain.commits.push(hash);
        Ok(hash)
    }
    async fn receipt(&self, hash: B256) -> anyhow::Result<Option<(bool, u64, U256)>> {
        let chain = self.chain.lock().unwrap();
        let Some(i) = chain.commits.iter().position(|sent| *sent == hash) else {
            return Ok(None);
        };
        let wei = U256::from(COMMIT_GAS) * U256::from(chain.price);
        Ok((i < chain.commits_mined).then_some((true, COMMIT_GAS, wei)))
    }
    async fn landed(&self, slot: &Slot) -> anyhow::Result<Option<B256>> {
        Ok(self.chain.lock().unwrap().landed.get(&slot.id).copied())
    }
}

struct Run {
    fake: Fake,
    store: Store,
    engine: Engine<Fake>,
    slots: Vec<String>,
}

const START: u64 = 1_800_000_000;
const ROOT: B256 = B256::repeat_byte(0x11);

/// Slot `i` of a run, queued, deadline an hour and `i` seconds out, admitted in order.
fn slot_record(c: &Config, i: usize) -> Slot {
    let (nullifiers, commitments) = notes(i);
    Slot {
        id: hex::encode(keccak256(format!("slot{i}"))),
        digest: format!("digest{i}"),
        quote: relay_wire_quote(c, "transfer"),
        status: Status::Queued,
        reason: None,
        nullifiers,
        root: ROOT,
        refund_at: 0,
        aave: false,
        eth_payout_shares: None,
        commit: false,
        root_commit: None,
        commitments,
        admitted_block: 1,
        payout_gas: 0,
        failures: 0,
        certified: false,
        fee_note: Some((format!("cm{i}"), format!("row{i}"))),
        side: Side {
            recipient: Address::ZERO,
            relayer: c.executor,
            fee: "0".into(),
            memo_hash: B256::repeat_byte(2),
            hint: B256::repeat_byte(3),
            expiry: START + 3600 + i as u64,
        },
        batch: None,
        transaction_hash: None,
        admitted_at: START + i as u64,
        finished_at: None,
    }
}

/// An engine with `n` queued slots, each worth what a full batch at `price` charges a slot, and
/// deadlines an hour out.
async fn run(n: usize, price: u64) -> Run {
    run_with(n, price, |_| {}).await
}

async fn run_with(n: usize, price: u64, change: impl Fn(&mut Slot)) -> Run {
    let c = config();
    let fake = Fake {
        config: c.clone(),
        chain: Arc::new(Mutex::new(Chain {
            // The queue has been quiet since the last slot joined (`queue::QUIET_SECONDS`).
            now: START + n as u64 + super::queue::QUIET_SECONDS,
            price,
            mine: true,
            confirming: false,
            current: ROOT,
            ..Chain::default()
        })),
    };
    let store = Store::memory();
    let value = quoted_value(&c, U256::from(price));
    let mut slots = Vec::new();
    for i in 0..n {
        let mut slot = slot_record(&c, i);
        change(&mut slot);
        store
            .admit(
                &slot,
                format!("proof{i}").as_bytes(),
                format!("memo{i}").as_bytes(),
            )
            .await
            .unwrap();
        fake.chain
            .lock()
            .unwrap()
            .values
            .insert(slot.id.clone(), value);
        slots.push(slot.id);
    }
    let engine = Engine::new(fake.clone(), store.clone(), Statuses::default());
    Run {
        fake,
        store,
        engine,
        slots,
    }
}

fn open_batch(slots: &[String], stage: super::Stage, step: usize) -> super::Batch {
    super::Batch {
        id: "b".into(),
        slots: slots.to_vec(),
        stage,
        step,
        gas_used: 0,
        spent_wei: U256::ZERO,
        settlement: None,
        transactions: Vec::new(),
        calls: Vec::new(),
        uncovered_since: None,
        margin_bps: None,
        started_at: START,
    }
}

impl Run {
    async fn status(&self, i: usize) -> (Status, Option<String>) {
        let slot = self.store.get(&self.slots[i]).await.unwrap().unwrap();
        (slot.status, slot.reason)
    }
    async fn slot(&self, i: usize) -> Slot {
        self.store.get(&self.slots[i]).await.unwrap().unwrap()
    }
    fn sent(&self) -> usize {
        self.fake.chain.lock().unwrap().sent.len()
    }
    async fn tick(&mut self) {
        self.engine.tick().await.unwrap();
    }
    fn chain(&self) -> std::sync::MutexGuard<'_, Chain> {
        self.fake.chain.lock().unwrap()
    }
}

#[tokio::test]
async fn sepolia_covers_the_state_gas_reserve_before_sending_the_final_call() {
    let mut r = run(16, 2 * GWEI).await;
    r.engine.host.config.chain_id = 11155111;
    r.engine.host.config.gas_headroom_bps = 12_000;
    r.chain().settle_estimate = Some(19_770_340);
    for _ in 0..4 {
        r.tick().await;
    }
    // At the original price the remaining fees cannot cover the signed limit.
    assert_eq!(r.sent(), 3);
    r.chain().price = GWEI / 10;
    r.tick().await;
    assert_eq!(r.sent(), 4);
    assert_eq!(r.chain().sent[3].gas, 23_724_408);
    r.tick().await;
    assert_eq!(r.status(0).await.0, Status::Settled);
}

#[tokio::test]
async fn sixteen_slots_aggregate_and_settle_through_four_transactions() {
    let mut r = run(16, 2 * GWEI).await;
    r.tick().await;
    assert_eq!(r.fake.chain.lock().unwrap().aggregated, vec![16]);
    assert_eq!(r.status(0).await.0, Status::Settling);
    assert_eq!(r.sent(), 1);
    for _ in 0..4 {
        r.tick().await;
    }
    assert_eq!(r.sent(), 4);
    let selectors: Vec<[u8; 4]> = r
        .fake
        .chain
        .lock()
        .unwrap()
        .sent
        .iter()
        .map(|call| call.input[..4].try_into().unwrap())
        .collect();
    assert_eq!(
        selectors,
        [
            settlement::authenticateCompactCall::SELECTOR,
            settlement::authenticateCompactCall::SELECTOR,
            settlement::certifyCall::SELECTOR,
            settlement::settleCall::SELECTOR,
        ]
    );
    for i in 0..16 {
        assert_eq!(r.status(i).await, (Status::Settled, None));
    }
    let chain = r.fake.chain.lock().unwrap();
    assert_eq!(chain.settled.len(), 1);
    assert_eq!(chain.settled[0].0.len(), 16);
    assert_eq!(
        chain.settled[0].1[0],
        (r.slots[0].clone(), format!("0x{}", hex::encode("memo0")))
    );
    // Every transaction was signed at a cap the slots' fees still cover, with what was spent.
    let value = quoted_value(&r.fake.config, U256::from(2 * GWEI)) * U256::from(16);
    let worst = chain.sent.iter().fold(U256::ZERO, |sum, call| {
        sum + call.max_fee * U256::from(STEP_GAS)
    });
    assert!(worst <= value);
    assert!(chain.spent_wei < value);
    assert!(chain.sent.iter().all(|call| call.to == SETTLEMENT));
}

#[tokio::test]
async fn a_batch_resumes_where_it_stopped_after_a_restart() {
    let mut r = run(16, 2 * GWEI).await;
    r.tick().await;
    r.tick().await;
    assert_eq!(r.sent(), 2);
    // A new engine on the same store and executor, as after a restart.
    let mut engine = Engine::new(r.fake.clone(), r.store.clone(), Statuses::default());
    engine.load().await.unwrap();
    assert_eq!(
        engine.statuses.read().await.get(&r.slots[0]).unwrap()["state"],
        "settling"
    );
    for _ in 0..3 {
        engine.tick().await.unwrap();
    }
    assert_eq!(r.sent(), 4);
    assert_eq!(r.fake.chain.lock().unwrap().aggregated, vec![16]);
    assert_eq!(r.status(15).await.0, Status::Settled);
}

#[tokio::test]
async fn a_batch_restarted_during_aggregation_aggregates_again() {
    let mut r = run(16, 2 * GWEI).await;
    // A batch whose aggregation never finished, as a crash leaves it.
    let batch = open_batch(&r.slots, super::Stage::Aggregating, 0);
    r.store.save_batch(&batch).await.unwrap();
    r.tick().await;
    assert_eq!(r.status(0).await.0, Status::Settling);
    assert_eq!(r.sent(), 1);
}

#[tokio::test]
async fn too_few_slots_wait_until_gas_is_cheap_enough() {
    let mut r = run(4, 2 * GWEI).await;
    r.tick().await;
    assert_eq!(r.sent(), 0);
    assert_eq!(r.status(0).await.0, Status::Queued);
    r.fake.chain.lock().unwrap().price = 2 * GWEI / 10;
    r.tick().await;
    assert_eq!(r.fake.chain.lock().unwrap().aggregated, vec![4]);
    assert_eq!(r.sent(), 1);
}

#[tokio::test]
async fn a_covered_batch_waits_two_quiet_blocks_for_a_wallet_s_other_slots() {
    let mut r = run(4, 2 * GWEI).await;
    // Cheap enough that four slots cover their batch, but the fourth joined just now.
    r.chain().price = 2 * GWEI / 10;
    r.chain().now = START + 3;
    r.tick().await;
    assert!(r.chain().aggregated.is_empty());
    assert_eq!(r.status(0).await.0, Status::Queued);
    r.chain().now = START + 3 + super::queue::QUIET_SECONDS;
    r.tick().await;
    assert_eq!(r.chain().aggregated, vec![4]);
}

#[tokio::test]
async fn a_slot_about_to_miss_its_deadline_settles_at_the_thinner_urgent_margin() {
    let mut r = run(16, 2 * GWEI).await;
    // Gas 5% above the quote: the fees no longer cover the full 10% margin, but do the 2%.
    r.chain().price = 2 * GWEI * 105 / 100;
    r.tick().await;
    assert!(r.chain().aggregated.is_empty());
    // Two blocks before the first slot would be released for its deadline.
    let horizon = r.fake.config.batch.choice_seconds();
    r.chain().now = START + 3600 - horizon - 10;
    r.tick().await;
    assert_eq!(r.chain().aggregated, vec![16]);
    let batch = r.store.open_batch().await.unwrap().unwrap();
    assert_eq!(
        batch.margin_bps,
        Some(r.fake.config.batch.urgent_margin_bps)
    );
    // Its first transaction is signed under that margin.
    assert_eq!(r.sent(), 1);
}

#[tokio::test]
async fn an_aggregation_killed_for_memory_charges_no_failure_and_retries_lazily() {
    let mut r = run(16, 2 * GWEI).await;
    r.chain().aggregate_killed = true;
    r.tick().await;
    for i in 0..16 {
        assert_eq!(r.status(i).await.0, Status::Queued);
        assert_eq!(r.slot(i).await.failures, 0);
    }
    r.tick().await;
    assert_eq!(r.chain().low_memory, vec![false, true]);
    assert_eq!(r.chain().aggregated, vec![16]);
    assert_eq!(r.sent(), 1);
}

#[tokio::test]
async fn the_report_gives_the_queue_its_cover_and_each_tier_s_outlook() {
    let mut r = run(4, 2 * GWEI).await;
    r.tick().await;
    let report = r.engine.report.read().await.clone();
    assert_eq!(report["enabled"], true);
    assert_eq!(report["queue"]["queued"], 4);
    let cover = report["queue"]["coverageBps"].as_u64().unwrap();
    assert!((1..10_000).contains(&cover), "{cover}");
    assert!(report["queue"]["triggerGasPriceWei"].is_string());
    assert_eq!(report["queue"]["nextDeadline"], START + 3600);
    assert_eq!(report["inFlight"], Value::Null);
    assert_eq!(report["history"]["admitted24h"], 4);
    assert_eq!(
        report["forecast"].as_array().unwrap().len(),
        relay::BATCH_TIERS.len() * relay::BATCH_WINDOWS.len()
    );
    assert_eq!(report["gas"]["source"], "chain");
    // A full queue reports the batch in flight once it starts.
    let mut full = run(16, 2 * GWEI).await;
    full.chain().mine = false;
    full.tick().await;
    let report = full.engine.report.read().await.clone();
    assert_eq!(report["inFlight"]["stage"], "settling");
    assert_eq!(report["inFlight"]["slots"], 16);
    assert_eq!(report["queue"]["queued"], 0);
}

#[tokio::test]
async fn an_aggregation_timeout_preserves_unpaid_slots_across_restart() {
    let mut r = run(16, 2 * GWEI).await;
    let before = r.store.payloads(&r.slots).await.unwrap();
    let timeout = tokio::time::timeout(std::time::Duration::ZERO, std::future::pending::<()>())
        .await
        .unwrap_err();
    r.chain().aggregate_error = Some(timeout.into());
    r.tick().await;
    assert_eq!(r.sent(), 0);
    assert!(r.chain().settled.is_empty());

    let mut restarted = Engine::new(r.fake.clone(), r.store.clone(), Statuses::default());
    restarted.load().await.unwrap();
    assert_eq!(r.store.payloads(&r.slots).await.unwrap(), before);
    for i in 0..16 {
        let slot = r.slot(i).await;
        assert_eq!(slot.status, Status::Queued);
        assert_eq!(slot.failures, 1);
        assert!(slot.batch.is_none());
        assert!(r.store.reserved(&slot.nullifiers).await.unwrap());
        assert_eq!(restarted.statuses.read().await[&slot.id]["state"], "queued");
    }
    for _ in 0..5 {
        restarted.tick().await.unwrap();
    }
    assert_eq!(r.sent(), 4);
    assert_eq!(r.chain().aggregated, vec![16, 16]);
    assert_eq!(r.chain().settled.len(), 1);
    for i in 0..16 {
        assert_eq!(r.status(i).await, (Status::Settled, None));
    }
}

#[tokio::test]
async fn a_failed_aggregation_returns_its_slots_to_the_queue_then_releases_them() {
    let mut r = run(16, 2 * GWEI).await;
    r.chain().aggregate_fails = true;
    r.tick().await;
    assert_eq!(r.sent(), 0);
    for i in 0..16 {
        assert_eq!(r.status(i).await.0, Status::Queued);
    }
    assert_eq!(r.slot(0).await.failures, 1);
    // A second failure of proofs that still check out releases them.
    r.tick().await;
    assert_eq!(r.chain().aggregated, vec![16, 16]);
    for i in 0..16 {
        assert_eq!(
            r.status(i).await,
            (Status::Released, Some("aggregation_failed".into()))
        );
    }
    // Their notes are free again.
    assert!(!r.store.reserved(&[keccak256("slot0:0")]).await.unwrap());
}

#[tokio::test]
async fn a_proof_that_no_longer_checks_out_leaves_and_the_rest_aggregate_again() {
    let mut r = run(16, 2 * GWEI).await;
    {
        let mut chain = r.chain();
        chain.aggregate_fails = true;
        chain.bad_proofs = vec!["proof4".into()];
    }
    r.tick().await;
    assert_eq!(
        r.status(4).await,
        (Status::Released, Some("invalid_proof".into()))
    );
    assert_eq!(r.status(0).await.0, Status::Queued);
    // Fifteen pay for the route once gas is a little cheaper.
    {
        let mut chain = r.chain();
        chain.aggregate_fails = false;
        chain.price = GWEI;
    }
    r.tick().await;
    assert_eq!(r.chain().aggregated, vec![16, 15]);
    assert_eq!(r.sent(), 1);
}

#[tokio::test]
async fn a_batch_whose_fees_stop_covering_it_waits_then_aborts() {
    let mut r = run(16, 2 * GWEI).await;
    r.tick().await;
    r.tick().await;
    assert_eq!(r.sent(), 2);
    // Gas triples while the second authentication is mined: what is left is no longer covered.
    r.fake.chain.lock().unwrap().price = 6 * GWEI;
    r.tick().await;
    assert_eq!(r.sent(), 2);
    assert_eq!(r.status(0).await.0, Status::Settling);
    // It waits while its slots have time, then gives up without sending more: what is left
    // would cost more than all their fees.
    r.fake.chain.lock().unwrap().now = START + 3580;
    r.tick().await;
    assert_eq!(r.sent(), 2);
    for i in 0..16 {
        assert_eq!(
            r.status(i).await,
            (Status::Released, Some("not_covered".into()))
        );
    }
}

#[tokio::test]
async fn a_batch_that_loses_its_cover_before_any_transaction_returns_to_the_queue() {
    let mut r = run(16, 2 * GWEI).await;
    r.fake.chain.lock().unwrap().values.clear();
    r.engine
        .store
        .save_batch(&open_batch(&r.slots, super::Stage::Aggregating, 0))
        .await
        .unwrap();
    r.tick().await;
    assert_eq!(r.sent(), 0);
    assert_eq!(r.status(0).await.0, Status::Queued);
}

#[tokio::test]
async fn a_reverting_transaction_is_never_sent() {
    let mut r = run(16, 2 * GWEI).await;
    r.fake.chain.lock().unwrap().reverts = Some("InvalidProof".into());
    r.tick().await;
    assert_eq!(r.sent(), 0);
    assert_eq!(
        r.status(3).await,
        (Status::Released, Some("settlement_failed".into()))
    );
}

#[tokio::test]
async fn slots_the_pool_skips_are_skipped_and_never_counted_as_fees() {
    let mut r = run(16, 2 * GWEI).await;
    r.fake.chain.lock().unwrap().skips = vec![(3, 2), (9, 1)];
    for _ in 0..5 {
        r.tick().await;
    }
    assert_eq!(r.status(3).await, (Status::Skipped, Some("spent".into())));
    assert_eq!(r.status(9).await, (Status::Skipped, Some("expired".into())));
    assert_eq!(r.status(4).await, (Status::Settled, None));
    let chain = r.fake.chain.lock().unwrap();
    assert_eq!(chain.settled[0].0.len(), 14);
    assert!(
        !chain.settled[0]
            .0
            .iter()
            .any(|(cm, _)| cm == "cm3" || cm == "cm9")
    );
}

#[tokio::test]
async fn dead_slots_leave_the_queue() {
    let mut r = run(3, 2 * GWEI).await;
    let spent = r.store.get(&r.slots[0]).await.unwrap().unwrap().nullifiers[1];
    r.fake.chain.lock().unwrap().spent.push(spent);
    r.tick().await;
    assert_eq!(r.status(0).await, (Status::Skipped, Some("spent".into())));
    assert_eq!(r.status(1).await.0, Status::Queued);
    // Past its deadline, or too close to it to be aggregated and settled.
    r.fake.chain.lock().unwrap().now = START + 3602;
    r.tick().await;
    assert_eq!(r.status(1).await, (Status::Expired, None));
    assert_eq!(
        r.status(2).await,
        (Status::Released, Some("deadline".into()))
    );
}

#[tokio::test]
async fn an_unmined_transaction_is_bumped_only_while_its_fees_cover_the_higher_cap() {
    // Quoted at 2 gwei, sent at 0.5: the fees leave room for a higher cap.
    let mut r = run(16, 2 * GWEI).await;
    {
        let mut chain = r.fake.chain.lock().unwrap();
        chain.mine = false;
        chain.price = GWEI / 2;
    }
    r.tick().await;
    assert_eq!(r.sent(), 1);
    r.fake.chain.lock().unwrap().now += 40;
    r.tick().await;
    assert_eq!(r.fake.chain.lock().unwrap().bumps, 1);
    // At a price the fees cannot pay, it is left as it is.
    {
        let mut chain = r.fake.chain.lock().unwrap();
        chain.now += 40;
        chain.price = 40 * GWEI;
    }
    r.tick().await;
    assert_eq!(r.fake.chain.lock().unwrap().bumps, 1);
}

#[tokio::test]
async fn a_transaction_in_a_block_is_never_replaced_while_it_waits_for_confirmations() {
    let mut r = run(16, 2 * GWEI).await;
    {
        let mut chain = r.fake.chain.lock().unwrap();
        chain.mine = false;
        chain.confirming = true;
        chain.price = GWEI / 2;
    }
    r.tick().await;
    assert_eq!(r.sent(), 1);
    // Past both the time it would be bumped after and the time it would be cancelled after.
    for seconds in [40, 600] {
        r.fake.chain.lock().unwrap().now += seconds;
        r.tick().await;
    }
    {
        let mut chain = r.fake.chain.lock().unwrap();
        assert_eq!((chain.bumps, chain.cancels), (0, 0));
        // Its block is reorganized away: it is unmined again, and raised as any other.
        chain.confirming = false;
    }
    r.tick().await;
    assert_eq!(r.fake.chain.lock().unwrap().bumps, 1);
}

// Derive fixture widths independently of the relayer's encoder.
fn root_queries() -> usize {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../seal-pool/packages/contracts/test/fixtures/seal/batch/batch.json"
    ))
    .unwrap();
    fixture["indices"].as_array().unwrap().len()
}

#[test]
#[ignore = "requires the local Anvil receipts from just review-v1-root"]
fn batch_calls_match_mined_calldata() -> anyhow::Result<()> {
    use std::{env, fs, path::PathBuf};

    let dir = PathBuf::from(env::var("SEAL_BATCH_REHEARSAL")?);
    let pool = fs::read_to_string(dir.join("pool"))?.trim().parse()?;
    let package = dir.join("batch");
    let batch: Value = serde_json::from_slice(&fs::read(package.join("batch.json"))?)?;
    let count = serde_json::from_value::<usize>(batch["real"].clone())?;
    let mut sides = Vec::new();
    for i in 0..count {
        let slot: Value =
            serde_json::from_slice(&fs::read(dir.join(format!("slot{i}.proof.json")))?)?;
        let mut meta = slot["meta"].clone();
        meta["fee"] = Value::String(meta["fee"].as_u64().unwrap().to_string());
        sides.push(serde_json::from_value(meta)?);
    }
    let calls = settlement::calls(&package, pool, &sides)?;
    assert_eq!(calls.len(), 4);
    for (data, step) in calls.iter().zip(["inputs", "fri", "certify", "settle"]) {
        let mined = fs::read_to_string(dir.join(format!("{step}.calldata")))?;
        let expected: Bytes = mined.trim().parse()?;
        assert_eq!(data.len(), expected.len(), "{step} byte count");
        assert_eq!(keccak256(data), keccak256(expected), "{step} calldata");
    }
    Ok(())
}

#[test]
fn settlement_layout_matches_ethereum_verifier_and_both_fixture_paths() {
    use settlement::{ROOT16_PREFIX_BYTES, ROOT16_QUERIES};
    const SOL: &str = include_str!(
        "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol"
    );
    const PREFIX: &[u8] = include_bytes!(
        "../../../seal-pool/packages/contracts/test/fixtures/seal/batch/paths/root.prefix"
    );
    const INPUTS: &[u8] = include_bytes!(
        "../../../seal-pool/packages/contracts/test/fixtures/seal/batch/paths/root.inputs"
    );
    const FRI: &[u8] = include_bytes!(
        "../../../seal-pool/packages/contracts/test/fixtures/seal/batch/paths/root.fri"
    );
    let batch: Value = serde_json::from_str(include_str!(
        "../../../seal-pool/packages/contracts/test/fixtures/seal/batch/batch.json"
    ))
    .unwrap();
    for (name, value) in [
        ("NUM_QUERIES", ROOT16_QUERIES),
        ("POW_BITS", 24),
        ("CD_SIBLINGS", ROOT16_PREFIX_BYTES),
    ] {
        let expected = format!("uint256 constant {name} = {value};");
        assert!(SOL.lines().any(|line| line == expected), "{expected}");
    }
    assert_eq!(PREFIX.len(), ROOT16_PREFIX_BYTES);
    let queries = batch["indices"].as_array().unwrap();
    assert_eq!(queries.len(), ROOT16_QUERIES);
    for (fri, opening, offset) in [(false, INPUTS, 96), (true, FRI, 256)] {
        let packed = settlement::compact(opening, fri).unwrap();
        for (j, x) in queries.iter().enumerate() {
            let start = 3 + offset + 3 * j;
            let index = u32::try_from(x.as_u64().unwrap()).unwrap();
            assert!(index < 1 << 24);
            assert_eq!(&packed[start..start + 3], &index.to_be_bytes()[1..]);
        }
    }
}

#[test]
fn compact_packs_repeated_columns_into_one_digest() {
    let column = root_queries() * 32;
    let mut opening = vec![0u8; 96 + column + 24 * column];
    opening[96 + column + 5] = 1; // column 0 differs within itself
    let packed = settlement::compact(&opening, false).unwrap();
    let mask = u32::from_be_bytes([0, packed[0], packed[1], packed[2]]);
    assert_eq!(mask, (1 << 24) - 2);
    assert_eq!(packed.len(), 3 + 96 + root_queries() * 3 + column + 23 * 32);
    let mut wide = opening.clone();
    wide[96] = 1;
    assert!(settlement::compact(&wide, false).is_err());
}

#[tokio::test]
async fn info_advertises_the_batch_route() {
    let c = config();
    let signer = Address::with_last_byte(0x5b);
    let info = super::info(&c, Some(signer));
    assert_eq!(info["signer"], json!(signer));
    assert_eq!(info["tiers"], json!([4, 8, 16]));
    assert_eq!(info["defaultTier"], 8);
    assert_eq!(info["windows"], json!([3600, 14400, 43200]));
    assert_eq!(info["slots"], 16);
    assert_eq!(info["quoteSeconds"], c.batch.quote_seconds);
    assert_eq!(info["margin"], 1000);
    assert_eq!(info["marginBps"], 1000);
    assert_eq!(info["operations"], json!(["transfer", "withdraw"]));
}

#[tokio::test]
#[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
async fn postgres_keeps_slots_and_their_locks_across_a_restart() {
    let database = crate::tests::postgres::Database::start();
    let c = config();
    let store = Store::postgres(database.pool(), &c);
    let quote = relay_wire_quote(&c, "transfer");
    let slot = |i: u8, nullifier: u8| Slot {
        id: hex::encode([i; 32]),
        digest: format!("digest{i}"),
        quote: quote.clone(),
        nullifiers: [
            B256::repeat_byte(nullifier),
            B256::repeat_byte(nullifier + 100),
        ],
        fee_note: None,
        ..slot_record(&c, 0)
    };
    assert!(
        store
            .admit(&slot(1, 1), b"proof", b"memo")
            .await
            .unwrap()
            .is_none()
    );
    // The same slot again is answered with the saved one; another spending its note is refused.
    assert!(
        store
            .admit(&slot(1, 1), b"proof", b"memo")
            .await
            .unwrap()
            .is_some()
    );
    let error = store.admit(&slot(2, 1), b"p", b"m").await.unwrap_err();
    assert_eq!(
        error.downcast_ref::<AdmissionError>(),
        Some(&AdmissionError::InputsReserved)
    );
    assert!(store.get(&hex::encode([2; 32])).await.unwrap().is_none());
    // A new store on the same database, as after a restart.
    let store = Store::postgres(database.pool(), &c);
    assert_eq!(store.live().await.unwrap().len(), 1);
    assert_eq!(
        store.payloads(&[hex::encode([1; 32])]).await.unwrap(),
        vec![(b"proof".to_vec(), b"memo".to_vec())]
    );
    let mut batch = open_batch(&[hex::encode([1; 32])], super::Stage::Settling, 2);
    batch.calls = vec![Bytes::from(vec![1, 2])];
    store.save_batch(&batch).await.unwrap();
    assert_eq!(store.open_batch().await.unwrap().unwrap().step, 2);
    // One open batch at a time.
    let mut other = batch.clone();
    other.id = "c".into();
    assert!(store.save_batch(&other).await.is_err());
    // A slot released from a certified batch is watched.
    let mut watched = slot(3, 3);
    store.admit(&watched, b"p", b"m").await.unwrap();
    watched.status = Status::Released;
    watched.certified = true;
    store.update(&watched).await.unwrap();
    assert_eq!(store.certified().await.unwrap().len(), 1);
    let mut settled = slot(1, 1);
    settled.status = Status::Settled;
    store.update(&settled).await.unwrap();
    assert!(!store.reserved(&[B256::repeat_byte(1)]).await.unwrap());
    assert!(store.live().await.unwrap().is_empty());
    let saved = store.slots(0).await.unwrap();
    let first = saved.iter().find(|s| s.id == hex::encode([1; 32])).unwrap();
    assert_eq!(first.status, Status::Settled);
    assert!(
        store
            .admit(&slot(2, 1), b"p", b"m")
            .await
            .unwrap()
            .is_none()
    );
}

#[test]
fn the_recipient_probe_does_not_require_idle_tokens_for_an_aave_redemption() {
    let c = config();
    let mut slot = slot_record(&c, 0);
    slot.quote = relay_wire_quote(&c, "withdraw");
    slot.side.recipient = Address::repeat_byte(0xaf);
    for (aave, amount) in [(true, U256::ZERO), (false, U256::from(1))] {
        slot.aave = aave;
        let data = super::host::payout_probe(&slot);
        let transfer = super::host::transferCall::abi_decode(&data).unwrap();
        assert_eq!(transfer.to, slot.side.recipient);
        assert_eq!(transfer.amount, amount);
    }
}

#[tokio::test]
async fn a_slot_whose_payout_the_token_refuses_never_joins_a_batch() {
    let mut r = run(16, 2 * GWEI).await;
    r.fake.chain.lock().unwrap().refused = vec![r.slots[5].clone()];
    r.tick().await;
    assert_eq!(
        r.status(5).await,
        (Status::Released, Some("payout_failed".into()))
    );
    assert_eq!(r.sent(), 0);
    // Fifteen no longer pay for the route at this price; at a lower one they do.
    r.fake.chain.lock().unwrap().price = GWEI;
    r.tick().await;
    assert_eq!(r.fake.chain.lock().unwrap().aggregated, vec![15]);
}

#[tokio::test]
async fn a_settle_that_reverts_on_a_payout_is_aggregated_again_without_it() {
    let mut r = run(16, GWEI).await;
    r.fake.chain.lock().unwrap().values = r
        .slots
        .iter()
        .map(|id| (id.clone(), quoted_value(&config(), U256::from(2 * GWEI))))
        .collect();
    for _ in 0..3 {
        r.tick().await;
    }
    assert_eq!(r.sent(), 3);
    // The payee was blacklisted after the batch was certified.
    {
        let mut chain = r.fake.chain.lock().unwrap();
        chain.settle_reverts = true;
        chain.refused = vec![r.slots[2].clone()];
    }
    r.tick().await;
    assert_eq!(r.sent(), 3);
    assert_eq!(
        r.status(2).await,
        (Status::Released, Some("payout_failed".into()))
    );
    assert_eq!(r.status(0).await.0, Status::Queued);
    r.fake.chain.lock().unwrap().settle_reverts = false;
    r.tick().await;
    assert_eq!(r.fake.chain.lock().unwrap().aggregated, vec![16, 15]);
    for _ in 0..4 {
        r.tick().await;
    }
    assert_eq!(r.sent(), 7);
    assert_eq!(r.status(0).await.0, Status::Settled);
}

// Root commits (`newRoot` slots).

/// `n` slots, the first `commits` of them `newRoot` slots against the pool's current root, not
/// yet committed.
async fn committing(n: usize, commits: usize, price: u64) -> Run {
    let r = run_with(n, price, |slot| {
        let i = slot.admitted_at - START;
        slot.commit = (i as usize) < commits;
    })
    .await;
    r.chain().unknown = vec![ROOT];
    r
}

#[tokio::test]
async fn a_newroot_slots_root_is_committed_at_once_and_once() {
    // Two slots cannot pay for a batch: their root is committed all the same, once for both.
    let mut r = committing(2, 2, 2 * GWEI).await;
    r.chain().mine = false;
    r.tick().await;
    assert_eq!(r.chain().commits.len(), 1);
    let sent = r.slot(0).await.root_commit.unwrap();
    assert_eq!(r.slot(1).await.root_commit, Some(sent));
    assert!(r.slot(0).await.commit);
    // Unmined, it is not sent again.
    for _ in 0..3 {
        r.chain().now += 12;
        r.tick().await;
    }
    assert_eq!(r.chain().commits.len(), 1);
    r.chain().mine = true;
    r.tick().await;
    assert!(!r.slot(0).await.commit && !r.slot(1).await.commit);
    assert_eq!(r.status(0).await, (Status::Queued, None));
    for _ in 0..3 {
        r.chain().now += 12;
        r.tick().await;
    }
    assert_eq!(r.chain().commits.len(), 1);
    assert_eq!(r.sent(), 0);
}

#[tokio::test]
async fn a_newroot_slot_survives_a_note_landing_after_its_root_was_committed() {
    // Too few to pay for a batch, they wait while an unrelated note lands.
    let mut r = committing(2, 2, 2 * GWEI).await;
    r.tick().await;
    r.tick().await;
    r.chain().current = B256::repeat_byte(0x22);
    for _ in 0..3 {
        r.chain().now += 12;
        r.tick().await;
    }
    assert_eq!(r.status(0).await, (Status::Queued, None));
    assert_eq!(r.status(1).await, (Status::Queued, None));
    assert_eq!(r.chain().commits.len(), 1);
}

#[tokio::test]
async fn a_newroot_slot_joins_no_batch_until_its_root_is_known() {
    // Sixteen pay for a batch; three wait for their root's commit, the others start without them.
    let mut r = committing(16, 3, 2 * GWEI).await;
    r.chain().mine = false;
    r.tick().await;
    assert_eq!(r.chain().commits.len(), 1);
    assert_eq!(r.chain().aggregated, Vec::<usize>::new());
    assert_eq!(r.status(0).await.0, Status::Queued);
    // The thirteen without a commit pay for a batch of their own (each slot pays for a full one
    // of sixteen at the quoted price, the price fell to a twentieth of it).
    let mut r = committing(16, 3, 2 * GWEI).await;
    r.chain().mine = false;
    r.chain().price = GWEI / 10;
    r.tick().await;
    assert_eq!(r.chain().aggregated, vec![13]);
    assert_eq!(r.status(0).await.0, Status::Queued);
    // Once the root is known, all sixteen go in one batch.
    let mut r = committing(16, 3, 2 * GWEI).await;
    r.chain().mine = false;
    r.tick().await;
    r.chain().mine = true;
    r.tick().await;
    assert_eq!(r.chain().aggregated, vec![16]);
    for _ in 0..4 {
        r.tick().await;
    }
    assert_eq!(r.status(0).await, (Status::Settled, None));
    assert_eq!(r.chain().commits.len(), 1);
    // Their fees paid for it: it no longer counts toward `rootCommitBudgetWei`.
    let chain = r.chain();
    assert_eq!(chain.paid_commits, chain.commits);
}

/// Red-team regression (#373): one `newRoot` slot per fresh root, each made current and
/// uncommitted by a dust deposit. A lone slot never pays for a batch, yet its root is committed.
/// Once today's unpaid commits use up `rootCommitBudgetWei`, later slots are released at once
/// rather than queued, each costing a commit, until they expire.
#[tokio::test]
async fn lone_newroot_slots_stop_costing_commits_once_the_root_commit_budget_is_spent() {
    let mut r = committing(1, 1, 2 * GWEI).await;
    r.chain().commit_budget = Some(2);
    let c = r.fake.config.clone();
    let rounds = 5usize;
    for round in 0..rounds {
        if round > 0 {
            let root = B256::repeat_byte(0x40 + round as u8);
            {
                let mut chain = r.chain();
                chain.current = root;
                chain.unknown.push(root);
            }
            let now = r.chain().now;
            let mut slot = slot_record(&c, round);
            slot.root = root;
            slot.commit = true;
            slot.admitted_at = now;
            slot.side.expiry = now + 3600;
            r.store.admit(&slot, b"proof", b"memo").await.unwrap();
            let value = quoted_value(&c, U256::from(2 * GWEI));
            r.chain().values.insert(slot.id.clone(), value);
            r.slots.push(slot.id.clone());
        }
        r.tick().await;
        r.chain().now += 12;
        r.tick().await;
        if round < 2 {
            assert_eq!(
                r.chain().commits.len(),
                round + 1,
                "one commit per lone slot"
            );
            r.chain().now += 3700;
            r.tick().await;
            assert_eq!(r.status(round).await.0, Status::Expired);
        } else {
            assert_eq!(
                r.status(round).await,
                (Status::Released, Some("root_commit_budget".into()))
            );
        }
    }
    assert_eq!(r.chain().commits.len(), 2);
    assert_eq!(r.sent(), 0);
    assert!(r.chain().paid_commits.is_empty());
}

#[tokio::test]
async fn a_slot_whose_root_a_note_overtook_before_its_commit_is_released() {
    let mut r = committing(16, 1, 2 * GWEI).await;
    // A note landed: the pool's current root is another.
    r.chain().current = B256::repeat_byte(0x22);
    r.tick().await;
    assert_eq!(
        r.status(0).await,
        (Status::Released, Some("root_changed".into()))
    );
    assert!(r.chain().commits.is_empty());
    // A root committed since, by anyone, needs no commit of the relayer's.
    let mut r = committing(16, 1, 2 * GWEI).await;
    r.chain().unknown.clear();
    r.tick().await;
    assert!(r.chain().commits.is_empty());
    assert!(!r.slot(0).await.commit);
    assert_eq!(r.sent(), 1);
}

#[tokio::test]
async fn a_lost_commit_releases_only_the_slots_of_its_root() {
    let mut r = committing(17, 1, 2 * GWEI).await;
    r.chain().commit_loses = true;
    r.tick().await;
    assert_eq!(r.chain().commits.len(), 1);
    // The others, committed already, made a batch at once.
    assert_eq!(r.chain().aggregated, vec![16]);
    r.tick().await;
    assert_eq!(
        r.status(0).await,
        (Status::Released, Some("root_changed".into()))
    );
    assert_eq!(r.chain().commits.len(), 1);
}

#[tokio::test]
async fn a_commit_the_executor_cannot_send_yet_is_tried_each_block() {
    let mut r = committing(2, 2, 2 * GWEI).await;
    // Another transaction of the executor's is unmined.
    {
        let mut chain = r.chain();
        chain.mine = false;
        chain.commits.push(B256::repeat_byte(0x99));
    }
    r.tick().await;
    assert_eq!(r.chain().commits.len(), 1);
    assert_eq!(r.slot(0).await.root_commit, None);
    r.chain().mine = true;
    {
        // Mined: it was not a commit of this root.
        let mut chain = r.chain();
        chain.commits_mined = 1;
    }
    r.tick().await;
    assert_eq!(r.chain().commits.len(), 2);
    assert!(r.slot(0).await.root_commit.is_some());
    r.tick().await;
    assert!(!r.slot(0).await.commit);
}

#[tokio::test]
async fn a_commit_dropped_unmined_is_sent_again_and_survives_a_restart() {
    let mut r = committing(2, 2, 2 * GWEI).await;
    r.chain().mine = false;
    r.tick().await;
    assert_eq!(r.chain().commits.len(), 1);
    // The relayer restarts: the slots keep the commit they sent, and it is not sent again.
    let engine = Engine::new(r.fake.clone(), r.store.clone(), Statuses::default());
    engine.load().await.unwrap();
    r.engine = engine;
    r.tick().await;
    assert_eq!(r.chain().commits.len(), 1);
    // It was dropped from the mempool: once the executor is free again, a second is sent.
    {
        let mut chain = r.chain();
        chain.commits.clear();
        chain.now += 61;
    }
    r.tick().await;
    assert_eq!(r.chain().commits.len(), 1);
    r.chain().mine = true;
    r.tick().await;
    assert!(!r.slot(0).await.commit);
}

// Settlements read from the chain.

#[tokio::test]
async fn a_batch_another_sender_settled_is_recorded_with_its_fee_notes() {
    let mut r = run(16, 2 * GWEI).await;
    for _ in 0..3 {
        r.tick().await;
    }
    assert_eq!(r.sent(), 3);
    // Anyone may redeem the certified digest: it is settled before the executor's `settle`.
    {
        let mut chain = r.chain();
        let other = B256::repeat_byte(0xab);
        for i in 0..16 {
            chain
                .landed
                .insert(hex::encode(keccak256(format!("slot{i}"))), other);
            chain.spent.extend(notes(i).0);
        }
    }
    r.tick().await;
    assert_eq!(r.sent(), 3);
    for i in 0..16 {
        assert_eq!(r.status(i).await, (Status::Settled, None));
        assert_eq!(
            r.slot(i).await.transaction_hash,
            Some(B256::repeat_byte(0xab))
        );
    }
    assert_eq!(
        r.chain().settled.iter().map(|s| s.0.len()).sum::<usize>(),
        16
    );
    assert!(r.store.open_batch().await.unwrap().is_none());
}

#[tokio::test]
async fn slots_settled_before_the_executors_settle_are_not_counted_as_skipped() {
    let mut r = run(16, 2 * GWEI).await;
    for _ in 0..4 {
        r.tick().await;
    }
    // Two rows landed in another sender's `settle` while the executor's was pending: it skips
    // them as spent.
    {
        let mut chain = r.chain();
        let other = B256::repeat_byte(0xab);
        for row in [5usize, 6] {
            let i = chain.batch[row];
            chain
                .landed
                .insert(hex::encode(keccak256(format!("slot{i}"))), other);
        }
        chain.skips = vec![(5, 2), (6, 2)];
    }
    r.tick().await;
    for i in 0..16 {
        assert_eq!(r.status(i).await, (Status::Settled, None));
    }
    assert_eq!(r.chain().settled[0].0.len(), 16);
}

#[tokio::test]
async fn a_crash_while_recording_a_settlement_records_it_after_the_restart() {
    let mut r = run(16, 2 * GWEI).await;
    for _ in 0..4 {
        r.tick().await;
    }
    r.chain().record_fails = true;
    assert!(r.engine.tick().await.is_err());
    assert_eq!(r.status(0).await.0, Status::Settling);
    let mut engine = Engine::new(r.fake.clone(), r.store.clone(), Statuses::default());
    engine.tick().await.unwrap();
    for i in 0..16 {
        assert_eq!(r.status(i).await, (Status::Settled, None));
    }
    let chain = r.chain();
    assert_eq!(chain.sent.len(), 4);
    assert_eq!(chain.settled.len(), 1);
    assert_eq!(chain.settled[0].0.len(), 16);
}

#[tokio::test]
async fn a_slot_released_after_certification_that_lands_later_is_settled() {
    let mut r = run(16, 2 * GWEI).await;
    for _ in 0..3 {
        r.tick().await;
    }
    r.chain().settle_reverts = true;
    r.tick().await;
    assert_eq!(
        r.status(0).await,
        (Status::Released, Some("settlement_failed".into()))
    );
    assert!(r.slot(0).await.certified);
    r.chain()
        .landed
        .insert(r.slots[0].clone(), B256::repeat_byte(0xcd));
    r.tick().await;
    assert_eq!(r.status(0).await, (Status::Settled, None));
    assert_eq!(r.chain().settled[0].0, vec![("cm0".into(), "row0".into())]);
}

// Transactions the executor lost or cannot raise.

#[tokio::test]
async fn a_transaction_whose_nonce_was_taken_is_sent_again() {
    let mut r = run(16, 2 * GWEI).await;
    r.chain().mine = false;
    r.tick().await;
    assert_eq!(r.sent(), 1);
    r.chain().taken = true;
    r.tick().await;
    assert_eq!(r.sent(), 2);
    let sent = r.chain().sent.clone();
    assert_eq!(sent[0].input, sent[1].input);
    assert_eq!(r.status(0).await.0, Status::Settling);
}

#[tokio::test]
async fn a_first_transaction_stuck_below_the_price_is_cancelled_and_its_slots_wait_again() {
    let mut r = run(16, 2 * GWEI).await;
    r.chain().mine = false;
    r.tick().await;
    // Gas jumps past what the fees pay for; the transaction waits, then is cancelled.
    {
        let mut chain = r.chain();
        chain.price = 40 * GWEI;
        chain.now += 60;
    }
    r.tick().await;
    let (bumps, cancels) = {
        let chain = r.chain();
        (chain.bumps, chain.cancels)
    };
    assert_eq!((bumps, cancels), (0, 0));
    // Ten minutes after it was signed.
    r.chain().now = START + 16 + super::queue::QUIET_SECONDS + 600;
    r.tick().await;
    assert_eq!(r.chain().cancels, 1);
    r.chain().mine = true;
    r.tick().await;
    for i in 0..16 {
        assert_eq!(r.status(i).await.0, Status::Queued);
    }
    assert!(r.store.open_batch().await.unwrap().is_none());
}

#[tokio::test]
async fn a_batch_whose_notes_are_spent_after_it_started_settles_the_rest_at_the_smallest_loss() {
    let mut r = run(16, 2 * GWEI).await;
    for _ in 0..3 {
        r.tick().await;
    }
    // Ten owners spent their notes directly after certification: the six left no longer cover
    // what was spent, but do cover `settle` itself.
    {
        let mut chain = r.chain();
        for i in 0..10 {
            chain.spent.extend(notes(i).0);
        }
    }
    r.tick().await;
    assert_eq!(r.sent(), 3);
    assert_eq!(r.status(12).await.0, Status::Settling);
    // In the last block their deadlines allow, `settle` is sent at the cap the six pay for.
    r.chain().now = START + 3600 + 15 - 2 * 12 + 1;
    let batch = r.chain().batch.clone();
    r.chain().skips = batch
        .iter()
        .enumerate()
        .filter_map(|(row, &i)| (i < 10).then_some((row as u64, 2)))
        .collect();
    r.tick().await;
    assert_eq!(r.sent(), 4);
    r.tick().await;
    assert_eq!(r.status(12).await, (Status::Settled, None));
    assert_eq!(r.status(0).await, (Status::Skipped, Some("spent".into())));
}

#[tokio::test]
async fn slots_are_batched_first_admitted_first_whatever_their_deadlines() {
    let mut r = run_with(17, 2 * GWEI, |slot| {
        // The last admitted has the soonest deadline.
        if slot.admitted_at == START + 16 {
            slot.side.expiry = START + 3000;
        }
    })
    .await;
    r.tick().await;
    assert_eq!(r.status(16).await.0, Status::Queued);
    assert_eq!(r.status(0).await.0, Status::Settling);
}

#[tokio::test]
async fn the_route_is_off_where_blocks_are_not_ethereums() {
    let mut c = config();
    c.chain_id = 10;
    let (rpc, _chain, _server) = support::mock_for(&c).await;
    assert_eq!(
        super::unavailable(&c, &rpc).await,
        Some("chain_unsupported")
    );
}

#[tokio::test]
async fn an_eth_payout_arrives_where_the_recipient_takes_it_within_the_batch_gas() {
    use std::sync::atomic::Ordering::SeqCst;
    let c = config();
    let (rpc, chain, _server) = support::mock_for(&c).await;
    let head = rpc.head(&c).await.unwrap();
    // Without code, any payout arrives: nothing is simulated.
    let plain = Address::with_last_byte(0xb0);
    let mut slot = slot_record(&c, 1);
    slot.side.recipient = plain;
    slot.side.fee = "20".into();
    chain.empty_accounts.lock().unwrap().push(plain.to_string());
    chain.revert.store(true, SeqCst);
    assert!(
        super::host::eth_payout_arrives(&c, &rpc, &head, &slot)
            .await
            .unwrap()
    );
    // With code (a contract, or a delegated account), only if the pool's transfer succeeds with
    // the gas a batch forwards.
    slot.side.recipient = Address::with_last_byte(0xb1);
    slot.eth_payout_shares = Some(U256::from(1_020));
    assert!(
        !super::host::eth_payout_arrives(&c, &rpc, &head, &slot)
            .await
            .unwrap()
    );
    chain.revert.store(false, SeqCst);
    assert!(
        super::host::eth_payout_arrives(&c, &rpc, &head, &slot)
            .await
            .unwrap()
    );
    assert_eq!(chain.simulation_value.load(SeqCst), 1_000);
    assert_eq!(
        chain.simulation_gas.load(SeqCst),
        21_000 + super::host::BATCH_PAY_GAS
    );
    slot.aave = true;
    chain.redeem_assets.store(2_020, SeqCst);
    assert!(
        super::host::eth_payout_arrives(&c, &rpc, &head, &slot)
            .await
            .unwrap()
    );
    assert_eq!(chain.simulation_value.load(SeqCst), 2_000);
    slot.eth_payout_shares = None;
    assert!(
        !super::host::eth_payout_arrives(&c, &rpc, &head, &slot)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn a_slot_whose_deadline_leaves_no_time_in_the_queue_is_refused() {
    let mut a = admitting(nullifiers_of("transfer")).await;
    let q = batch_quote(&a, "transfer").await;
    a.admission.config.batch.aggregate_timeout_seconds = a.config.batch.quote_seconds;
    let (enqueue, raw) = submission(&a, &q, |_| {});
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
        AdmissionError::SimulationFailed("Expired")
    );
}

#[tokio::test]
async fn a_newroot_slot_is_queued_without_any_transaction_sent_and_wakes_the_engine() {
    let mut a = admitting(nullifiers_of("transfer")).await;
    a.chain
        .root_unknown
        .store(true, std::sync::atomic::Ordering::SeqCst);
    // The proof's root is the pool's current one, not yet committed.
    let values =
        |q: &Quote| match &relay_wire::submission("transfer", q, a.config.executor, Address::ZERO)
            .submission
            .request
            .actions[0]
        {
            Action::Transact(t) => TransactValues::new(t.pv.clone()).unwrap(),
            _ => unreachable!(),
        };
    *a.chain.current_root.lock().unwrap() =
        Some(values(&relay_wire_quote(&a.config, "transfer")).root());
    let q = Quote::issue_priced(
        &a.config,
        &a.rpc,
        &support::QUOTE_KEY,
        &support::fee_key(),
        "transfer",
        support::position(),
        None,
        true,
        Route::Batch,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    let (enqueue, raw) = submission(&a, &q, |_| {});
    // Root commits no fee paid for have used up today's `rootCommitBudgetWei`: refused, and
    // nothing is queued (#373).
    let load = Arc::new(std::sync::Mutex::new(crate::runtime::direct::Load {
        root_commit_wei: crate::config::uint(&a.config.root_commit_budget_wei).unwrap(),
        ..Default::default()
    }));
    a.admission.load = Some(load.clone());
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
        AdmissionError::Capacity
    );
    // Enough at the expected price, but too little to reserve the signed transaction.
    let head = a.rpc.head(&a.config).await.unwrap();
    let expected = U256::from(a.config.root_commit_gas().0) * (head.next_base_fee + head.priority);
    load.lock().unwrap().root_commit_wei -= expected;
    assert_eq!(
        refusal(a.admission.admit(&enqueue, &raw).await.unwrap_err()),
        AdmissionError::Capacity
    );
    load.lock().unwrap().root_commit_wei = U256::ZERO;
    let status = a.admission.admit(&enqueue, &raw).await.unwrap();
    assert_eq!(status["state"], "queued");
    let id = crate::storage::journal::id(&q.id).unwrap();
    let slot = a.admission.store.get(&id).await.unwrap().unwrap();
    assert!(slot.commit);
    assert_eq!(slot.commitments, values(&q).commitments());
    assert_eq!(
        a.chain.broadcasts.load(std::sync::atomic::Ordering::SeqCst),
        0
    );
    // The engine is woken to commit its root before the next block.
    tokio::time::timeout(
        std::time::Duration::from_millis(10),
        a.admission.wake.notified(),
    )
    .await
    .expect("the engine is woken");
}
