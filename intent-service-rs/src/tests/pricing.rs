//! The quote formula the relayer and the Gas Station page share:
//! `fee = (gas × (nextBaseFee + priorityFee) + claimShare) × (1 + serviceMarkupBps / 10000)
//! + minimumProfitWei`, in the fee token, rounded up. `claimShare` is the fee note's share of the
//! claim that consolidates `claimBatch` of them, rounded up to the wei. Measured gas, the claim's
//! included, is charged with `MEASURED_GAS_ALLOWANCE_BPS` (15% more), within the `actionGas` budget.
use super::super::{
    config::{Config, GasSource, MEASURED_GAS_ALLOWANCE_BPS, MeasuredGas, uint, with_allowance},
    domain::{
        market::Conversion,
        quote::{self, Quote, fee_notes, median_tip, next_base_fee},
    },
    runtime::worker,
    transport::{
        api,
        rpc::{self, Head, Rpc},
    },
};
use super::support::*;
use alloy::primitives::U256;
use axum::{
    body::{self, Body},
    extract::ConnectInfo,
    http::{Request, StatusCode},
};
use deadpool_postgres::{Manager, Pool};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{net::SocketAddr, path::Path, sync::Arc, sync::atomic::Ordering};
use tower::ServiceExt;

const GWEI: u64 = 1_000_000_000;
/// The one source the fixture measurements were taken from.
const SOURCE: &str = "seal-pool/packages/contracts/src/SealPool.sol";
const SOURCE_TEXT: &str = "contract SealPool {}\n";

/// The fixture position's token, which `assets` is keyed by.
fn token() -> alloy::primitives::Address {
    alloy::primitives::Address::from_word(U256::from(POSITION_TOKEN).into())
}
fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
/// A measurement row, as `just measure-gas` writes them.
fn row(id: &str, operation: Option<&str>, notes: u64, relayed: bool, gas: u64) -> Value {
    let action = match id {
        "commit-root" => "commitRoot",
        _ => id.split('-').next().unwrap(),
    };
    json!({"id": id, "label": id, "action": action, "operation": operation, "notes": notes,
        "relayed": relayed, "method": "SealPool.fixture", "gas": gas, "calldataBytes": 75_172})
}
/// `config/measured-gas.json` with these rows, its digest computed as the measuring script does.
fn file_with(measurements: Vec<Value>) -> Value {
    let hash = sha256(SOURCE_TEXT.as_bytes());
    let mut files = Map::new();
    files.insert(SOURCE.into(), json!(hash));
    json!({"version": 1, "notice": "Fixture values, not receipts.",
        "measuredAt": "2026-11-24T00:00:00.000Z",
        "chain": {"kind": "anvil", "chainId": 31337, "hardfork": "osaka"},
        "claimBatch": 8,
        "sources": {"digest": sha256(format!("{hash}  {SOURCE}\n").as_bytes()), "files": files},
        "measurements": measurements})
}
/// Round fixture numbers. Only relayed rows price a quote.
fn rows() -> Vec<Value> {
    vec![
        row("approval", None, 0, false, 46_353),
        row("commit-root", None, 0, false, 1_000_000),
        row("transfer-2", Some("transfer"), 2, false, 800_000),
        row("transfer-1-relayed", Some("transfer"), 1, true, 900_000),
        row("withdraw-2-relayed", Some("withdraw"), 2, true, 700_000),
        row("transfer-2-relayed", Some("transfer"), 2, true, 1_000_000),
        // The payment and the consolidation it pays for.
        row(
            "consolidate-relayed",
            Some("consolidate"),
            2,
            true,
            1_700_000,
        ),
        // The relayer's own claim of eight fee notes.
        row("consolidate-8", None, 8, false, 1_600_000),
    ]
}
fn bytes(file: &Value) -> Vec<u8> {
    serde_json::to_vec(file).unwrap()
}
fn measured() -> MeasuredGas {
    MeasuredGas::parse(&bytes(&file_with(rows()))).unwrap()
}

/// Budgets with room for the allowance: 2,000,000 gas for each relayed operation.
fn roomy_budgets(c: &mut Config) {
    for operation in ["transfer", "withdraw", "consolidate"] {
        c.action_gas.insert(operation.into(), 2_000_000);
    }
}
/// The fixture relayer at gwei prices, with the measurements loaded and no profit floor.
fn priced_config() -> Config {
    let mut c = config();
    roomy_budgets(&mut c);
    c.max_fee_per_gas_wei = (100 * GWEI).to_string();
    c.max_transaction_wei = "1000000000000000000".into();
    c.daily_budget_wei = "2000000000000000000".into();
    c.minimum_profit_wei = "0".into();
    c.measured_gas = Some(measured());
    c.validate().unwrap();
    c
}

/// A chain whose head has `base` gwei base fee, `next` gwei for the next block and a `tip` gwei
/// priority fee.
async fn chain(
    c: &Config,
    base: u64,
    next: u64,
    tip: u64,
) -> (Rpc, Arc<MockChain>, tokio::task::JoinHandle<()>) {
    let (rpc, state, server) = mock_for(c).await;
    set_prices(&state, base, next, tip);
    (rpc, state, server)
}
fn set_prices(state: &MockChain, base: u64, next: u64, tip: u64) {
    state.base_fee.store(base * GWEI, Ordering::SeqCst);
    state.next_base_fee.store(next * GWEI, Ordering::SeqCst);
    state.priority_fee.store(tip * GWEI, Ordering::SeqCst);
}

fn conversion(eth_usd: u64, token_usd: u64) -> Conversion {
    let unit = U256::from(10).pow(U256::from(18));
    Conversion {
        native_usd: unit * U256::from(eth_usd),
        token_usd: unit * U256::from(token_usd),
        usdc_usd: unit,
        updated: rpc::now(),
        source: "onchain-feeds".into(),
    }
}

fn wei(gas: u64, gwei: u64) -> String {
    (U256::from(gas) * U256::from(gwei) * U256::from(GWEI)).to_string()
}

/// `/relay/info` as this configuration serves it. It reads no chain state.
async fn info(c: &Config) -> Value {
    let rpc = Rpc::at("http://127.0.0.1:9".into()).unwrap();
    let manager = Manager::new(
        "host=127.0.0.1 user=unused".parse().unwrap(),
        tokio_postgres::NoTls,
    );
    let app = api::router(Arc::new(api::Api::new(
        c.clone(),
        rpc,
        Pool::builder(manager).build().unwrap(),
        [7; 32],
        [8; 32],
    )));
    let response = app
        .oneshot(
            Request::builder()
                .uri("/relay/info")
                .extension(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    serde_json::from_slice(&body::to_bytes(response.into_body(), 16384).await.unwrap()).unwrap()
}

#[tokio::test]
async fn each_action_is_priced_at_its_measured_gas_and_the_next_base_fee() {
    let c = priced_config();
    // The head's base fee is 18 gwei and the next block's 19; with a 1 gwei tip the quote
    // charges 20 gwei. The signing cap is 2 × 19 + 1 = 39 gwei.
    let (rpc, _, server) = chain(&c, 18, 19, 1).await;
    let asset = position();
    // Measured gas is charged 15% higher: a 1,000,000-gas transfer at 1,150,000. A fee note's
    // claim share is the 1,600,000-gas consolidation of eight notes, so charged, over eight.
    for (operation, gas, claim_gas, source) in [
        ("transfer", 1_150_000, 230_000, "measured"),
        // The payment and its consolidation, 1,700,000 together.
        ("consolidate", 1_955_000, 230_000, "measured"),
        // Paid in the token: no fee note to claim.
        ("withdraw", 805_000, 0, "measured"),
    ] {
        let q = Quote::issue_priced(
            &c,
            &rpc,
            &[7; 32],
            &fee_key(),
            operation,
            asset,
            None,
            false,
            crate::domain::relay::Route::Direct,
            crate::domain::relay::DEFAULT_BATCH_TIER,
        )
        .await
        .unwrap();
        q.authenticate(&c, &[7; 32]).unwrap();
        let cost = &q.network_cost;
        assert_eq!(cost.gas, Some(gas), "{operation}");
        assert_eq!(cost.claim_wei, Some(wei(claim_gas, 20)), "{operation}");
        assert_eq!(cost.gas_source.as_deref(), Some(source), "{operation}");
        assert_eq!(
            cost.gas_variant, None,
            "{operation} uses the generic receipt"
        );
        assert_eq!(cost.next_base_fee_wei, Some((19 * GWEI).to_string()));
        assert_eq!(cost.priority_fee_wei, Some(GWEI.to_string()));
        assert_eq!(cost.gas_price_wei, Some((20 * GWEI).to_string()));
        assert_eq!(cost.execution_wei, wei(gas + claim_gas, 20), "{operation}");
        assert_eq!(
            (cost.l1_data_wei.as_str(), cost.operator_wei.as_str()),
            ("0", "0")
        );
        assert_eq!(cost.total_wei, cost.execution_wei);
        // 10%, and no floor.
        assert_eq!(cost.service_markup_bps, 1000);
        assert_eq!(cost.service_wei, wei(gas + claim_gas, 2), "{operation}");
        // The signing cap over the price charged: 39 / 20.
        assert_eq!(cost.price_headroom_bps, 19500);
    }
    server.abort();
}

#[tokio::test]
async fn a_position_measurement_is_named_only_when_it_prices_the_quote() {
    let mut c = priced_config();
    let mut receipts = rows();
    for (mode, gas) in [("idle", 650_000), ("aave", 850_000)] {
        receipts.push(row(
            &format!("withdraw-2-relayed-{mode}"),
            Some("withdraw"),
            2,
            true,
            gas,
        ));
    }
    c.measured_gas = Some(MeasuredGas::parse(&bytes(&file_with(receipts))).unwrap());
    let (rpc, _, server) = chain(&c, 18, 19, 1).await;
    let q = Quote::issue_priced(
        &c,
        &rpc,
        &[7; 32],
        &fee_key(),
        "withdraw",
        position(),
        None,
        false,
        crate::domain::relay::Route::Direct,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    q.authenticate(&c, &[7; 32]).unwrap();
    assert_eq!(q.network_cost.gas_variant.as_deref(), Some("idle"));
    assert_eq!(q.network_cost.gas, Some(with_allowance(650_000)));
    assert_eq!(q.network_cost.gas_source.as_deref(), Some("measured"));
    server.abort();
}

#[tokio::test]
async fn a_fresh_root_is_in_the_signed_network_cost_and_the_fee_token_amount() {
    let mut c = priced_config();
    c.minimum_profit_wei = "1".into();
    let asset = c.assets.get_mut(&token()).unwrap();
    asset.decimals = 6;
    asset.native_wrapped = false;
    let (rpc, _, server) = chain(&c, 18, 19, 1).await;
    assert_eq!(c.root_commit_gas(), (1_150_000, GasSource::Measured));
    for (operation, gas, claim_gas) in [("transfer", 1_150_000, 230_000), ("withdraw", 805_000, 0)]
    {
        for new_root in [false, true] {
            let q = Quote::issue_priced(
                &c,
                &rpc,
                &[7; 32],
                &fee_key(),
                operation,
                position(),
                Some(conversion(3000, 1)),
                new_root,
                crate::domain::relay::Route::Direct,
                crate::domain::relay::DEFAULT_BATCH_TIER,
            )
            .await
            .unwrap();
            q.authenticate(&c, &[7; 32]).unwrap();
            let cost = &q.network_cost;
            let billed = gas + if new_root { 1_150_000 } else { 0 };
            let total = billed + claim_gas;
            assert_eq!(cost.gas, Some(billed));
            assert_eq!(cost.claim_wei, Some(wei(claim_gas, 20)));
            assert_eq!(cost.execution_wei, wei(total, 20));
            assert_eq!(cost.total_wei, cost.execution_wei);
            assert_eq!(
                cost.service_wei,
                (uint(&wei(total, 2)).unwrap() + U256::from(1)).to_string()
            );
            // At $3000/ETH and 20 gwei, each gas costs 60 microdollars before
            // the 10% markup. The single wei of floor rounds up to one more.
            assert_eq!(cost.estimated_usdc, Some((60 * total).to_string()));
            assert_eq!(cost.usdc_amount, Some((66 * total + 1).to_string()));
            assert_eq!(cost.fee_token_amount, cost.usdc_amount);
            // The fixture exchanges one share per token unit and the private
            // note gets the single rounding share. A public fee is exact.
            let rounding = u64::from(operation == "transfer");
            assert_eq!(q.fee, (66 * total + 1 + rounding).to_string());
        }
    }
    server.abort();
}

#[tokio::test]
async fn fee_notes_are_claimed_a_batch_at_a_time() {
    for operation in ["transfer", "consolidate"] {
        assert_eq!(fee_notes(operation, 1), 1, "{operation}");
    }
    assert_eq!(fee_notes("withdraw", 1), 0);
    let mut c = priced_config();
    // The measured 1,600,000, with the allowance.
    assert_eq!(c.claim_gas(), (1_840_000, GasSource::Measured));
    assert_eq!(c.claim_batch(), 8);
    // Without a measured consolidation: `feeClaimGas`, over eight. The share is rounded up to
    // the wei: 1,000,001 gas at 3 wei is 3,000,003 wei, an eighth of it 375,000.375.
    c.measured_gas.as_mut().unwrap().consolidation = None;
    c.fee_claim_gas = 1_000_001;
    assert_eq!(c.claim_gas(), (1_000_001, GasSource::Config));
    let head = Head {
        number: 100,
        timestamp: 1,
        hash: format!("0x{}", "aa".repeat(32)),
        max_fee: U256::from(5),
        priority: U256::from(1),
        base_fee: U256::from(2),
        next_base_fee: U256::from(2),
    };
    // Off Base the cost needs no RPC call.
    let rpc = Rpc::at("http://127.0.0.1:9".into()).unwrap();
    let cost = quote::network_cost(&c, &rpc, &head, U256::from(3), "transfer", 1, 100_000)
        .await
        .unwrap();
    assert_eq!(cost.claim_wei, U256::from(375_001));
    assert_eq!(cost.execution, U256::from(300_000 + 375_001));
}

/// The worked example: a transfer at 20 gwei with ETH at $3,000, paid in ETH and in USDC, with
/// the gas `just measure-gas` recorded for this release: 842,765 for a relayed two-note
/// transfer and 918,071 for combining eight fee notes, each charged 15% more. Without the
/// allowance the same transfer cost 0.02106552525 ETH ($63.196576).
#[tokio::test]
async fn worked_example_a_transfer_at_twenty_gwei_with_eth_at_three_thousand_dollars() {
    let mut c = priced_config();
    c.action_gas.insert("transfer".into(), 1_500_000);
    c.measured_gas = Some(
        MeasuredGas::parse(&bytes(&file_with(vec![
            row("transfer-2-relayed", Some("transfer"), 2, true, 842_765),
            row("consolidate-8", None, 8, false, 918_071),
        ])))
        .unwrap(),
    );
    c.validate().unwrap();
    // A next block at 19 gwei and a median tip of 1 gwei: 20 gwei.
    let (rpc, _, server) = chain(&c, 18, 19, 1).await;
    let asset = position();
    let eth = Quote::issue_priced(
        &c,
        &rpc,
        &[7; 32],
        &fee_key(),
        "transfer",
        asset,
        Some(conversion(3000, 3000)),
        false,
        crate::domain::relay::Route::Direct,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    let cost = &eth.network_cost;
    // 842,765 × 1.15 = 969,179.75, charged as 969,180 gas; × 20 gwei = 0.0193836 ETH.
    assert_eq!(cost.gas, Some(969_180));
    // 918,071 × 1.15 = 1,055,781.65, charged as 1,055,782; × 20 gwei / 8 = 0.002639455 ETH.
    assert_eq!(cost.claim_wei.as_deref(), Some("2639455000000000"));
    // Network cost 0.022023055 ETH; 10% is 0.0022023055 ETH; the fee 0.0242253605 ETH, which
    // conversion through whole micro-dollars rounds up to 0.024225360666666667 ETH.
    assert_eq!(cost.total_wei, "22023055000000000");
    assert_eq!(cost.service_wei, "2202305500000000");
    assert_eq!(cost.fee_token_amount.as_deref(), Some("24225360666666667"));
    // $72.676082, of which the network is $66.069165.
    assert_eq!(cost.usdc_amount.as_deref(), Some("72676082"));
    assert_eq!(cost.estimated_usdc.as_deref(), Some("66069165"));
    // The same transfer paid from a USDC position: 72.676082 USDC.
    let position = c.assets.get_mut(&token()).unwrap();
    position.decimals = 6;
    position.native_wrapped = false;
    let usdc = Quote::issue_priced(
        &c,
        &rpc,
        &[7; 32],
        &fee_key(),
        "transfer",
        asset,
        Some(conversion(3000, 1)),
        false,
        crate::domain::relay::Route::Direct,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    assert_eq!(
        usdc.network_cost.fee_token_amount.as_deref(),
        Some("72676082")
    );
    assert_eq!(usdc.network_cost.total_wei, eth.network_cost.total_wei);
    server.abort();
}

#[tokio::test]
async fn token_amounts_round_up_to_the_token_decimals() {
    let mut c = priced_config();
    // One wei of floor leaves a remainder at every step. A transfer and its claim share charge
    // 1,380,000 gas at 20 gwei: the fee is 0.03036 ETH and a wei.
    c.minimum_profit_wei = "1".into();
    let (rpc, _, server) = chain(&c, 18, 19, 1).await;
    let asset = position();
    for (decimals, token_usd, expected) in [
        // 91.080001 USDC: never a micro-dollar short.
        (6, 1, "91080001"),
        // 91.080001 / 3000 ETH = 0.030360000333333333…, rounded up in the last wei.
        (18, 3000, "30360000333333334"),
        // 91.080001 / 65000 BTC = 0.00140123078…, rounded up to 140,124 satoshi.
        (8, 65000, "140124"),
    ] {
        c.assets.get_mut(&token()).unwrap().decimals = decimals;
        let q = Quote::issue_priced(
            &c,
            &rpc,
            &[7; 32],
            &fee_key(),
            "transfer",
            asset,
            Some(conversion(3000, token_usd)),
            false,
            crate::domain::relay::Route::Direct,
            crate::domain::relay::DEFAULT_BATCH_TIER,
        )
        .await
        .unwrap();
        assert_eq!(q.network_cost.usdc_amount.as_deref(), Some("91080001"));
        assert_eq!(
            q.network_cost.fee_token_amount.as_deref(),
            Some(expected),
            "{decimals} decimals"
        );
        assert_eq!(q.network_cost.service_wei, "2760000000000001");
    }
    // A markup that does not divide the cost rounds up too: 3.33% of 0.0276 ETH is
    // 0.00091908 ETH exactly, and the last wei is the floor.
    c.service_markup_bps = 333;
    let q = Quote::issue_priced(
        &c,
        &rpc,
        &[7; 32],
        &fee_key(),
        "transfer",
        asset,
        None,
        false,
        crate::domain::relay::Route::Direct,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    assert_eq!(q.network_cost.service_wei, "919080000000001");
    // A markup with a remainder is rounded up to the next wei: 10% of 10,001 is 1,000.1.
    assert_eq!(
        quote::marked_up(U256::from(10_001), 1000, U256::ZERO).unwrap(),
        (U256::from(1_001), U256::from(11_002))
    );
    assert_eq!(
        quote::marked_up(U256::from(10_001), 1000, U256::from(5)).unwrap(),
        (U256::from(1_006), U256::from(11_007))
    );
    server.abort();
}

/// A ten-block fee history ending at block 100 (0x64), whose last base fee is the next block's.
fn history(oldest: &str, fees: &[u64], rewards: &[u64]) -> Value {
    json!({"oldestBlock": oldest,
        "baseFeePerGas": fees.iter().map(|f| format!("0x{f:x}")).collect::<Vec<_>>(),
        "gasUsedRatio": vec![0.5; fees.len().saturating_sub(1)],
        "reward": rewards.iter().map(|r| [format!("0x{r:x}")]).collect::<Vec<_>>()})
}
fn ten(head_base: u64, next: u64) -> Vec<u64> {
    let mut fees = vec![70; 9];
    fees.extend([head_base, next]);
    fees
}
fn head_at(base: u64) -> Head {
    Head {
        number: 100,
        timestamp: 1,
        hash: format!("0x{}", "aa".repeat(32)),
        max_fee: U256::from(2 * base + 1),
        priority: U256::from(1),
        base_fee: U256::from(base),
        next_base_fee: U256::from(base),
    }
}

#[test]
fn the_next_base_fee_is_the_last_entry_of_the_fee_history() {
    let head = head_at(80);
    // Blocks 91 to 100, then the block after the head.
    assert_eq!(
        next_base_fee(1, &head, &history("0x5b", &ten(80, 90), &[])).unwrap(),
        U256::from(90)
    );
    assert_eq!(
        next_base_fee(1, &head, &history("0x5b", &ten(80, 70), &[])).unwrap(),
        U256::from(70)
    );
    // A young chain returns fewer blocks; the newest must still be the head.
    assert_eq!(
        next_base_fee(1, &head, &history("0x64", &[80, 85], &[])).unwrap(),
        U256::from(85)
    );
    // Ending elsewhere, another head's base fee, or a history of another length.
    assert!(next_base_fee(1, &head, &history("0x5a", &ten(80, 90), &[])).is_err());
    assert!(next_base_fee(1, &head, &history("0x5c", &ten(80, 90), &[])).is_err());
    assert!(next_base_fee(1, &head, &history("0x5b", &ten(81, 90), &[])).is_err());
    assert!(next_base_fee(1, &head, &history("0x64", &[80], &[])).is_err());
    let mut eleven = ten(80, 90);
    eleven.insert(0, 70);
    assert!(next_base_fee(1, &head, &history("0x5a", &eleven, &[])).is_err());
    assert!(next_base_fee(1, &head, &json!({"oldestBlock": "0x5b"})).is_err());
    // EIP-1559 moves it at most an eighth: 80 ± 10.
    assert!(next_base_fee(1, &head, &history("0x5b", &ten(80, 91), &[])).is_err());
    assert!(next_base_fee(1, &head, &history("0x5b", &ten(80, 69), &[])).is_err());
    // Base sets its own base fee rules.
    assert_eq!(
        next_base_fee(8453, &head, &history("0x5b", &ten(80, 200), &[])).unwrap(),
        U256::from(200)
    );
}

#[test]
fn the_tip_is_the_median_reward_recent_blocks_paid() {
    let fees = ten(80, 90);
    let tip = |rewards: &[u64]| median_tip(&history("0x5b", &fees, rewards)).unwrap();
    // The sixth of ten, sorted: the upper median.
    assert_eq!(tip(&[9, 1, 8, 2, 7, 3, 6, 4, 5, 100]), Some(U256::from(6)));
    // One expensive block does not move it.
    assert_eq!(
        tip(&[5, 5, 5, 5, 5, 5, 5, 5, 5, 1_000_000]),
        Some(U256::from(5))
    );
    // Empty blocks paid no tip and are left out.
    let mut quiet = history("0x5b", &fees, &[0, 0, 0, 0, 0, 0, 0, 3, 4, 5]);
    for block in 0..7 {
        quiet["gasUsedRatio"][block] = json!(0.0);
    }
    assert_eq!(median_tip(&quiet).unwrap(), Some(U256::from(4)));
    // No rewards: the caller falls back to `eth_maxPriorityFeePerGas`.
    assert_eq!(tip(&[]), None);
    assert_eq!(
        median_tip(&json!({"oldestBlock": "0x64", "baseFeePerGas": ["0x1", "0x1"]})).unwrap(),
        None
    );
    // Rewards that do not match the blocks, or more than one percentile, are refused.
    assert!(median_tip(&history("0x5b", &fees, &[1, 2, 3])).is_err());
    let mut two = history("0x5b", &fees, &[1; 10]);
    two["reward"][0] = json!(["0x1", "0x2"]);
    assert!(median_tip(&two).is_err());
}

#[tokio::test]
async fn a_quote_survives_load_balanced_backends_that_have_not_seen_the_head_yet() {
    let c = priced_config();
    let (rpc, state, server) = chain(&c, 10, 10, 0).await;
    let asset = position();
    // Three reads in a row reach a backend that has not seen the head block: the request is
    // asked again, within its deadline, rather than failing the quote.
    state.lagging.store(3, Ordering::SeqCst);
    Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
        .await
        .unwrap();
    assert_eq!(state.lagging.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn sepolia_tips_are_capped_at_a_twentieth_of_a_gwei_and_other_chains_pay_the_median() {
    let mut c = config();
    c.max_fee_per_gas_wei = (100 * GWEI).to_string();
    // Sepolia wallets tip 1 gwei by default, so the blocks' median reward is 1 gwei.
    for (chain, tip) in [
        (11_155_111, rpc::SEPOLIA_MAX_TIP_WEI),
        (31_337, GWEI),
        (1, GWEI),
    ] {
        c.chain_id = chain;
        let (rpc, state, server) = mock_for(&c).await;
        *state.rewards.lock().unwrap() = Some(vec![GWEI; 10]);
        let head = rpc.head(&c).await.unwrap();
        assert_eq!(head.priority, U256::from(tip), "chain {chain}");
        assert_eq!(
            head.max_fee,
            U256::from(2 * state.base_fee.load(Ordering::SeqCst).max(1) + tip),
            "chain {chain}"
        );
        server.abort();
    }
    // A median below the cap is paid as it is.
    c.chain_id = 11_155_111;
    let (rpc, state, server) = mock_for(&c).await;
    *state.rewards.lock().unwrap() = Some(vec![35; 10]);
    assert_eq!(rpc.head(&c).await.unwrap().priority, U256::from(35));
    server.abort();
}

#[tokio::test]
async fn quotes_charge_the_median_tip_paid_not_the_suggested_one() {
    let c = priced_config();
    // A public RPC suggests 0.00001 gwei; the blocks' median rewards were about 0.1 gwei.
    let (rpc, state, server) = chain(&c, 10, 10, 0).await;
    state.priority_fee.store(10_000, Ordering::SeqCst);
    let paid = [
        90_000_000,
        95_000_000,
        100_000_000,
        100_000_000,
        100_000_000,
        110_000_000,
        120_000_000,
        80_000_000,
        100_000_000,
        0,
    ];
    *state.rewards.lock().unwrap() = Some(paid.to_vec());
    let asset = position();
    let q = Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
        .await
        .unwrap();
    assert_eq!(
        q.network_cost.priority_fee_wei.as_deref(),
        Some("100000000")
    );
    assert_eq!(
        q.network_cost.gas_price_wei,
        Some((10 * GWEI + 100_000_000).to_string())
    );
    // A history without rewards: the suggested tip.
    *state.rewards.lock().unwrap() = Some(vec![]);
    let q = Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
        .await
        .unwrap();
    assert_eq!(q.network_cost.priority_fee_wei.as_deref(), Some("10000"));
    // A tip above what the service's gas price limit leaves is capped there, not refused: the
    // limit still bounds the fee, and the next base fee (10 gwei) is paid twice over.
    *state.rewards.lock().unwrap() = Some(vec![200 * GWEI; 10]);
    let q = Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
        .await
        .unwrap();
    let cap: u128 = c.max_fee_per_gas_wei.parse().unwrap();
    let tip: u128 = q
        .network_cost
        .priority_fee_wei
        .as_deref()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(tip, cap - 2 * 10 * u128::from(GWEI));
    server.abort();
}

#[tokio::test]
async fn a_rising_base_fee_is_quoted_one_block_ahead() {
    let c = priced_config();
    // 16 gwei now, 18 next (the most EIP-1559 allows), 1 gwei tip.
    let (rpc, state, server) = chain(&c, 16, 18, 1).await;
    let asset = position();
    let q = Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
        .await
        .unwrap();
    assert_eq!(q.network_cost.gas_price_wei, Some((19 * GWEI).to_string()));
    assert_eq!(q.network_cost.execution_wei, wei(805_000, 19));
    // A fee history beyond the protocol's bound is refused, not priced.
    state.next_base_fee.store(18 * GWEI + 1, Ordering::SeqCst);
    assert!(
        Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
            .await
            .is_err()
    );
    server.abort();
}

#[tokio::test]
async fn an_action_without_a_measurement_is_quoted_at_its_configured_gas() {
    let mut c = priced_config();
    c.measured_gas.as_mut().unwrap().actions.remove("withdraw");
    assert_eq!(
        c.quoted_gas("withdraw"),
        Some((2_000_000, GasSource::Config))
    );
    assert_eq!(
        c.quoted_gas("transfer"),
        Some((1_150_000, GasSource::Measured))
    );
    // Not an operation: never quoted.
    assert_eq!(c.quoted_gas("rfq"), None);
    let (rpc, _, server) = chain(&c, 10, 10, 1).await;
    let asset = position();
    let q = Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
        .await
        .unwrap();
    assert_eq!(q.network_cost.gas, Some(2_000_000));
    assert_eq!(q.network_cost.gas_source.as_deref(), Some("config"));
    assert_eq!(q.network_cost.execution_wei, wei(2_000_000, 11));
    // No file at all: every quote uses `actionGas`, and `feeClaimGas` over eight, as they are.
    c.measured_gas = None;
    let q = Quote::issue(&c, &rpc, &[7; 32], "transfer", asset)
        .await
        .unwrap();
    assert_eq!(q.network_cost.gas, Some(2_000_000));
    assert_eq!(q.network_cost.claim_wei, Some(wei(125_000, 11)));
    assert_eq!(q.network_cost.execution_wei, wei(2_125_000, 11));
    server.abort();
}

#[test]
fn measured_gas_is_quoted_with_its_allowance_and_never_above_the_budget() {
    let mut c = priced_config();
    assert_eq!(MEASURED_GAS_ALLOWANCE_BPS, 11_500);
    // 15% more, rounded up: 990,001 gas is charged as 1,138,502.
    assert_eq!(with_allowance(700_000), 805_000);
    assert_eq!(with_allowance(990_001), 1_138_502);
    assert_eq!(
        c.quoted_gas("withdraw"),
        Some((805_000, GasSource::Measured))
    );
    assert_eq!(c.claim_gas(), (1_840_000, GasSource::Measured));
    // The worker signs no more than the budget, so a quote never charges more.
    c.action_gas.insert("transfer".into(), 1_100_000);
    assert_eq!(
        c.quoted_gas("transfer"),
        Some((1_100_000, GasSource::Measured))
    );
    c.action_gas.insert("consolidate".into(), 1_800_000);
    assert_eq!(
        c.quoted_gas("consolidate"),
        Some((1_800_000, GasSource::Measured))
    );
    // A budget is an envelope already: quoted as it is.
    c.measured_gas.as_mut().unwrap().actions.remove("withdraw");
    assert_eq!(
        c.quoted_gas("withdraw"),
        Some((2_000_000, GasSource::Config))
    );
}

/// An action that uses more gas than its measurement, as one against a fuller tree or a colder
/// position does: with the allowance it signs through a 9% rise in the price, and still never at
/// a loss.
#[tokio::test]
async fn an_action_using_more_gas_than_its_measurement_still_signs() {
    let mut c = priced_config();
    c.action_gas.insert("withdraw".into(), 10_000_000);
    c.measured_gas = Some(
        MeasuredGas::parse(&bytes(&file_with(vec![row(
            "withdraw-2-relayed",
            Some("withdraw"),
            2,
            true,
            1_128_320,
        )])))
        .unwrap(),
    );
    c.validate().unwrap();
    c.mode = "profitable".into();
    let (rpc, state, server) = chain(&c, 10, 10, 1).await;
    let asset = position();
    let q = Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
        .await
        .unwrap();
    // 1,128,320 × 1.15 = 1,297,568 gas at 11 gwei is 0.014273248 ETH; with 10%, 0.0157005728 ETH.
    assert_eq!(q.network_cost.gas, Some(1_297_568));
    assert_eq!(q.fee, "15700572800000000");
    let fork_gas = 1_236_960;
    let signs = async |used: u64| {
        let head = quote::signing_head(&c, &q, &rpc.head(&c).await.unwrap()).unwrap();
        worker::economics(&c, &rpc, &q, &head, used, used * 5 / 4)
            .await
            .is_ok()
    };
    assert!(signs(fork_gas).await);
    // The next base fee 10% up (12 gwei with the tip) still signs; at 13 gwei the action waits.
    set_prices(&state, 10, 11, 1);
    assert!(signs(fork_gas).await);
    set_prices(&state, 11, 12, 1);
    assert!(!signs(fork_gas).await);
    // At the quote's price the fee covers 1,427,324.8 gas, and not a unit of gas more.
    set_prices(&state, 10, 10, 1);
    assert!(signs(1_427_324).await);
    assert!(!signs(1_427_325).await);
    server.abort();
}

#[test]
fn the_measurements_price_the_relayed_two_note_form() {
    let m = measured();
    assert_eq!(m.source_digest.len(), 64);
    assert_eq!(m.source_files.keys().collect::<Vec<_>>(), [SOURCE]);
    // The relayed two-note transfer: not the unrelayed one, nor the one-note one.
    assert_eq!(m.actions["transfer"], 1_000_000);
    assert_eq!(m.actions["withdraw"], 700_000);
    assert_eq!(m.actions["consolidate"], 1_700_000);
    // Not a relayed operation: not priced from the file.
    assert_eq!(m.actions.len(), 3);
    assert_eq!((m.claim_batch, m.consolidation), (8, Some(1_600_000)));
}

#[test]
fn a_malformed_or_stale_measurements_file_is_refused() {
    let file = file_with(rows());
    let refused = |change: &dyn Fn(&mut Value)| {
        let mut candidate = file.clone();
        change(&mut candidate);
        MeasuredGas::parse(&bytes(&candidate)).is_err()
    };
    assert!(!refused(&|_| {}));
    let digest = file["sources"]["digest"].as_str().unwrap().to_owned();
    // Malformed digests.
    for malformed in [
        json!(""),
        json!(&digest[..63]),
        json!(format!("{digest}0")),
        json!(format!("0x{digest}")),
        json!(digest.to_uppercase()),
        json!("0".repeat(64)),
        json!("g".repeat(64)),
        json!(7),
        Value::Null,
    ] {
        assert!(
            refused(&|f| f["sources"]["digest"] = malformed.clone()),
            "{malformed}"
        );
    }
    assert!(refused(&|f| {
        f["sources"].as_object_mut().unwrap().remove("digest");
    }));
    // A well-formed digest of other sources, or a source list edited after measuring.
    assert!(refused(&|f| f["sources"]["digest"] = json!("ab".repeat(32))));
    assert!(refused(
        &|f| f["sources"]["files"][SOURCE] = json!("cd".repeat(32))
    ));
    assert!(refused(&|f| f["sources"]["files"] = json!({})));
    // Sources outside the checkout.
    for path in ["../etc/passwd", "/etc/passwd", "a/../../b", ""] {
        let mut changed = file.clone();
        let hash = sha256(SOURCE_TEXT.as_bytes());
        let mut files = Map::new();
        files.insert(path.into(), json!(hash));
        changed["sources"]["files"] = Value::Object(files);
        changed["sources"]["digest"] = json!(sha256(format!("{hash}  {path}\n").as_bytes()));
        assert!(MeasuredGas::parse(&bytes(&changed)).is_err(), "{path}");
    }
    // Another pool's contracts: another deployment's measurements price nothing here.
    let path = "seal-pool/packages/contracts/src/contracts/UnrelatedPool.sol";
    let hash = sha256(SOURCE_TEXT.as_bytes());
    let mut other = file.clone();
    other["sources"]["files"] = json!({path: hash});
    other["sources"]["digest"] = json!(sha256(format!("{hash}  {path}\n").as_bytes()));
    assert!(MeasuredGas::parse(&bytes(&other)).is_err());
    // Another file version.
    assert!(refused(&|f| f["version"] = json!(2)));
    // Missing, duplicate or implausible measurements.
    assert!(refused(&|f| f["claimBatch"] = json!(1)));
    assert!(refused(&|f| f["claimBatch"] = json!(65)));
    assert!(refused(&|f| f["measurements"] = json!([])));
    assert!(refused(&|f| f["measurements"][1]["gas"] = json!(20_999)));
    assert!(refused(&|f| f["measurements"][1]["gas"] = json!(30_000_001)));
    assert!(refused(&|f| f["measurements"][1]["gas"] = json!("500000")));
    assert!(refused(&|f| f["measurements"][1]["notes"] = json!(65)));
    assert!(refused(&|f| f["measurements"][1]["id"] = json!("approval")));
    assert!(refused(&|f| {
        f["measurements"][1]
            .as_object_mut()
            .unwrap()
            .remove("relayed");
    }));
    assert!(MeasuredGas::parse(b"{not json").is_err());
    // Stale against this relayer: more gas than its budget lets the worker sign.
    let mut file = file.clone();
    file["measurements"][5]["gas"] = json!(1_000_001);
    let mut c = config();
    c.measured_gas = Some(MeasuredGas::parse(&bytes(&file)).unwrap());
    assert!(c.validate().is_err());
    c.action_gas.insert("transfer".into(), 1_000_001);
    c.validate().unwrap();
}

#[test]
fn measurements_are_stale_once_a_measured_source_changes() {
    let root = std::env::temp_dir().join(format!("seal-measured-gas-{}", rand::random::<u64>()));
    let source = root.join(SOURCE);
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::create_dir_all(root.join("config")).unwrap();
    let path = root.join("config/measured-gas.json");
    let mut c = config();
    // Absent: quotes use the configuration, unless the file was named explicitly.
    c.load_measured_gas_at(&path, false).unwrap();
    assert!(c.measured_gas.is_none());
    assert!(c.load_measured_gas_at(&path, true).is_err());
    // Present, with its sources as measured: picked up.
    std::fs::write(&source, SOURCE_TEXT).unwrap();
    std::fs::write(&path, bytes(&file_with(rows()))).unwrap();
    c.load_measured_gas_at(&path, false).unwrap();
    assert_eq!(c.measured_gas, Some(measured()));
    assert!(measured().check_sources(&root).unwrap());
    // A source changed since: stale, and refused.
    std::fs::write(&source, "contract SealPool { uint x; }\n").unwrap();
    assert!(measured().check_sources(&root).is_err());
    c.measured_gas = None;
    assert!(c.load_measured_gas_at(&path, false).is_err());
    assert!(c.measured_gas.is_none());
    // An installed copy without the sources cannot compare them, and says so.
    assert!(!measured().check_sources(&root.join("elsewhere")).unwrap());
    // A malformed file, or one beyond a budget, is refused.
    std::fs::write(&source, SOURCE_TEXT).unwrap();
    std::fs::write(&path, b"{\"version\":1}").unwrap();
    assert!(c.load_measured_gas_at(&path, false).is_err());
    std::fs::write(&path, bytes(&file_with(rows()))).unwrap();
    c.action_gas.insert("transfer".into(), 999_999);
    assert!(c.load_measured_gas_at(&path, false).is_err());
    std::fs::remove_dir_all(&root).unwrap();
}

/// This checkout's measurements load, and were taken from its current sources.
#[test]
fn the_checked_in_measurements_are_current() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let path = root.join("config/measured-gas.json");
    if path.exists() {
        let text = std::fs::read(path).unwrap();
        let measured = MeasuredGas::parse(&text).unwrap();
        assert!(measured.check_sources(&root).unwrap());
        // The rows the Gas Station page prices each relayed operation with.
        let file: Value = serde_json::from_slice(&text).unwrap();
        let gas = |id: &str| {
            file["measurements"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["id"] == id)
                .and_then(|m| m["gas"].as_u64())
                .unwrap()
        };
        for (operation, id) in [
            ("transfer", "transfer-2-relayed"),
            ("withdraw", "withdraw-2-relayed"),
            ("consolidate", "consolidate-relayed"),
        ] {
            assert_eq!(measured.actions[operation], gas(id), "{operation}");
        }
        // A relayed consolidation is its payment and the consolidation itself.
        assert!(gas("consolidate-relayed") > gas("consolidate-8"));
        assert_eq!(measured.consolidation, Some(gas("consolidate-8")));
        assert_eq!(Some(measured.claim_batch), file["claimBatch"].as_u64());
    }
}

#[tokio::test]
async fn markups_default_to_ten_percent_and_are_set_per_relayer_and_operation() {
    // Unset: 10%, no floor, three-minute quotes.
    let mut saved = serde_json::to_value(config()).unwrap();
    for key in ["serviceMarkupBps", "minimumProfitWei", "quoteSeconds"] {
        saved.as_object_mut().unwrap().remove(key);
    }
    let mut c: Config = serde_json::from_value(saved).unwrap();
    c.validate().unwrap();
    assert_eq!(
        (
            c.service_markup_bps,
            c.minimum_profit_wei.as_str(),
            c.quote_seconds
        ),
        (1000, "0", 180)
    );
    c.max_fee_per_gas_wei = (100 * GWEI).to_string();
    roomy_budgets(&mut c);
    c.measured_gas = Some(measured());
    let (rpc, _, server) = chain(&c, 10, 10, 0).await;
    let asset = position();
    // 1,380,000 gas (1,150,000 and a 230,000 claim share) at 10 gwei plus a one-wei tip.
    let network = U256::from(1_380_000u64) * U256::from(10 * GWEI + 1);
    // The markup a quote applies, and what it charges for it.
    let charged = async |c: &Config, operation: &str| {
        let q = Quote::issue(c, &rpc, &[7; 32], operation, asset)
            .await
            .unwrap();
        (
            q.network_cost.service_markup_bps,
            uint(&q.network_cost.service_wei).unwrap(),
        )
    };
    let pricing = |info: &Value| info["pricing"].clone();
    assert_eq!(
        charged(&c, "transfer").await,
        (1000, network / U256::from(10))
    );
    let advertised = pricing(&info(&c).await);
    assert_eq!(advertised["serviceMarkupBps"], 1000);
    assert_eq!(advertised["quoteSeconds"], 180);
    assert_eq!(advertised["minimumProfitWei"], "0");
    assert_eq!(advertised["gasSource"], "measured");
    assert_eq!(
        advertised["measuredGasDigest"],
        json!(measured().source_digest)
    );
    assert_eq!(advertised["claimBatch"], 8);
    // The gas quotes charge: the measurements with their allowance, which is advertised too.
    assert_eq!(advertised["measuredGasAllowanceBps"], 11_500);
    assert_eq!(advertised["claimGas"], 1_840_000);
    assert_eq!(
        advertised["operations"]["transfer"],
        json!({"serviceMarkupBps": 1000, "gas": 1_150_000, "gasSource": "measured", "claimShare": true})
    );
    assert_eq!(
        advertised["operations"]["withdraw"],
        json!({"serviceMarkupBps": 1000, "gas": 805_000, "gasSource": "measured", "claimShare": false})
    );
    assert_eq!(
        advertised["operations"]
            .as_object()
            .unwrap()
            .keys()
            .collect::<Vec<_>>(),
        c.action_gas.keys().collect::<Vec<_>>()
    );

    // A relayer that charges 5%.
    c.service_markup_bps = 500;
    c.validate().unwrap();
    assert_eq!(
        charged(&c, "transfer").await,
        (500, network / U256::from(20))
    );
    let advertised = pricing(&info(&c).await);
    assert_eq!(advertised["serviceMarkupBps"], 500);
    assert_eq!(
        advertised["operations"]["consolidate"]["serviceMarkupBps"],
        500
    );

    // One operation set apart: transfers at 2.5%, withdrawals free, the rest at 5%.
    c.service_markup_bps_by_operation = [("transfer".into(), 250), ("withdraw".into(), 0)].into();
    c.validate().unwrap();
    assert_eq!(
        charged(&c, "transfer").await,
        (250, network / U256::from(40))
    );
    assert_eq!(charged(&c, "withdraw").await, (0, U256::ZERO));
    assert_eq!(charged(&c, "consolidate").await.0, 500);
    let advertised = pricing(&info(&c).await);
    assert_eq!(advertised["serviceMarkupBps"], 500);
    assert_eq!(
        advertised["operations"]["transfer"]["serviceMarkupBps"],
        250
    );
    assert_eq!(advertised["operations"]["withdraw"]["serviceMarkupBps"], 0);
    assert_eq!(
        advertised["operations"]["consolidate"]["serviceMarkupBps"],
        500
    );
    // The setting is saved with the operator's others.
    assert_eq!(
        serde_json::to_value(&c).unwrap()["serviceMarkupBpsByOperation"],
        json!({"transfer": 250, "withdraw": 0})
    );

    // Out of range, or naming an operation that does not exist: refused.
    for change in [
        &(|c: &mut Config| c.service_markup_bps = 10001) as &dyn Fn(&mut Config),
        &|c| {
            c.service_markup_bps_by_operation
                .insert("transfer".into(), 10001);
        },
        &|c| {
            c.service_markup_bps_by_operation.insert("swap".into(), 500);
        },
        &|c| c.quote_seconds = 59,
        &|c| c.quote_seconds = 601,
    ] {
        let mut candidate = c.clone();
        change(&mut candidate);
        assert!(candidate.validate().is_err());
    }
    let mut most = c.clone();
    most.service_markup_bps = 10000;
    most.quote_seconds = 600;
    most.validate().unwrap();
    // Without measurements the relayer says so.
    c.measured_gas = None;
    let advertised = pricing(&info(&c).await);
    assert_eq!(advertised["gasSource"], "config");
    assert_eq!(advertised["measuredGasDigest"], Value::Null);
    assert_eq!(advertised["operations"]["transfer"]["gasSource"], "config");
    assert_eq!(advertised["claimGasSource"], "config");
    server.abort();
}

#[tokio::test]
async fn submission_refuses_a_simulated_cost_beyond_the_quoted_markup() {
    let mut c = priced_config();
    c.mode = "profitable".into();
    c.minimum_profit_wei = "1".into();
    let (rpc, state, server) = chain(&c, 10, 10, 1).await;
    let asset = position();
    // A withdrawal pays its fee in the token: its 700,000 measured gas charged as 805,000, at
    // 11 gwei, plus 10% and one wei.
    let q = Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
        .await
        .unwrap();
    assert_eq!(q.fee, "9740500000000001");
    let head = rpc.head(&c).await.unwrap();
    // The budgets reserve the gas limit at the signing cap, 2 × 10 + 1 gwei.
    let covers = async |gas_used: u64, head: &Head| {
        worker::economics(&c, &rpc, &q, head, gas_used, 1_006_250).await
    };
    assert_eq!(
        covers(805_000, &head).await.unwrap(),
        U256::from(1_006_250u64) * U256::from(21 * GWEI)
    );
    // Ten percent more gas than quoted is what the markup covers, and no more.
    assert!(covers(885_500, &head).await.is_ok());
    assert!(covers(885_501, &head).await.is_err());
    // A next base fee 10% up still signs; the most one block can add (12.5%) does not.
    set_prices(&state, 10, 11, 1);
    assert!(covers(805_000, &rpc.head(&c).await.unwrap()).await.is_ok());
    state
        .next_base_fee
        .store(11 * GWEI + GWEI / 4, Ordering::SeqCst);
    assert!(covers(805_000, &rpc.head(&c).await.unwrap()).await.is_err());

    // The node suggests 1 gwei but blocks paid a median 0.5 gwei: the head, and so the signed
    // transaction, carry 0.5 gwei, and the quote charges it.
    set_prices(&state, 10, 10, 1);
    *state.rewards.lock().unwrap() = Some(vec![GWEI / 2; 10]);
    let head = rpc.head(&c).await.unwrap();
    assert_eq!(head.priority, U256::from(GWEI / 2));
    assert_eq!(head.max_fee, U256::from(20 * GWEI + GWEI / 2));
    let cheap = Quote::issue(&c, &rpc, &[7; 32], "withdraw", asset)
        .await
        .unwrap();
    // 805,000 gas at 10.5 gwei, plus 10% and the floor; the markup covers 885,500 gas.
    assert_eq!(cheap.fee, "9297750000000001");
    assert!(
        worker::economics(&c, &rpc, &cheap, &head, 885_500, 1_006_250)
            .await
            .is_ok()
    );
    assert!(
        worker::economics(&c, &rpc, &cheap, &head, 885_501, 1_006_250)
            .await
            .is_err()
    );
    *state.rewards.lock().unwrap() = None;

    // A transfer's fee note must also cover its share of the claim, at the current price.
    set_prices(&state, 10, 10, 1);
    let head = rpc.head(&c).await.unwrap();
    let transfer = Quote::issue(&c, &rpc, &[7; 32], "transfer", asset)
        .await
        .unwrap();
    // 1,000,000 gas used and the 230,000-gas claim share, at 11 gwei, and the floor.
    let simulated = U256::from(1_230_000u64) * U256::from(11 * GWEI) + U256::from(1);
    let worth = |assets: U256| {
        state
            .redeem_assets
            .store(assets.try_into().unwrap(), Ordering::SeqCst)
    };
    worth(simulated);
    assert!(
        worker::economics(&c, &rpc, &transfer, &head, 1_000_000, 1_250_000)
            .await
            .is_ok()
    );
    worth(simulated - U256::from(1));
    assert!(
        worker::economics(&c, &rpc, &transfer, &head, 1_000_000, 1_250_000)
            .await
            .is_err()
    );
    // The transaction cap still applies, at the signing cap.
    worth(simulated);
    let mut capped = c.clone();
    capped.max_transaction_wei =
        (U256::from(1_250_000u64) * U256::from(21 * GWEI) - U256::from(1)).to_string();
    assert!(
        worker::economics(&capped, &rpc, &transfer, &head, 1_000_000, 1_250_000)
            .await
            .is_err()
    );
    server.abort();
}

#[tokio::test]
async fn base_adds_its_l1_data_and_operator_fees_under_the_same_markup() {
    let mut c = priced_config();
    let (rpc, state, server) = chain(&c, 10, 10, 1).await;
    let head = rpc.head(&c).await.unwrap();
    state.latency_ms.store(1, Ordering::SeqCst);
    c.chain_id = 8453;
    c.gas_price_oracle = Some(
        "0x0000000000000000000000000000000000000702"
            .parse()
            .unwrap(),
    );
    let price = U256::from(11 * GWEI);
    // The oracle fixture charges 9 wei of L1 data and 9 of operator fee per transaction. A
    // transfer adds an eighth of its claim transaction's whole cost, rounded up to the wei.
    let cost = quote::network_cost(&c, &rpc, &head, price, "transfer", 1, 1_000_000)
        .await
        .unwrap();
    // One byte-based L1 bound, two gas-based operator fees.
    assert_eq!(state.measured_calls.swap(0, Ordering::SeqCst), 3);
    // The 1,600,000-gas claim is charged as 1,840,000.
    let claim = (U256::from(1_840_000u64) * price + U256::from(18)).div_ceil(U256::from(8));
    assert_eq!(claim, U256::from(2_530_000_000_000_003u64));
    assert_eq!(cost.claim_wei, claim);
    assert_eq!(cost.execution, U256::from(1_000_000u64) * price + claim);
    assert_eq!((cost.l1, cost.operator), (U256::from(9), U256::from(9)));
    let (service, fee) = quote::marked_up(cost.total().unwrap(), 1000, U256::ZERO).unwrap();
    assert_eq!(service, cost.total().unwrap().div_ceil(U256::from(10)));
    assert_eq!(fee, cost.total().unwrap() + service);
    // A withdrawal has no fee note: its own transaction's fees only.
    let cost = quote::network_cost(&c, &rpc, &head, price, "withdraw", 1, 700_000)
        .await
        .unwrap();
    assert_eq!(state.measured_calls.load(Ordering::SeqCst), 2);
    assert_eq!(cost.execution, U256::from(700_000u64) * price);
    assert_eq!(
        (cost.l1, cost.operator, cost.claim_wei),
        (U256::from(9), U256::from(9), U256::ZERO)
    );
    server.abort();
}

/// A quote without the gas disclosure is refused.
#[tokio::test]
async fn a_quote_without_the_gas_disclosure_is_refused() {
    let c = priced_config();
    let (rpc, _, server) = chain(&c, 10, 10, 1).await;
    let q = Quote::issue(&c, &rpc, &[7; 32], "transfer", position())
        .await
        .unwrap();
    let mut saved = serde_json::to_value(&q).unwrap();
    for field in [
        "gas",
        "claimWei",
        "gasSource",
        "gasPriceWei",
        "nextBaseFeeWei",
        "priorityFeeWei",
    ] {
        assert!(
            saved["networkCost"]
                .as_object_mut()
                .unwrap()
                .remove(field)
                .is_some()
        );
    }
    let mut bare: Quote = serde_json::from_value(saved).unwrap();
    authenticate(&mut bare);
    assert!(bare.authenticate(&c, &[7; 32]).is_err());
    let mut whole = q.clone();
    authenticate(&mut whole);
    whole.authenticate(&c, &[7; 32]).unwrap();
    // A disclosure the relayer did not write is refused.
    let mut forged = q.clone();
    forged.network_cost.gas_source = Some("guessed".into());
    authenticate(&mut forged);
    assert!(forged.authenticate(&c, &[7; 32]).is_err());
    server.abort();
}

/// The executor signs the tip a quote charges: the median recent blocks paid, not the node's
/// suggestion, under a cap of twice the next base fee plus that tip.
#[tokio::test]
async fn transactions_are_signed_with_the_tip_quotes_charge() {
    use alloy::{
        consensus::{Transaction, TxEnvelope},
        eips::Decodable2718,
        signers::local::Secp256k1Signer,
    };
    let (rpc, chain, server) = mock().await;
    let mut c = config();
    let signer = Secp256k1Signer::random();
    c.executor = signer.address();
    enable_test_signing(&mut c);
    // A base fee of 2 wei now and next, a node suggesting 1 wei and blocks paying 4.
    chain.base_fee.store(2, Ordering::SeqCst);
    chain.next_base_fee.store(2, Ordering::SeqCst);
    chain.priority_fee.store(1, Ordering::SeqCst);
    *chain.rewards.lock().unwrap() = Some(vec![4; 10]);
    c.code_hashes = rpc
        .deployment_hashes(&c, &rpc.head(&c).await.unwrap())
        .await
        .unwrap();
    // Quoted at 4; by signing, blocks pay 9. The transaction carries the tip it was paid for.
    let fixture = direct_fixture(&c, &rpc).await;
    *chain.rewards.lock().unwrap() = Some(vec![9; 10]);
    let prepared = worker::evaluate_direct(
        &c,
        &rpc,
        fixture,
        &[7; 32],
        &crate::tests::support::submission_keys(),
        &crate::tests::support::fee_key(),
        Some(&signer),
    )
    .await
    .unwrap();
    assert_eq!(prepared["state"], "signed");
    let quote: Quote = serde_json::from_value(prepared["quote"].clone()).unwrap();
    assert_eq!(quote.network_cost.priority_fee_wei.as_deref(), Some("4"));
    let raw = crate::crypto::decode(prepared["raw"].as_str().unwrap()).unwrap();
    let tx = TxEnvelope::decode_2718(&mut raw.as_slice()).unwrap();
    assert_eq!(tx.max_priority_fee_per_gas(), Some(4));
    assert_eq!(tx.max_fee_per_gas(), 2 * 2 + 4);
    server.abort();
}

/// Every row of the Gas Station page that a relayer submits prices the same gas, from the same
/// measurement and with the same allowance, that the relayer charges for it.
#[test]
fn every_gas_station_row_prices_the_gas_the_relayer_charges() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let (Ok(page), Ok(file)) = (
        std::fs::read_to_string(root.join("apps/web/src/gas-station/gas-station.ts")),
        std::fs::read(root.join("config/measured-gas.json")),
    ) else {
        return;
    };
    let measured = MeasuredGas::parse(&file).unwrap();
    let file: Value = serde_json::from_slice(&file).unwrap();
    let row = |id: &str| {
        file["measurements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == id)
            .unwrap_or_else(|| panic!("no {id}"))
            .clone()
    };
    // A relayer whose budgets admit every measured action.
    let mut c = config();
    c.action_gas = super::super::config::OPERATIONS
        .iter()
        .map(|operation| ((*operation).to_owned(), 20_000_000))
        .collect();
    c.measured_gas = Some(measured);
    let field = |text: &str, name: &str| {
        let start = text.find(&format!("{name}:")).unwrap() + name.len() + 1;
        let value = text[start..].trim_start();
        value[..value.find([',', '\n', '}']).unwrap_or(value.len())]
            .trim()
            .trim_matches('"')
            .to_owned()
    };
    // The page charges measured gas the relayer's allowance higher.
    let allowance = page
        .split("export const MEASURED_GAS_ALLOWANCE_BPS = ")
        .nth(1)
        .and_then(|rest| rest.split(';').next())
        .map(|value| value.trim().replace('_', ""));
    assert_eq!(allowance, Some(MEASURED_GAS_ALLOWANCE_BPS.to_string()));
    assert!(page.contains("config/measured-gas.json"));
    let mut rows = 0;
    for part in page.split("relay: {").skip(1) {
        let entry = &part[..part.find('}').unwrap()];
        let (operation, id, claim) = (
            field(entry, "operation"),
            field(entry, "gas"),
            field(entry, "claim") == "true",
        );
        // Rows of operations the hash-based relayer does not offer wait for the page to move.
        if !super::super::config::OPERATIONS.contains(&operation.as_str()) {
            continue;
        }
        let Some(measurement) = file["measurements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|measurement| measurement["id"] == id)
        else {
            // The hash-based Gas Station only renders rows with a measurement.
            assert_eq!(
                c.quoted_gas(&operation),
                Some((20_000_000, GasSource::Config))
            );
            continue;
        };
        let mut display_gas = measurement["gas"].as_u64().unwrap();
        if operation == "convert" {
            let reverse = "convert-aave-idle-2-relayed";
            assert_eq!(id, "convert-idle-aave-2-relayed");
            assert!(page.contains(reverse));
            display_gas = display_gas.max(row(reverse)["gas"].as_u64().unwrap());
        }
        let (gas, source) = c.quoted_gas(&operation).unwrap();
        assert_eq!(
            (gas, source),
            (with_allowance(display_gas), GasSource::Measured),
            "{id}"
        );
        assert_eq!(fee_notes(&operation, 1) > 0, claim, "{id}");
        assert!(measurement["relayed"].as_bool().unwrap(), "{id}");
        rows += 1;
    }
    // Send, claim, withdrawal and conversion all have a measured price.
    assert!(rows >= 4, "{rows} relayed rows");
    // The claim the page charges a fee note for is the relayer's.
    assert!(page.contains("measurement(\"consolidate-8\", data)"));
    assert_eq!(
        c.claim_gas(),
        (
            with_allowance(row("consolidate-8")["gas"].as_u64().unwrap()),
            GasSource::Measured
        )
    );
    assert_eq!(Some(c.claim_batch()), file["claimBatch"].as_u64());
}

#[tokio::test]
async fn simulations_report_the_gas_a_call_uses_as_well_as_its_limit() {
    use super::super::transport::rpc::{Simulation, gas_used_without_list};
    let c = config();
    let (rpc, state, server) = mock_for(&c).await;
    let head = rpc.head(&c).await.unwrap();
    let data = alloy::primitives::Bytes::from(vec![1u8]);
    // The limit a call needs sits above what it uses: refunds and the 63/64 rule.
    state.estimate.store(900_000, Ordering::SeqCst);
    state.gas_used.store(700_000, Ordering::SeqCst);
    // Two addresses with a key each, listed: four cold accesses at 100 gas less each.
    state.access_list_entries.store(2, Ordering::SeqCst);
    assert_eq!(
        rpc.simulate(&c, c.pool, &data, &head, 1).await.unwrap(),
        Simulation {
            estimate: 900_000,
            gas_used: 700_400
        }
    );
    // Never above the limit, and the limit alone on a node without access lists.
    state.gas_used.store(950_000, Ordering::SeqCst);
    assert_eq!(
        rpc.simulate(&c, c.pool, &data, &head, 1)
            .await
            .unwrap()
            .gas_used,
        900_000
    );
    state.gas_used.store(700_000, Ordering::SeqCst);
    state.no_access_lists.store(true, Ordering::SeqCst);
    assert_eq!(
        rpc.simulate(&c, c.pool, &data, &head, 1)
            .await
            .unwrap()
            .gas_used,
        900_000
    );
    assert_eq!(
        gas_used_without_list(&json!({"gasUsed": "0x64", "accessList": [
            {"address": "0x01", "storageKeys": ["0x1", "0x2"]}, {"address": "0x02", "storageKeys": []}
        ]})),
        Some(100 + 400)
    );
    assert_eq!(gas_used_without_list(&json!({"accessList": []})), None);
    server.abort();
}

/// What Anvil shows: an action quoted while recent blocks paid a tiny tip, then checked after the
/// median tip jumped, with an estimate well above the gas the call uses. It stays sponsorable:
/// the fee check prices the tip the quote charged (and the transaction is signed with) and the
/// gas the call uses. It still refuses a real overrun.
#[tokio::test]
async fn actions_sign_at_the_quoted_tip_and_the_gas_used() {
    let mut c = config();
    c.action_gas.insert("consolidate".into(), 3_000_000);
    c.max_fee_per_gas_wei = (100 * GWEI).to_string();
    c.max_transaction_wei = "1000000000000000000".into();
    c.minimum_profit_wei = "0".into();
    c.measured_gas = Some(
        MeasuredGas::parse(&bytes(&file_with(vec![
            row(
                "consolidate-relayed",
                Some("consolidate"),
                2,
                true,
                2_230_000,
            ),
            row("consolidate-8", None, 8, false, 1_053_741),
        ])))
        .unwrap(),
    );
    c.validate().unwrap();
    c.mode = "profitable".into();
    let (rpc, state, server) = mock_for(&c).await;
    // Anvil after empty blocks: a 7 wei base fee, and blocks that paid a 35 wei tip.
    state.base_fee.store(7, Ordering::SeqCst);
    state.next_base_fee.store(7, Ordering::SeqCst);
    state.priority_fee.store(GWEI, Ordering::SeqCst);
    *state.rewards.lock().unwrap() = Some(vec![35; 10]);
    let position = position();
    // The measured consolidation with its allowance.
    for (operation, quoted_gas) in [("consolidate", 2_564_500)] {
        *state.rewards.lock().unwrap() = Some(vec![35; 10]);
        let q = Quote::issue(&c, &rpc, &[7; 32], operation, position)
            .await
            .unwrap();
        assert_eq!(q.network_cost.gas, Some(quoted_gas), "{operation}");
        assert_eq!(q.network_cost.priority_fee_wei.as_deref(), Some("35"));
        // A fee note is worth, redeemed, what the quote charged.
        let charged =
            uint(&q.network_cost.total_wei).unwrap() + uint(&q.network_cost.service_wei).unwrap();
        state
            .redeem_assets
            .store(charged.try_into().unwrap(), Ordering::SeqCst);
        // Blocks now pay a 1 gwei tip, and the estimate is 27% above the 1% more gas used.
        *state.rewards.lock().unwrap() = Some(vec![GWEI; 10]);
        let head = rpc.head(&c).await.unwrap();
        assert_eq!(head.priority, U256::from(GWEI));
        let (estimate, used) = (quoted_gas * 127 / 100, quoted_gas * 101 / 100);
        let limit = estimate * 5 / 4;
        // Before: the current tip and the estimate deferred every one of them for good.
        assert!(
            worker::economics(&c, &rpc, &q, &head, estimate, limit)
                .await
                .is_err(),
            "{operation}"
        );
        let signing = quote::signing_head(&c, &q, &head).unwrap();
        assert_eq!(signing.priority, U256::from(35));
        assert_eq!(signing.max_fee, U256::from(2 * 7 + 35));
        assert!(
            worker::economics(&c, &rpc, &q, &signing, used, limit)
                .await
                .is_ok(),
            "{operation}"
        );
        // More gas used than the markup covers, or a base fee past it, still waits.
        assert!(
            worker::economics(&c, &rpc, &q, &signing, quoted_gas * 112 / 100, limit)
                .await
                .is_err(),
            "{operation}"
        );
        let mut dearer = signing.clone();
        dearer.next_base_fee = U256::from(7 + 35);
        assert!(
            worker::economics(&c, &rpc, &q, &dearer, used, limit)
                .await
                .is_err(),
            "{operation}"
        );
    }
    server.abort();
}

#[test]
fn ethereum_quote_usdc_requires_the_underlying_address_and_six_decimals() {
    let mut config = priced_config();
    config.chain_id = 1;
    let position = *config.assets.keys().next().unwrap();
    let asset = config.assets.get_mut(&position).unwrap();
    asset.symbol = Some("USDC".into());
    asset.decimals = 6;
    assert!(config.quote_usdc().is_none());
    let asset = config.assets.get_mut(&position).unwrap();
    asset.underlying = crate::domain::treasury::ETHEREUM_USDC;
    asset.symbol = None;
    assert!(config.quote_usdc().is_some());
    config.assets.get_mut(&position).unwrap().decimals = 18;
    assert!(config.quote_usdc().is_none());
}
