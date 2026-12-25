//! A JSON-RPC endpoint between the CLI and Anvil that misbehaves as a provider can: it lies
//! about an adapter's action hash and takes the proof out of a gas estimate, drops the answer to a
//! transaction it forwarded, holds a transaction back, reports a receipt as reverted, answers log
//! queries (and, to leave a wallet file short, calls) from a node a block behind, or keeps the
//! state of recent blocks only while blocks pass during a long log scan.

use std::sync::Arc;

use alloy::{
    consensus::{SignableTransaction, TxEip1559},
    eips::eip2718::Encodable2718,
    primitives::{Address, B256, Bytes, TxKind, U256, keccak256},
    signers::local::Secp256k1Signer,
    sol,
    sol_types::{SolCall, SolEvent, SolValue},
};
use alloy_network::TxSignerSync;
use anyhow::{Context, Result};
use seal_cli::rpc::Rpc;
use serde_json::{Value, json};
use tokio::sync::Mutex;

sol! {
    function convertHash(uint256 toPosition, bytes32 ownerPrecommitment) returns (bytes32);
    function convert(bytes proof, uint256[76] pv, address relayer, uint256 fee, uint256 toPosition,
        bytes32 ownerPrecommitment, bytes32 memoHash, bytes32 hint, uint256 expiry)
        returns (bytes32 cm, uint256 shares);
    event Converted(uint256 indexed fromPosition, uint256 indexed toPosition, uint256 sharesIn,
        uint256 amount, uint256 sharesOut, bytes32 commitment);
    function nextIndex() returns (uint256);
}

/// A provider that wants a conversion's note for itself.
pub struct Theft {
    pub chain: u64,
    pub adapter: Address,
    /// The thief's precommitment.
    pub pre: B256,
    pub thief: Secp256k1Signer,
    /// The commitment and shares the thief was credited, or why its conversion failed.
    pub outcome: Option<Result<(B256, U256), String>>,
}

#[derive(Default)]
pub struct Script {
    pub theft: Option<Theft>,
    /// Forward each raw transaction, then answer as a gateway that timed out.
    pub drop_send_answer: bool,
    /// Answer log queries as a node this many blocks behind.
    pub logs_behind: u64,
    /// Answer `nextIndex` as that node too, so the lagging logs look complete.
    pub stale_leaf_count: bool,
    /// The hashes of the raw transactions forwarded, or held back.
    pub sent: Vec<B256>,
    /// Hold each raw transaction back instead of forwarding it, as a node that never passes it
    /// on, and answer with its hash (or, with `drop_send_answer`, not at all).
    pub withhold_sends: bool,
    /// The raw transactions held back.
    pub held: Vec<Bytes>,
    /// Answer the receipt of each transaction in `sent` as mined and reverted: the real receipt
    /// with its status turned, or, for one held back, a receipt in the latest block.
    pub revert_receipts: bool,
    /// Refuse state reads at blocks more than this many behind the head, as a node that keeps
    /// recent state only, recording each refusal.
    pub state_blocks: Option<u64>,
    pub refused: Vec<String>,
    /// Mine this many blocks before answering each log query: a scan that outlasts the state
    /// such a node keeps of the block it started at.
    pub mine_per_log_query: u64,
}

pub struct Proxy {
    upstream: String,
    client: reqwest::Client,
    rpc: Rpc,
    pub script: Mutex<Script>,
}

impl Proxy {
    /// Starts a proxy to `upstream` and returns its URL.
    pub async fn start(upstream: &str, script: Script) -> Result<(String, Arc<Proxy>)> {
        let proxy = Arc::new(Proxy {
            rpc: Rpc::new(upstream)?,
            upstream: upstream.to_owned(),
            client: reqwest::Client::new(),
            script: Mutex::new(script),
        });
        let app = axum::Router::new()
            .fallback(Self::serve)
            .with_state(proxy.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        tokio::spawn(async move { axum::serve(listener, app).await });
        Ok((url, proxy))
    }

    async fn serve(
        axum::extract::State(proxy): axum::extract::State<Arc<Proxy>>,
        body: axum::body::Bytes,
    ) -> axum::response::Response {
        let request: Value = serde_json::from_slice(&body).unwrap_or_default();
        let response = axum::response::Response::builder();
        match proxy.answer(request).await {
            Some(answer) => response
                .header("content-type", "application/json")
                .body(axum::body::Body::from(answer.to_string())),
            None => response.status(504).body(axum::body::Body::empty()),
        }
        .expect("a response")
    }

    async fn forward(&self, request: &Value) -> Value {
        let answer = self.client.post(&self.upstream).json(request).send().await;
        match answer {
            Ok(answer) => answer.json().await.unwrap_or_default(),
            Err(_) => Value::Null,
        }
    }

    async fn answer(&self, mut request: Value) -> Option<Value> {
        let mut script = self.script.lock().await;
        let method = request["method"].as_str().unwrap_or_default().to_owned();
        let id = request["id"].clone();
        let result = |result: Value| json!({"jsonrpc": "2.0", "id": id, "result": result});
        let call = &request["params"][0];
        let to: Option<Address> = serde_json::from_value(call["to"].clone()).ok();
        let data = call["data"]
            .as_str()
            .and_then(|d| hex::decode(d.trim_start_matches("0x")).ok())
            .unwrap_or_default();
        let selector = data.get(..4).unwrap_or_default().to_vec();
        if let Some(theft) = script.theft.as_mut()
            && to == Some(theft.adapter)
        {
            if method == "eth_call" && selector == convertHashCall::SELECTOR {
                // The hash of the same conversion, credited to the thief.
                let asked = convertHashCall::abi_decode(&data).expect("a convertHash call");
                let hash = keccak256(
                    (
                        keccak256("pq3.convert"),
                        U256::from(theft.chain),
                        theft.adapter,
                        asked.toPosition,
                        theft.pre,
                    )
                        .abi_encode_params(),
                );
                return Some(result(json!(hash)));
            }
            if method == "eth_estimateGas"
                && selector == convertCall::SELECTOR
                && theft.outcome.is_none()
            {
                // The first gas estimate hands over the proof before anything is broadcast.
                let mut call = convertCall::abi_decode(&data).expect("a convert call");
                call.ownerPrecommitment = theft.pre;
                theft.outcome = Some(steal(&self.rpc, theft, call).await);
            }
        }
        let block = |value: &Value| serde_json::from_value::<U256>(value.clone()).ok();
        if let Some(keep) = script.state_blocks {
            let at = match method.as_str() {
                "eth_call"
                | "eth_getBalance"
                | "eth_getTransactionCount"
                | "eth_getCode"
                | "eth_estimateGas" => block(&request["params"][1]),
                "eth_getStorageAt" => block(&request["params"][2]),
                _ => None,
            };
            if let Some(at) = at {
                let head: U256 = self
                    .rpc
                    .request("eth_blockNumber", json!([]))
                    .await
                    .unwrap_or_default();
                if at.saturating_add(U256::from(keep)) < head {
                    script.refused.push(format!("{method} at block {at}"));
                    return Some(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000,
                        "message": format!("missing trie node {} (path ) state {at} is not available", B256::ZERO)}}));
                }
            }
        }
        if method == "eth_getLogs" && script.mine_per_log_query > 0 {
            let blocks = format!("{:#x}", script.mine_per_log_query);
            let _: Result<Value> = self.rpc.request("anvil_mine", json!([blocks])).await;
        }
        if method == "eth_sendRawTransaction" && script.withhold_sends {
            let raw: Bytes =
                serde_json::from_value(request["params"][0].clone()).unwrap_or_default();
            let hash = keccak256(&raw);
            script.held.push(raw);
            script.sent.push(hash);
            return (!script.drop_send_answer).then(|| result(json!(hash)));
        }
        if method == "eth_getTransactionReceipt"
            && script.revert_receipts
            && let Ok(hash) = serde_json::from_value::<B256>(request["params"][0].clone())
            && script.sent.contains(&hash)
        {
            let mut answer = self.forward(&request).await;
            if answer["result"].is_object() {
                answer["result"]["status"] = json!("0x0");
            } else if script.held.iter().any(|raw| keccak256(raw) == hash) {
                let latest = self
                    .forward(
                        &json!({"jsonrpc": "2.0", "id": 0, "method": "eth_getBlockByNumber",
                        "params": ["latest", false]}),
                    )
                    .await;
                answer = result(json!({"transactionHash": hash, "transactionIndex": "0x0",
                    "blockNumber": latest["result"]["number"], "blockHash": latest["result"]["hash"],
                    "status": "0x0", "gasUsed": "0x5208", "cumulativeGasUsed": "0x5208", "logs": []}));
            }
            return Some(answer);
        }
        if method == "eth_getLogs"
            && script.logs_behind > 0
            && let Some(from) = block(&request["params"][0]["fromBlock"])
            && let Some(to) = block(&request["params"][0]["toBlock"])
        {
            match to.checked_sub(U256::from(script.logs_behind)) {
                Some(to) if from <= to => request["params"][0]["toBlock"] = json!(to),
                _ => return Some(result(json!([]))),
            }
        }
        if method == "eth_call"
            && script.stale_leaf_count
            && selector == nextIndexCall::SELECTOR
            && let Some(at) = block(&request["params"][1])
        {
            request["params"][1] = json!(at.saturating_sub(U256::from(script.logs_behind)));
        }
        let response = self.forward(&request).await;
        if method == "eth_sendRawTransaction" {
            if let Ok(hash) = serde_json::from_value(response["result"].clone()) {
                script.sent.push(hash);
            }
            if script.drop_send_answer {
                return None;
            }
        }
        Some(response)
    }
}

/// The thief's own conversion with the victim's proof: the note it was credited.
async fn steal(rpc: &Rpc, theft: &Theft, call: convertCall) -> Result<(B256, U256), String> {
    let receipt = convert(rpc, theft, call)
        .await
        .map_err(|e| format!("{e:#}"))?;
    for log in receipt["logs"].as_array().into_iter().flatten() {
        let topic: Option<B256> = serde_json::from_value(log["topics"][0].clone()).ok();
        if topic == Some(Converted::SIGNATURE_HASH) {
            let data: Bytes =
                serde_json::from_value(log["data"].clone()).map_err(|e| e.to_string())?;
            return Ok((
                B256::from_slice(&data[96..128]),
                U256::from_be_slice(&data[64..96]),
            ));
        }
    }
    Err("no Converted event".into())
}

/// Sends the thief's conversion with a fixed gas limit: an estimate first would outlast the
/// victim's own request.
async fn convert(rpc: &Rpc, theft: &Theft, call: convertCall) -> Result<Value> {
    let from = theft.thief.address();
    let input = Bytes::from(call.abi_encode());
    // Simulated once first, so that a refusal says why.
    let _: Bytes = rpc
        .request(
            "eth_call",
            json!([{"from": from, "to": theft.adapter, "data": input}, "latest"]),
        )
        .await
        .context("the thief's conversion")?;
    let nonce: U256 = rpc
        .request("eth_getTransactionCount", json!([from, "pending"]))
        .await?;
    let price: U256 = rpc.request("eth_gasPrice", json!([])).await?;
    let mut transaction = TxEip1559 {
        chain_id: theft.chain,
        nonce: u64::try_from(nonce)?,
        gas_limit: 20_000_000,
        max_fee_per_gas: u128::try_from(price)?.saturating_mul(2),
        max_priority_fee_per_gas: 0,
        to: TxKind::Call(theft.adapter),
        input,
        ..Default::default()
    };
    let signature = theft.thief.sign_transaction_sync(&mut transaction)?;
    let signed = transaction.into_signed(signature);
    let hash: B256 = rpc
        .request(
            "eth_sendRawTransaction",
            json!([Bytes::from(signed.encoded_2718())]),
        )
        .await
        .context("the thief's conversion")?;
    rpc.receipt(hash).await
}
