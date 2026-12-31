//! Route signed executor transactions through the configured private RPC or bundle builders.
use alloy::primitives::keccak256;
use alloy::signers::{SignerSync, local::Secp256k1Signer};
use anyhow::{Result, ensure};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use std::{sync::OnceLock, time::Duration};

use crate::{config::Config, transport::rpc::Rpc};

/// Where one transaction goes.
#[derive(Debug, PartialEq, Eq)]
pub enum Route {
    Mempool,
    Private,
    Bundle,
}

pub(super) const PRIVATE_RPC: &str = "https://rpc.flashbots.net";

/// The route of a signed transaction of `bytes` bytes.
pub fn route(config: &Config, bytes: usize) -> Route {
    if bytes > config.submitter.bundle_above_bytes
        && (config.chain_id == 1 || !config.submitter.builders.is_empty())
    {
        Route::Bundle
    } else if config.chain_id == 1 || config.submitter.private_rpc_url.is_some() {
        Route::Private
    } else {
        Route::Mempool
    }
}

/// Sends signed transaction `raw` (`0x` hex) by its route. Answers like `eth_sendRawTransaction`:
/// the transaction hash, or the provider's error.
pub async fn send(config: &Config, rpc: &Rpc, raw: &str) -> Result<Value> {
    send_until(config, rpc, raw, None).await
}

/// An RFQ bundle can only be sent through a builder and only for its signed lifetime.
pub(super) async fn send_until(
    config: &Config,
    rpc: &Rpc,
    raw: &str,
    deadline: Option<u64>,
) -> Result<Value> {
    let bytes = hex::decode(raw.trim_start_matches("0x"))?;
    if let Some(deadline) = deadline {
        ensure!(
            route(config, bytes.len()) == Route::Bundle
                && crate::domain::quote::has_inclusion_window(
                    deadline,
                    crate::transport::rpc::now()
                ),
            "RFQ bundle no longer eligible"
        );
    }
    // Production-chain Anvil rehearsals stay on the local fork, including Base.
    if matches!(config.chain_id, 1 | 8453) {
        let endpoint = reqwest::Url::parse(rpc.url())?;
        if matches!(
            endpoint.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]")
        ) {
            let client = rpc.request("web3_clientVersion", json!([])).await?;
            let client = client
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Missing RPC client version"))?;
            if client.to_ascii_lowercase().contains("anvil") {
                return rpc.request("eth_sendRawTransaction", json!([raw])).await;
            }
        }
    }
    match route(config, bytes.len()) {
        Route::Mempool => rpc.request("eth_sendRawTransaction", json!([raw])).await,
        Route::Private => {
            let url = config
                .submitter
                .private_rpc_url
                .as_deref()
                .unwrap_or(PRIVATE_RPC);
            let private = Rpc::endpoint(
                url.into(),
                Duration::from_secs(5),
                reqwest::redirect::Policy::none(),
            )?;
            let hash = private
                .request("eth_sendRawTransaction", json!([raw]))
                .await?;
            ensure!(
                hash.as_str()
                    .is_some_and(|h| h.eq_ignore_ascii_case(&format!("{:#x}", keccak256(&bytes)))),
                "Private RPC returned a different transaction hash"
            );
            Ok(hash)
        }
        Route::Bundle => {
            let block =
                crate::transport::rpc::number(&rpc.request("eth_blockNumber", json!([])).await?)?;
            bundle(config, raw, block, deadline).await?;
            Ok(json!(format!("{:#x}", keccak256(&bytes))))
        }
    }
}

/// The `eth_sendBundle` requests for `raw`: one per target block after `block`.
fn bundle_requests(config: &Config, raw: &str, block: u64, deadline: Option<u64>) -> Vec<Value> {
    let mut count = config.submitter.bundle_blocks;
    if let Some(end) = deadline {
        count = count.min(
            end.saturating_sub(crate::transport::rpc::now()) / crate::batch::engine::BLOCK_SECONDS,
        );
    }
    (1..=count)
        .map(|ahead| {
            let mut params = json!({"txs":[raw],"blockNumber":format!("{:#x}", block + ahead)});
            if let Some(end) = deadline {
                params["maxTimestamp"] = json!(end);
            }
            json!({"jsonrpc":"2.0","id":ahead,"method":"eth_sendBundle","params":[params]})
        })
        .collect()
}

/// Builder admission is distinct from inclusion. The existing executor journal retains the
/// transaction and reconciles its receipt or cancels the nonce when the quote expires.
async fn bundle(config: &Config, raw: &str, block: u64, deadline: Option<u64>) -> Result<()> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(4))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut urls = config.submitter.builders.clone();
    if config.chain_id == 1 && urls.is_empty() {
        urls.push("https://relay.flashbots.net".into());
    }
    let requests = bundle_requests(config, raw, block, deadline);
    let mut sends = Vec::new();
    static IDENTITY: OnceLock<Secp256k1Signer> = OnceLock::new();
    let identity = IDENTITY.get_or_init(Secp256k1Signer::random);
    for request in &requests {
        let body = serde_json::to_string(request)?;
        let digest = format!("{:#x}", keccak256(body.as_bytes()));
        let signature = identity.sign_message_sync(digest.as_bytes())?;
        let auth = format!("{:#x}:{signature}", identity.address());
        for url in &urls {
            if url.trim_end_matches('/') == "https://relay.flashbots.net"
                && raw.trim_start_matches("0x").len() > 600_000
            {
                continue;
            }
            let req = client
                .post(url)
                .header("content-type", "application/json")
                .header("X-Flashbots-Signature", &auth)
                .body(body.clone());
            let id = request["id"].clone();
            sends.push(async move {
                let response = req
                    .send()
                    .await
                    .ok()?
                    .error_for_status()
                    .ok()?
                    .json::<Value>()
                    .await
                    .ok()?;
                let hash = response
                    .pointer("/result/bundleHash")?
                    .as_str()?
                    .parse::<alloy::primitives::B256>()
                    .ok()?;
                (response["jsonrpc"] == "2.0"
                    && response["id"] == id
                    && response.get("error").is_none()
                    && !hash.is_zero())
                .then_some(())
            });
        }
    }
    let mut results = stream::iter(sends).buffer_unordered(8);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut accepted = false;
    while let Ok(Some(result)) = tokio::time::timeout_at(deadline, results.next()).await {
        accepted |= result.is_some();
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
        config.chain_id = 1;
        config.submitter.builders.clear();
        assert_eq!(route(&config, 100_000), Route::Private);
        assert_eq!(route(&config, 131_073), Route::Bundle);
        let requests = bundle_requests(&config, "0x02", 9, None);
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[0]["method"], "eth_sendBundle");
        assert_eq!(requests[0]["params"][0]["blockNumber"], "0xa");
        assert_eq!(requests[2]["params"][0]["txs"][0], "0x02");
    }

    #[tokio::test]
    async fn a_chain_one_anvil_rehearsal_keeps_the_signed_bytes_on_its_own_rpc() {
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let calls = seen.clone();
        let app = Router::new().route(
            "/",
            post(move |Json(body): Json<Value>| {
                let calls = calls.clone();
                async move {
                    let method = body["method"].as_str().unwrap();
                    calls.lock().unwrap().push(method.to_owned());
                    let reply = match method {
                        "web3_clientVersion" => json!("anvil/rehearsal"),
                        "eth_sendRawTransaction" => json!(format!("{:#x}", keccak256([2u8]))),
                        _ => panic!("unexpected RPC method"),
                    };
                    Json(json!({"jsonrpc":"2.0","id":body["id"],"result":reply}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let rpc = Rpc::endpoint(
            url.clone(),
            Duration::from_secs(3),
            reqwest::redirect::Policy::none(),
        )
        .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let mut config = support::config();
        config.chain_id = 1;
        config.submitter.private_rpc_url = Some(format!("{url}/unused-private"));
        send(&config, &rpc, "0x02").await.unwrap();
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            ["web3_clientVersion", "eth_sendRawTransaction"]
        );
        server.abort();
    }

    #[tokio::test]
    async fn direct_private_submission_requires_the_original_endpoint_and_transaction_hash() {
        use axum::response::Redirect;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let acknowledgements = Arc::new(AtomicUsize::new(0));
        let calls = acknowledgements.clone();
        let app = Router::new()
            .route("/chain", post(|Json(body): Json<Value>| async move {
                assert_eq!(body["method"], "web3_clientVersion");
                Json(json!({"jsonrpc":"2.0","id":body["id"],"result":"Geth/local-test"}))
            }))
            .route("/direct", post(move |Json(body): Json<Value>| {
                let calls = calls.clone();
                async move {
                    calls.fetch_add(1, Ordering::Relaxed);
                    assert_eq!(body["method"], "eth_sendRawTransaction");
                    Json(json!({"jsonrpc":"2.0","id":body["id"],"result":format!("{:#x}", keccak256([2u8]))}))
                }
            }))
            .route("/moved", post(|| async { Redirect::temporary("/direct") }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let rpc = Rpc::at(format!("{url}/chain")).unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let mut config = support::config();
        config.chain_id = 1;
        config.submitter.private_rpc_url = Some(format!("{url}/direct"));
        assert_eq!(
            send(&config, &rpc, "0x02").await.unwrap(),
            format!("{:#x}", keccak256([2u8]))
        );
        assert!(send(&config, &rpc, "0x03").await.is_err());
        assert_eq!(acknowledgements.load(Ordering::Relaxed), 2);
        config.submitter.private_rpc_url = Some(format!("{url}/moved"));
        assert!(send(&config, &rpc, "0x02").await.is_err());
        assert_eq!(acknowledgements.load(Ordering::Relaxed), 2);
        server.abort();
    }

    #[tokio::test]
    async fn a_builder_ack_with_the_wrong_id_is_refused() {
        let app = Router::new().route("/", post(|| async {
            Json(json!({"jsonrpc":"2.0","id":0,"result":{"bundleHash":format!("0x{}", "01".repeat(32))}}))
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = support::config();
        config.submitter.builders = vec![format!("http://{}", listener.local_addr().unwrap())];
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        assert!(bundle(&config, "0x02aa", 100, None).await.is_err());
        server.abort();
    }

    #[tokio::test]
    async fn a_bundle_reaches_a_local_builder() {
        let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
        let kept = seen.clone();
        let app = Router::new().route(
            "/",
            post(move |headers: axum::http::HeaderMap, bytes: axum::body::Bytes| {
                let kept = kept.clone();
                async move {
                    let body: Value = serde_json::from_slice(&bytes).unwrap();
                    let auth = headers["x-flashbots-signature"].to_str().unwrap();
                    let (address, signature) = auth.split_once(':').unwrap();
                    let signature: alloy::primitives::Signature = signature.parse().unwrap();
                    let digest = format!("{:#x}", keccak256(&bytes));
                    assert_eq!(signature.recover_address_from_msg(digest.as_bytes()).unwrap(), address.parse::<alloy::primitives::Address>().unwrap());
                    kept.lock().unwrap().push(body.clone());
                    Json(json!({"jsonrpc":"2.0","id":body["id"],"result":{"bundleHash":format!("0x{}", "01".repeat(32))}}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let mut config = support::config();
        config.submitter.builders = vec![url];
        config.submitter.bundle_blocks = 2;
        bundle(&config, "0x02aa", 100, None).await.unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(
            seen.iter()
                .any(|request| request["params"][0]["blockNumber"] == "0x66")
        );
        server.abort();
    }
}
