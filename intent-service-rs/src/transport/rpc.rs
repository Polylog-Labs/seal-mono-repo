use super::super::{
    config::{Config, Feed, uint},
    crypto,
    domain::{auction::validateCall, quote},
};
use super::{metrics::METRICS, reference_gas};
use alloy::{
    primitives::{Address, B256, Bytes, U256, keccak256},
    sol,
    sol_types::SolCall,
};
use anyhow::{Result, ensure};
use reqwest::{Client, StatusCode, Url, redirect::Policy};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env,
    error::Error,
    fmt::{Display, Formatter, Result as FmtResult},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{sync::watch, time::Instant};

/// How long a passing deployment check is reused. The pinned contracts are immutable, and the
/// check reads every one of them (about 90 calls), too many to repeat for each request.
const DEPLOYMENT_RECHECK: Duration = Duration::from_secs(600);
/// A passing check this old is renewed in the background, so no request waits for the renewal.
const DEPLOYMENT_REFRESH: Duration = Duration::from_secs(480);
/// Pauses before retrying a refused RPC request.
const RPC_RETRIES: [Duration; 3] = [
    Duration::from_millis(250),
    Duration::from_millis(750),
    Duration::from_secs(2),
];
/// How often the block watch asks for the block number: `SEAL_BLOCK_POLL_MS`, else about a third
/// of the chain's block time (a second on a local node).
pub fn block_poll(chain_id: u64) -> Result<Duration> {
    if let Ok(ms) = env::var("SEAL_BLOCK_POLL_MS") {
        let ms: u64 = ms.trim().parse()?;
        ensure!((100..=60_000).contains(&ms), "Invalid SEAL_BLOCK_POLL_MS");
        return Ok(Duration::from_millis(ms));
    }
    Ok(Duration::from_millis(match chain_id {
        8453 => 1_000,
        31337 | 31339 => 500,
        _ => 4_000,
    }))
}
/// One deadline for a request and every retry of it. An action makes a few requests in turn and
/// must finish inside the HTTP guard's 45 seconds.
pub const RPC_DEADLINE: Duration = Duration::from_secs(8);
const SEPOLIA: u64 = 11_155_111;
/// The most a Sepolia quote charges and a Sepolia transaction tips: 0.05 gwei. Transactions at
/// this tip are mined on Sepolia; mainnet and Base pay the recent median.
pub const SEPOLIA_MAX_TIP_WEI: u64 = 50_000_000;
/// Requests per second to a remote endpoint when `SEAL_RPC_RATE` is unset: within a free tier.
const DEFAULT_RATE: f64 = 10.0;

sol! {
    function SCOPE() external view returns (uint256);
    function VERIFIERS() external view returns (address);
    /// Routes by registry operation: 0 settle, 1 transfer, 2 withdraw, 3 account, 4 direct.
    struct ProfileBundle { address[5] verifiers; bytes32[5] codeHashes; bytes32 artifactManifestHash; }
    function profileBundle(uint64 profile) external view returns (ProfileBundle);
    function underlying(address position) external view returns(address);
    function assetMode(address id) external view returns (uint8);
    function assetState(address id) external view returns (address vault, uint256 totalShares);
    function VERIFIER() external view returns (address);
    function POOL() external view returns (address);
    function IMPLEMENTATION() external view returns (address);
    function ADAPTER() external view returns (address);
    function previewSharesForAssets(address token, uint256 assets) external view returns (uint256);
    function previewRedeem(address token, uint256 shares) external view returns (uint256);
    function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
    function decimals() external view returns (uint8);
    function getL1FeeUpperBound(uint256 size) external view returns (uint256);
    function getOperatorFee(uint256 gasUsed) external view returns (uint256);
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs()
}
pub fn quantity(value: &Value) -> Result<U256> {
    Ok(U256::from_str_radix(
        value
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Invalid RPC integer"))?
            .trim_start_matches("0x"),
        16,
    )?)
}
pub fn number(value: &Value) -> Result<u64> {
    Ok(quantity(value)?.try_into()?)
}
/// What a mined transaction cost its sender, from its receipt: `gasUsed` at its
/// `effectiveGasPrice`, plus an OP Stack receipt's `l1Fee`. `None` when the receipt lacks
/// either, or charges an operator fee it does not state the amount of: the caller keeps its
/// reservation then.
pub fn receipt_fee(chain_id: u64, receipt: &Value) -> Option<U256> {
    let gas = quantity(&receipt["gasUsed"]).ok()?;
    let price = quantity(&receipt["effectiveGasPrice"]).ok()?;
    let charged = |field: &str| {
        receipt
            .get(field)
            .filter(|value| !value.is_null())
            .map(quantity)
    };
    for field in ["operatorFeeScalar", "operatorFeeConstant"] {
        if !charged(field)
            .transpose()
            .ok()?
            .unwrap_or_default()
            .is_zero()
        {
            return None;
        }
    }
    // A partial Base receipt cannot establish the total paid. Keep the reservation.
    let l1 = match charged("l1Fee").transpose().ok()? {
        Some(fee) => fee,
        None if chain_id == 8453 => return None,
        None => U256::ZERO,
    };
    gas.checked_mul(price)?.checked_add(l1)
}
/// A client of the configured endpoint. Clones share its connection pool, rate limit, caches
/// and block watch, so every part of the service draws on one budget of requests.
#[derive(Clone)]
pub struct Rpc {
    shared: Arc<Shared>,
    priority: Priority,
}
#[derive(Clone, Copy)]
struct FeedRound {
    value: U256,
    decimals: u8,
    updated: u64,
}

/// The composed price and the oldest oracle round used to calculate it.
#[derive(Clone, Copy)]
pub struct Valuation {
    pub value: U256,
    pub updated: u64,
}

// A busy block normally has far fewer unique requests than this. Once full,
// existing keys continue to share answers and new keys run without retention.
const MAX_BLOCK_CHECKS: usize = 512;
type Validation = std::result::Result<B256, &'static str>;
type ValidationCell = Arc<tokio::sync::OnceCell<Validation>>;
type SimulationKey = (Address, Address, u64, B256);

#[derive(Default)]
struct AtBlock<K, V> {
    number: u64,
    hash: String,
    entries: BTreeMap<K, V>,
}
impl<K: Ord, V> AtBlock<K, V> {
    fn at(&mut self, head: &Head) -> &mut BTreeMap<K, V> {
        if self.number != head.number || self.hash != head.hash {
            self.number = head.number;
            self.entries.clear();
            self.hash.clone_from(&head.hash);
        }
        &mut self.entries
    }
}

struct Endpoint {
    client: Client,
    url: String,
}

struct History {
    chain_id: u64,
    endpoints: Vec<Endpoint>,
}

struct Shared {
    primary: Endpoint,
    history: Option<History>,
    next: AtomicU64,
    limiter: Limiter,
    /// How long a request and its retries may take.
    deadline: Duration,
    /// The deployment that last matched its pins, and when.
    verified: Mutex<Option<(String, Instant)>>,
    /// Held while the deployment is checked, so concurrent requests share one check.
    checking: tokio::sync::Mutex<()>,
    /// The chain, pool scope and fee positions a head read last confirmed, and when.
    head_checked: Mutex<Option<(String, Instant)>>,
    /// One observation per configured oracle. A read at a different block hash misses.
    feed_rounds: Mutex<BTreeMap<Address, (String, FeedRound)>>,
    /// The newest block number seen, by a head read or the block watch.
    blocks: watch::Sender<u64>,
    /// The newest head read's block number and timestamp.
    last_head: Mutex<Option<(u64, u64, String)>>,
    /// Store only validation IDs, known revert names and input digests. Do not retain proofs.
    validations: Mutex<AtBlock<(Address, B256), ValidationCell>>,
    failed_simulations: Mutex<AtBlock<SimulationKey, &'static str>>,
    /// The `eth_getLogs` span this endpoint accepts, learned from its refusals.
    log_span: Mutex<LogSpan>,
    /// Ethereum mainnet's gas price, which Sepolia test-subsidy fees are quoted at
    /// (`reference_gas`). Read only by such a relayer.
    mainnet: reference_gas::Reference,
}
/// The most blocks one `eth_getLogs` asks for.
pub const MAX_LOG_SPAN: u64 = 2_000;
/// How long a refused span stays the ceiling before a query may test it again.
const LOG_SPAN_PROBE_SECONDS: u64 = 3_600;
/// The block span `eth_getLogs` asks for, learned from one endpoint's refusals and kept for every
/// later query, so a provider with a small range limit costs a few refusals once, not every scan.
/// It searches between the largest span accepted and the smallest refused, and believes a
/// provider that names its limit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LogSpan {
    /// Blocks the next query asks for.
    pub span: u64,
    /// The smallest span the endpoint refused, or one more than the limit it named. No query asks
    /// for that many blocks until `probe_at`, when the ceiling is forgotten and the span may grow.
    pub refused: Option<u64>,
    /// The largest span the endpoint answered.
    accepted: u64,
    probe_at: u64,
}
impl Default for LogSpan {
    fn default() -> Self {
        Self {
            span: MAX_LOG_SPAN,
            refused: None,
            accepted: 0,
            probe_at: 0,
        }
    }
}
impl LogSpan {
    /// The span the next query asks for at `time`. An hour after the last refusal its ceiling is
    /// lifted, so a provider that raised its limit is used fully again.
    pub fn next(&mut self, time: u64) -> u64 {
        if self.refused.is_some() && time >= self.probe_at {
            self.refused = None;
        }
        self.span
    }
    /// A query of `asked` blocks succeeded. A full-span query grows the span: doubled without a
    /// ceiling, else halfway to it, and never to a span the endpoint refused.
    pub fn succeeded(&mut self, asked: u64) {
        self.accepted = self.accepted.max(asked);
        if asked >= self.span {
            self.span = match self.refused {
                // `max` then `min`, not `clamp`: concurrent queries can leave the span above a
                // newer ceiling, and `clamp` panics when its bounds cross.
                Some(refused) => self.span.midpoint(refused).max(self.span).min(refused - 1),
                None => self.span.saturating_mul(2).min(MAX_LOG_SPAN),
            };
        }
    }
    /// A query of `asked` blocks was refused for its size, at `time`. The next one asks for the
    /// limit the provider named, or halfway between the largest span accepted and `asked`. False
    /// when one block was refused, which no smaller range can help.
    pub fn refused(&mut self, asked: u64, hint: Option<u64>, time: u64) -> bool {
        if asked <= 1 {
            return false;
        }
        let hint = hint.filter(|hint| *hint < asked);
        let ceiling = hint.map_or(asked, |hint| hint + 1);
        self.refused = Some(self.refused.map_or(ceiling, |refused| refused.min(ceiling)));
        self.probe_at = time + LOG_SPAN_PROBE_SECONDS;
        // A span accepted before but refused now: the provider lowered its limit.
        if self.accepted >= asked {
            self.accepted = 0;
        }
        // Never above the smallest refusal, which a concurrent query may have set lower.
        let ceiling = self.refused.unwrap_or(asked).min(asked);
        self.span = hint
            .unwrap_or(self.accepted.midpoint(asked))
            .min(ceiling - 1)
            .max(1);
        true
    }
}
/// Who a request serves. Signing and submission go ahead of background reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Priority {
    /// Admission, signing, broadcasting, recovery: anything a user or the executor waits on.
    Foreground,
    /// The book sweep, the deployment refresh, the block watch, status reports.
    Background,
}
/// One token bucket for every request to the endpoint. A background request leaves a quarter of
/// the bucket to foreground ones and never passes a foreground request that is waiting.
pub struct Limiter {
    /// Requests per second; zero is unlimited.
    rate: f64,
    burst: f64,
    bucket: Mutex<(f64, Instant)>,
    /// Foreground requests waiting for a token.
    waiting: AtomicUsize,
    foreground_queue: tokio::sync::Mutex<()>,
    background_queue: tokio::sync::Mutex<()>,
}
struct Waiting<'a>(&'a AtomicUsize);
impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}
impl Limiter {
    pub fn new(rate: f64, burst: f64) -> Self {
        let burst = burst.max(1.0);
        Self {
            rate: rate.max(0.0),
            burst,
            bucket: Mutex::new((burst, Instant::now())),
            waiting: AtomicUsize::new(0),
            foreground_queue: Default::default(),
            background_queue: Default::default(),
        }
    }
    /// The endpoint's limit: `SEAL_RPC_RATE` requests per second (0 for none) with bursts of
    /// `SEAL_RPC_BURST`. A node on this host is not limited unless asked.
    fn configured(url: &Url) -> Result<Self> {
        let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
        let rate = match env::var("SEAL_RPC_RATE") {
            Ok(rate) => rate.trim().parse::<f64>()?,
            Err(_) if loopback => 0.0,
            Err(_) => DEFAULT_RATE,
        };
        ensure!(
            rate.is_finite() && (0.0..=10_000.0).contains(&rate),
            "Invalid SEAL_RPC_RATE"
        );
        let burst = match env::var("SEAL_RPC_BURST") {
            Ok(burst) => burst.trim().parse::<f64>()?,
            Err(_) => (rate * 2.0).max(1.0),
        };
        ensure!(
            burst.is_finite() && (1.0..=100_000.0).contains(&burst),
            "Invalid SEAL_RPC_BURST"
        );
        Ok(Self::new(rate, burst))
    }
    /// Takes a token, or says how long until one is free for `priority`.
    fn take(&self, priority: Priority) -> std::result::Result<(), Duration> {
        let mut bucket = self.bucket.lock().expect("rate bucket");
        let at = Instant::now();
        let (tokens, since) = &mut *bucket;
        *tokens = (*tokens + at.duration_since(*since).as_secs_f64() * self.rate).min(self.burst);
        *since = at;
        let floor = match priority {
            Priority::Foreground => 1.0,
            Priority::Background => 1.0 + (self.burst / 4.0).floor(),
        };
        let yielding = priority == Priority::Background && self.waiting.load(Ordering::SeqCst) > 0;
        if *tokens >= floor && !yielding {
            *tokens -= 1.0;
            return Ok(());
        }
        let short = (floor - *tokens).max(1.0);
        Err(Duration::from_secs_f64(
            (short / self.rate).clamp(0.001, 1.0),
        ))
    }
    pub async fn acquire(&self, priority: Priority) {
        if self.rate == 0.0 {
            return;
        }
        let _waiting = (priority == Priority::Foreground).then(|| {
            self.waiting.fetch_add(1, Ordering::SeqCst);
            Waiting(&self.waiting)
        });
        // Tokio mutexes grant each priority class its tokens in arrival order.
        let _turn = match priority {
            Priority::Foreground => self.foreground_queue.lock().await,
            Priority::Background => self.background_queue.lock().await,
        };
        while let Err(wait) = self.take(priority) {
            tokio::time::sleep(wait).await;
        }
    }
}
/// A request the endpoint did not answer, or answered with an error. It never carries provider
/// text, which may hold credentials.
#[derive(Debug, Clone)]
pub struct RpcError {
    pub method: String,
    /// `unavailable` (rate limited, server error, dropped connection), `timeout` (the deadline
    /// passed), `rejected` (a JSON-RPC error), `invalid` (an unreadable answer), `lagging` (the
    /// endpoint has not reached the block asked about), `range` (an `eth_getLogs` the endpoint
    /// refused as too many blocks or too large an answer: a smaller range may succeed).
    pub kind: &'static str,
}
impl Display for RpcError {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(match self.kind {
            "rejected" => "RPC request rejected",
            "invalid" => "Invalid RPC response",
            _ => "RPC unavailable",
        })
    }
}
impl Error for RpcError {}
/// The context of a `range` failure: the largest span the provider said it allows, when its
/// message names one ("up to a 10 block range"). Only that number is kept, never its text.
#[derive(Debug, Clone, Copy)]
pub struct LogRangeRefused {
    pub hint: Option<u64>,
}
impl Display for LogRangeRefused {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str("Log query range refused")
    }
}
impl Error for LogRangeRefused {}
/// The cause to report for a failure: `rpc_<kind>` when the RPC failed, else `None`.
pub fn rpc_cause(error: &anyhow::Error) -> Option<(String, String)> {
    let failure = error.chain().find_map(|e| e.downcast_ref::<RpcError>())?;
    Some((format!("rpc_{}", failure.kind), failure.method.clone()))
}
/// One attempt's failure, before it is retried or reported.
enum Failure {
    Http(StatusCode),
    Transport,
    Timeout,
    Invalid,
    /// Larger than any answer this service reads: asking again returns the same.
    TooLarge,
    Rpc {
        code: i64,
        message: String,
    },
    Revert(&'static str),
}
impl Failure {
    // Some public nodes refuse old logs or lookups of pending transaction
    // hashes. Never treat a refusal as an empty page or a missing receipt.
    fn history_refused(&self, method: &str, chain_id: u64) -> bool {
        let history = match chain_id {
            1 => method == "eth_getLogs",
            8453 => matches!(
                method,
                "eth_getTransactionReceipt" | "eth_getTransactionByHash"
            ),
            _ => false,
        };
        history
            && match self {
                Self::Http(StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS)
                | Self::Rpc {
                    code: 429 | 4444, ..
                } => true,
                Self::Rpc {
                    code: -32005,
                    message,
                } => method != "eth_getLogs" || !log_range_refusal(-32005, message),
                _ => false,
            }
    }

    fn retryable(&self, method: &str) -> bool {
        match self {
            Self::Http(status) => {
                *status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error()
            }
            Self::Transport | Self::Invalid => true,
            Self::Timeout | Self::TooLarge | Self::Revert(_) => false,
            Self::Rpc { code, message } => retryable_rpc_error(method, *code, message),
        }
    }
    fn kind(&self, method: &str) -> &'static str {
        let logs = method == "eth_getLogs";
        match self {
            // A log query refused for its size: by HTTP 413, by an answer over the read limit, or
            // by the provider's range error. Halving the range is the answer.
            Self::Http(status) if logs && *status == StatusCode::PAYLOAD_TOO_LARGE => "range",
            Self::TooLarge if logs => "range",
            Self::Rpc { code, message } if logs && log_range_refusal(*code, message) => "range",
            Self::Http(_) | Self::Transport => "unavailable",
            Self::Timeout => "timeout",
            Self::Invalid | Self::TooLarge => "invalid",
            Self::Rpc { message, .. } if lagging(message) => "lagging",
            Self::Rpc { .. } => "rejected",
            Self::Revert(_) => "revert",
        }
    }
}
/// Whether a provider refused an `eth_getLogs` for its block range or its answer's size, rather
/// than rate limiting it: -32005 "limit exceeded" and "query returned more than 10000 results",
/// -32602 "block range too large", and Alchemy's "up to a 10 block range" under any code. A rate
/// limit says rate, capacity or per second, and is retried as one.
pub(crate) fn log_range_refusal(code: i64, message: &str) -> bool {
    let text = message.to_lowercase();
    let rate = [
        "rate",
        "per second",
        "capacity",
        "too many requests",
        "throughput",
        "compute units",
    ]
    .iter()
    .any(|word| text.contains(word));
    if rate {
        return false;
    }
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
    size || code == -32005 || code == -32602
}
/// The largest span a range refusal names, as in Alchemy's "up to a 10 block range" or "up to a
/// 2K block range".
pub(crate) fn log_range_hint(message: &str) -> Option<u64> {
    let text = message.to_lowercase();
    let rest = &text[text.find("up to a ")? + "up to a ".len()..];
    let word = rest.split_whitespace().next()?.trim_end_matches(',');
    let (digits, scale) = match word.strip_suffix('k') {
        Some(digits) => (digits, 1000),
        None => (word, 1),
    };
    let blocks = digits
        .replace(',', "")
        .parse::<u64>()
        .ok()?
        .checked_mul(scale)?;
    (rest.contains("block") && blocks > 0).then_some(blocks)
}
/// An endpoint behind the block asked about: a load-balanced backend that has not seen it yet.
fn lagging(message: &str) -> bool {
    let message = message.to_lowercase();
    [
        "header not found",
        "block not found",
        "unknown block",
        "beyond head",
        "not yet available",
    ]
    .iter()
    .any(|marker| message.contains(marker))
}
/// JSON-RPC errors that a moment later may not recur: a rate limit (-32005), an internal error
/// (-32603), and a backend that has not reached the block. A revert never reaches here. A log
/// query's limit error asks for a smaller range, which its caller makes, not the same one again.
pub(crate) fn retryable_rpc_error(method: &str, code: i64, message: &str) -> bool {
    match code {
        -32005 => method != "eth_getLogs",
        // A load-balanced Sepolia endpoint can alternate between pruned and full
        // history nodes. Retry the identical log query within the usual deadline.
        4444 => method == "eth_getLogs",
        -32603 | 429 => true,
        _ => lagging(message),
    }
}
#[derive(Debug)]
pub struct SimulationRevert(pub &'static str);
impl Display for SimulationRevert {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        write!(f, "Transaction simulation reverted: {}", self.0)
    }
}
impl Error for SimulationRevert {}

fn known_revert(error: &anyhow::Error) -> Option<&'static str> {
    let reason = error.downcast_ref::<SimulationRevert>()?.0;
    (reason != "ContractReverted").then_some(reason)
}
/// The known contract error a revert names (`errors::name`), else `ContractReverted`. Arbitrary
/// revert bytes and provider text are never exposed.
fn revert_reason(error: &Value) -> &'static str {
    super::errors::name(error["data"].as_str())
}
/// How a sent transaction ended, as far as its receipt shows.
pub enum Mined {
    Succeeded(Value),
    /// Mined and failed: it moved nothing but gas.
    Reverted(Value),
    /// No receipt yet. It may still be mined, or be dropped and sent again.
    Unconfirmed,
}
#[derive(Clone)]
pub struct Head {
    pub number: u64,
    pub timestamp: u64,
    pub hash: String,
    /// The signing cap: twice the next block's base fee plus the tip.
    pub max_fee: U256,
    /// The tip transactions are signed with and quoted at: the median recent blocks paid
    /// (`quote::median_tip`), else `eth_maxPriorityFeePerGas`.
    pub priority: U256,
    /// This block's base fee.
    pub base_fee: U256,
    /// The next block's base fee, from `eth_feeHistory`.
    pub next_base_fee: U256,
}
/// A simulated call: the gas limit it needs, and the gas it uses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Simulation {
    /// `eth_estimateGas`: the least gas limit the call succeeds with, which signing pads.
    pub estimate: u64,
    /// What the call uses, after refunds, as its receipt would report: the fee check prices this
    /// against the measured gas a quote charged.
    pub gas_used: u64,
}
/// `eth_createAccessList` reports the gas used with its list applied. Without the list, each
/// address and storage key it names is accessed cold once, at 100 gas more than listing it
/// (2,600 against 2,400 + 100 for an address, 2,100 against 1,900 + 100 for a key).
pub fn gas_used_without_list(listed: &Value) -> Option<u64> {
    let used = number(&listed["gasUsed"]).ok()?;
    let entries = listed["accessList"]
        .as_array()?
        .iter()
        .map(|entry| 1 + entry["storageKeys"].as_array().map_or(0, Vec::len) as u64)
        .sum::<u64>();
    used.checked_add(entries.checked_mul(100)?)
}
impl Head {
    /// This block's number for block and fee history reads, access lists and
    /// gas estimates on routes that use a numeric tag.
    pub fn tag(&self) -> String {
        format!("0x{:x}", self.number)
    }
    /// A state read at this block, by its hash (EIP-1898). A load-balanced backend that has not
    /// seen the block refuses the read, and it is retried, rather than answering for another.
    pub fn at(&self) -> Value {
        json!({ "blockHash": self.hash })
    }
}
impl Rpc {
    pub fn new() -> Result<Self> {
        Self::at(env::var("SEAL_RPC_URL")?)
    }
    pub fn at(url: String) -> Result<Self> {
        let parsed = Url::parse(&url)?;
        ensure!(
            parsed.scheme() == "https"
                || (parsed.scheme() == "http"
                    && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"))),
            "A secure RPC endpoint is required"
        );
        let limiter = Limiter::configured(&parsed)?;
        Self::with_limiter(url, limiter)
    }
    pub fn with_limiter(url: String, limiter: Limiter) -> Result<Self> {
        Self::build(
            url,
            limiter,
            RPC_DEADLINE,
            reference_gas::Reference::configured(),
            Policy::default(),
        )
    }
    /// A single endpoint with its own rate limit and deadline. Signed private submissions
    /// disable redirects so the request body stays with the configured operator.
    pub fn endpoint(url: String, deadline: Duration, redirects: Policy) -> Result<Self> {
        let parsed = Url::parse(&url)?;
        ensure!(
            parsed.scheme() == "https"
                || (parsed.scheme() == "http"
                    && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"))),
            "A secure RPC endpoint is required"
        );
        Self::build(
            url,
            Limiter::new(2.0, 4.0),
            deadline,
            reference_gas::Reference::new(Vec::new()),
            redirects,
        )
    }
    /// A client whose mainnet gas price comes from `mainnet`, for tests.
    #[cfg(test)]
    pub fn with_mainnet(url: String, mainnet: Vec<String>) -> Result<Self> {
        Self::build(
            url,
            Limiter::new(0.0, 1.0),
            RPC_DEADLINE,
            reference_gas::Reference::new(mainnet),
            Policy::default(),
        )
    }
    fn build(
        url: String,
        limiter: Limiter,
        deadline: Duration,
        mainnet: reference_gas::Reference,
        redirects: Policy,
    ) -> Result<Self> {
        Ok(Self {
            shared: Arc::new(Shared {
                primary: Endpoint {
                    client: Client::builder()
                        .timeout(deadline)
                        .redirect(redirects)
                        .build()?,
                    url,
                },
                history: None,
                next: AtomicU64::new(1),
                limiter,
                deadline,
                verified: Mutex::new(None),
                checking: tokio::sync::Mutex::new(()),
                head_checked: Mutex::new(None),
                feed_rounds: Mutex::new(BTreeMap::new()),
                blocks: watch::channel(0).0,
                last_head: Mutex::new(None),
                validations: Mutex::default(),
                failed_simulations: Mutex::default(),
                log_span: Mutex::new(LogSpan::default()),
                mainnet,
            }),
            priority: Priority::Foreground,
        })
    }
    pub fn url(&self) -> &str {
        &self.shared.primary.url
    }
    /// Configure only the stock worker, before its first clone. Public history
    /// reads may use the approved gateways, without following redirects.
    pub(crate) fn with_history_fallbacks(mut self, chain_id: u64, urls: Vec<&str>) -> Result<Self> {
        let shared =
            Arc::get_mut(&mut self.shared).ok_or_else(|| anyhow::anyhow!("RPC already in use"))?;
        let client = Client::builder().redirect(Policy::none()).build()?;
        shared.history = Some(History {
            chain_id,
            endpoints: urls
                .into_iter()
                .map(|url| Endpoint {
                    url: url.into(),
                    client: client.clone(),
                })
                .collect(),
        });
        Ok(self)
    }
    /// Ethereum mainnet's gas price now (`reference_gas`): None when no mainnet endpoint gives it.
    pub async fn mainnet_gas(&self) -> Option<reference_gas::Reading> {
        self.shared.mainnet.read().await
    }
    /// One request to the mainnet gas endpoints (`reference_gas`), the first that answers it.
    pub async fn mainnet_request(&self, method: &str, params: Value) -> Option<Value> {
        self.shared.mainnet.request(method, params).await
    }
    /// The same client, for reads nothing waits on: they yield to foreground requests.
    pub fn background(&self) -> Self {
        Self {
            shared: self.shared.clone(),
            priority: Priority::Background,
        }
    }
    /// The newest block number seen. It changes when a head read or the block watch sees a
    /// newer block.
    pub fn blocks(&self) -> watch::Receiver<u64> {
        self.shared.blocks.subscribe()
    }
    /// The newest head read: its block number and timestamp.
    pub fn last_head(&self) -> Option<(u64, u64)> {
        self.shared
            .last_head
            .lock()
            .expect("head mutex")
            .as_ref()
            .map(|(height, timestamp, _)| (*height, *timestamp))
    }
    /// A block announcement or an observed replacement at the same height
    /// invalidates a public snapshot, even before the background refresh.
    pub(crate) fn still_current(&self, head: &Head) -> bool {
        *self.shared.blocks.borrow() <= head.number
            && self
                .shared
                .last_head
                .lock()
                .expect("head mutex")
                .as_ref()
                .is_some_and(|(height, _, hash)| *height == head.number && *hash == head.hash)
    }
    pub(crate) fn saw_block(&self, number: u64) {
        self.shared.blocks.send_if_modified(|newest| {
            let newer = number > *newest;
            if newer {
                *newest = number;
            }
            newer
        });
    }
    /// Polls the block number every `every`, so whatever waits on `blocks` wakes on each new
    /// block. One request per poll, at background priority.
    pub async fn watch_blocks(self, every: Duration) {
        let rpc = self.background();
        loop {
            if let Ok(number) = rpc
                .request("eth_blockNumber", json!([]))
                .await
                .and_then(|value| self::number(&value))
            {
                rpc.saw_block(number);
            }
            tokio::time::sleep(every).await;
        }
    }
    /// The span this endpoint's log queries use now.
    #[cfg(test)]
    pub fn log_span(&self) -> LogSpan {
        *self.shared.log_span.lock().expect("log span")
    }
    /// `eth_getLogs` for `filter` (without `fromBlock` and `toBlock`) over blocks `from` to `to`,
    /// in spans this endpoint accepts. `found` receives each span's logs and its last block, in
    /// order. Only a refusal for size shrinks the span, which every later query keeps; any other
    /// failure is returned at once.
    pub async fn logs_each(
        &self,
        filter: &Value,
        from: u64,
        to: u64,
        mut found: impl FnMut(&[Value], u64) -> Result<()>,
    ) -> Result<()> {
        let mut from = from;
        while from <= to {
            let span = self.shared.log_span.lock().expect("log span").next(now());
            let end = to.min(from.saturating_add(span - 1));
            let asked = end - from + 1;
            let mut query = filter.clone();
            query["fromBlock"] = json!(format!("{from:#x}"));
            query["toBlock"] = json!(format!("{end:#x}"));
            match self.request("eth_getLogs", json!([query])).await {
                Ok(logs) => {
                    let logs = logs
                        .as_array()
                        .ok_or_else(|| anyhow::anyhow!("Invalid logs"))?;
                    found(logs, end)?;
                    self.learned(|span| {
                        span.succeeded(asked);
                        true
                    });
                    from = end + 1;
                }
                Err(error) => {
                    let Some(refusal) = error.downcast_ref::<LogRangeRefused>().copied() else {
                        return Err(error);
                    };
                    if !self.learned(|span| span.refused(asked, refusal.hint, now())) {
                        return Err(error);
                    }
                }
            }
        }
        Ok(())
    }
    /// Every log of `filter` over blocks `from` to `to`, as `logs_each` reads them.
    pub async fn logs(&self, filter: &Value, from: u64, to: u64) -> Result<Vec<Value>> {
        let mut all = Vec::new();
        self.logs_each(filter, from, to, |logs, _| {
            all.extend_from_slice(logs);
            Ok(())
        })
        .await?;
        Ok(all)
    }
    /// Applies `change` to the learned span, saying so when the span or its ceiling moved.
    fn learned(&self, change: impl FnOnce(&mut LogSpan) -> bool) -> bool {
        let mut span = self.shared.log_span.lock().expect("log span");
        let before = *span;
        let applied = change(&mut span);
        let after = *span;
        drop(span);
        METRICS.log_span(after.span, after.refused);
        if (after.span, after.refused) != (before.span, before.refused) {
            crate::runtime::direct::log(
                "rpc log span learned",
                json!({"spanBlocks":after.span,"refusedBlocks":after.refused}),
            );
        }
        applied
    }
    pub async fn request(&self, method: &str, params: Value) -> Result<Value> {
        let started = Instant::now();
        let result = self.attempts(method, params).await;
        METRICS.rpc(
            method,
            started.elapsed(),
            result.as_ref().err().map(|error| {
                if error.is::<SimulationRevert>() {
                    "revert"
                } else {
                    error
                        .downcast_ref::<RpcError>()
                        .map_or("invalid", |e| e.kind)
                }
            }),
        );
        result
    }
    /// One request, retried after a rate limit, a server error, a dropped connection or a backend
    /// that is behind, all within `RPC_DEADLINE`. Public and free-tier endpoints refuse bursts,
    /// and one refusal should not fail an action. A revert is an answer and is never retried.
    async fn attempts(&self, method: &str, params: Value) -> Result<Value> {
        let priority = if method == "eth_sendRawTransaction" {
            Priority::Foreground
        } else {
            self.priority
        };
        let limiter = &self.shared.limiter;
        let deadline = Instant::now() + self.shared.deadline;
        tokio::time::timeout_at(deadline, limiter.acquire(priority))
            .await
            .map_err(|_| RpcError {
                method: method.into(),
                kind: "timeout",
            })?;
        let id = self.shared.next.fetch_add(1, Ordering::Relaxed);
        let body = json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params});
        let mut attempt = 0;
        let mut history = self.shared.history.as_ref();
        loop {
            let mut failure = match self
                .shared
                .primary
                .attempt(method, id, &body, deadline)
                .await
            {
                Ok(value) => return Ok(value),
                Err(failure) => failure,
            };
            // Try the backup list once, on the first refusal even if an earlier
            // attempt hit a transient transport or server error.
            if let Some(history) = history.take_if(|h| failure.history_refused(method, h.chain_id))
            {
                failure = match self
                    .history_read(history, method, id, &body, deadline, failure)
                    .await
                {
                    Ok(value) => return Ok(value),
                    Err(error) => error,
                };
            }
            if let Failure::Revert(reason) = failure {
                return Err(SimulationRevert(reason).into());
            }
            let pause = RPC_RETRIES.get(attempt).copied();
            let retry = failure.retryable(method)
                && pause.is_some_and(|pause| Instant::now() + pause < deadline);
            if !retry {
                let kind = failure.kind(method);
                let error = RpcError {
                    method: method.into(),
                    kind,
                };
                if kind == "range" {
                    let hint = match &failure {
                        Failure::Rpc { message, .. } => log_range_hint(message),
                        _ => None,
                    };
                    return Err(anyhow::Error::new(error).context(LogRangeRefused { hint }));
                }
                return Err(error.into());
            }
            METRICS.rpc_retry(method);
            tokio::time::sleep(pause.unwrap_or_default()).await;
            attempt += 1;
            if tokio::time::timeout_at(deadline, limiter.acquire(priority))
                .await
                .is_err()
            {
                return Err(RpcError {
                    method: method.into(),
                    kind: "timeout",
                }
                .into());
            }
        }
    }
    /// A refusal is rare. Verify the backup chain before disclosing the
    /// requested range or hash. All attempts spend the caller's existing
    /// request budget and deadline. Pass range limits back to logs_each so
    /// that it can shrink the page and retry from the same block.
    async fn history_read(
        &self,
        history: &History,
        method: &str,
        id: u64,
        body: &Value,
        deadline: Instant,
        mut failure: Failure,
    ) -> Result<Value, Failure> {
        for (index, endpoint) in history.endpoints.iter().enumerate() {
            // Reserve time for the next gateway if the first one stalls.
            let now = Instant::now();
            let remaining = (history.endpoints.len() - index) as u32;
            let until = now + deadline.saturating_duration_since(now) / remaining;
            let take =
                || tokio::time::timeout_at(until, self.shared.limiter.acquire(self.priority));
            if take().await.is_err() {
                continue;
            }
            let check_id = self.shared.next.fetch_add(1, Ordering::Relaxed);
            let check = json!({"jsonrpc":"2.0","id":check_id,"method":"eth_chainId","params":[]});
            let Ok(chain) = endpoint
                .attempt("eth_chainId", check_id, &check, until)
                .await
            else {
                continue;
            };
            if number(&chain).ok() != Some(history.chain_id) || take().await.is_err() {
                continue;
            }
            METRICS.rpc_retry(method);
            let value = match endpoint.attempt(method, id, body, until).await {
                Ok(value) => value,
                Err(error) => {
                    if error.kind(method) == "range" {
                        failure = error;
                    }
                    continue;
                }
            };
            let expected = &body["params"][0];
            let matches = match method {
                "eth_getLogs" => value.is_array(),
                "eth_getTransactionReceipt" => {
                    value.is_null() || value["transactionHash"] == *expected
                }
                "eth_getTransactionByHash" => value.is_null() || value["hash"] == *expected,
                _ => false,
            };
            if matches {
                return Ok(value);
            }
        }
        Err(failure)
    }
}

impl Endpoint {
    async fn attempt(
        &self,
        method: &str,
        id: u64,
        body: &Value,
        deadline: Instant,
    ) -> std::result::Result<Value, Failure> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(Failure::Timeout);
        }
        let read = async {
            let response = match self
                .client
                .post(&self.url)
                .timeout(remaining)
                .json(body)
                .send()
                .await
            {
                Ok(response) if response.status().is_success() => response,
                Ok(response) => return Err(Failure::Http(response.status())),
                Err(error) if error.is_timeout() => return Err(Failure::Timeout),
                Err(_) => return Err(Failure::Transport),
            };
            let mut response = response;
            let mut bytes = Vec::new();
            loop {
                match response.chunk().await {
                    Ok(Some(chunk)) if bytes.len() + chunk.len() <= 2_097_152 => {
                        bytes.extend_from_slice(&chunk)
                    }
                    Ok(Some(_)) => return Err(Failure::TooLarge),
                    Ok(None) => break,
                    Err(error) if error.is_timeout() => return Err(Failure::Timeout),
                    Err(_) => return Err(Failure::Transport),
                }
            }
            Ok(bytes)
        };
        let bytes = tokio::time::timeout_at(deadline, read)
            .await
            .map_err(|_| Failure::Timeout)??;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| Failure::Invalid)?;
        if value["id"] != id {
            return Err(Failure::Invalid);
        }
        let error = &value["error"];
        if ["eth_call", "eth_estimateGas"].contains(&method)
            && (error["code"] == 3
                || error["message"]
                    .as_str()
                    .is_some_and(|s| s.to_lowercase().contains("execution reverted")))
        {
            return Err(Failure::Revert(revert_reason(error)));
        }
        if value.get("error").is_some() {
            return Err(Failure::Rpc {
                code: error["code"].as_i64().unwrap_or_default(),
                message: error["message"].as_str().unwrap_or_default().to_owned(),
            });
        }
        value.get("result").cloned().ok_or(Failure::Invalid)
    }
}
impl Rpc {
    /// Waits up to `seconds` for the receipt of `hash`.
    pub async fn mined(&self, hash: B256, seconds: u64) -> Mined {
        let until = now() + seconds;
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let receipt = self
                .request("eth_getTransactionReceipt", json!([hash]))
                .await
                .unwrap_or(Value::Null);
            if !receipt.is_null() {
                return if number(&receipt["status"]).is_ok_and(|status| status == 1) {
                    Mined::Succeeded(receipt)
                } else {
                    Mined::Reverted(receipt)
                };
            }
            if now() >= until {
                return Mined::Unconfirmed;
            }
        }
    }
    pub async fn call<C: SolCall>(&self, to: Address, call: C, head: &Head) -> Result<C::Return> {
        let value = self.request("eth_call", json!([{"to":to,"data":format!("0x{}", hex::encode(call.abi_encode()))}, head.at()])).await?;
        Ok(C::abi_decode_returns(&crypto::decode(
            value
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Invalid call result"))?,
        )?)?)
    }
    /// Share one hash-pinned validation across local and peer publications.
    /// The complete ABI input binds both nullifiers, terms and proof. A failure
    /// on one input must not suppress another proof that mentions the same note.
    pub(crate) async fn validate_intent(
        &self,
        adapter: Address,
        call: validateCall,
        head: &Head,
    ) -> Result<B256> {
        let key = (adapter, keccak256(call.abi_encode()));
        let slot = {
            let mut cache = self.shared.validations.lock().expect("intent validations");
            let entries = cache.at(head);
            if entries.len() < MAX_BLOCK_CHECKS {
                entries.entry(key).or_default().clone()
            } else {
                entries.get(&key).cloned().unwrap_or_default()
            }
        };
        let outcome = slot
            .get_or_try_init(|| async {
                match self.call(adapter, call, head).await {
                    Ok(validated) => Ok(Ok(validated.id)),
                    Err(error) => match known_revert(&error) {
                        Some(name) => Ok(Err(name)),
                        None => Err(error),
                    },
                }
            })
            .await?;
        (*outcome).map_err(|reason| SimulationRevert(reason).into())
    }

    pub async fn head(&self, config: &Config) -> Result<Head> {
        // The chain and the pool's registered positions cannot change under a deployment: a
        // confirmation holds for a while, so a head read is two calls, not one per position.
        let identity = format!(
            "{}|{:?}|{:?}",
            config.chain_id,
            config.pool,
            config
                .positions
                .iter()
                .map(|position| (position.id, position.token, position.mode_number()))
                .collect::<Vec<_>>()
        );
        let confirmed = self.shared.head_checked.lock().ok().is_some_and(|checked| {
            checked
                .as_ref()
                .is_some_and(|(seen, at)| *seen == identity && at.elapsed() < DEPLOYMENT_RECHECK)
        });
        if !confirmed {
            ensure!(
                number(&self.request("eth_chainId", json!([])).await?)? == config.chain_id,
                "Wrong RPC chain"
            );
        }
        let block = self
            .request("eth_getBlockByNumber", json!(["latest", false]))
            .await?;
        let timestamp = number(&block["timestamp"])?;
        ensure!(
            timestamp <= now() + 30
                && now().saturating_sub(timestamp) <= config.max_block_age_seconds,
            "Stale RPC head"
        );
        let mut head = Head {
            number: number(&block["number"])?,
            timestamp,
            hash: block["hash"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Missing block hash"))?
                .to_owned(),
            max_fee: U256::ZERO,
            priority: U256::ZERO,
            base_fee: quantity(&block["baseFeePerGas"])?,
            next_base_fee: U256::ZERO,
        };
        self.saw_block(head.number);
        // One history of recent blocks gives the next base fee and the tip they paid. A quote
        // charges that tip and signing sends it: the node's own suggestion can be far lower.
        let history = self.request(
            "eth_feeHistory",
            json!([
                format!("0x{:x}", quote::FEE_HISTORY_BLOCKS),
                head.tag(),
                [quote::TIP_PERCENTILE]
            ]),
        );
        // Base advances quickly. Check the sequencer at this same block
        // alongside the fee history, before accepting either answer.
        let history = if config.chain_id == 8453 {
            let feed = config
                .sequencer_uptime_feed
                .ok_or_else(|| anyhow::anyhow!("Missing sequencer oracle"))?;
            let (history, round) =
                tokio::try_join!(history, self.call(feed, latestRoundDataCall {}, &head))?;
            let started: u64 = round.startedAt.try_into()?;
            ensure!(
                round.answer.is_zero()
                    && started > 0
                    && head.timestamp.saturating_sub(started) > 3600,
                "Sequencer unavailable or in recovery grace period"
            );
            history
        } else {
            history.await?
        };
        head.next_base_fee = quote::next_base_fee(config.chain_id, &head, &history)?;
        head.priority = match quote::median_tip(&history)? {
            Some(tip) => tip,
            None => quantity(&self.request("eth_maxPriorityFeePerGas", json!([])).await?)?,
        };
        let base_part = head
            .next_base_fee
            .checked_mul(U256::from(2))
            .ok_or_else(|| anyhow::anyhow!("Gas price overflow"))?;
        let cap = uint(&config.max_fee_per_gas_wei)?;
        ensure!(base_part <= cap, "Gas price exceeds policy");
        // The policy bounds what this relayer pays. A paid tip above what it leaves is capped
        // rather than failing the head: on Sepolia wallets tip about 1 gwei over a base fee
        // of tens of wei, so the median tip alone can sit a few wei above a 1 gwei cap.
        head.priority = head.priority.min(cap - base_part);
        // Sepolia wallets tip about 1 gwei by default, so the paid median is too. Test fees
        // priced at that are far above what mines: a Sepolia tip is held to 0.05 gwei.
        if config.chain_id == SEPOLIA {
            head.priority = head.priority.min(U256::from(SEPOLIA_MAX_TIP_WEI));
        }
        head.max_fee = quote::add(base_part, head.priority)?;
        if !confirmed {
            use crate::domain::abi::SealPool;
            for position in &config.positions {
                let id = position.id();
                ensure!(
                    self.call(
                        config.pool,
                        SealPool::positionIdCall {
                            token: position.token,
                            mode: U256::from(position.mode_number()),
                        },
                        &head
                    )
                    .await?
                        == id
                        && self
                            .call(config.pool, SealPool::registeredCall(id), &head)
                            .await?,
                    "Wrong pool position"
                );
            }
            if let Ok(mut checked) = self.shared.head_checked.lock() {
                *checked = Some((identity, Instant::now()));
            }
        }
        if let Ok(mut last) = self.shared.last_head.lock()
            && last
                .as_ref()
                .is_none_or(|(number, _, _)| *number <= head.number)
        {
            *last = Some((head.number, head.timestamp, head.hash.clone()));
        }
        Ok(head)
    }
    /// The executable nonce at the simulation block and the node's current pending count.
    pub async fn executor_nonces(&self, config: &Config, head: &Head) -> Result<(u64, u64)> {
        let (latest, pending) = tokio::try_join!(
            self.request(
                "eth_getTransactionCount",
                json!([config.executor, head.at()])
            ),
            self.request(
                "eth_getTransactionCount",
                json!([config.executor, "pending"])
            ),
        )?;
        Ok((number(&latest)?, number(&pending)?))
    }
    async fn feed_round(&self, address: Address, head: &Head) -> Result<FeedRound> {
        if let Some(round) = self
            .shared
            .feed_rounds
            .lock()
            .unwrap()
            .get(&address)
            .filter(|(hash, _)| hash == &head.hash)
            .map(|(_, round)| *round)
        {
            return Ok(round);
        }
        let (round, decimals) = tokio::try_join!(
            self.call(address, latestRoundDataCall {}, head),
            self.call(address, decimalsCall {}, head),
        )?;
        ensure!(
            round.answer.is_positive() && round.answeredInRound >= round.roundId && decimals <= 18,
            "Stale asset valuation"
        );
        let observed = FeedRound {
            value: round
                .answer
                .into_raw()
                .checked_mul(U256::from(10).pow(U256::from(18 - decimals)))
                .ok_or_else(|| anyhow::anyhow!("Price overflow"))?,
            decimals,
            updated: round.updatedAt.try_into()?,
        };
        self.shared
            .feed_rounds
            .lock()
            .unwrap()
            .insert(address, (head.hash.clone(), observed));
        Ok(observed)
    }
    pub async fn price(&self, feeds: &[Feed], head: &Head) -> Result<U256> {
        Ok(self.valuation(feeds, head).await?.value)
    }
    pub async fn valuation(&self, feeds: &[Feed], head: &Head) -> Result<Valuation> {
        ensure!(
            !feeds.is_empty() && feeds.len() <= 3,
            "Missing asset valuation"
        );
        let unit = U256::from(10).pow(U256::from(18));
        let mut price = unit;
        let mut updated = head.timestamp;
        for feed in feeds {
            let round = self.feed_round(feed.address, head).await?;
            ensure!(
                round.decimals == feed.decimals
                    && round.updated > 0
                    && round.updated <= head.timestamp
                    && head.timestamp - round.updated <= feed.max_age_seconds,
                "Stale asset valuation"
            );
            updated = updated.min(round.updated);
            price = price
                .checked_mul(round.value)
                .ok_or_else(|| anyhow::anyhow!("Price overflow"))?
                / unit;
        }
        ensure!(!price.is_zero(), "Invalid asset valuation");
        Ok(Valuation {
            value: price,
            updated,
        })
    }
    /// What `gas` costs at the signing cap: execution, and on Base the L1 data and operator fees.
    pub async fn costs(
        &self,
        config: &Config,
        head: &Head,
        gas: u64,
        bytes: u64,
    ) -> Result<(U256, U256, U256)> {
        self.costs_at(config, head, head.max_fee, gas, bytes).await
    }
    /// `costs` with execution priced at `price` per gas instead of the signing cap.
    pub async fn costs_at(
        &self,
        config: &Config,
        head: &Head,
        price: U256,
        gas: u64,
        bytes: u64,
    ) -> Result<(U256, U256, U256)> {
        let ((execution, operator), l1) =
            tokio::try_join!(self.gas_cost_at(config, head, price, gas), async {
                if config.chain_id != 8453 {
                    return Ok(U256::ZERO);
                }
                let oracle = config
                    .gas_price_oracle
                    .ok_or_else(|| anyhow::anyhow!("Missing L2 oracle"))?;
                self.call(
                    oracle,
                    getL1FeeUpperBoundCall {
                        size: U256::from(bytes),
                    },
                    head,
                )
                .await
            })?;
        Ok((execution, l1, operator))
    }

    /// Costs that depend on the gas used. Base's L1 data fee depends only
    /// on the byte count at this block and can be shared across gas amounts.
    pub(crate) async fn gas_cost_at(
        &self,
        config: &Config,
        head: &Head,
        price: U256,
        gas: u64,
    ) -> Result<(U256, U256)> {
        let execution = U256::from(gas)
            .checked_mul(price)
            .ok_or_else(|| anyhow::anyhow!("Gas cost overflow"))?;
        let operator = if config.chain_id == 8453 {
            let oracle = config
                .gas_price_oracle
                .ok_or_else(|| anyhow::anyhow!("Missing L2 oracle"))?;
            self.call(
                oracle,
                getOperatorFeeCall {
                    gasUsed: U256::from(gas),
                },
                head,
            )
            .await?
        } else {
            U256::ZERO
        };
        Ok((execution, operator))
    }
    /// `batch` is the action count the gas cap allows for: 1 for a relayed proof.
    pub async fn simulate(
        &self,
        config: &Config,
        to: Address,
        data: &Bytes,
        head: &Head,
        batch: u64,
    ) -> Result<Simulation> {
        ensure!(
            to == config.pool
                || Some(to) == config.deposit_adapter
                || Some(to) == config.convert_adapter
                || config.rfq.as_ref().is_some_and(|rfq| rfq.adapter == to),
            "Unconfigured transaction target"
        );
        // One proof per transaction; the market's settlements may carry a few.
        ensure!((1..=8).contains(&batch), "Invalid batch size");
        let gas = config
            .action_gas
            .values()
            .copied()
            .max()
            .and_then(|gas| gas.checked_mul(batch))
            .ok_or_else(|| anyhow::anyhow!("Missing gas cap"))?;
        let tx = json!({"from": config.executor, "to": to, "data":data, "value":"0x0", "gas":format!("0x{gas:x}")});
        self.canonical(head).await?;
        // A prior hash-pinned eth_call revert is sufficient to refuse this
        // exact request. Estimates and access lists use a block number, so
        // their failures never populate the cache. Always simulate success anew.
        let key = (config.executor, to, gas, keccak256(data));
        if let Some(&name) = self
            .shared
            .failed_simulations
            .lock()
            .expect("failed simulations")
            .at(head)
            .get(&key)
        {
            return Err(SimulationRevert(name).into());
        }
        // The three reads are independent, so they run at once. The call binds the block by hash;
        // estimates and access lists take a number, and the canonical checks bind them.
        let (called, estimated, listed) = tokio::join!(
            self.request("eth_call", json!([tx, head.at()])),
            self.request("eth_estimateGas", json!([tx, head.tag()])),
            self.request("eth_createAccessList", json!([tx, head.tag()])),
        );
        if let Err(error) = called {
            if let Some(name) = known_revert(&error) {
                let mut cache = self
                    .shared
                    .failed_simulations
                    .lock()
                    .expect("failed simulations");
                let entries = cache.at(head);
                if entries.len() < MAX_BLOCK_CHECKS {
                    entries.insert(key, name);
                }
            }
            return Err(error);
        }
        let estimate = number(&estimated?)?;
        // The gas the call uses, as a receipt and the measured gas count it. A node without
        // `eth_createAccessList` leaves the estimate, which only makes the fee check stricter.
        let gas_used = match listed {
            Ok(listed) => gas_used_without_list(&listed).unwrap_or(estimate),
            Err(_) => estimate,
        }
        .min(estimate);
        self.canonical(head).await?;
        Ok(Simulation { estimate, gas_used })
    }
    /// Confirms `head` is still the chain's block at its number. A backend that has not reached it
    /// answers no block and is asked again; a different block fails.
    pub async fn canonical(&self, head: &Head) -> Result<()> {
        for pause in [0, 250, 750] {
            tokio::time::sleep(Duration::from_millis(pause)).await;
            let block = self
                .request("eth_getBlockByNumber", json!([head.tag(), false]))
                .await?;
            if block.is_null() {
                continue;
            }
            ensure!(block["hash"] == head.hash, "Validation block changed");
            return Ok(());
        }
        Err(RpcError {
            method: "eth_getBlockByNumber".into(),
            kind: "lagging",
        }
        .into())
    }
    pub async fn deployment_hashes(
        &self,
        config: &Config,
        head: &Head,
    ) -> Result<BTreeMap<Address, String>> {
        use crate::domain::abi::SealPool;
        // The pool and the four contracts it calls: its proof verifiers and its hasher.
        let mut addresses = vec![
            config.pool,
            self.call(config.pool, SealPool::verifierCall {}, head)
                .await?,
            self.call(config.pool, SealPool::consolidateVerifierCall {}, head)
                .await?,
            self.call(config.pool, SealPool::rootVerifierCall {}, head)
                .await?,
            self.call(config.pool, SealPool::hasherCall {}, head)
                .await?,
        ];
        ensure!(
            !addresses.contains(&Address::ZERO),
            "Invalid verifier deployment"
        );
        // Verify every supplied pin while retaining every dependency discovered above.
        addresses.extend(config.code_hashes.keys().copied());
        addresses.sort();
        addresses.dedup();
        let mut hashes = BTreeMap::new();
        for address in addresses {
            let value = self
                .request("eth_getCode", json!([address, head.at()]))
                .await?;
            let code = crypto::decode(
                value
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("Invalid code"))?,
            )?;
            ensure!(!code.is_empty(), "Missing deployment code");
            hashes.insert(address, format!("{:#x}", keccak256(code)));
        }
        self.canonical(head).await?;
        Ok(hashes)
    }
    /// Passes when the deployment matched its pins within `DEPLOYMENT_RECHECK`, else checks it now.
    /// `keep_deployment_verified` renews a pass before it expires, so requests do not wait.
    pub async fn verify_deployment(&self, config: &Config, head: &Head) -> Result<()> {
        let deployment = deployment_identity(config);
        if self.passed(&deployment) {
            return Ok(());
        }
        // Concurrent requests share one check rather than each making its ninety calls.
        let _checking = self.shared.checking.lock().await;
        if self.passed(&deployment) {
            return Ok(());
        }
        self.check_deployment(config, head, deployment).await
    }
    fn passed(&self, deployment: &str) -> bool {
        self.verified_age(deployment)
            .is_some_and(|age| age < DEPLOYMENT_RECHECK)
    }
    /// How long ago `deployment` last matched its pins.
    fn verified_age(&self, deployment: &str) -> Option<Duration> {
        let verified = self.shared.verified.lock().ok()?;
        verified
            .as_ref()
            .filter(|(checked, _)| checked == deployment)
            .map(|(_, at)| at.elapsed())
    }
    async fn check_deployment(
        &self,
        config: &Config,
        head: &Head,
        deployment: String,
    ) -> Result<()> {
        let checked = match self.deployment_hashes(config, head).await {
            Ok(hashes) if hashes == config.code_hashes => Ok(()),
            Ok(_) => Err(anyhow::anyhow!(
                "Deployment bytecode differs from pinned release"
            )),
            Err(error) => Err(error),
        };
        match &checked {
            Ok(()) => {
                if let Ok(mut verified) = self.shared.verified.lock() {
                    *verified = Some((deployment, Instant::now()));
                }
            }
            Err(error) => {
                // A deployment that no longer matches its pins ends the pass at once. An RPC
                // failure or a block replaced mid-check says nothing about it.
                let transient = error.chain().any(|e| e.is::<RpcError>())
                    || error.to_string() == "Validation block changed";
                if !transient && let Ok(mut verified) = self.shared.verified.lock() {
                    *verified = None;
                }
                crate::runtime::direct::log(
                    "deployment check failed",
                    json!({ "reason": error.to_string() }),
                )
            }
        }
        checked
    }
    /// Renews the deployment check in the background before it expires, so no request waits on
    /// its ninety calls. A failed renewal is retried after half a minute; the last pass still
    /// serves until it expires, and then requests check inline again.
    pub async fn keep_deployment_verified(self, config: Config) {
        let rpc = self.background();
        let deployment = deployment_identity(&config);
        loop {
            let wait = rpc
                .verified_age(&deployment)
                .map_or(Duration::ZERO, |age| DEPLOYMENT_REFRESH.saturating_sub(age));
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
                continue;
            }
            let renewed = async {
                let head = rpc.head(&config).await?;
                let _checking = rpc.shared.checking.lock().await;
                rpc.check_deployment(&config, &head, deployment.clone())
                    .await
            }
            .await;
            if renewed.is_err() {
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        }
    }
}
/// A pass holds only for the same pool, adapters and pins.
fn deployment_identity(config: &Config) -> String {
    format!("{:?}|{:?}", config.pool, config.code_hashes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, extract::State, routing::post};
    use std::collections::VecDeque;

    /// Answers each request with the next scripted reply: an HTTP status and a JSON-RPC body
    /// (`result` or `error`), or a stall. Records every request.
    #[derive(Default)]
    struct Script {
        replies: Mutex<VecDeque<Reply>>,
        seen: Mutex<Vec<Value>>,
    }
    enum Reply {
        Result(Value),
        Error(i64, &'static str),
        Revert(&'static str),
        Status(u16),
        Stall,
    }
    async fn serve(script: Arc<Script>) -> (String, tokio::task::JoinHandle<()>) {
        async fn answer(
            State(script): State<Arc<Script>>,
            Json(request): Json<Value>,
        ) -> axum::response::Response {
            use axum::response::IntoResponse;
            script.seen.lock().unwrap().push(request.clone());
            let reply = script.replies.lock().unwrap().pop_front();
            let id = request["id"].clone();
            match reply.unwrap_or(Reply::Result(json!("0x1"))) {
                Reply::Result(result) => {
                    Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response()
                }
                Reply::Revert(data) => Json(json!({"jsonrpc":"2.0","id":id,
                    "error":{"code":3,"data":data,"message":"execution reverted"}}))
                .into_response(),
                Reply::Error(code, message) => {
                    Json(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}))
                        .into_response()
                }
                Reply::Status(status) => StatusCode::from_u16(status).unwrap().into_response(),
                Reply::Stall => {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    StatusCode::OK.into_response()
                }
            }
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route("/", post(answer)).with_state(script);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, server)
    }
    fn client(url: String, deadline: Duration) -> Rpc {
        let rpc = Rpc::with_limiter(url, Limiter::new(0.0, 1.0)).unwrap();
        let mut shared = Arc::into_inner(rpc.shared).unwrap();
        shared.deadline = deadline;
        Rpc {
            shared: Arc::new(shared),
            priority: Priority::Foreground,
        }
    }

    #[tokio::test]
    async fn base_history_checks_the_chain_and_keeps_the_primary_for_normal_traffic() {
        let primary = Arc::new(Script::default());
        let other = Arc::new(Script::default());
        let base = Arc::new(Script::default());
        let hash = B256::repeat_byte(1);
        let receipt = json!({"transactionHash":hash,"status":"0x1"});
        primary.replies.lock().unwrap().extend([
            Reply::Result(json!("0x2105")),
            Reply::Status(403),
            Reply::Result(receipt.clone()),
            Reply::Status(403),
            Reply::Status(403),
            Reply::Result(json!("0x10")),
        ]);
        other
            .replies
            .lock()
            .unwrap()
            .push_back(Reply::Result(json!("0x1")));
        base.replies
            .lock()
            .unwrap()
            .extend([Reply::Result(json!("0x2105")), Reply::Result(Value::Null)]);
        let (url, a) = serve(primary.clone()).await;
        let (wrong, b) = serve(other.clone()).await;
        let (right, c) = serve(base.clone()).await;
        let rpc = client(url.clone(), RPC_DEADLINE)
            .with_history_fallbacks(8453, vec![&wrong, &right])
            .unwrap();
        assert_eq!(rpc.url(), url);
        assert_eq!(
            rpc.request("eth_chainId", json!([])).await.unwrap(),
            "0x2105"
        );
        let read = "eth_getTransactionReceipt";
        assert!(
            rpc.background()
                .request(read, json!([hash]))
                .await
                .unwrap()
                .is_null()
        );
        assert_eq!(rpc.request(read, json!([hash])).await.unwrap(), receipt);
        for method in ["eth_sendRawTransaction", "eth_call"] {
            assert!(rpc.request(method, json!(["0x00"])).await.is_err());
        }
        assert_eq!(
            rpc.request("eth_blockNumber", json!([])).await.unwrap(),
            "0x10"
        );
        let wrong = other.seen.lock().unwrap();
        assert_eq!(wrong.len(), 1);
        assert_eq!(wrong[0]["method"], "eth_chainId");
        let verified = base.seen.lock().unwrap();
        assert_eq!(verified.len(), 2);
        assert_eq!(verified[0]["method"], "eth_chainId");
        assert_eq!(verified[1], primary.seen.lock().unwrap()[1]);
        a.abort();
        b.abort();
        c.abort();
    }

    #[tokio::test]
    async fn refused_or_mismatched_history_never_becomes_a_missing_transaction() {
        let primary = Arc::new(Script::default());
        let backup = Arc::new(Script::default());
        let hash = B256::repeat_byte(1);
        primary.replies.lock().unwrap().extend([
            Reply::Status(403),
            Reply::Status(403),
            Reply::Result(json!("0x10")),
        ]);
        backup.replies.lock().unwrap().extend([
            Reply::Status(429),
            Reply::Result(json!("0x2105")),
            Reply::Result(json!({"hash":B256::ZERO})),
        ]);
        let (url, a) = serve(primary).await;
        let (fallback, b) = serve(backup.clone()).await;
        let rpc = client(url, RPC_DEADLINE)
            .with_history_fallbacks(8453, vec![&fallback])
            .unwrap();
        for method in ["eth_getTransactionReceipt", "eth_getTransactionByHash"] {
            let error = rpc.request(method, json!([hash])).await.unwrap_err();
            assert_eq!(
                rpc_cause(&error),
                Some(("rpc_unavailable".into(), method.into()))
            );
        }
        assert_eq!(
            rpc.request("eth_blockNumber", json!([])).await.unwrap(),
            "0x10"
        );
        assert_eq!(backup.seen.lock().unwrap().len(), 3);
        a.abort();
        b.abort();
    }

    #[tokio::test]
    async fn ethereum_archive_reads_the_refused_range_without_skipping_blocks() {
        let primary = Arc::new(Script::default());
        let backup = Arc::new(Script::default());
        let log = json!({"blockNumber":"0x12"});
        primary.replies.lock().unwrap().extend([
            Reply::Status(403),
            Reply::Result(json!([])),
            Reply::Status(403),
        ]);
        backup.replies.lock().unwrap().extend([
            Reply::Result(json!("0x1")),
            Reply::Result(json!([log])),
            Reply::Result(json!("0x1")),
            Reply::Status(429),
        ]);
        let (url, a) = serve(primary.clone()).await;
        let (fallback, b) = serve(backup.clone()).await;
        let rpc = client(url, RPC_DEADLINE)
            .with_history_fallbacks(1, vec![&fallback])
            .unwrap();
        let filter = json!({"address":Address::ZERO});
        assert_eq!(rpc.logs(&filter, 10, 100).await.unwrap(), [log]);
        assert!(rpc.logs(&filter, 101, 200).await.unwrap().is_empty());
        assert!(rpc.logs(&filter, 201, 300).await.is_err());
        let seen = backup.seen.lock().unwrap();
        assert_eq!(seen.len(), 4);
        assert_eq!(seen[1], primary.seen.lock().unwrap()[0]);
        assert_eq!(seen[3], primary.seen.lock().unwrap()[2]);
        a.abort();
        b.abort();
    }

    #[tokio::test]
    async fn archive_still_works_after_a_transient_error_and_a_rate_limited_backup() {
        let primary = Arc::new(Script::default());
        let limited = Arc::new(Script::default());
        let archive = Arc::new(Script::default());
        primary.replies.lock().unwrap().extend([
            Reply::Status(503),
            Reply::Error(-32005, "rate limit exceeded"),
        ]);
        limited
            .replies
            .lock()
            .unwrap()
            .push_back(Reply::Status(429));
        archive.replies.lock().unwrap().extend([
            Reply::Result(json!("0x1")),
            Reply::Result(json!([{"blockNumber":"0x12"}])),
        ]);
        let (url, a) = serve(primary.clone()).await;
        let (first, b) = serve(limited.clone()).await;
        let (second, c) = serve(archive.clone()).await;
        let rpc = client(url, RPC_DEADLINE)
            .with_history_fallbacks(1, vec![&first, &second])
            .unwrap();
        let logs = rpc
            .logs(&json!({"address":Address::ZERO}), 10, 100)
            .await
            .unwrap();
        assert_eq!(logs, [json!({"blockNumber":"0x12"})]);
        assert_eq!(limited.seen.lock().unwrap().len(), 1);
        assert_eq!(
            archive.seen.lock().unwrap()[1],
            primary.seen.lock().unwrap()[0]
        );
        a.abort();
        b.abort();
        c.abort();
    }

    #[tokio::test]
    async fn a_stalled_gateway_leaves_time_for_an_archive_with_a_smaller_log_limit() {
        let primary = Arc::new(Script::default());
        let stalled = Arc::new(Script::default());
        let archive = Arc::new(Script::default());
        primary.replies.lock().unwrap().extend([
            Reply::Error(4444, "pruned history unavailable"),
            Reply::Status(403),
            Reply::Status(403),
        ]);
        stalled.replies.lock().unwrap().extend([
            Reply::Stall,
            Reply::Status(429),
            Reply::Status(429),
        ]);
        archive.replies.lock().unwrap().extend([
            Reply::Result(json!("0x1")),
            Reply::Error(-32005, "up to a 10 block range"),
            Reply::Result(json!("0x1")),
            Reply::Result(json!([{"blockNumber":"0x1"}])),
            Reply::Result(json!("0x1")),
            Reply::Result(json!([{"blockNumber":"0x14"}])),
        ]);
        let (url, a) = serve(primary).await;
        let (first, b) = serve(stalled.clone()).await;
        let (second, c) = serve(archive.clone()).await;
        let rpc = client(url, Duration::from_secs(2))
            .with_history_fallbacks(1, vec![&first, &second])
            .unwrap();
        let logs = rpc
            .logs(&json!({"address":Address::ZERO}), 1, 20)
            .await
            .unwrap();
        assert_eq!(
            logs,
            [json!({"blockNumber":"0x1"}), json!({"blockNumber":"0x14"})]
        );
        let seen = archive.seen.lock().unwrap();
        assert_eq!(seen[3]["params"][0]["fromBlock"], "0x1");
        assert_eq!(seen[3]["params"][0]["toBlock"], "0xa");
        assert_eq!(seen[5]["params"][0]["fromBlock"], "0xb");
        assert_eq!(seen[5]["params"][0]["toBlock"], "0x14");
        a.abort();
        b.abort();
        c.abort();
    }

    fn head() -> Head {
        Head {
            number: 16,
            timestamp: now(),
            hash: format!("0x{}", "ab".repeat(32)),
            max_fee: U256::from(3),
            priority: U256::from(1),
            base_fee: U256::from(1),
            next_base_fee: U256::from(1),
        }
    }

    #[test]
    fn only_complete_receipts_replace_the_gas_reservation() {
        let mut receipt = json!({"gasUsed":"0x14", "effectiveGasPrice":"0x3"});
        assert_eq!(receipt_fee(1, &receipt), Some(U256::from(60)));
        assert_eq!(receipt_fee(8453, &receipt), None);
        receipt["l1Fee"] = json!("0x2");
        assert_eq!(receipt_fee(8453, &receipt), Some(U256::from(62)));
        receipt["operatorFeeConstant"] = json!("0x1");
        assert_eq!(receipt_fee(8453, &receipt), None);
        assert_eq!(receipt_fee(1, &json!({"gasUsed": "0x1"})), None);
    }

    #[test]
    fn retries_rate_limits_internal_errors_and_lagging_backends_but_not_other_errors() {
        for (code, message) in [
            (-32005, "limit exceeded"),
            (-32603, "internal error"),
            (-32000, "header not found"),
            (-32000, "request beyond head block: requested 17, head 16"),
            (-32001, "unknown block"),
            (
                429,
                "Your app has exceeded its compute units per second capacity",
            ),
        ] {
            assert!(retryable_rpc_error("eth_call", code, message), "{message}");
        }
        for (code, message) in [
            (-32000, "nonce too low"),
            (-32602, "invalid argument"),
            (-32601, "the method eth_foo does not exist"),
            (-32000, "insufficient funds for gas * price + value"),
        ] {
            assert!(!retryable_rpc_error("eth_call", code, message), "{message}");
        }
        // A log query's limit error asks for a smaller range, which the scan makes.
        assert!(!retryable_rpc_error(
            "eth_getLogs",
            -32005,
            "query returned more than 10000 results"
        ));
    }

    #[tokio::test]
    async fn a_pruned_node_does_not_make_the_pool_skip_or_shrink_a_range() {
        let script = Arc::new(Script::default());
        let pruned = || Reply::Error(4444, "pruned history unavailable");
        let log = json!({"blockNumber": "0x12"});
        script
            .replies
            .lock()
            .unwrap()
            .extend([pruned(), Reply::Result(json!([log]))]);
        let (url, server) = serve(script.clone()).await;
        let rpc = client(url, RPC_DEADLINE);
        let filter = json!({"address": Address::ZERO});
        assert_eq!(rpc.logs(&filter, 10, 100).await.unwrap(), [log]);
        let seen = script.seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0]["params"], seen[1]["params"]);
        let accepted = rpc.log_span();
        assert_eq!(accepted.span, MAX_LOG_SPAN);
        assert_eq!(accepted.refused, None);

        // A consistently pruned endpoint must fail, never return an empty page.
        script
            .replies
            .lock()
            .unwrap()
            .extend((0..=RPC_RETRIES.len()).map(|_| pruned()));
        let error = rpc.logs(&filter, 101, 200).await.unwrap_err();
        assert_eq!(error.downcast_ref::<RpcError>().unwrap().kind, "rejected");
        assert_eq!(script.seen.lock().unwrap().len(), 3 + RPC_RETRIES.len());
        assert_eq!(rpc.log_span(), accepted);
        assert!(!retryable_rpc_error(
            "eth_call",
            4444,
            "pruned history unavailable"
        ));
        server.abort();
    }

    #[tokio::test]
    async fn validation_shares_a_real_intent_but_never_another_call_or_block() {
        let real = crate::domain::auction::tests::real();
        let checked = real
            .wire
            .check(real.chain_id, real.pool, real.adapter, real.now)
            .unwrap()
            .verified()
            .unwrap();
        let call = validateCall {
            intent: checked.intent,
        };
        let id = checked.id;
        let script = Arc::new(Script::default());
        let valid = || Reply::Result(json!(format!("{id:#x}{}", "00".repeat(64))));
        script.replies.lock().unwrap().extend([
            Reply::Revert("0x09bde339"),
            valid(),
            valid(),
            // The replacement block initially has an unavailable backend,
            // an unclassified revert and a malformed reply. All must retry.
            Reply::Error(-32602, "invalid argument"),
            Reply::Error(3, "execution reverted"),
            Reply::Result(json!("0x")),
            valid(),
        ]);
        let (url, server) = serve(script.clone()).await;
        let rpc = client(url, RPC_DEADLINE).background();
        let h = head();
        let mut jobs = tokio::task::JoinSet::new();
        for _ in 0..12 {
            let (rpc, call, h) = (rpc.clone(), call.clone(), h.clone());
            let adapter = real.adapter;
            jobs.spawn(async move {
                let err = rpc.validate_intent(adapter, call, &h).await.unwrap_err();
                assert_eq!(known_revert(&err), Some("InvalidProof"));
            });
        }
        while let Some(job) = jobs.join_next().await {
            job.unwrap();
        }
        assert_eq!(script.seen.lock().unwrap().len(), 1);
        // Change the bytes while keeping the same public values and nullifiers.
        let mut different = call.clone();
        different.intent.proof = Bytes::from_static(&[1, 2, 3]);
        assert_eq!(
            rpc.validate_intent(real.adapter, different, &h)
                .await
                .unwrap(),
            id
        );
        assert_eq!(
            rpc.validate_intent(Address::repeat_byte(0x37), call.clone(), &h)
                .await
                .unwrap(),
            id
        );
        assert_eq!(script.seen.lock().unwrap().len(), 3);
        let replacement = Head {
            hash: format!("0x{}", "cd".repeat(32)),
            ..h
        };
        for _ in 0..3 {
            assert!(
                rpc.validate_intent(real.adapter, call.clone(), &replacement)
                    .await
                    .is_err()
            );
        }
        for _ in 0..2 {
            assert_eq!(
                rpc.validate_intent(real.adapter, call.clone(), &replacement)
                    .await
                    .unwrap(),
                id
            );
        }
        let seen = script.seen.lock().unwrap();
        assert_eq!(seen.len(), 7);
        assert!(seen[3..].iter().all(|r| r["params"][1] == replacement.at()));
        server.abort();
    }

    #[tokio::test]
    async fn simulation_keeps_only_a_named_revert_and_still_checks_canonicality() {
        use crate::tests::support;
        let c = support::config();
        let (rpc, state, server) = support::mock_for(&c).await;
        let h = rpc.head(&c).await.unwrap();
        let data = Bytes::from_static(&[2]);
        state.latency_ms.store(1, Ordering::SeqCst);
        state.revert.store(true, Ordering::SeqCst);
        let calls = || state.measured_calls.swap(0, Ordering::SeqCst);
        let first = rpc.simulate(&c, c.pool, &data, &h, 1).await.unwrap_err();
        assert_eq!(known_revert(&first), Some("InvalidProof"));
        assert_eq!(calls(), 4);
        let again = rpc.simulate(&c, c.pool, &data, &h, 1).await.unwrap_err();
        assert_eq!(known_revert(&again), Some("InvalidProof"));
        assert_eq!(calls(), 1, "only the canonical hash read remains");
        state.revert.store(false, Ordering::SeqCst);
        let mut other = c.clone();
        other.executor = Address::repeat_byte(0x93);
        assert_ne!(other.executor, c.executor);
        rpc.simulate(&other, c.pool, &data, &h, 1).await.unwrap();
        assert_eq!(calls(), 5, "independent executor");
        // A provider problem must leave the replacement request retryable.
        let fresh = Bytes::from_static(&[4]);
        state.simulation_unavailable.store(true, Ordering::SeqCst);
        let transient = rpc.simulate(&c, c.pool, &fresh, &h, 1).await.unwrap_err();
        assert_eq!(known_revert(&transient), None);
        state.simulation_unavailable.store(false, Ordering::SeqCst);
        calls();
        rpc.simulate(&c, c.pool, &fresh, &h, 1).await.unwrap();
        assert_eq!(calls(), 5);
        for _ in 0..2 {
            rpc.simulate(&c, c.pool, &data, &h, 2).await.unwrap();
            assert_eq!(
                calls(),
                5,
                "a different gas cap and successful simulations must read again"
            );
        }
        rpc.simulate(&c, c.pool, &Bytes::from_static(&[3]), &h, 1)
            .await
            .unwrap();
        assert_eq!(calls(), 5);
        state.reorg.store(true, Ordering::SeqCst);
        let replaced = rpc.simulate(&c, c.pool, &data, &h, 1).await.unwrap_err();
        assert!(replaced.to_string().contains("Validation block changed"));
        assert_eq!(calls(), 1);
        let new = rpc.head(&c).await.unwrap();
        assert_eq!(new.number, h.number);
        assert_ne!(new.hash, h.hash);
        rpc.simulate(&c, c.pool, &data, &new, 1).await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn a_lagging_backend_is_asked_again_and_state_reads_bind_the_head_hash() {
        let script = Arc::new(Script::default());
        script.replies.lock().unwrap().extend([
            Reply::Error(-32000, "header not found"),
            Reply::Status(429),
            Reply::Error(-32603, "internal error"),
            Reply::Result(json!(format!("0x{:064x}", 42))),
        ]);
        let (url, server) = serve(script.clone()).await;
        let rpc = client(url, Duration::from_secs(8));
        let head = head();
        let scope = rpc.call(Address::ZERO, SCOPECall {}, &head).await.unwrap();
        assert_eq!(scope, U256::from(42));
        let seen = script.seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 4, "three refusals, then the answer");
        assert!(
            seen.iter()
                .all(|r| r["params"][1] == json!({"blockHash": head.hash})),
            "a call names its block by hash, not number"
        );
        // A backend that has not reached the head answers no block: it is asked again.
        script.seen.lock().unwrap().clear();
        script.replies.lock().unwrap().extend([
            Reply::Result(Value::Null),
            Reply::Result(json!({"hash": head.hash})),
        ]);
        rpc.canonical(&head).await.unwrap();
        assert_eq!(script.seen.lock().unwrap().len(), 2);
        // A different block at that number is a reorg, not lag.
        script.replies.lock().unwrap().push_back(Reply::Result(
            json!({"hash": format!("0x{}", "cd".repeat(32))}),
        ));
        let reorg = rpc.canonical(&head).await.unwrap_err();
        assert_eq!(reorg.to_string(), "Validation block changed");
        server.abort();
    }

    #[tokio::test]
    async fn reverts_and_fatal_errors_are_answered_once() {
        let script = Arc::new(Script::default());
        let (url, server) = serve(script.clone()).await;
        let rpc = client(url, Duration::from_secs(8));
        script
            .replies
            .lock()
            .unwrap()
            .push_back(Reply::Error(3, "execution reverted"));
        let revert = rpc
            .request("eth_call", json!([{}, "latest"]))
            .await
            .unwrap_err();
        assert!(revert.is::<SimulationRevert>());
        script
            .replies
            .lock()
            .unwrap()
            .push_back(Reply::Error(-32000, "execution reverted: Expired()"));
        assert!(
            rpc.request("eth_estimateGas", json!([{}]))
                .await
                .unwrap_err()
                .is::<SimulationRevert>()
        );
        script
            .replies
            .lock()
            .unwrap()
            .push_back(Reply::Error(-32000, "nonce too low"));
        let rejected = rpc
            .request("eth_sendRawTransaction", json!(["0x00"]))
            .await
            .unwrap_err();
        assert_eq!(rejected.to_string(), "RPC request rejected");
        assert_eq!(
            rpc_cause(&rejected),
            Some(("rpc_rejected".into(), "eth_sendRawTransaction".into()))
        );
        assert_eq!(script.seen.lock().unwrap().len(), 3, "none was retried");
        server.abort();
    }

    #[tokio::test]
    async fn the_first_token_wait_uses_the_request_deadline() {
        let script = Arc::new(Script::default());
        let (url, server) = serve(script.clone()).await;
        let rpc = Rpc::build(
            url,
            Limiter::new(1.0, 1.0),
            Duration::from_millis(20),
            reference_gas::Reference::new(Vec::new()),
            Policy::default(),
        )
        .unwrap();
        rpc.shared.limiter.acquire(Priority::Foreground).await;
        let error = rpc.request("eth_blockNumber", json!([])).await.unwrap_err();
        assert_eq!(
            rpc_cause(&error),
            Some(("rpc_timeout".into(), "eth_blockNumber".into()))
        );
        assert!(script.seen.lock().unwrap().is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn one_deadline_bounds_a_request_and_all_its_retries() {
        let script = Arc::new(Script::default());
        let (url, server) = serve(script.clone()).await;
        let rpc = client(url, Duration::from_millis(1500));
        // Refused every time: the 0.25 s and 0.75 s pauses fit, the 2 s one does not.
        script
            .replies
            .lock()
            .unwrap()
            .extend((0..10).map(|_| Reply::Status(503)));
        let started = Instant::now();
        let error = rpc.request("eth_chainId", json!([])).await.unwrap_err();
        assert!(started.elapsed() < Duration::from_millis(1500));
        assert_eq!(error.to_string(), "RPC unavailable");
        assert_eq!(script.seen.lock().unwrap().len(), 3);
        // A stalled endpoint is abandoned at the deadline, not after a per-try timeout each.
        script.replies.lock().unwrap().clear();
        script.replies.lock().unwrap().push_back(Reply::Stall);
        let started = Instant::now();
        let error = rpc.request("eth_chainId", json!([])).await.unwrap_err();
        let took = started.elapsed();
        assert!(
            took >= Duration::from_millis(1400) && took < Duration::from_millis(2500),
            "{took:?}"
        );
        assert_eq!(
            error.downcast_ref::<RpcError>().map(|e| e.kind),
            Some("timeout")
        );
        // The production deadline leaves room for several requests inside the 45 s HTTP guard.
        const { assert!(RPC_DEADLINE.as_secs() * 5 <= 45) };
        server.abort();
    }

    #[tokio::test]
    async fn the_shared_limit_paces_requests_and_serves_foreground_before_background() {
        // Ten a second with bursts of four; background requests leave one token to foreground.
        let limiter = Arc::new(Limiter::new(10.0, 4.0));
        let started = Instant::now();
        for _ in 0..8 {
            limiter.acquire(Priority::Foreground).await;
        }
        // Four from the burst, then four more at ten a second.
        let took = started.elapsed();
        assert!(
            took >= Duration::from_millis(350) && took < Duration::from_millis(900),
            "{took:?}"
        );
        // While foreground requests wait, background ones do not pass them.
        let order = Arc::new(Mutex::new(Vec::new()));
        let mut tasks = Vec::new();
        for (i, priority) in [
            Priority::Background,
            Priority::Foreground,
            Priority::Background,
            Priority::Foreground,
            Priority::Foreground,
        ]
        .into_iter()
        .enumerate()
        {
            let (limiter, order) = (limiter.clone(), order.clone());
            tasks.push(tokio::spawn(async move {
                // Background tasks start first.
                if priority == Priority::Foreground {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                limiter.acquire(priority).await;
                order.lock().unwrap().push((i, priority));
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }
        let order = order.lock().unwrap().clone();
        let first_background = order
            .iter()
            .position(|(_, p)| *p == Priority::Background)
            .unwrap();
        assert!(
            order[..first_background]
                .iter()
                .filter(|(_, p)| *p == Priority::Foreground)
                .count()
                == 3,
            "{order:?}"
        );
        // An unlimited client never waits.
        let unlimited = Limiter::new(0.0, 1.0);
        let started = Instant::now();
        for _ in 0..1000 {
            unlimited.acquire(Priority::Background).await;
        }
        assert!(started.elapsed() < Duration::from_millis(100));
    }

    #[tokio::test]
    async fn the_deployment_check_is_renewed_in_the_background_before_it_expires() {
        let (rpc, _chain, server) = crate::tests::support::mock().await;
        let mut config = crate::tests::support::config();
        config.code_hashes = rpc
            .deployment_hashes(&config, &rpc.head(&config).await.unwrap())
            .await
            .unwrap();
        let identity = deployment_identity(&config);
        // A pass nine minutes old: one minute from expiry, past the renewal age.
        *rpc.shared.verified.lock().unwrap() =
            Some((identity.clone(), Instant::now() - Duration::from_secs(540)));
        let renewal = tokio::spawn(rpc.clone().keep_deployment_verified(config.clone()));
        let renewed = tokio::time::timeout(Duration::from_secs(5), async {
            while rpc
                .verified_age(&identity)
                .is_none_or(|age| age > Duration::from_secs(60))
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(renewed.is_ok(), "the pass is renewed without a request");
        // A request finds the fresh pass and needs no call for it: the endpoint can be gone.
        renewal.abort();
        server.abort();
        let _ = server.await;
        rpc.verify_deployment(&config, &head()).await.unwrap();
    }

    #[tokio::test]
    async fn the_block_watch_publishes_only_newer_blocks() {
        let script = Arc::new(Script::default());
        script.replies.lock().unwrap().extend([
            Reply::Result(json!("0x10")),
            Reply::Result(json!("0xf")),
            Reply::Result(json!("0x11")),
        ]);
        let (url, server) = serve(script.clone()).await;
        let rpc = client(url, Duration::from_secs(8));
        let mut blocks = rpc.blocks();
        let watch = tokio::spawn(rpc.clone().watch_blocks(Duration::from_millis(10)));
        blocks.changed().await.unwrap();
        assert_eq!(*blocks.borrow_and_update(), 0x10);
        blocks.changed().await.unwrap();
        assert_eq!(
            *blocks.borrow_and_update(),
            0x11,
            "an older answer is ignored"
        );
        watch.abort();
        server.abort();
    }

    /// A provider that refuses any `eth_getLogs` over `limit` blocks with `refusal`, answers one
    /// log per block otherwise, and fails with `broken` when it is set. Counts every log query.
    struct Ranged {
        limit: u64,
        refusal: (i64, &'static str),
        broken: Option<(i64, &'static str)>,
        queries: Mutex<Vec<(u64, u64)>>,
        refused: std::sync::atomic::AtomicU64,
    }
    impl Ranged {
        fn new(limit: u64, refusal: (i64, &'static str)) -> Arc<Self> {
            Arc::new(Self {
                limit,
                refusal,
                broken: None,
                queries: Mutex::default(),
                refused: Default::default(),
            })
        }
    }
    async fn serve_ranged(provider: Arc<Ranged>) -> (Rpc, tokio::task::JoinHandle<()>) {
        async fn answer(State(p): State<Arc<Ranged>>, Json(q): Json<Value>) -> Json<Value> {
            let id = q["id"].clone();
            if q["method"] == "eth_blockNumber" {
                return Json(json!({"jsonrpc":"2.0","id":id,"result":"0x3e8"}));
            }
            let from = number(&q["params"][0]["fromBlock"]).unwrap();
            let to = number(&q["params"][0]["toBlock"]).unwrap();
            p.queries.lock().unwrap().push((from, to));
            if let Some((code, message)) = p.broken {
                return Json(
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
                );
            }
            if to - from + 1 > p.limit {
                p.refused.fetch_add(1, Ordering::SeqCst);
                let (code, message) = p.refusal;
                return Json(
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}),
                );
            }
            let logs: Vec<Value> = (from..=to)
                .map(|block| json!({"blockNumber":format!("{block:#x}")}))
                .collect();
            Json(json!({"jsonrpc":"2.0","id":id,"result":logs}))
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route("/", post(answer)).with_state(provider);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (client(url, Duration::from_secs(8)), server)
    }
    const ALCHEMY_FREE: (i64, &str) = (
        -32600,
        "Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. \
         Based on your parameters, this block range should work: [0x0, 0x9]. Upgrade to PAYG for \
         expanded block range.",
    );

    #[test]
    fn log_range_refusals_are_told_apart_from_rate_limits_and_name_their_span() {
        for (code, message) in [
            ALCHEMY_FREE,
            (-32005, "query returned more than 10000 results"),
            (-32005, "limit exceeded"),
            (-32602, "block range too large"),
            (-32602, "eth_getLogs is limited to a 10,000 range"),
            (
                -32000,
                "Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range",
            ),
            (-32000, "exceed maximum block range: 50000"),
        ] {
            assert!(log_range_refusal(code, message), "{message}");
        }
        for (code, message) in [
            (
                429,
                "Your app has exceeded its compute units per second capacity",
            ),
            (-32005, "daily request count exceeded, request rate limited"),
            (-32000, "header not found"),
            (-32601, "the method eth_getLogs does not exist"),
        ] {
            assert!(!log_range_refusal(code, message), "{message}");
        }
        assert_eq!(log_range_hint(ALCHEMY_FREE.1), Some(10));
        assert_eq!(
            log_range_hint("You can make eth_getLogs requests with up to a 2K block range"),
            Some(2000)
        );
        assert_eq!(
            log_range_hint("query returned more than 10000 results"),
            None
        );
    }

    /// The span is learned once and kept: a second scan against a ten-block provider makes no
    /// refused request at all, whether or not the provider names its limit.
    #[tokio::test]
    async fn a_ten_block_provider_costs_refusals_once_then_none_in_steady_state() {
        for refusal in [ALCHEMY_FREE, (-32602, "block range too large")] {
            let provider = Ranged::new(10, refusal);
            let (rpc, server) = serve_ranged(provider.clone()).await;
            let logs = rpc
                .logs(&json!({"address":Address::ZERO}), 0, 99)
                .await
                .unwrap();
            assert_eq!(logs.len(), 100, "every block's log, once");
            let learning = provider.refused.load(Ordering::SeqCst);
            assert!((1..=12).contains(&learning), "{learning} refusals to learn");
            for _ in 0..5 {
                provider.queries.lock().unwrap().clear();
                let logs = rpc.logs(&json!({}), 100, 399).await.unwrap();
                assert_eq!(logs.len(), 300);
                assert!(
                    provider
                        .queries
                        .lock()
                        .unwrap()
                        .iter()
                        .all(|(from, to)| to - from < 10)
                );
            }
            assert_eq!(
                provider.refused.load(Ordering::SeqCst),
                learning,
                "steady state refuses nothing"
            );
            // The provider's own number is used at once.
            if refusal == ALCHEMY_FREE {
                assert_eq!(learning, 1);
                assert_eq!(rpc.log_span().span, 10);
            }
            server.abort();
        }
    }

    /// Only a refusal for size shrinks the span. Any other failure is returned at once.
    #[tokio::test]
    async fn other_log_failures_are_returned_without_shrinking_the_span() {
        for broken in [
            (-32000, "some backend failure"),
            (-32601, "the method eth_getLogs does not exist"),
        ] {
            let provider = Arc::new(Ranged {
                broken: Some(broken),
                ..Arc::into_inner(Ranged::new(10, ALCHEMY_FREE)).unwrap()
            });
            let (rpc, server) = serve_ranged(provider.clone()).await;
            let error = rpc.logs(&json!({}), 0, 5000).await.unwrap_err();
            assert_eq!(error.downcast_ref::<RpcError>().unwrap().kind, "rejected");
            assert_eq!(provider.queries.lock().unwrap().len(), 1);
            assert_eq!(rpc.log_span(), LogSpan::default());
            server.abort();
        }
    }

    /// After a refusal the span never grows back to the refused size until an hour has passed,
    /// when it may test a larger one again.
    #[test]
    fn a_learned_span_stays_below_its_refusal_until_the_hourly_probe() {
        let mut span = LogSpan::default();
        assert_eq!(span.next(0), MAX_LOG_SPAN);
        // Halved while nothing was accepted.
        assert!(span.refused(MAX_LOG_SPAN, None, 0));
        assert_eq!(span.next(1), 1000);
        // A provider that names its limit is believed: ten is both the span and the ceiling.
        assert!(span.refused(1000, Some(10), 1));
        assert_eq!((span.next(2), span.refused), (10, Some(11)));
        for _ in 0..10 {
            span.succeeded(10);
        }
        assert_eq!(span.next(3), 10);
        // Without a named limit the span searches between what was accepted and refused.
        let mut search = LogSpan::default();
        for asked in [2000, 1000, 500, 250, 125, 62, 31, 15] {
            assert_eq!(search.next(0), asked);
            assert!(search.refused(asked, None, 0));
        }
        assert_eq!(search.next(0), 7);
        search.succeeded(7);
        // Halfway to the ceiling (15), then refused at 11: halfway between 7 and 11.
        assert_eq!(search.next(0), 11);
        assert!(search.refused(11, None, 0));
        assert_eq!(search.next(0), 9);
        search.succeeded(9);
        assert_eq!(search.next(0), 10);
        search.succeeded(10);
        assert_eq!(search.next(0), 10, "steady below the smallest refusal");
        // A short query at the end of a range says nothing about the span.
        search.succeeded(3);
        assert_eq!(search.next(0), 10);
        // An hour later the ceiling is lifted and the span grows again.
        assert_eq!(search.next(3600), 10);
        assert_eq!(search.refused, None);
        search.succeeded(10);
        assert_eq!(search.next(3600), 20);
        // One block refused is not about size.
        assert!(!search.refused(1, None, 4000));
    }

    /// Two queries in flight at once, refused for different reasons, then a full-span success
    /// from a lenient backend: the span stays below the smallest refusal and nothing panics.
    #[test]
    fn concurrent_refusals_keep_the_span_below_the_ceiling() {
        let mut span = LogSpan::default();
        // Both asked for 2000 before either answer arrived.
        assert!(span.refused(2000, Some(10), 0));
        assert!(span.refused(2000, None, 0));
        assert_eq!(span.refused, Some(11));
        assert!(span.next(1) <= 10);
        // A load-balanced backend answers a query started before the refusals.
        span.succeeded(1000);
        assert!(span.next(2) <= 10);
        let asked = span.next(3);
        span.succeeded(asked);
        assert_eq!(span.next(4), 10);
    }
}
