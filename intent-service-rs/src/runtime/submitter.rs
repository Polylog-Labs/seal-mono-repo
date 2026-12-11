//! How a signed transaction reaches a block: the public mempool, or a bundle to builders.
//!
//! One proof per transaction keeps every relayed transaction near 80 KB, under the 128 KiB that
//! Geth and Reth keep in their pools, so the mempool carries everything by default. A transaction
//! above `submitter.bundleAboveBytes` goes instead as a bundle (`eth_sendBundle`) to each of
//! `submitter.builders`, targeting the next `bundleBlocks` blocks, when builders are configured.
//! Without builders it goes to the mempool like the rest. Builder URLs are configuration only:
//! nothing here chooses a builder, and the local fork configures none.

use alloy::primitives::keccak256;
use anyhow::{Result, ensure};
use serde_json::{Value, json};

use crate::{config::Config, transport::rpc::Rpc};

/// Where one transaction goes.
#[derive(Debug, PartialEq, Eq)]
pub enum Route {
    Mempool,
    Bundle,
}

/// The route of a signed transaction of `bytes` bytes.
pub fn route(config: &Config, bytes: usize) -> Route {
    if bytes > config.submitter.bundle_above_bytes && !config.submitter.builders.is_empty() {
        Route::Bundle
    } else {
        Route::Mempool
    }
}

/// Sends signed transaction `raw` (`0x` hex) by its route. Answers like `eth_sendRawTransaction`:
/// the transaction hash, or the provider's error.
pub async fn send(config: &Config, rpc: &Rpc, raw: &str) -> Result<Value> {
    let bytes = hex::decode(raw.trim_start_matches("0x"))?;
    match route(config, bytes.len()) {
        Route::Mempool => rpc.request("eth_sendRawTransaction", json!([raw])).await,
        Route::Bundle => {
            let block =
                crate::transport::rpc::number(&rpc.request("eth_blockNumber", json!([])).await?)?;
            bundle(config, raw, block).await?;
            Ok(json!(format!("{:#x}", keccak256(&bytes))))
        }
    }
}

/// The `eth_sendBundle` requests for `raw`: one per target block after `block`.
pub fn bundle_requests(config: &Config, raw: &str, block: u64) -> Vec<Value> {
    (1..=config.submitter.bundle_blocks)
        .map(|ahead| {
            json!({"jsonrpc":"2.0","id":ahead,"method":"eth_sendBundle",
                "params":[{"txs":[raw],"blockNumber":format!("{:#x}", block + ahead)}]})
        })
        .collect()
}

/// Sends the bundle to every configured builder. Succeeds when one accepted it for each target
/// block it was sent for; a builder's answer is never trusted beyond that.
async fn bundle(config: &Config, raw: &str, block: u64) -> Result<()> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut accepted = false;
    for url in &config.submitter.builders {
        for request in bundle_requests(config, raw, block) {
            let answered = client.post(url).json(&request).send().await;
            if let Ok(response) = answered
                && response.status().is_success()
                && let Ok(body) = response.json::<Value>().await
                && body.get("error").is_none()
            {
                accepted = true;
            }
        }
    }
    ensure!(accepted, "No builder accepted the bundle");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::support;
    use axum::{Json, Router, routing::post};
    use std::sync::{Arc, Mutex};

    #[test]
    fn large_transactions_go_to_builders_only_when_configured() {
        let mut config = support::config();
        assert_eq!(route(&config, 200_000), Route::Mempool);
        config.submitter.builders = vec!["https://builder.example".into()];
        assert_eq!(route(&config, 100_000), Route::Mempool);
        assert_eq!(route(&config, 131_073), Route::Bundle);
        let requests = bundle_requests(&config, "0x02", 9);
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[0]["method"], "eth_sendBundle");
        assert_eq!(requests[0]["params"][0]["blockNumber"], "0xa");
        assert_eq!(requests[2]["params"][0]["txs"][0], "0x02");
    }

    #[tokio::test]
    async fn a_bundle_reaches_a_local_builder() {
        let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
        let kept = seen.clone();
        let app = Router::new().route(
            "/",
            post(move |Json(body): Json<Value>| {
                let kept = kept.clone();
                async move {
                    kept.lock().unwrap().push(body.clone());
                    Json(json!({"jsonrpc":"2.0","id":body["id"],"result":{"bundleHash":"0x01"}}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let mut config = support::config();
        config.submitter.builders = vec![url];
        config.submitter.bundle_blocks = 2;
        bundle(&config, "0x02aa", 100).await.unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1]["params"][0]["blockNumber"], "0x66");
        server.abort();
    }
}
