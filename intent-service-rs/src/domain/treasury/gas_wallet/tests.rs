use super::*;
use crate::{storage::journal::earnings::Credit, tests::support};

fn managed(chain_id: u64) -> (Config, Address, Policy) {
    let mut config = support::config();
    config.chain_id = chain_id;
    config.deployment_block = Some(1);
    let token = if chain_id == 1 {
        ETHEREUM_USDC
    } else {
        BASE_USDC
    };
    config.positions[0].token = token;
    let policy = Policy::gas_wallet(&config).unwrap();
    policy
        .validate(
            chain_id,
            config.executor,
            uint(&config.max_fee_per_gas_wei).unwrap(),
        )
        .unwrap();
    config.treasury = Some(policy.clone());
    (config, token, policy)
}

#[test]
fn managed_solver_funding_preserves_executor_gas_and_respects_the_combined_target() -> Result<()> {
    let price = dollars(2_000);
    let mut target = U256::ZERO;
    for chain in [1, 8453] {
        let (_, _, policy) = managed(chain);
        let wallet = policy.gas_wallet.unwrap();
        let (low, high) = policy.filler_band(price)?;
        assert!(low > U256::ZERO && low < high);
        target += wallet.wei(wallet.target_usd + wallet.reserve_usd, price)? + high;
        let mut s = Snapshot {
            executor: policy.floor(price)? + high,
            reserve: None,
            filler: Some(U256::ZERO),
            eth_usd: price,
            max_fee: U256::from(1),
            holdings: Vec::new(),
        };
        assert_eq!(plan(&s, &policy)?.steps, [Step::FundFiller]);
        s.executor -= U256::from(1);
        assert_eq!(
            plan(&s, &policy)?.steps,
            [Step::ClaimFeeNotes, Step::Convert]
        );
        s.filler = Some(U256::from(1));
        assert_eq!(plan(&s, &policy)?.steps, [Step::FundFiller]);
        s.executor += U256::from(1);
        s.filler = Some(low);
        assert!(plan(&s, &policy)?.steps.is_empty());
        s.filler = None;
        assert!(plan(&s, &policy)?.steps.is_empty());
    }
    assert_eq!(usd(target, 18, price)?, dollars(95));
    Ok(())
}

#[test]
fn production_uses_only_its_deployed_tokens_below_its_usd_floor() -> Result<()> {
    let eth = dollars(2_000);
    assert!(Policy::gas_wallet(&support::config()).is_err());
    for (chain, floor, target, minimum) in [(1, 30, 50, 3), (8453, 8, 15, 1)] {
        let (config, token, policy) = managed(chain);
        let wallet = policy.gas_wallet.unwrap();
        assert_eq!(policy.tokens.len(), 1);
        assert_eq!(policy.tokens[&token].path[0].token, policy.weth);
        assert_eq!(policy.tokens[&token].path[0].fee, 500);
        assert_eq!(policy.floor(eth)?, wallet.wei(floor, eth)?);
        let mut s = Snapshot {
            executor: policy.floor(eth)?,
            reserve: Some(U256::MAX),
            filler: Some(U256::ZERO),
            eth_usd: eth,
            max_fee: U256::from(1),
            holdings: vec![],
        };
        assert_eq!(
            plan(&s, &policy)?.steps,
            [Step::ClaimFeeNotes, Step::Convert]
        );
        s.filler = Some(policy.filler_band(eth)?.0);
        assert!(plan(&s, &policy)?.steps.is_empty());
        s.executor /= U256::from(2);
        assert_eq!(
            plan(&s, &policy)?.steps,
            [Step::ClaimFeeNotes, Step::Convert]
        );
        s.max_fee = U256::MAX;
        assert!(plan(&s, &policy)?.steps.is_empty());
        let room = wallet.wei(target, eth)? - s.executor;
        let cap = policy.swap_amount(U256::MAX, room, 6, dollars(1), eth)?;
        assert_eq!(cap, U256::from((target - floor / 2) * 1_000_000));
        let min = U256::from(minimum * 1_000_000);
        assert_eq!(policy.swap_amount(min, room, 6, dollars(1), eth)?, min);
        assert!(
            policy
                .swap_amount(min - U256::ONE, room, 6, dollars(1), eth)?
                .is_zero()
        );
        assert!(Credit::new(&config, token, min).is_some());
        assert!(Credit::new(&config, policy.weth, min).is_some());
        for unrelated in [
            Address::ZERO,
            policy.router,
            if chain == 1 { BASE_USDC } else { ETHEREUM_USDC },
        ] {
            assert!(Credit::new(&config, unrelated, min).is_none());
        }
        let oracle = oracle_wei(min, 6, dollars(1), eth)?;
        s.holdings.push(Holding {
            token,
            balance: min,
            price: Some(dollars(1)),
            allowance: U256::MAX,
            quotes: vec![oracle],
            ..Default::default()
        });
        let b = batch(&s, &policy)?;
        assert_eq!(b.approvals, [(token, U256::ZERO), (token, min)]);
        assert_eq!(b.amounts(policy.weth), BTreeMap::from([(token, min)]));
        assert!(b.min_total > U256::ZERO && b.min_total < oracle);
        s.holdings[0].quotes = vec![oracle / U256::from(2)];
        assert!(batch(&s, &policy)?.is_empty());
        s.holdings[0].quotes.clear();
        assert!(batch(&s, &policy)?.is_empty());
        s.holdings[0].price = None;
        assert!(batch(&s, &policy)?.is_empty());
        s.holdings = vec![Holding {
            token: policy.weth,
            balance: oracle,
            ..Default::default()
        }];
        let unwrap = batch(&s, &policy)?;
        assert_eq!(unwrap.pull, oracle);
        assert_eq!(
            unwrap.amounts(policy.weth),
            BTreeMap::from([(policy.weth, oracle)])
        );
    }
    Ok(())
}

/// A swap that failed after its approval is planned again from another quote.
#[test]
fn a_retried_swap_uses_the_allowance_it_already_paid_for() -> Result<()> {
    let eth = dollars(2_000);
    let units = |usdc: u64| U256::from(usdc * 1_000_000);
    for (chain, minimum) in [(1, 3), (8453, 1)] {
        let (_, token, policy) = managed(chain);
        let within = |amount, allowance| policy.within_allowance(amount, allowance, 6, dollars(1));
        // Less than planned but worth a swap: sell only what is approved.
        assert_eq!(within(units(20), units(minimum))?, units(minimum));
        assert_eq!(
            within(units(20), units(minimum) - U256::ONE)?,
            units(20),
            "too little approved to swap"
        );
        assert_eq!(within(units(20), U256::ZERO)?, units(20));
        assert_eq!(within(units(20), units(30))?, units(20));
        let approvals = |amount: U256, earned: U256, allowance: U256| -> Result<_> {
            let s = Snapshot {
                executor: U256::ZERO,
                reserve: None,
                filler: None,
                eth_usd: eth,
                max_fee: U256::from(1),
                holdings: vec![Holding {
                    token,
                    balance: amount,
                    earned,
                    price: Some(dollars(1)),
                    allowance,
                    quotes: vec![oracle_wei(amount, 6, dollars(1), eth)?],
                    ..Default::default()
                }],
            };
            let batch = batch(&s, &policy)?;
            assert!(!batch.is_empty());
            Ok(batch.approvals)
        };
        assert!(approvals(units(10), units(40), units(10))?.is_empty());
        assert!(approvals(units(10), units(40), units(40))?.is_empty());
        // Never more than the earned fees, and never too little.
        assert_eq!(
            approvals(units(10), units(40), units(41))?,
            [(token, U256::ZERO), (token, units(10))]
        );
        assert_eq!(
            approvals(units(10), units(40), units(9))?,
            [(token, U256::ZERO), (token, units(10))]
        );
    }
    // An operator's own inventory policy keeps its unlimited allowance.
    let own = Policy::default();
    assert_eq!(
        own.within_allowance(units(20), units(5), 6, dollars(1))?,
        units(20)
    );
    Ok(())
}

#[tokio::test]
async fn quote_credits_require_the_local_executor_and_a_public_fee() {
    let c = support::config();
    let (rpc, _, server) = support::mock_for(&c).await;
    let mut q = support::quote(&c, &rpc, "withdraw").await;
    server.abort();
    let (config, usdc, _) = managed(1);
    q.chain_id = config.chain_id.to_string();
    let fee = Credit {
        token: usdc,
        amount: U256::from(10),
    };
    for operation in ["withdraw", "convert"] {
        q.operation = operation.into();
        assert_eq!(Credit::from_quote(&config, &q), Some(fee));
    }
    q.operation = "transfer".into();
    assert_eq!(Credit::from_quote(&config, &q), None);
    q.operation = "withdraw".into();
    q.chain_id = "8453".into();
    assert_eq!(Credit::from_quote(&config, &q), None);
    q.chain_id = "1".into();
    q.relayer = Address::ZERO;
    assert_eq!(Credit::from_quote(&config, &q), None);
    q.relayer = config.executor;
    q.pool = Address::ZERO;
    assert_eq!(Credit::from_quote(&config, &q), None);
    q.pool = config.pool;
    q.fee = "0".into();
    assert_eq!(Credit::from_quote(&config, &q), None);
}

mod fork;
