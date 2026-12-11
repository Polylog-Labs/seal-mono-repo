//! Fresh public reference prices for mintable Sepolia assets; never a mainnet profitability oracle.

use super::super::{
    config::{Config, uint},
    transport::rpc::{Rpc, now},
};
use super::{
    quote::{Quote, muldiv},
    stark::FeeKey,
};
use alloy::primitives::{B256, U256};
use anyhow::{Context, Result, ensure};
use reqwest::{Client, redirect::Policy};
use serde_json::Value;
use std::{collections::BTreeMap, sync::OnceLock, time::Duration};
use tokio::sync::Mutex;

pub const IDS: [(&str, &str); 9] = [
    ("USDC", "usd-coin"),
    ("USDT", "tether"),
    ("WETH", "weth"),
    ("DAI", "dai"),
    ("EURC", "euro-coin"),
    ("PYUSD", "paypal-usd"),
    ("wstETH", "wrapped-steth"),
    ("XAUT", "tether-gold"),
    ("WBTC", "wrapped-bitcoin"),
];
#[derive(Clone)]
pub struct Prices {
    pub usd: BTreeMap<String, U256>,
    pub updated: u64,
    pub source: String,
}
pub struct Conversion {
    pub native_usd: U256,
    pub token_usd: U256,
    pub usdc_usd: U256,
    pub updated: u64,
    pub source: String,
}
fn reference_client() -> Result<reqwest::Client> {
    Ok(Client::builder()
        .user_agent(concat!(
            "seal-intent-service/",
            env!("CARGO_PKG_VERSION"),
            " (+https://sealpool.app)"
        ))
        .timeout(Duration::from_secs(4))
        .redirect(Policy::none())
        .build()?)
}
pub fn parse_prices(
    value: &Value,
    llama: bool,
    timestamp: u64,
    required: &[&str],
) -> Result<Prices> {
    let mut usd = BTreeMap::new();
    let mut updated = timestamp;
    for (symbol, id) in IDS {
        if !required.contains(&symbol) {
            continue;
        }
        let row = if llama {
            &value["coins"][format!("coingecko:{id}")]
        } else {
            &value[id]
        };
        if llama {
            ensure!(
                row["confidence"].as_f64().is_some_and(|c| c >= 0.9),
                "Low confidence price"
            );
        }
        let price = row[if llama { "price" } else { "usd" }]
            .as_f64()
            .ok_or_else(|| anyhow::anyhow!("Missing price"))?;
        let time = row[if llama {
            "timestamp"
        } else {
            "last_updated_at"
        }]
        .as_u64()
        .ok_or_else(|| anyhow::anyhow!("Missing price time"))?;
        ensure!(
            price.is_finite()
                && price > 0.0
                && price <= 1e9
                && time > 0
                && time <= timestamp + 30
                && timestamp.saturating_sub(time) < 300,
            "Invalid or stale price"
        );
        // Decimal prices become fixed point once, then every fee calculation uses integers.
        let scaled = (price * 1e8).round() as u64;
        ensure!(scaled > 0, "Price below supported precision");
        usd.insert(
            symbol.into(),
            U256::from(scaled) * U256::from(10_000_000_000u64),
        );
        updated = updated.min(time);
    }
    ensure!(usd.len() == required.len(), "Unsupported reference asset");
    Ok(Prices {
        usd,
        updated,
        source: if llama {
            "defillama-test-reference"
        } else {
            "coingecko-test-reference"
        }
        .into(),
    })
}
async fn prices(symbol: &str) -> Result<Prices> {
    // A fee needs ETH, USDC and the payment asset only. An unavailable unrelated
    // asset must not disable every quote (fallback feeds update at different rates).
    let mut required = vec!["WETH", "USDC", symbol];
    required.sort_unstable();
    required.dedup();
    static CACHE: OnceLock<Mutex<BTreeMap<String, (u64, Prices)>>> = OnceLock::new();
    let mut cache = CACHE
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .await;
    if let Some((fetched, saved)) = cache.get(symbol)
        && now().saturating_sub(*fetched) < 60
        && now().saturating_sub(saved.updated) < 300
    {
        return Ok(saved.clone());
    }
    let ids = IDS
        .iter()
        .filter(|(symbol, _)| required.contains(symbol))
        .map(|(_, id)| *id)
        .collect::<Vec<_>>()
        .join(",");
    let llama = IDS
        .iter()
        .filter(|(symbol, _)| required.contains(symbol))
        .map(|(_, id)| format!("coingecko:{id}"))
        .collect::<Vec<_>>()
        .join(",");
    let client = reference_client()?;
    for (url, fallback) in [
        (
            format!(
                "https://api.coingecko.com/api/v3/simple/price?ids={ids}&vs_currencies=usd&include_last_updated_at=true"
            ),
            false,
        ),
        (
            format!("https://coins.llama.fi/prices/current/{llama}"),
            true,
        ),
    ] {
        let result: Result<Prices> = async {
            let mut response = client.get(url).send().await?.error_for_status()?;
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await? {
                ensure!(
                    bytes.len() + chunk.len() <= 65536,
                    "Market response too large"
                );
                bytes.extend_from_slice(&chunk);
            }
            parse_prices(&serde_json::from_slice(&bytes)?, fallback, now(), &required)
        }
        .await;
        if let Ok(current) = result {
            // Each response includes ETH and USDC as well as the requested asset.
            // Reuse that same dated snapshot for every included fee asset instead
            // of refetching identical conversion prices when an action changes token.
            let fetched = now();
            for asset in current.usd.keys() {
                cache.insert(asset.clone(), (fetched, current.clone()));
            }
            return Ok(current);
        }
    }
    // A short provider outage may use a still-fresh snapshot, never a fabricated token peg.
    if let Some((_, saved)) = cache.get(symbol)
        && now().saturating_sub(saved.updated) < 300
    {
        return Ok(saved.clone());
    }
    anyhow::bail!("Fresh reference prices unavailable")
}

pub async fn testnet_revenue(symbol: &str, amount: U256, decimals: u8) -> Result<U256> {
    reference_revenue(&prices(symbol).await?, symbol, amount, decimals, now())
}

pub async fn testnet_conversion(symbol: &str) -> Result<Conversion> {
    let prices = prices(symbol).await?;
    Ok(Conversion {
        native_usd: prices.usd["WETH"],
        token_usd: prices.usd[symbol],
        usdc_usd: prices.usd["USDC"],
        updated: prices.updated,
        source: prices.source,
    })
}

fn reference_revenue(
    prices: &Prices,
    symbol: &str,
    amount: U256,
    decimals: u8,
    timestamp: u64,
) -> Result<U256> {
    ensure!(
        decimals <= 18
            && prices.updated > 0
            && prices.updated <= timestamp + 30
            && timestamp.saturating_sub(prices.updated) < 300,
        "Invalid or stale reference valuation"
    );
    let native = prices.usd.get("WETH").filter(|v| !v.is_zero());
    let token = prices.usd.get(symbol).filter(|v| !v.is_zero());
    let (Some(native), Some(token)) = (native, token) else {
        anyhow::bail!("Missing reference valuation");
    };
    let usd = muldiv(
        amount,
        *token,
        U256::from(10).pow(U256::from(decimals)),
        false,
    )?;
    muldiv(usd, U256::from(10).pow(U256::from(18)), *native, false)
}
/// Issues a quote for a client request (`Quote::issue_priced`): an operation of the wire
/// contract, with its fee in `fee_position`. Profitable relayers value the fee with the chain's
/// feeds and show it in USDC; Sepolia test subsidies with public reference prices.
#[allow(clippy::too_many_arguments)]
pub async fn issue_request(
    config: &Config,
    rpc: &Rpc,
    key: &[u8],
    fee_key: &FeeKey,
    operation: &str,
    fee_position: B256,
    new_root: bool,
    route: super::relay::Route,
    tier: u8,
) -> Result<Quote> {
    let token = config
        .positions
        .iter()
        .find(|position| position.id == fee_position)
        .map(|position| position.token)
        .ok_or_else(|| anyhow::anyhow!("Unsupported asset"))?;
    let asset = config
        .assets
        .get(&token)
        .ok_or_else(|| anyhow::anyhow!("Unsupported asset"))?;
    // Optional reference prices describe test subsidies only; they never make
    // mintable tokens profitable collateral. Identity comes from pinned config.
    if config.chain_id == 11155111
        && config.mode != "profitable"
        && let Some(symbol) = asset.symbol.as_deref()
    {
        let conversion = testnet_conversion(symbol)
            .await
            .context("reference prices unavailable")?;
        return Quote::issue_priced(
            config,
            rpc,
            key,
            fee_key,
            operation,
            fee_position,
            Some(conversion),
            new_root,
            route,
            tier,
        )
        .await
        .context("network cost unavailable");
    }
    if config.mode == "profitable" {
        // Live networks keep their validated on-chain feeds. USDC is explicit in the asset configuration.
        let usdc = config
            .quote_usdc()
            .ok_or_else(|| anyhow::anyhow!("USDC valuation required"))?;
        let head = rpc.head(config).await?;
        let native = rpc.price(&config.native_usd, &head).await?;
        let token = if asset.native_wrapped || token.is_zero() {
            native
        } else {
            rpc.price(&asset.usd, &head).await?
        };
        let usdc = rpc.price(&usdc.usd, &head).await?;
        return Quote::issue_priced(
            config,
            rpc,
            key,
            fee_key,
            operation,
            fee_position,
            Some(Conversion {
                native_usd: native,
                token_usd: token,
                usdc_usd: usdc,
                updated: head.timestamp,
                source: "onchain-feeds".into(),
            }),
            new_root,
            route,
            tier,
        )
        .await;
    }
    Quote::issue_priced(
        config,
        rpc,
        key,
        fee_key,
        operation,
        fee_position,
        None,
        new_root,
        route,
        tier,
    )
    .await
}
pub fn convert(wei: U256, conversion: &Conversion, decimals: u8) -> Result<(U256, U256)> {
    ensure!(
        !conversion.native_usd.is_zero()
            && !conversion.token_usd.is_zero()
            && !conversion.usdc_usd.is_zero(),
        "Missing conversion price"
    );
    let usd = muldiv(
        wei,
        conversion.native_usd,
        uint("1000000000000000000")?,
        true,
    )?;
    let usdc = muldiv(usd, U256::from(1_000_000), conversion.usdc_usd, true)?;
    // Go through USDC, rounded up once to its smallest unit; never undercharge sub-cent fees.
    let token = muldiv(
        muldiv(usdc, conversion.usdc_usd, U256::from(1_000_000), true)?,
        U256::from(10).pow(U256::from(decimals)),
        conversion.token_usd,
        true,
    )?;
    Ok((usdc, token))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[tokio::test]
    async fn reference_requests_identify_the_service() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/prices", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut bytes = vec![0u8; 8192];
            let mut size = 0;
            while !bytes[..size].windows(4).any(|part| part == b"\r\n\r\n") {
                assert!(size < bytes.len());
                let read = stream.read(&mut bytes[size..]).await.unwrap();
                assert!(read > 0);
                size += read;
            }
            let request = String::from_utf8(bytes[..size].to_vec())
                .unwrap()
                .to_lowercase();
            assert!(request.contains("\r\nuser-agent: seal-intent-service/"));
            assert!(request.contains("(+https://sealpool.app)"));
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await
                .unwrap();
        });
        assert!(
            reference_client()
                .unwrap()
                .get(endpoint)
                .send()
                .await
                .unwrap()
                .status()
                .is_success()
        );
        server.await.unwrap();
    }
    const ALL: [&str; 9] = [
        "USDC", "USDT", "WETH", "DAI", "EURC", "PYUSD", "wstETH", "XAUT", "WBTC",
    ];
    #[test]
    fn converts_gas_through_usdc_for_every_pool_asset_with_exact_markup() {
        let values = [1.0, 1.001, 2500.0, 0.999, 1.1, 1.0, 3000.0, 2600.0, 65000.0];
        let mut input = Map::new();
        for ((_, id), price) in IDS.iter().zip(values) {
            input.insert(
                (*id).into(),
                serde_json::json!({"usd":price,"last_updated_at":1000}),
            );
        }
        let p = parse_prices(&input.clone().into(), false, 1001, &ALL).unwrap();
        let wei = uint("200000000000000").unwrap(); // $0.50 gas at $2,500/ETH.
        let total = muldiv(wei, U256::from(12500), U256::from(10000), true).unwrap();
        for (symbol, _) in IDS {
            let decimals = if ["USDC", "USDT", "EURC", "PYUSD", "XAUT"].contains(&symbol) {
                6
            } else if symbol == "WBTC" {
                8
            } else {
                18
            };
            let c = Conversion {
                native_usd: p.usd["WETH"],
                token_usd: p.usd[symbol],
                usdc_usd: p.usd["USDC"],
                updated: p.updated,
                source: p.source.clone(),
            };
            let (usdc, token) = convert(total, &c, decimals).unwrap();
            assert_eq!(usdc, U256::from(625000));
            assert!(token > U256::ZERO);
            let received = muldiv(
                token,
                c.token_usd,
                U256::from(10).pow(U256::from(decimals)),
                false,
            )
            .unwrap();
            assert!(received >= uint("625000000000000000").unwrap());
        }
        assert!(parse_prices(&input.clone().into(), false, 1300, &ALL).is_err());
        input.get_mut("usd-coin").unwrap()["usd"] = serde_json::json!(0);
        assert!(parse_prices(&input.into(), false, 1001, &ALL).is_err());
    }
    #[test]
    fn fallback_requires_only_eth_usdc_and_the_selected_fee_asset() {
        let input = serde_json::json!({"coins": {
            "coingecko:weth": {"price":2500,"timestamp":990,"confidence":0.99},
            "coingecko:usd-coin": {"price":1,"timestamp":980,"confidence":0.99},
            "coingecko:tether": {"price":1,"timestamp":970,"confidence":0.99},
            "coingecko:euro-coin": {"price":1.1,"timestamp":300,"confidence":0.99}
        }});
        let usdc = parse_prices(&input, true, 1000, &["WETH", "USDC"]).unwrap();
        assert_eq!(usdc.updated, 980);
        assert_eq!(usdc.usd.len(), 2);
        assert!(parse_prices(&input, true, 1000, &["WETH", "USDC", "USDT"]).is_ok());
        // Still reject a stale, missing or unknown asset when it actually funds the fee.
        for symbol in ["EURC", "WBTC", "UNKNOWN"] {
            assert!(parse_prices(&input, true, 1000, &["WETH", "USDC", symbol]).is_err());
        }
        assert!(parse_prices(&input, true, 1300, &["WETH", "USDC"]).is_err());
        let mut low_confidence = input;
        low_confidence["coins"]["coingecko:usd-coin"]["confidence"] = serde_json::json!(0.5);
        assert!(parse_prices(&low_confidence, true, 1000, &["WETH", "USDC"]).is_err());
    }
    #[test]
    fn rejects_low_confidence_missing_and_future_prices() {
        assert!(parse_prices(&serde_json::json!({}), false, 1000, &ALL).is_err());
        let mut coins = Map::new();
        for (_, id) in IDS {
            coins.insert(
                format!("coingecko:{id}"),
                serde_json::json!({"price":1,"timestamp":1000,"confidence":0.99}),
            );
        }
        let mut input = serde_json::json!({"coins":coins});
        assert!(parse_prices(&input, true, 1001, &ALL).is_ok());
        assert!(parse_prices(&input, true, 900, &ALL).is_err());
        input["coins"]["coingecko:usd-coin"]["confidence"] = serde_json::json!(0.5);
        assert!(parse_prices(&input, true, 1001, &ALL).is_err());
    }

    #[test]
    fn testnet_revenue_rounds_down_and_requires_fresh_complete_prices() {
        let unit = U256::from(10).pow(U256::from(18));
        let mut prices = Prices {
            usd: BTreeMap::from([
                ("WETH".into(), unit * U256::from(3000)),
                ("USDC".into(), unit),
            ]),
            updated: 1000,
            source: "test-reference".into(),
        };
        assert_eq!(
            reference_revenue(&prices, "USDC", U256::from(1_000_000), 6, 1001).unwrap(),
            unit / U256::from(3000),
        );
        assert!(reference_revenue(&prices, "USDC", unit, 6, 1300).is_err());
        assert!(reference_revenue(&prices, "USDC", unit, 6, 900).is_err());
        assert!(reference_revenue(&prices, "WBTC", unit, 8, 1001).is_err());
        prices.usd.insert("WETH".into(), U256::ZERO);
        assert!(reference_revenue(&prices, "USDC", unit, 6, 1001).is_err());
    }
}
