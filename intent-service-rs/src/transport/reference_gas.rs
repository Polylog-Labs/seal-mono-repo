//! Ethereum mainnet's gas price, which a Sepolia relayer in test-subsidy mode quotes its fees at.
//!
//! Sepolia's own gas price (a few million wei, its median tip jumping a thousandfold between
//! blocks) says nothing of what an action costs on Ethereum. So a Sepolia test-subsidy relayer
//! quotes and charges every fee at mainnet's price instead: the next block's base fee plus the
//! median tip, read with `eth_feeHistory` and checked as on Ethereum itself
//! (`quote::next_base_fee`, `quote::median_tip`). It still signs, and pays, Sepolia's own gas.
//!
//! The endpoints are public ones (`MAINNET_RPCS`), or the operator's own in
//! `SEAL_MAINNET_RPC_URLS`, comma-separated. They are tried in order, from the one that answered
//! last, and each must say it is chain 1. One reading serves every fee for `CACHE`. When none
//! answers within `DEADLINE`, fees are priced at Sepolia's own gas price and a warning is logged:
//! quoting never stops for a mainnet endpoint.

use super::rpc::{Head, Rpc, now, number, quantity};
use crate::domain::quote::{self, FEE_HISTORY_BLOCKS, GasPrice, TIP_PERCENTILE};
use alloy::primitives::U256;
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{
    env,
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::time::Instant;

/// Public Ethereum endpoints that answer `eth_feeHistory` with rewards and need no key, in the
/// order they are tried.
pub const MAINNET_RPCS: [&str; 4] = [
    "https://ethereum-rpc.publicnode.com",
    "https://rpc.flashbots.net",
    "https://eth.drpc.org",
    "https://1rpc.io/eth",
];
/// The operator's own endpoints, comma-separated, in place of `MAINNET_RPCS`.
pub const URLS_ENV: &str = "SEAL_MAINNET_RPC_URLS";
/// How long one reading prices fees: a mainnet block.
pub const CACHE: Duration = Duration::from_secs(12);
/// The longest one endpoint's reading may take.
const ENDPOINT_DEADLINE: Duration = Duration::from_secs(3);
/// The longest a fee waits for a reading, all endpoints together.
const DEADLINE: Duration = Duration::from_secs(6);
/// A mainnet head older than this is not priced from.
const MAX_AGE_SECONDS: u64 = 120;

/// Mainnet's gas price one block ahead, and the signing cap at it: twice the next base fee plus
/// the tip, as `Rpc::head` builds a head's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reading {
    pub block: u64,
    pub price: GasPrice,
    pub max_fee: U256,
}

struct Endpoint {
    rpc: Rpc,
    /// It answered chain 1 once.
    verified: AtomicBool,
}

#[derive(Default)]
struct State {
    read_at: Option<Instant>,
    reading: Option<Reading>,
    /// The endpoint tried first: the last that answered.
    first: usize,
}

/// The mainnet endpoints of one relayer and its latest reading.
pub struct Reference {
    urls: Vec<String>,
    endpoints: OnceLock<Vec<Endpoint>>,
    /// Held while a reading is taken, so concurrent fees share one.
    state: tokio::sync::Mutex<State>,
}

impl Reference {
    pub fn new(urls: Vec<String>) -> Self {
        Self {
            urls,
            endpoints: OnceLock::new(),
            state: tokio::sync::Mutex::new(State::default()),
        }
    }
    /// `SEAL_MAINNET_RPC_URLS` when set, else `MAINNET_RPCS`. Unit tests read no public endpoint
    /// unless they name one.
    pub fn configured() -> Self {
        let urls = match env::var(URLS_ENV) {
            Ok(urls) if !urls.trim().is_empty() => urls
                .split(',')
                .map(str::trim)
                .filter(|url| !url.is_empty())
                .map(str::to_owned)
                .collect(),
            _ if cfg!(test) => Vec::new(),
            _ => MAINNET_RPCS.map(str::to_owned).to_vec(),
        };
        Self::new(urls)
    }
    fn endpoints(&self) -> &[Endpoint] {
        self.endpoints.get_or_init(|| {
            self.urls
                .iter()
                .filter_map(|url| {
                    match Rpc::endpoint(
                        url.clone(),
                        ENDPOINT_DEADLINE,
                        reqwest::redirect::Policy::default(),
                    ) {
                        Ok(rpc) => Some(Endpoint {
                            rpc,
                            verified: AtomicBool::new(false),
                        }),
                        Err(_) => {
                            crate::runtime::direct::log(
                                "mainnet gas endpoint refused",
                                json!({"host":host(url),"reason":"Not an https URL"}),
                            );
                            None
                        }
                    }
                })
                .collect()
        })
    }
    /// Mainnet's gas price now: the reading of the last `CACHE`, else a new one. None when no
    /// endpoint gives one within `DEADLINE`, which is logged and kept for `CACHE` too, so a fee
    /// waits for the endpoints at most once a block.
    pub async fn read(&self) -> Option<Reading> {
        let mut state = self.state.lock().await;
        if state.read_at.is_some_and(|at| at.elapsed() < CACHE) {
            return state.reading;
        }
        let endpoints = self.endpoints();
        let started = Instant::now();
        let mut reading = None;
        let mut failures = Vec::new();
        for offset in 0..endpoints.len() {
            let index = (state.first + offset) % endpoints.len();
            let left = DEADLINE.saturating_sub(started.elapsed());
            if left.is_zero() {
                break;
            }
            let endpoint = &endpoints[index];
            match tokio::time::timeout(left.min(ENDPOINT_DEADLINE), read_one(endpoint)).await {
                Ok(Ok(read)) => {
                    reading = Some(read);
                    state.first = index;
                    break;
                }
                Ok(Err(error)) => failures
                    .push(json!({"host":host(endpoint.rpc.url()),"error":format!("{error:#}")})),
                Err(_) => failures.push(json!({"host":host(endpoint.rpc.url()),"error":"timeout"})),
            }
        }
        if reading.is_none() {
            crate::runtime::direct::log(
                "mainnet gas price unavailable",
                json!({"endpoints":failures,"pricedAt":"sepolia","retrySeconds":CACHE.as_secs()}),
            );
        }
        state.read_at = Some(Instant::now());
        state.reading = reading;
        reading
    }
}

impl Reference {
    /// `method` on the first endpoint that answers it, from the one that answered last, each
    /// checked to be chain 1. For reads nothing waits on: the history `batch::gas` fills.
    pub async fn request(
        &self,
        method: &str,
        params: serde_json::Value,
    ) -> Option<serde_json::Value> {
        let first = self.state.lock().await.first;
        let endpoints = self.endpoints();
        for offset in 0..endpoints.len() {
            let endpoint = &endpoints[(first + offset) % endpoints.len()];
            if !endpoint.verified.load(Ordering::Relaxed) {
                match endpoint.rpc.request("eth_chainId", json!([])).await {
                    Ok(id) if number(&id).ok() == Some(1) => {
                        endpoint.verified.store(true, Ordering::Relaxed)
                    }
                    _ => continue,
                }
            }
            if let Ok(Ok(answer)) =
                tokio::time::timeout(DEADLINE, endpoint.rpc.request(method, params.clone())).await
            {
                return Some(answer);
            }
        }
        None
    }
}

/// One endpoint's reading: its chain once, then its head and the fee history ending there.
async fn read_one(endpoint: &Endpoint) -> Result<Reading> {
    let rpc = &endpoint.rpc;
    if !endpoint.verified.load(Ordering::Relaxed) {
        ensure!(
            number(&rpc.request("eth_chainId", json!([])).await?)? == 1,
            "Not Ethereum mainnet"
        );
        endpoint.verified.store(true, Ordering::Relaxed);
    }
    let block = rpc
        .request("eth_getBlockByNumber", json!(["latest", false]))
        .await?;
    let timestamp = number(&block["timestamp"])?;
    ensure!(
        timestamp <= now() + 30 && now().saturating_sub(timestamp) <= MAX_AGE_SECONDS,
        "Stale mainnet head"
    );
    let head = Head {
        number: number(&block["number"])?,
        timestamp,
        hash: block["hash"]
            .as_str()
            .context("Missing block hash")?
            .to_owned(),
        max_fee: U256::ZERO,
        priority: U256::ZERO,
        base_fee: quantity(&block["baseFeePerGas"])?,
        next_base_fee: U256::ZERO,
    };
    let history = rpc
        .request(
            "eth_feeHistory",
            json!([
                format!("0x{FEE_HISTORY_BLOCKS:x}"),
                head.tag(),
                [TIP_PERCENTILE]
            ]),
        )
        .await?;
    let next_base_fee = quote::next_base_fee(1, &head, &history)?;
    let priority = quote::median_tip(&history)?.context("Fee history without rewards")?;
    let max_fee = quote::add(
        next_base_fee
            .checked_mul(U256::from(2))
            .context("Gas price overflow")?,
        priority,
    )?;
    Ok(Reading {
        block: head.number,
        price: GasPrice {
            base_fee: head.base_fee,
            next_base_fee,
            priority,
        },
        max_fee,
    })
}

/// An endpoint's host, for logs: an operator's URL may carry a key in its path or query.
fn host(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .unwrap_or_else(|| "invalid".into())
}
