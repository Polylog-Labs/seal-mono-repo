use alloy_network::TxSignerSync;
use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use alloy::{
    consensus::{SignableTransaction, TxEip1559},
    eips::eip2718::Encodable2718,
    primitives::{Address, B256, Bytes, Log, LogData, TxKind, U256},
    signers::local::Secp256k1Signer,
    sol_types::SolCall,
};
use anyhow::{Context, Result, anyhow, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

/// A load-balanced endpoint can answer from a node a block or two behind the one that reported
/// a receipt: it has no such block, estimates against state before the transaction, and counts a
/// stale pending nonce. `confirmed` and `nonces` carry what this client has already seen across
/// those answers, so a flow of several transactions (approve, then deposit) never stops halfway.
pub struct Rpc {
    url: reqwest::Url,
    client: reqwest::Client,
    /// The highest block this client's state is known to reach: a transaction it confirmed, or the
    /// block a wallet's saved view was read to (`reached`). Reads wait for it (`synced_head`).
    confirmed: AtomicU64,
    /// The next nonce of each sender this client has submitted from.
    nonces: Mutex<HashMap<Address, u64>>,
}

/// After a confirmed transaction, a reverted estimate is retried this many times, this far apart,
/// in case it came from a node that has not seen that transaction yet.
const STALE_ESTIMATES: usize = 6;
const STALE_PAUSE: Duration = Duration::from_secs(2);
/// How long a read of the latest block waits for a node that has not reached a block this client
/// already confirmed a transaction in.
const HEAD_WAIT: Duration = Duration::from_secs(30);

/// The node executed the call and the contract rejected it. Any other failure of a call says
/// nothing about the contract's state: the node may simply be unreachable.
#[derive(Debug)]
pub struct Reverted;

impl std::fmt::Display for Reverted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("call reverted")
    }
}

impl std::error::Error for Reverted {}

/// A failed pre-send simulation or a canonical failed receipt. An unknown broadcast outcome
/// never has this marker, so the exit can safely move on only in these two cases.
#[derive(Debug)]
pub enum TransactionReverted {
    Estimate,
    Mined(B256),
}

impl std::fmt::Display for TransactionReverted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Estimate => f.write_str("transaction simulation reverted"),
            Self::Mined(hash) => write!(f, "transaction {hash} reverted"),
        }
    }
}

impl std::error::Error for TransactionReverted {}

/// The provider refused an `eth_getLogs` as too large, by its block range or its result count.
/// A smaller range may succeed.
#[derive(Debug)]
pub struct RangeLimited;

impl std::fmt::Display for RangeLimited {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("log query too large")
    }
}

impl std::error::Error for RangeLimited {}

/// The longest one request may take, its retries included.
const DEADLINE: Duration = Duration::from_secs(8);
/// Pauses before retrying a refused or dropped request. Public and free-tier endpoints refuse
/// bursts, and one refusal should not fail a command.
const RETRIES: [Duration; 3] = [
    Duration::from_millis(250),
    Duration::from_millis(750),
    Duration::from_secs(2),
];

/// One attempt's failure, and whether another attempt may succeed.
struct Failed {
    error: anyhow::Error,
    retry: bool,
}

impl Failed {
    fn fatal(error: anyhow::Error) -> Self {
        Self {
            error,
            retry: false,
        }
    }
}

/// Whether a provider's error text refuses a log query for its size. Rate limits are worded
/// alike ("limit exceeded", "too many requests") and are not.
fn range_refusal(message: &str) -> bool {
    let text = message.to_lowercase();
    let rate = [
        "rate",
        "per second",
        "capacity",
        "too many requests",
        "throughput",
    ]
    .iter()
    .any(|word| text.contains(word));
    let size = [
        "range",
        "too many",
        "too large",
        "exceed",
        "more than",
        "limit",
        "response size",
        "results",
    ]
    .iter()
    .any(|word| text.contains(word));
    size && !rate
}

/// A transaction signed and not yet sent (`Rpc::sign`): its hash is known before the broadcast.
pub struct Signed {
    pub hash: B256,
    pub from: Address,
    pub nonce: u64,
    raw: Bytes,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    pub number: U256,
    pub timestamp: U256,
    pub hash: B256,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcLog {
    pub address: Address,
    pub topics: Vec<B256>,
    pub data: Bytes,
    pub block_number: U256,
    pub block_hash: B256,
    pub log_index: U256,
    #[serde(default)]
    pub transaction_hash: Option<B256>,
    #[serde(default)]
    pub removed: bool,
}

impl RpcLog {
    pub fn log(self) -> Result<Log> {
        let data = LogData::new(self.topics, self.data).context("invalid log topics")?;
        Ok(Log {
            address: self.address,
            data,
        })
    }
}

impl Rpc {
    pub fn new(url: &str) -> Result<Self> {
        let url: reqwest::Url = url.parse().map_err(|_| anyhow!("invalid RPC URL"))?;
        ensure!(
            matches!(url.scheme(), "http" | "https"),
            "RPC must use HTTP or HTTPS"
        );
        Ok(Self {
            url,
            client: reqwest::Client::builder().timeout(DEADLINE).build()?,
            confirmed: AtomicU64::new(0),
            nonces: Mutex::new(HashMap::new()),
        })
    }

    /// One JSON-RPC call. A rate limit (HTTP 429 or JSON-RPC -32005), a server error or a dropped
    /// connection is retried after `RETRIES`, all within `DEADLINE`. A revert never is.
    pub async fn request<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
    ) -> Result<T> {
        self.request_until(
            method,
            params,
            Instant::now() + DEADLINE,
            RETRIES.into_iter(),
        )
        .await
    }

    async fn request_until<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
        deadline: Instant,
        mut pauses: impl Iterator<Item = Duration>,
    ) -> Result<T> {
        let body = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params});
        let response = loop {
            match self.attempt(method, &body, deadline).await {
                Ok(response) => break response,
                Err(Failed { error, retry }) => match pauses.next() {
                    Some(pause) if retry && Instant::now() + pause < deadline => {
                        tokio::time::sleep(pause).await;
                    }
                    _ => return Err(error),
                },
            }
        };
        serde_json::from_value(
            response
                .get("result")
                .context("RPC response has no result")?
                .clone(),
        )
        .map_err(|_| anyhow!("invalid {method} result"))
    }

    async fn attempt(
        &self,
        method: &str,
        body: &Value,
        deadline: Instant,
    ) -> Result<Value, Failed> {
        let logs = method == "eth_getLogs";
        let remaining = DEADLINE.min(deadline.saturating_duration_since(Instant::now()));
        let sent = self
            .client
            .post(self.url.clone())
            .timeout(remaining)
            .json(body)
            .send()
            .await;
        let response = match sent {
            Ok(response) => response,
            // A log query that outlasts the deadline may be too large for this provider.
            Err(error) if logs && error.is_timeout() => {
                return Err(Failed::fatal(
                    anyhow::Error::new(RangeLimited).context(format!("{method} timed out")),
                ));
            }
            Err(error) => {
                return Err(Failed {
                    error: anyhow::Error::new(error.without_url())
                        .context(format!("{method} request failed")),
                    retry: true,
                });
            }
        };
        let status = response.status();
        if status == reqwest::StatusCode::PAYLOAD_TOO_LARGE && logs {
            return Err(Failed::fatal(
                anyhow::Error::new(RangeLimited).context(format!("{method} failed (HTTP 413)")),
            ));
        }
        if !status.is_success() {
            return Err(Failed {
                error: anyhow!("{method} failed (HTTP {})", status.as_u16()),
                retry: status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error(),
            });
        }
        let response: Value = match response.json().await {
            Ok(response) => response,
            Err(error) if logs && error.is_timeout() => {
                return Err(Failed::fatal(
                    anyhow::Error::new(RangeLimited).context(format!("{method} timed out")),
                ));
            }
            Err(error) => {
                return Err(Failed {
                    retry: !error.is_decode(),
                    error: anyhow::Error::new(error.without_url())
                        .context(format!("{method} response failed")),
                });
            }
        };
        let Some(error) = response.get("error") else {
            return Ok(response);
        };
        // RPC errors may echo the signed transaction and private calldata.
        let code = error
            .get("code")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        let selector = error
            .get("data")
            .and_then(Value::as_str)
            .filter(|data| data.starts_with("0x"))
            .and_then(|data| data.get(..10))
            .filter(|data| data[2..].bytes().all(|byte| byte.is_ascii_hexdigit()));
        let summary = format!(
            "{method} failed (RPC {code}{})",
            selector
                .map(|s| format!(", revert {s}"))
                .unwrap_or_default()
        );
        let message = error.get("message").and_then(Value::as_str).unwrap_or("");
        let reverted = code == 3 || selector.is_some() || message.to_lowercase().contains("revert");
        if reverted {
            return Err(Failed::fatal(anyhow::Error::new(Reverted).context(summary)));
        }
        // Some providers answer -32005 both for a rate limit and for a log query with too
        // many results; only the message tells them apart.
        if logs && range_refusal(message) {
            return Err(Failed::fatal(
                anyhow::Error::new(RangeLimited).context(summary),
            ));
        }
        // A load-balanced endpoint can answer a log query from a node that pruned the history
        // its other nodes keep (4444): asking again reaches one that has it.
        Err(Failed {
            error: anyhow!(summary),
            retry: code == -32005 || code == 429 || (logs && code == 4444),
        })
    }

    pub async fn block(&self, tag: &str) -> Result<Block> {
        self.request("eth_getBlockByNumber", json!([tag, false]))
            .await
    }

    /// Records that `block` already holds state this client read or wrote, such as the block a
    /// saved wallet was synced to by an earlier run: no later read may come from before it.
    pub fn reached(&self, block: u64) {
        self.confirmed.fetch_max(block, Ordering::Relaxed);
    }

    /// The latest block, once the node answering has reached every block this client confirmed a
    /// transaction in. A load-balanced endpoint can answer from a node behind the one that
    /// reported the receipt, and logs read only up to that node's head would miss the
    /// transaction.
    pub async fn synced_head(&self) -> Result<Block> {
        let wanted = U256::from(self.confirmed.load(Ordering::Relaxed));
        let deadline = Instant::now() + HEAD_WAIT;
        loop {
            let head = self.block("latest").await?;
            if head.number >= wanted {
                return Ok(head);
            }
            ensure!(
                Instant::now() < deadline,
                "the RPC's latest block {} is behind block {wanted}, which holds a transaction this wallet confirmed",
                head.number
            );
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    pub async fn call<C: SolCall>(
        &self,
        target: Address,
        call: C,
        block: &str,
    ) -> Result<C::Return> {
        let result: Bytes = self
            .request(
                "eth_call",
                json!([{"to":target,"data":Bytes::from(call.abi_encode())},block]),
            )
            .await?;
        C::abi_decode_returns(&result).map_err(Into::into)
    }

    /// `call` as `from` would make it, such as an application contract that alone may execute a
    /// proof bound to it.
    pub async fn call_from<C: SolCall>(
        &self,
        from: Address,
        target: Address,
        call: C,
        block: &str,
    ) -> Result<C::Return> {
        let result: Bytes = self
            .request(
                "eth_call",
                json!([{"from":from,"to":target,"data":Bytes::from(call.abi_encode())},block]),
            )
            .await?;
        C::abi_decode_returns(&result).map_err(Into::into)
    }

    pub async fn send<C: SolCall>(
        &self,
        signer: &Secp256k1Signer,
        chain: u64,
        target: Address,
        call: C,
    ) -> Result<B256> {
        self.send_data(
            signer,
            chain,
            TxKind::Call(target),
            call.abi_encode().into(),
            U256::ZERO,
        )
        .await
    }

    pub async fn send_data(
        &self,
        signer: &Secp256k1Signer,
        chain: u64,
        target: TxKind,
        data: Bytes,
        value: U256,
    ) -> Result<B256> {
        let (hash, _) = self
            .send_for_receipt(signer, chain, target, data, value)
            .await?;
        Ok(hash)
    }

    /// `send_data`, returning the confirmed transaction's receipt with its hash.
    pub async fn send_for_receipt(
        &self,
        signer: &Secp256k1Signer,
        chain: u64,
        target: TxKind,
        data: Bytes,
        value: U256,
    ) -> Result<(B256, Value)> {
        let signed = self.sign(signer, chain, target, data, value).await?;
        self.broadcast(&signed).await?;
        let receipt = self.receipt(signed.hash).await?;
        Ok((signed.hash, receipt))
    }

    /// Estimates, prices and signs a transaction without sending it, so that what it creates can
    /// be saved under its hash first. A simulation that reverts fails here, before anything is
    /// broadcast.
    pub async fn sign(
        &self,
        signer: &Secp256k1Signer,
        chain: u64,
        target: TxKind,
        data: Bytes,
        value: U256,
    ) -> Result<Signed> {
        let mut request = json!({"from": signer.address(),"data":data,"value":value});
        if let TxKind::Call(address) = target {
            request["to"] = json!(address);
        }
        let estimate = self.estimate(&request).await.map_err(|error| {
            if error.is::<Reverted>() {
                error.context(TransactionReverted::Estimate)
            } else {
                error
            }
        })?;
        let pending: U256 = self
            .request(
                "eth_getTransactionCount",
                json!([signer.address(), "pending"]),
            )
            .await?;
        let sent = self
            .nonces
            .lock()
            .map_err(|_| anyhow!("nonce record poisoned"))?
            .get(&signer.address())
            .copied()
            .unwrap_or_default();
        let nonce = u64::try_from(pending)?.max(sent);
        let price: U256 = self.request("eth_gasPrice", json!([])).await?;
        let price = u128::try_from(price)?;
        let mut transaction = TxEip1559 {
            chain_id: chain,
            nonce,
            gas_limit: u64::try_from(estimate)?
                .checked_mul(12)
                .context("gas limit overflow")?
                / 10,
            max_fee_per_gas: price.checked_mul(2).context("gas price overflow")?,
            max_priority_fee_per_gas: price.min(1_000_000_000),
            to: target,
            value,
            input: data,
            ..Default::default()
        };
        let sig = signer.sign_transaction_sync(&mut transaction)?;
        let signed = transaction.into_signed(sig);
        Ok(Signed {
            hash: *signed.hash(),
            from: signer.address(),
            nonce,
            raw: Bytes::from(signed.encoded_2718()),
        })
    }

    /// Sends a signed transaction. When this fails the outcome is unknown: the transaction may
    /// still land.
    pub async fn broadcast(&self, signed: &Signed) -> Result<()> {
        let expected = signed.hash;
        let hash: B256 = self
            .request("eth_sendRawTransaction", json!([signed.raw]))
            .await
            .with_context(|| format!("transaction submission uncertain, hash {expected}"))?;
        ensure!(
            hash == expected,
            "RPC returned a different transaction hash"
        );
        self.nonces
            .lock()
            .map_err(|_| anyhow!("nonce record poisoned"))?
            .insert(signed.from, signed.nonce + 1);
        Ok(())
    }

    /// `eth_estimateGas` for `request`. Once this client has confirmed a transaction, a revert
    /// may come from a node without it, such as one that has not seen the approval a deposit
    /// spends, so it is retried a few times before it is believed.
    async fn estimate(&self, request: &Value) -> Result<U256> {
        let mut stale = 0;
        loop {
            match self.request("eth_estimateGas", json!([request])).await {
                Err(error)
                    if error.downcast_ref::<Reverted>().is_some()
                        && self.confirmed.load(Ordering::Relaxed) > 0
                        && stale < STALE_ESTIMATES =>
                {
                    stale += 1;
                    tokio::time::sleep(STALE_PAUSE).await;
                }
                result => return result,
            }
        }
    }

    pub async fn receipt(&self, hash: B256) -> Result<Value> {
        let deadline = Instant::now() + Duration::from_secs(60);
        let pauses = || {
            RETRIES
                .into_iter()
                .chain(std::iter::repeat(Duration::from_secs(2)))
        };
        while Instant::now() < deadline {
            let receipt: Option<Value> = self
                .request_until(
                    "eth_getTransactionReceipt",
                    json!([hash]),
                    deadline,
                    pauses(),
                )
                .await
                .with_context(|| format!("checking transaction {hash}"))?;
            if let Some(receipt) = receipt {
                let included: B256 = serde_json::from_value(receipt["transactionHash"].clone())
                    .context("missing or invalid receipt transaction hash")?;
                ensure!(
                    included == hash,
                    "receipt identifies a different transaction than {hash}"
                );
                let height: U256 = serde_json::from_value(receipt["blockNumber"].clone())
                    .context("missing or invalid receipt block")?;
                // A node behind the one that answered the receipt has no such block yet.
                let block: Option<Block> = self
                    .request_until(
                        "eth_getBlockByNumber",
                        json!([height, false]),
                        deadline,
                        pauses(),
                    )
                    .await
                    .with_context(|| format!("checking inclusion of transaction {hash}"))?;
                if let Some(block) = block {
                    ensure!(
                        receipt["blockHash"] == json!(block.hash) && height == block.number,
                        "transaction {hash} was reorganized"
                    );
                    let number = u64::try_from(block.number)?;
                    if receipt["status"] == "0x0" {
                        return Err(TransactionReverted::Mined(hash).into());
                    }
                    ensure!(
                        receipt["status"] == "0x1",
                        "invalid transaction receipt status"
                    );
                    self.confirmed.fetch_max(number, Ordering::Relaxed);
                    return Ok(receipt);
                }
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        Err(anyhow!("receipt timed out for transaction {hash}"))
    }
}

pub fn signer(path: &Path) -> Result<Secp256k1Signer> {
    let contents =
        zeroize::Zeroizing::new(fs::read_to_string(path).context("cannot read key file")?);
    contents
        .trim()
        .parse()
        .map_err(|_| anyhow!("invalid Ethereum signing key"))
}

#[cfg(test)]
pub(crate) mod tests;
