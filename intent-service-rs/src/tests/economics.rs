use super::super::{
    config::{Config, Feed},
    domain::{market::Conversion, quote::Quote},
    runtime::worker::{self, Worker},
    transport::rpc,
};
use super::support::*;
use alloy::primitives::{Address, U256};
use deadpool_postgres::{Manager, Pool};
use std::sync::atomic::Ordering;

#[tokio::test]
async fn signed_mainnet_quotes_disclose_the_oldest_round_across_all_valuation_feeds() {
    let current = Feed {
        address: Address::from_word(U256::from(0x700).into()),
        decimals: 8,
        max_age_seconds: 300,
    };
    let older = Feed {
        address: Address::from_word(U256::from(0x701).into()),
        ..current.clone()
    };
    // Each leg in turn has a composite price whose first round predates the second one.
    for oldest_leg in 0..3 {
        let feeds = |leg| {
            if leg == oldest_leg {
                vec![older.clone(), current.clone()]
            } else {
                vec![current.clone()]
            }
        };
        let mut c = config();
        c.chain_id = 1;
        c.mode = "profitable".into();
        c.native_usd = feeds(0);
        let token = c.assets.values_mut().next().unwrap();
        token.native_wrapped = false;
        token.usd = feeds(1);
        let mut usdc = token.clone();
        usdc.underlying = crate::domain::treasury::ETHEREUM_USDC;
        usdc.decimals = 6;
        usdc.usd = feeds(2);
        c.assets.insert(usdc.underlying, usdc);
        let (rpc, _, server) = mock_for(&c).await;
        let head = rpc.head(&c).await.unwrap();
        let signed = crate::domain::fee_grid::FeeGrid::default()
            .direct(
                &c,
                &rpc,
                &QUOTE_KEY,
                &fee_key(),
                "withdraw",
                position(),
                false,
                60,
            )
            .await
            .unwrap();
        assert_eq!(
            signed.network_cost.price_source.as_deref(),
            Some("onchain-feeds")
        );
        assert_eq!(
            signed.network_cost.price_updated_at,
            Some(head.timestamp - 120)
        );
        server.abort();
    }
}

#[tokio::test]
async fn profitability_includes_current_gas_floor_and_rejects_stale_composite_prices() {
    let c = config();
    let (rpc, state, server) = mock().await;
    let mut quote = Quote::issue(&c, &rpc, &[7; 32], "withdraw", position())
        .await
        .unwrap();
    let head = rpc.head(&c).await.unwrap();
    let manager = Manager::new(
        "host=127.0.0.1 user=unused".parse().unwrap(),
        tokio_postgres::NoTls,
    );
    let mut worker = Worker {
        config: c,
        rpc,
        db: Pool::builder(manager).build().unwrap(),
        quote_key: [7; 32],
        submission_key: crate::tests::support::submission_keys(),
        fee_key: crate::tests::support::fee_key(),
        signer: None,
    };
    worker.config.mode = "profitable".into();
    // The simulated 120,000 gas at the current price (2) plus the one-wei floor; the signing
    // cap's 360,000 is what the budgets reserve.
    quote.fee = "240000".into();
    assert!(
        worker::economics(&worker.config, &worker.rpc, &quote, &head, 120000, 120000)
            .await
            .is_err()
    );
    quote.fee = "240001".into();
    assert_eq!(
        worker::economics(&worker.config, &worker.rpc, &quote, &head, 120000, 120000)
            .await
            .unwrap(),
        U256::from(360000)
    );
    let feeds = vec![
        Feed {
            address: "0x0000000000000000000000000000000000000700"
                .parse()
                .unwrap(),
            decimals: 8,
            max_age_seconds: 300,
        },
        Feed {
            address: "0x0000000000000000000000000000000000000701"
                .parse()
                .unwrap(),
            decimals: 8,
            max_age_seconds: 300,
        },
    ];
    assert_eq!(
        worker.rpc.price(&feeds, &head).await.unwrap(),
        U256::from(1500) * U256::from(10).pow(U256::from(18))
    );
    let reads = state.oracle_reads.load(Ordering::SeqCst);
    let mut different_decimals = feeds.clone();
    different_decimals[0].decimals = 6;
    assert!(worker.rpc.price(&different_decimals, &head).await.is_err());
    assert!(worker.rpc.price(&feeds, &head).await.is_ok());
    assert_eq!(state.oracle_reads.load(Ordering::SeqCst), reads);

    state.stale.store(true, Ordering::SeqCst);
    let replaced = worker.rpc.head(&worker.config).await.unwrap();
    assert_eq!(replaced.number, head.number);
    assert_ne!(replaced.hash, head.hash);
    let stale = worker.rpc.price(&feeds, &replaced).await.unwrap_err();
    assert_eq!(
        crate::transport::api::quote_failure(&stale).0,
        "reference_prices_unavailable"
    );
    assert_eq!(state.oracle_reads.load(Ordering::SeqCst), reads + 2);
    let mut longer_lived = feeds.clone();
    longer_lived[0].max_age_seconds = 2000;
    assert!(
        worker
            .rpc
            .price(&longer_lived[..1], &replaced)
            .await
            .is_ok()
    );
    assert_eq!(state.oracle_reads.load(Ordering::SeqCst), reads + 2);
    worker.config.chain_id = 8453;
    worker.config.gas_price_oracle = Some(
        "0x0000000000000000000000000000000000000702"
            .parse()
            .unwrap(),
    );
    let costs = worker
        .rpc
        .costs(&worker.config, &head, 120000, 8192)
        .await
        .unwrap();
    assert_eq!(costs, (U256::from(360000), U256::from(9), U256::from(9)));
    server.abort();
}

#[tokio::test]
async fn default_signing_policies_require_break_even_for_withdrawal() {
    // A Sepolia test subsidy is valued at live reference prices: there the feeds gate
    // `profitable` mode only.
    for (mut c, mode, operations) in [
        (config(), "profitable", &["withdraw"][..]),
        (config(), "test-subsidy", &["withdraw"][..]),
        (sepolia_config(), "profitable", &["withdraw"][..]),
    ] {
        let (rpc, _, server) = mock_for(&c).await;
        c.minimum_profit_wei = "0".into();
        let head = rpc.head(&c).await.unwrap();
        c.mode = mode.into();
        c.validate().unwrap();
        for &operation in operations {
            let mut q = Quote::issue(&c, &rpc, &[7; 32], operation, position())
                .await
                .unwrap();
            // Break-even is the simulated gas at the current price, 120,000 × 2.
            q.fee = "239999".into();
            assert!(
                worker::economics(&c, &rpc, &q, &head, 120000, 120000)
                    .await
                    .is_err(),
                "{mode} {operation} accepted a loss"
            );
            q.fee = "240000".into();
            assert_eq!(
                worker::economics(&c, &rpc, &q, &head, 120000, 120000)
                    .await
                    .unwrap(),
                U256::from(360000)
            );
            c.minimum_profit_wei = "1".into();
            assert!(
                worker::economics(&c, &rpc, &q, &head, 120000, 120000)
                    .await
                    .is_err()
            );
            q.fee = "240001".into();
            assert!(
                worker::economics(&c, &rpc, &q, &head, 120000, 120000)
                    .await
                    .is_ok()
            );
            c.minimum_profit_wei = "0".into();
        }
        server.abort();
    }
}

#[tokio::test]
async fn explicit_sepolia_sponsorship_covers_losses_without_price_feeds_but_preserves_cost_cap() {
    let mut c = sepolia_config();
    let (rpc, chain, server) = mock_for(&c).await;
    let head = rpc.head(&c).await.unwrap();
    for operation in ["transfer", "withdraw", "consolidate"] {
        let mut q = Quote::issue(&c, &rpc, &[7; 32], operation, position())
            .await
            .unwrap();
        q.fee = "1".into();
        c.mode = "profitable".into();
        assert!(
            worker::economics(&c, &rpc, &q, &head, 120000, 120000)
                .await
                .is_err()
        );
        c.chain_id = 11155111;
        c.mode = "test-subsidy".into();
        c.subsidize_testnet_gas = true;
        // No reference symbol and stale feeds: execution must not need pricing.
        chain.stale.store(true, Ordering::SeqCst);
        assert_eq!(
            worker::economics(&c, &rpc, &q, &head, 120000, 120000)
                .await
                .unwrap(),
            U256::from(360000)
        );
        let cap = c.max_transaction_wei.clone();
        c.max_transaction_wei = "359999".into();
        assert!(
            worker::economics(&c, &rpc, &q, &head, 120000, 120000)
                .await
                .is_err()
        );
        c.max_transaction_wei = cap;
        for (chain_id, mode) in [
            (1, "profitable"),
            (31337, "test-subsidy"),
            (11155111, "simulate"),
        ] {
            c.chain_id = chain_id;
            c.mode = mode.into();
            assert!(
                worker::economics(&c, &rpc, &q, &head, 120000, 120000)
                    .await
                    .is_err()
            );
        }
        c = sepolia_config();
    }
    server.abort();
}
fn sepolia_config() -> Config {
    let mut c = config();
    c.chain_id = 11155111;
    c.validate().unwrap();
    c
}
#[tokio::test]
async fn quotes_sign_usdc_conversion_and_the_configured_markup() {
    let (rpc, _, server) = mock().await;
    let c = config();
    let unit = U256::from(10).pow(U256::from(18));
    for (decimals, price) in [(6, 1u64), (8, 65000), (18, 2500)] {
        let mut c = c.clone();
        let asset = position();
        c.assets
            .get_mut(&Address::from_word(U256::from(POSITION_TOKEN).into()))
            .unwrap()
            .decimals = decimals;
        let q = Quote::issue_priced(
            &c,
            &rpc,
            &[7; 32],
            &fee_key(),
            "withdraw",
            asset,
            Some(Conversion {
                native_usd: unit * U256::from(2500),
                token_usd: unit * U256::from(price),
                usdc_usd: unit,
                updated: rpc::now(),
                source: "coingecko-test-reference".into(),
            }),
            false,
            crate::domain::relay::Route::Direct,
            crate::domain::relay::DEFAULT_BATCH_TIER,
        )
        .await
        .unwrap();
        q.authenticate(&c, &[7; 32]).unwrap();
        // The relayer's own 10%, not a fixed markup for converted quotes.
        assert_eq!(q.network_cost.service_markup_bps, 1000);
        assert_eq!(q.network_cost.minimum_profit_wei, "1");
        // The signing cap, 3, over the current price, 2.
        assert_eq!(q.network_cost.price_headroom_bps, 15000);
        // 1,000,000 gas at the next base fee plus the tip, not at the cap.
        assert_eq!(q.network_cost.gas, Some(1_000_000));
        assert_eq!(q.network_cost.gas_price_wei.as_deref(), Some("2"));
        assert_eq!(q.network_cost.total_wei, "2000000");
        assert_eq!(q.network_cost.service_wei, "200001");
        assert!(q.network_cost.usdc_amount.is_some());
        assert_eq!(q.fee, q.network_cost.fee_token_amount.clone().unwrap());
        let mut tampered = q.clone();
        tampered.network_cost.usdc_amount = Some("2".into());
        assert!(tampered.authenticate(&c, &[7; 32]).is_err());
    }
    server.abort();
}
