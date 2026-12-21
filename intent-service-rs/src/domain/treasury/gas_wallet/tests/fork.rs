//! Optional end-to-end check against a disposable, automining Anvil fork.
//! Uses only unlocked local test accounts. No operator environment or signer.
use super::*;
use crate::transport::rpc::{Head, Rpc, number, quantity};
use serde_json::{Value, json};

async fn head(rpc: &Rpc) -> Result<Head> {
    let block = rpc
        .request("eth_getBlockByNumber", json!(["latest", false]))
        .await?;
    Ok(Head {
        number: number(&block["number"])?,
        timestamp: number(&block["timestamp"])?,
        hash: serde_json::from_value(block["hash"].clone())?,
        base_fee: quantity(&block["baseFeePerGas"])?,
        next_base_fee: U256::ZERO,
        max_fee: U256::ZERO,
        priority: U256::ZERO,
    })
}

async fn send(rpc: &Rpc, owner: Address, to: Address, data: Bytes, value: U256) -> Result<Value> {
    let now = head(rpc).await?.timestamp;
    rpc.request("evm_setNextBlockTimestamp", json!([now + 1]))
        .await?;
    let hash = rpc
        .request(
            "eth_sendTransaction",
            json!([{"from":owner, "to":to, "data":data, "value":value, "gas":"0x1e8480"}]),
        )
        .await?;
    use crate::transport::rpc::Mined;
    match rpc.mined(serde_json::from_value(hash)?, 15).await {
        Mined::Succeeded(receipt) => Ok(receipt),
        Mined::Reverted(_) => anyhow::bail!("Anvil transaction reverted at {to}"),
        Mined::Unconfirmed => anyhow::bail!("Anvil receipt missing at {to}"),
    }
}

#[tokio::test]
#[ignore = "Set SEAL_TEST_SWAP_PORT to a disposable local Anvil Ethereum or Base fork"]
async fn uniswap_converts_only_earned_usdc_to_native_eth() -> Result<()> {
    let port = std::env::var("SEAL_TEST_SWAP_PORT")?.parse::<u16>()?;
    let rpc = Rpc::at(format!("http://127.0.0.1:{port}"))?;
    let client = rpc.request("web3_clientVersion", json!([])).await?;
    ensure!(
        client
            .as_str()
            .is_some_and(|v| v.to_lowercase().contains("anvil"))
    );
    let node = rpc.request("anvil_nodeInfo", json!([])).await?;
    ensure!(node["forkConfig"]["forkBlockNumber"].as_u64().is_some());
    let chain = number(&rpc.request("eth_chainId", json!([])).await?)?;
    ensure!(matches!(chain, 1 | 8453));
    let accounts = rpc.request("eth_accounts", json!([])).await?;
    // Widely used development addresses can have EIP-7702 code on a fork.
    // Use an ordinary local EOA so the assertion measures the actual ETH payout.
    let mut owner = None;
    for account in serde_json::from_value::<Vec<Address>>(accounts)? {
        if rpc
            .request("eth_getCode", json!([account, "latest"]))
            .await?
            == "0x"
        {
            owner = Some(account);
            break;
        }
    }
    let owner = owner.expect("Use Anvil with --mnemonic-random 12 for plain test accounts");
    let (mut config, token, policy) = managed(chain);
    config.executor = owner;
    let (router, quoter) = code_hashes(chain);
    for (address, expected) in [(policy.router, router), (policy.quoter, quoter)] {
        let code: Bytes = serde_json::from_value(
            rpc.request("eth_getCode", json!([address, "latest"]))
                .await?,
        )?;
        assert_eq!(keccak256(code), expected);
    }

    // Buy more USDC than we will credit. The exact-input swap must leave the rest alone.
    let input = U256::from(ETH / 50);
    let fee = U256::from(5_000_000);
    let buy = exactInputCall {
        params: ExactInputParams {
            path: path(policy.weth, &[Hop { fee: 500, token }]),
            recipient: owner,
            amountIn: input,
            amountOutMinimum: fee + U256::ONE,
        },
    };
    send(&rpc, owner, policy.router, buy.abi_encode().into(), input).await?;
    let h = head(&rpc).await?;
    let before = rpc.call(token, balanceOfCall { owner }, &h).await?;
    let credit = Credit::new(&config, token, fee).unwrap();
    let entry = &policy.tokens[&token];
    let price = rpc.price(&entry.usd, &h).await?;
    let native = match chain {
        1 => feed("0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", 3_960),
        _ => feed("0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", 1_320),
    };
    let eth_usd = rpc.price(&[native], &h).await?;
    let wallet = policy.gas_wallet.unwrap();
    let executor = policy.floor(eth_usd)? / U256::from(2);
    rpc.request("anvil_setBalance", json!([owner, executor]))
        .await?;
    let balance = policy.swap_amount(
        before.min(credit.amount),
        wallet.wei(wallet.target_usd, eth_usd)? - executor,
        entry.decimals,
        price,
        eth_usd,
    )?;
    let data = quote_call(token, &entry.path, balance);
    let quoted: Bytes = serde_json::from_value(
        rpc.request(
            "eth_call",
            json!([{"to":policy.quoter, "data":data}, h.at()]),
        )
        .await?,
    )?;
    let quote = quoteExactInputCall::abi_decode_returns(&quoted)?.amountOut;
    let snapshot = Snapshot {
        executor,
        reserve: None,
        filler: None,
        eth_usd,
        max_fee: h.base_fee,
        holdings: vec![Holding {
            token,
            balance,
            price: Some(price),
            quotes: vec![quote],
            ..Default::default()
        }],
    };
    let batch = batch(&snapshot, &policy)?;
    assert_eq!(batch.approvals, [(token, fee)]);
    assert_eq!(batch.amounts(policy.weth)[&token], fee);
    send(&rpc, owner, token, approve(policy.router, fee), U256::ZERO).await?;
    let call = batch_call(&policy, &batch, owner, h.timestamp + SWAP_DEADLINE_SECONDS);
    let start = quantity(
        &rpc.request("eth_getBalance", json!([owner, "latest"]))
            .await?,
    )?;
    let receipt = send(&rpc, owner, policy.router, call, U256::ZERO).await?;
    let end = quantity(
        &rpc.request("eth_getBalance", json!([owner, "latest"]))
            .await?,
    )?;
    let cost = quantity(&receipt["gasUsed"])? * quantity(&receipt["effectiveGasPrice"])?;
    assert!(
        end > executor && end + cost >= start + batch.min_total,
        "executor {executor}, start {start}, end {end}, cost {cost}, min {}, quote {quote}",
        batch.min_total
    );
    let h = head(&rpc).await?;
    assert_eq!(
        rpc.call(token, balanceOfCall { owner }, &h).await?,
        before - fee
    );
    assert_eq!(
        rpc.call(
            token,
            allowanceCall {
                owner,
                spender: policy.router
            },
            &h
        )
        .await?,
        U256::ZERO
    );
    eprintln!(
        "chain {chain}: sold 5 USDC, gained {} wei after both transactions",
        end - executor
    );
    Ok(())
}
