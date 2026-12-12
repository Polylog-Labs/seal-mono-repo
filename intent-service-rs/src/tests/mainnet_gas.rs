//! Sepolia's fees at Ethereum mainnet's gas price (`transport::reference_gas`): a Sepolia
//! relayer in test-subsidy mode quotes and charges what each action would cost on mainnet, the
//! next mainnet block's base fee plus the median tip on mainnet's gas, and still signs at
//! Sepolia's own head. Every other relayer prices its own chain, as before.
use super::super::{
    config::{Config, GasSource},
    domain::{
        deposit,
        market::Conversion,
        quote::{self, GasPrice, GasPriceSource, Quote},
    },
    runtime::sponsored_deposits,
    transport::rpc::{self, Rpc},
};
use super::support::*;
use alloy::primitives::U256;
use std::sync::{Arc, atomic::Ordering};

const GWEI: u64 = 1_000_000_000;

/// A chain answering as `chain_id`, its next block at `next` wei with every recent block's median
/// tip `tip` wei.
async fn chain(
    chain_id: u64,
    next: u64,
    tip: u64,
) -> (String, Arc<MockChain>, tokio::task::JoinHandle<()>) {
    let (rpc, state, server) = mock().await;
    state.chain_id.store(chain_id, Ordering::SeqCst);
    state.base_fee.store(next, Ordering::SeqCst);
    state.next_base_fee.store(next, Ordering::SeqCst);
    state.priority_fee.store(tip, Ordering::SeqCst);
    (rpc.url().to_owned(), state, server)
}

/// The fixture relayer on Sepolia in test-subsidy mode, with gwei-sized budgets.
fn sepolia() -> Config {
    let mut c = config();
    c.chain_id = 11155111;
    c.mode = "test-subsidy".into();
    c.max_fee_per_gas_wei = (100 * GWEI).to_string();
    c.max_transaction_wei = "1000000000000000000".into();
    c.minimum_profit_wei = "0".into();
    for operation in ["transfer", "withdraw", "consolidate"] {
        c.action_gas.insert(operation.into(), 9_000_000);
    }
    c.fee_claim_gas = 9_500_000;
    c
}

fn conversion() -> Conversion {
    let unit = U256::from(10).pow(U256::from(18));
    Conversion {
        native_usd: unit * U256::from(3000),
        token_usd: unit,
        usdc_usd: unit,
        updated: rpc::now(),
        source: "coingecko-test-reference".into(),
    }
}

#[tokio::test]
async fn mainnet_gas_is_read_from_the_first_mainnet_endpoint_and_kept_a_block() {
    // A Sepolia endpoint listed by mistake, then mainnet: next base fee 2 gwei, median tip 0.1.
    let (wrong, _, wrong_server) = chain(11155111, 5 * GWEI, GWEI).await;
    let (mainnet, state, server) = chain(1, 2 * GWEI, GWEI / 10).await;
    let (sepolia_url, _, sepolia_server) = chain(11155111, 3, 1).await;
    let rpc = Rpc::with_mainnet(sepolia_url, vec![wrong, mainnet]).unwrap();
    let reading = rpc.mainnet_gas().await.unwrap();
    assert_eq!(
        reading.price,
        GasPrice {
            base_fee: U256::from(2 * GWEI),
            next_base_fee: U256::from(2 * GWEI),
            priority: U256::from(GWEI / 10),
        }
    );
    assert_eq!(reading.max_fee, U256::from(4 * GWEI + GWEI / 10));
    assert_eq!(reading.block, 100);
    // Kept for a block: a price change shows only in the next reading.
    state.next_base_fee.store(7 * GWEI, Ordering::SeqCst);
    assert_eq!(rpc.mainnet_gas().await, Some(reading));
    for server in [wrong_server, server, sepolia_server] {
        server.abort();
    }
}

#[tokio::test]
async fn an_endpoint_without_rewards_or_with_an_implausible_base_fee_prices_nothing() {
    let (sepolia_url, _, sepolia_server) = chain(11155111, 3, 1).await;
    // Every block empty: no tip to quote.
    let (empty, state, server) = chain(1, 2 * GWEI, GWEI).await;
    *state.rewards.lock().unwrap() = Some(Vec::new());
    let rpc = Rpc::with_mainnet(sepolia_url.clone(), vec![empty]).unwrap();
    assert_eq!(rpc.mainnet_gas().await, None);
    // A next base fee more than an eighth above the head's is refused, as on Ethereum itself.
    let (jump, state, jump_server) = chain(1, 2 * GWEI, GWEI).await;
    state.next_base_fee.store(3 * GWEI, Ordering::SeqCst);
    let rpc = Rpc::with_mainnet(sepolia_url, vec![jump]).unwrap();
    assert_eq!(rpc.mainnet_gas().await, None);
    for server in [server, jump_server, sepolia_server] {
        server.abort();
    }
}

#[tokio::test]
async fn sepolia_quotes_mainnet_gas_at_mainnet_prices_and_signs_at_its_own() {
    let mut c = sepolia();
    c.measured_gas = None;
    // Mainnet's next block at 2 gwei with a 0.1 gwei tip; Sepolia's at 3 wei with a 1 wei tip.
    let (mainnet, _, mainnet_server) = chain(1, 2 * GWEI, GWEI / 10).await;
    let (sepolia_url, sepolia_state, sepolia_server) = chain(11155111, 3, 1).await;
    *sepolia_state.position_tokens.lock().unwrap() = c
        .assets
        .iter()
        .map(|(position, asset)| (*position, asset.underlying))
        .collect();
    let rpc = Rpc::with_mainnet(sepolia_url, vec![mainnet]).unwrap();
    let q = Quote::issue_priced(
        &c,
        &rpc,
        &[7; 32],
        &fee_key(),
        "withdraw",
        position(),
        Some(conversion()),
        false,
        crate::domain::relay::Route::Direct,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    q.authenticate(&c, &[7; 32]).unwrap();
    let cost = &q.network_cost;
    // Unmeasured, a withdrawal is quoted at Ethereum's 6M budget, not Sepolia's 9M.
    assert_eq!(cost.gas, Some(6_000_000));
    assert_eq!(cost.gas_source.as_deref(), Some("config"));
    assert_eq!(cost.gas_price_source.as_deref(), Some("ethereum-mainnet"));
    let price = 2 * GWEI + GWEI / 10;
    assert_eq!(cost.gas_price_wei, Some(price.to_string()));
    assert_eq!(cost.next_base_fee_wei, Some((2 * GWEI).to_string()));
    assert_eq!(cost.priority_fee_wei, Some((GWEI / 10).to_string()));
    assert_eq!(
        cost.execution_wei,
        (U256::from(6_000_000u64) * U256::from(price)).to_string()
    );
    // Mainnet's signing cap over mainnet's price: (4 + 0.1) / 2.1.
    assert_eq!(cost.price_headroom_bps, 19524);
    // The fee a mainnet relayer would charge: 12.6M gwei of ETH, 10% on top, at 3000 USD in a
    // one-dollar token of 18 decimals.
    let wei = U256::from(6_000_000u64) * U256::from(price) * U256::from(11) / U256::from(10);
    assert_eq!(q.fee, (wei * U256::from(3000)).to_string());
    // Signed at Sepolia's head, its own tip: never mainnet's.
    let head = rpc.head(&c).await.unwrap();
    let signing = quote::signing_head(&c, &q, &head).unwrap();
    assert_eq!(signing.priority, U256::from(1));
    assert_eq!(signing.max_fee, U256::from(2 * 3 + 1));
    // A quote naming another network is not this relayer's.
    let mut forged = q.clone();
    forged.network_cost.gas_price_source = Some("base".into());
    authenticate(&mut forged);
    assert!(forged.authenticate(&c, &[7; 32]).is_err());
    mainnet_server.abort();
    sepolia_server.abort();
}

#[tokio::test]
async fn without_a_mainnet_endpoint_sepolia_quotes_its_own_price_and_says_so() {
    let c = sepolia();
    let (sepolia_url, sepolia_state, sepolia_server) = chain(11155111, 3, 1).await;
    *sepolia_state.position_tokens.lock().unwrap() = c
        .assets
        .iter()
        .map(|(position, asset)| (*position, asset.underlying))
        .collect();
    // Nothing listens on port 9.
    let rpc = Rpc::with_mainnet(sepolia_url, vec!["http://127.0.0.1:9".into()]).unwrap();
    let q = Quote::issue_priced(
        &c,
        &rpc,
        &[7; 32],
        &fee_key(),
        "withdraw",
        position(),
        Some(conversion()),
        false,
        crate::domain::relay::Route::Direct,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    q.authenticate(&c, &[7; 32]).unwrap();
    assert_eq!(q.network_cost.gas_price_source.as_deref(), Some("sepolia"));
    assert_eq!(q.network_cost.gas_price_wei, Some("4".into()));
    // Its tip is Sepolia's, and signing keeps it.
    let head = rpc.head(&c).await.unwrap();
    assert_eq!(
        quote::signing_head(&c, &q, &head).unwrap().priority,
        U256::from(1)
    );
    sepolia_server.abort();
}

#[tokio::test]
async fn other_relayers_price_their_own_chain_and_never_read_mainnet() {
    // A mainnet endpoint at a price no other chain's quote may show.
    let (mainnet, _, mainnet_server) = chain(1, 50 * GWEI, 5 * GWEI).await;
    for (chain_id, mode, source) in [
        (31337, "test-subsidy", "local"),
        (31337, "simulate", "local"),
        (11155111, "simulate", "sepolia"),
    ] {
        let mut c = sepolia();
        c.chain_id = chain_id;
        c.mode = mode.into();
        assert_eq!(GasPriceSource::quoted(&c).name(), source);
        let (url, state, server) = chain(chain_id, 3 * GWEI, GWEI).await;
        *state.position_tokens.lock().unwrap() = c
            .assets
            .iter()
            .map(|(position, asset)| (*position, asset.underlying))
            .collect();
        let rpc = Rpc::with_mainnet(url, vec![mainnet.clone()]).unwrap();
        let head = rpc.head(&c).await.unwrap();
        let price = quote::fee_price(&c, &rpc, &head).await;
        assert_eq!(price.gas, quote::gas_price(&head), "{chain_id} {mode}");
        assert_eq!(price.max_fee, head.max_fee);
        assert_eq!(price.source.name(), source);
        // Unchanged gas: the chain's own budgets.
        assert_eq!(
            c.quoted_gas("withdraw"),
            Some((9_000_000, GasSource::Config))
        );
        server.abort();
    }
    let mut c = sepolia();
    c.chain_id = 1;
    c.mode = "profitable".into();
    assert_eq!(GasPriceSource::quoted(&c).name(), "ethereum-mainnet");
    mainnet_server.abort();
}

#[tokio::test]
async fn a_sepolia_deposit_is_quoted_capped_and_charged_at_mainnet_gas() {
    let mut c = sepolia();
    let (mainnet, _, mainnet_server) = chain(1, 2 * GWEI, GWEI / 10).await;
    let (sepolia_url, _, sepolia_server) = chain(11155111, 3, 1).await;
    let rpc = Rpc::with_mainnet(sepolia_url, vec![mainnet]).unwrap();
    let head = rpc.head(&c).await.unwrap();
    let asset = c.assets.values().next().unwrap().clone();
    let quoted = deposit::price(&c, &rpc, &head, &asset, c.deposit_gas, "config")
        .await
        .unwrap();
    let cost = &quoted.network_cost;
    assert_eq!(cost.gas_price_source.as_deref(), Some("ethereum-mainnet"));
    let price = 2 * GWEI + GWEI / 10;
    assert_eq!(cost.gas_price_wei, Some(price.to_string()));
    assert_eq!(
        cost.execution_wei,
        (U256::from(deposit::DEPOSIT_GAS) * U256::from(price)).to_string()
    );
    assert_eq!(cost.price_headroom_bps, 19524);
    // Submission charges the quoted budget, not Sepolia's dearer estimate.
    assert_eq!(
        sponsored_deposits::charged_gas(&c, 2_000_000),
        (deposit::DEPOSIT_GAS, "config")
    );
    // A relayer that does not quote mainnet gas charges its estimate.
    c.mode = "simulate".into();
    assert_eq!(
        sponsored_deposits::charged_gas(&c, 2_000_000),
        (2_000_000, "estimate")
    );
    mainnet_server.abort();
    sepolia_server.abort();
}

#[test]
fn sepolia_quotes_ethereum_budgets_and_measurements_but_signs_within_its_own() {
    let mut c = sepolia();
    c.measured_gas = None;
    // Ethereum's budgets: 6M for a withdrawal or transfer, 12M a consolidation, 6M the claim.
    assert_eq!(
        c.quoted_gas("withdraw"),
        Some((6_000_000, GasSource::Config))
    );
    assert_eq!(
        c.quoted_gas("transfer"),
        Some((6_000_000, GasSource::Config))
    );
    c.action_gas.insert("consolidate".into(), 18_500_000);
    assert_eq!(
        c.quoted_gas("consolidate"),
        Some((12_000_000, GasSource::Config))
    );
    assert_eq!(c.claim_gas(), (6_000_000, GasSource::Config));
    c.action_gas.insert("convert".into(), 10_000_000);
    assert_eq!(
        c.quoted_gas("convert"),
        Some((6_250_000, GasSource::Config))
    );
    assert_eq!(c.action_gas["convert"], 10_000_000);
    // The signing budget stays Sepolia's.
    assert_eq!(c.action_gas["consolidate"], 18_500_000);
    // A budget below Ethereum's is never exceeded.
    c.action_gas.insert("withdraw".into(), 1_000_000);
    assert_eq!(
        c.quoted_gas("withdraw"),
        Some((1_000_000, GasSource::Config))
    );
    // A profitable Sepolia relayer is paid for the gas it spends: its own budgets.
    c.mode = "profitable".into();
    assert_eq!(
        c.quoted_gas("transfer"),
        Some((9_000_000, GasSource::Config))
    );
    assert_eq!(c.claim_gas(), (9_500_000, GasSource::Config));
}

/// The checkout's measurements load on a Sepolia test-subsidy relayer, which then quotes mainnet's
/// measured gas.
#[test]
fn a_sepolia_test_subsidy_relayer_quotes_the_checkouts_measured_gas() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let path = root.join("config/measured-gas.json");
    if !path.is_file() {
        return;
    }
    let mut c = sepolia();
    // Sepolia's consolidation floor (`SEPOLIA_ACTION_GAS`).
    c.action_gas.insert("consolidate".into(), 18_500_000);
    c.load_measured_gas_at(&path, true).unwrap();
    let measured = c.measured_gas.clone().unwrap();
    // A quote names the operation before the transaction exists. It must
    // cover both measured directions without paying the fallback budget.
    c.action_gas.insert("convert".into(), 10_000_000);
    let report: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let measurements = report["measurements"].as_array().unwrap();
    let gas = |id: &str| {
        measurements.iter().find(|row| row["id"] == id).unwrap()["gas"]
            .as_u64()
            .unwrap()
    };
    let worst = gas("convert-idle-aave-2-relayed").max(gas("convert-aave-idle-2-relayed"));
    let quoted = crate::config::with_allowance(worst);
    assert_eq!(measured.actions["convert"], worst);
    assert_eq!(c.quoted_gas("convert"), Some((quoted, GasSource::Measured)));
    assert!(quoted < 6_250_000);
    let transfer = measured.actions["transfer"];
    assert_eq!(
        c.quoted_gas("transfer"),
        Some((
            crate::config::with_allowance(transfer).min(9_000_000),
            GasSource::Measured
        ))
    );
}

/// `/relay/info` says which network's gas price quotes charge, and the gas they charge for it.
#[test]
fn relay_info_names_the_gas_price_source() {
    let mut c = sepolia();
    c.measured_gas = None;
    let info = quote::pricing_info(&c);
    assert_eq!(info["gasPriceSource"], "ethereum-mainnet");
    assert_eq!(info["operations"]["withdraw"]["gas"], 6_000_000);
    assert_eq!(info["claimGas"], 6_000_000);
    c.mode = "profitable".into();
    assert_eq!(quote::pricing_info(&c)["gasPriceSource"], "sepolia");
    c.chain_id = 8453;
    assert_eq!(quote::pricing_info(&c)["gasPriceSource"], "base");
}
