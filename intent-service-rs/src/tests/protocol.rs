use super::support::*;
use alloy::primitives::Address;

#[test]
fn mainnet_signing_and_base_oracles_require_explicit_configuration() {
    let mut c = config();
    c.validate().unwrap();
    c.chain_id = 1;
    c.deployment_block = Some(1);
    c.mode = "test-subsidy".into();
    assert!(c.validate().is_err());
    c.mode = "profitable".into();
    assert!(c.validate().is_err());
    c.assets.values_mut().next().unwrap().underlying = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
        .parse()
        .unwrap();
    assert!(c.validate().is_err());
    let usdc = crate::domain::treasury::ETHEREUM_USDC;
    let feed = crate::config::Feed {
        address: usdc,
        decimals: 8,
        max_age_seconds: 3600,
    };
    c.native_usd.push(feed.clone());
    c.assets.insert(
        usdc,
        crate::config::Asset {
            underlying: usdc,
            symbol: None,
            decimals: 6,
            native_wrapped: false,
            usd: vec![feed],
            test_fee: None,
        },
    );
    c.validate().unwrap();
    c.chain_id = 8453;
    assert!(c.validate().is_err());
    c.minimum_profit_wei = "0".into();
    assert!(c.validate().is_err());
}

#[test]
fn ethereum_and_base_refuse_to_run_without_the_pools_first_block() {
    let mut c = config();
    assert_eq!(c.deployment_block, None);
    c.validate().unwrap();
    c.gas_price_oracle = Some(Address::with_last_byte(0x51));
    c.sequencer_uptime_feed = Some(Address::with_last_byte(0x52));
    for (chain, weth) in [
        (1, "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"),
        (8453, "0x4200000000000000000000000000000000000006"),
    ] {
        c.chain_id = chain;
        c.assets.values_mut().next().unwrap().underlying = weth.parse().unwrap();
        for block in [None, Some(0)] {
            c.deployment_block = block;
            let refusal = c.validate().unwrap_err().to_string();
            assert!(
                refusal.contains("deploymentBlock"),
                "{chain} {block:?}: {refusal}"
            );
        }
        c.deployment_block = Some(17);
        c.validate().unwrap();
    }
    c.chain_id = 11155111;
    c.deployment_block = None;
    c.validate().unwrap();
}

#[test]
fn gas_sponsorship_defaults_off_and_requires_explicit_sepolia_test_subsidy_policy() {
    let mut c = config();
    assert!(!c.subsidize_testnet_gas);
    for asset in c.assets.values_mut() {
        asset.symbol = Some("WETH".into());
    }
    c.subsidize_testnet_gas = true;
    for chain in [1, 8453, 31337, 31338, 11155111] {
        c.chain_id = chain;
        for mode in ["simulate", "profitable", "test-subsidy"] {
            c.mode = mode.into();
            assert_eq!(
                c.validate().is_ok(),
                chain == 11155111 && mode == "test-subsidy",
                "{chain} {mode}"
            );
        }
    }
}

/// A submission spends each note once: a proof naming one note twice, or a consolidation
/// spending the payment's note, is refused before anything is simulated.
#[tokio::test]
async fn each_nullifier_is_spent_once_and_a_repeated_one_is_refused() {
    use crate::domain::relay::{self, Action, Deployment};
    let c = config();
    let (rpc, _, server) = mock_for(&c).await;
    let q =
        super::super::domain::quote::Quote::issue(&c, &rpc, &[7; 32], "consolidate", position())
            .await
            .unwrap();
    let deployment = Deployment {
        chain_id: c.chain_id,
        pool: c.pool,
        relayer: c.executor,
        convert_adapter: None,
    };
    let checked = |change: &dyn Fn(&mut Vec<Action>)| {
        let mut plain =
            super::relay_wire::submission(&q.id, &q, c.executor, alloy::primitives::Address::ZERO);
        change(&mut plain.submission.request.actions);
        let frame = plain.frame();
        let unframed = relay::unframe(&frame).unwrap();
        relay::check(&unframed, &deployment, false)
            .map(|checked| checked.iter().flat_map(|c| c.nullifiers()).count())
            .map_err(|error| error.to_string())
    };
    // Two of the payment's and eight of the consolidation's, all distinct.
    assert_eq!(checked(&|_| {}), Ok(10));
    let payment_nf = |actions: &Vec<Action>| match &actions[0] {
        Action::Transact(action) => action.pv[8..16].to_vec(),
        _ => unreachable!(),
    };
    assert_eq!(
        checked(&|actions| {
            let nf = payment_nf(actions);
            if let Action::Transact(action) = &mut actions[0] {
                action.pv[16..24].copy_from_slice(&nf);
            }
        }),
        Err("Duplicate nullifier".into())
    );
    assert_eq!(
        checked(&|actions| {
            let nf = payment_nf(actions);
            if let Action::Consolidate(action) = &mut actions[1] {
                action.pv[8..16].copy_from_slice(&nf);
            }
        }),
        Err("Duplicate nullifier".into())
    );
    server.abort();
}
