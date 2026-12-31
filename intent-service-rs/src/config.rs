use super::{
    domain::{market::IDS, treasury},
    xwing::PublicKey,
};

pub mod policy;
use alloy::primitives::{Address, U256};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    error::Error,
    fmt::{Display, Formatter, Result as FmtResult},
    fs,
    io::ErrorKind,
    net::IpAddr,
    path::{Path, PathBuf},
};

/// Sepolia's floors for each relayed operation's budget: it prices state creation several times
/// higher than mainnet, and a budget below the real gas would leave every action deferred.
/// A relayed consolidation is two transactions: its payment and the consolidation.
pub(crate) const SEPOLIA_ACTION_GAS: [(&str, u64); 4] = [
    ("withdraw", 9_000_000),
    ("transfer", 9_000_000),
    ("consolidate", 18_500_000),
    ("convert", 10_000_000),
];
/// Sepolia's floor for the consolidation that claims eight fee notes.
const SEPOLIA_CLAIM_GAS: u64 = 9_500_000;
/// Ethereum mainnet's `actionGas` budgets (`scripts/relayer/prepare-relayer.ts`), which a Sepolia
/// test-subsidy relayer quotes an action at when `config/measured-gas.json` does not measure it:
/// its fees price what the action would cost on mainnet (`Config::quotes_mainnet_gas`).
const ETHEREUM_ACTION_GAS: [(&str, u64); 4] = [
    ("withdraw", 6_000_000),
    ("transfer", 6_000_000),
    ("consolidate", 12_000_000),
    ("convert", 6_250_000),
];
/// Ethereum mainnet's `feeClaimGas`: a transfer's budget.
const ETHEREUM_CLAIM_GAS: u64 = 6_000_000;

/// Operations that pay with a fee note, whose later spend the fee budget must cover.
const PRIVATE_FEE_OPERATIONS: [&str; 2] = ["transfer", "consolidate"];

/// Every operation a relayer can enable in `actionGas`, price and mark up: the relayed actions of
/// the hash-based pool (`domain::relay::OPERATIONS`).
pub(crate) const OPERATIONS: [&str; 4] = crate::domain::relay::OPERATIONS;

/// Fee notes are spent this many at a time (one consolidation), so an action paid with one is
/// charged this share of a consolidation. The measurements record the batch they measured.
pub const CLAIM_NOTES: u64 = 8;
/// The variant a quote prices: it is issued before the proof exists, and a private action
/// typically spends two notes.
pub const QUOTED_NOTES: u64 = 2;
/// Where `make run` finds the measurements, from the checkout root. `SEAL_MEASURED_GAS` names
/// another file. Their sources are checked against the checkout that holds them.
pub const MEASURED_GAS_FILE: &str = "config/measured-gas.json";
/// Quotes charge measured gas plus this allowance, in basis points: 11500 is 15% more.
///
/// For operations with several two-note measurements the quote uses the largest receipt.
/// The allowance covers variation in tree depth, assets and reserve state between measurement
/// and signing. The signing fee check still prices the current simulation. Configured
/// `actionGas` envelopes get no allowance.
pub const MEASURED_GAS_ALLOWANCE_BPS: u64 = 11_500;
/// Measured `gas` with `MEASURED_GAS_ALLOWANCE_BPS`, rounded up: what a quote charges for it.
pub fn with_allowance(gas: u64) -> u64 {
    gas.saturating_mul(MEASURED_GAS_ALLOWANCE_BPS)
        .div_ceil(10_000)
}

/// The longest a quote may last: it is priced at the current gas price.
pub const MAX_QUOTE_SECONDS: u64 = 600;

/// Quote defaults: 10% over the network cost, no profit floor, three-minute quotes.
pub(crate) mod pricing_defaults {
    pub fn service_markup_bps() -> u64 {
        1000
    }
    pub fn minimum_profit_wei() -> String {
        "0".into()
    }
    pub fn quote_seconds() -> u64 {
        180
    }
    /// A quarter of the default `dailyBudgetWei`.
    pub fn root_commit_budget_wei() -> String {
        "50000000000000000".into()
    }
}

const INVALID_FIELDS: &str = "Worker configuration JSON has invalid syntax or fields. Restore the matching configuration; do not replace its keys or journal.";

/// Only static diagnostic text may cross the operator-facing error boundary.
#[derive(Debug)]
pub struct ConfigurationFailure(pub &'static str);
impl Display for ConfigurationFailure {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(self.0)
    }
}
impl Error for ConfigurationFailure {}

macro_rules! config_ensure {
    ($condition:expr, $message:literal $(,)?) => {
        ensure!($condition, ConfigurationFailure($message));
    };
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Feed {
    pub address: Address,
    pub decimals: u8,
    pub max_age_seconds: u64,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Asset {
    /// The token paid out of the pool: the asset's key, the token its positions hold, except for
    /// ETH (the zero key), which is paid as WETH.
    pub underlying: Address,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    pub decimals: u8,
    #[serde(default)]
    pub native_wrapped: bool,
    #[serde(default)]
    pub usd: Vec<Feed>,
    pub test_fee: Option<String>,
}
/// A registered position of the pool: `id = uint160(token) | mode << 160` (SPEC §4.1).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PoolPosition {
    pub id: alloy::primitives::B256,
    /// The token, or the zero address for ETH.
    pub token: Address,
    /// `idle` or `aave`.
    pub mode: String,
    pub symbol: String,
    pub decimals: u8,
}
impl PoolPosition {
    pub fn mode_number(&self) -> u8 {
        if self.mode == "aave" { 1 } else { 0 }
    }
    pub fn id(&self) -> U256 {
        U256::from_be_bytes(self.id.0)
    }
}

/// The most gas the commitment of the pool's root adds to an action, and what a `newRoot`
/// quote prices for it without a measurement (`commitRoot` measures about 1.18M on a deep tree).
pub const ROOT_COMMIT_GAS: u64 = 1_500_000;

/// The batch route (`crate::batch`): slots a 16-slot batch has, and what the four-transaction
/// route of `BatchSettlement` costs. `BATCH_SLOT_GAS` is the gas each settled row adds, the slope
/// of the line through the 4- and 16-slot receipts of `authenticateCompact` twice, `certify` and
/// `settle` (docs/protocol/WHITEPAPER.md, Table 5). The fixed part is the measured batch row's
/// (`config/measured-gas.json`, `batch-<n>`) less its rows, with the measured-gas allowance;
/// without a measurement, `BATCH_FIXED_GAS`.
pub const BATCH_SLOTS: u64 = 16;
/// The least a batch slot can wait in the queue once admitted, in seconds (`Batch::admission_seconds`).
pub const BATCH_ADMISSION_WAIT: u64 = 300;
pub const BATCH_FIXED_GAS: u64 = 15_960_000;
pub const BATCH_SLOT_GAS: u64 = 279_208;
/// What a batch row adds when it pays out an ERC-20: two transfers (payee and relayer), each held
/// to `SealPool.BATCH_TOKEN_GAS`.
pub const BATCH_TOKEN_PAYOUT_GAS: u64 = 200_000;
/// What a batch row adds when it pays out of Aave: the withdrawal from the reserve (about 193k
/// more than an idle payout on the direct route, measured), with headroom.
pub const BATCH_AAVE_PAYOUT_GAS: u64 = 300_000;
/// Chains the batch route runs on: Ethereum, whose 12-second slots and gas alone the engine and
/// its pricing assume; Sepolia, which has the same slots and whose test-subsidy relayer prices
/// and judges batches at Ethereum's gas (`Config::quotes_mainnet_gas`); and the local Anvil
/// chains that fork them.
pub const BATCH_CHAINS: [u64; 5] = [1, 11155111, 31337, 31338, 31339];

/// How this relayer runs the batch route, `batch` in the configuration; every setting has a
/// default. The route is on only where the deployment names its `BatchSettlement`
/// (`batchSettlement`) and `seal-stark` and the 16-slot root key are present.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Batch {
    /// What a batch must earn over its cost, in basis points: a slot's fee is its share of a
    /// full batch plus this, and a batch settles only while its live fees cover its cost plus
    /// this. 1000 is 10%.
    pub margin_bps: u64,
    /// The longest a batch quote may last, and so its slot wait for a batch: the windows
    /// (`relay::BATCH_WINDOWS`) above it are not offered.
    pub quote_seconds: u64,
    /// Threads `seal-stark aggregate` proves with. Default: the machine's cores.
    pub threads: u32,
    /// The `seal-stark` binary. Default: `SEAL_STARK_BIN`, else `crates/target/release/seal-stark`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seal_stark: Option<PathBuf>,
    /// The 16-slot root key the deployed aggregate verifier was generated from. Default:
    /// `SEAL_BATCH_ROOT_KEY`, else the checkout's
    /// `seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_key: Option<PathBuf>,
    /// `seal-stark aggregate --scratch`: a directory, or `off`. Default: the prover's own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scratch: Option<String>,
    /// Seconds an aggregation may take before it is stopped. A slot joins a batch only while its
    /// deadline leaves this and four blocks, so no aggregation can outlast a slot it holds.
    pub aggregate_timeout_seconds: u64,
    /// How long a covered batch's oldest slot waits for company while slots keep arriving
    /// (`batch::queue::trigger`).
    pub target_wait_seconds: u64,
    /// The margin enough for a batch that holds a slot about to miss its deadline: the relayer
    /// settles it at this thinner profit rather than release it. At most `marginBps`.
    pub urgent_margin_bps: u64,
}
impl Default for Batch {
    fn default() -> Self {
        Self {
            margin_bps: 1000,
            quote_seconds: 43200,
            // `seal-stark aggregate` runs at the lowest CPU priority (`batch::prover`), so it may
            // take every core: the service still comes first.
            threads: std::thread::available_parallelism()
                .map_or(2, |n| n.get() as u32)
                .clamp(1, 64),
            seal_stark: None,
            root_key: None,
            scratch: None,
            aggregate_timeout_seconds: 1800,
            target_wait_seconds: 1200,
            urgent_margin_bps: 200,
        }
    }
}
impl Batch {
    /// What a slot's deadline must leave to join a batch: the longest aggregation and a block for
    /// each of the four transactions.
    pub fn choice_seconds(&self) -> u64 {
        self.aggregate_timeout_seconds + 4 * crate::batch::engine::BLOCK_SECONDS
    }
    /// What a slot's deadline must leave to be admitted: `choice_seconds` and five minutes, so
    /// every admitted slot can wait in the queue before its deadline leaves no batch room.
    pub fn admission_seconds(&self) -> u64 {
        self.choice_seconds() + BATCH_ADMISSION_WAIT
    }
    /// A newly quoted window must also leave two minutes for the client to prove.
    pub fn minimum_window_seconds(&self) -> u64 {
        self.admission_seconds() + 120
    }
    fn is_default(&self) -> bool {
        *self == Self::default()
    }
    fn validate(&self) -> Result<()> {
        config_ensure!(
            self.margin_bps <= 10_000
                && (600..=86_400).contains(&self.quote_seconds)
                && (1..=64).contains(&self.threads)
                && (60..=3_600).contains(&self.aggregate_timeout_seconds)
                && self.minimum_window_seconds() <= self.quote_seconds
                && (60..=43_200).contains(&self.target_wait_seconds)
                && self.urgent_margin_bps <= self.margin_bps,
            "Invalid batch: marginBps at most 10000, quoteSeconds 600 to 86400, threads 1 to 64, aggregateTimeoutSeconds 60 to 3600, quoteSeconds at least aggregateTimeoutSeconds plus 468 (four blocks, five minutes' wait and two minutes to prove), targetWaitSeconds 60 to 43200, and urgentMarginBps at most marginBps."
        );
        Ok(())
    }
    /// The `seal-stark` binary this relayer aggregates with.
    pub fn seal_stark(&self) -> PathBuf {
        self.seal_stark
            .clone()
            .or_else(|| {
                env::var_os("SEAL_STARK_BIN")
                    .filter(|p| !p.is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| PathBuf::from("crates/target/release/seal-stark"))
    }
    /// The 16-slot root key.
    pub fn root_key(&self) -> PathBuf {
        self.root_key
            .clone()
            .or_else(|| {
                env::var_os("SEAL_BATCH_ROOT_KEY")
                    .filter(|p| !p.is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| {
                PathBuf::from("seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key")
            })
    }
}

/// Configure the private Ethereum endpoint, size threshold and authenticated bundle builders.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Submitter {
    /// Private raw transaction endpoint for direct spends. Ethereum defaults to Flashbots Protect.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_rpc_url: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub builders: Vec<String>,
    #[serde(default = "submitter_defaults::bundle_above_bytes")]
    pub bundle_above_bytes: usize,
    /// Blocks after the next one a bundle also targets.
    #[serde(default = "submitter_defaults::bundle_blocks")]
    pub bundle_blocks: u64,
}
mod submitter_defaults {
    pub fn bundle_above_bytes() -> usize {
        131_072
    }
    pub fn bundle_blocks() -> u64 {
        3
    }
}
impl Default for Submitter {
    fn default() -> Self {
        Self {
            builders: Vec::new(),
            private_rpc_url: None,
            bundle_above_bytes: submitter_defaults::bundle_above_bytes(),
            bundle_blocks: submitter_defaults::bundle_blocks(),
        }
    }
}
impl Submitter {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
    fn validate(&self) -> Result<()> {
        config_ensure!(
            self.private_rpc_url.as_deref().is_none_or(private_endpoint)
                && self.builders.len() <= 8
                && self.builders.iter().all(|url| private_endpoint(url))
                && (32_768..=1_048_576).contains(&self.bundle_above_bytes)
                && (1..=25).contains(&self.bundle_blocks),
            "submitter: at most eight HTTPS builder URLs, bundleAboveBytes 32768 to 1048576, bundleBlocks 1 to 25"
        );
        Ok(())
    }
}

/// Private RFQ answered by the maker this relayer hosts (`SEAL_MAKER_CONFIG`, or Sepolia's own):
/// `/relay/rfq/makers`, `/relay/rfq/quote`, `/relay/rfq/accept` and `/relay/rfq/trades/{hash}`.
/// The maker submits each settled pair to `RfqAdapter.settle` through the executor.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rfq {
    /// The `RfqAdapter` of this pool.
    pub adapter: Address,
    /// Optional calldata transport whose immutable target is this adapter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calldata: Option<Address>,
    /// Trades one client may have proving or settling at once.
    #[serde(default = "rfq_defaults::open_trades_per_client")]
    pub open_trades_per_client: u32,
    /// Trade records `/relay/rfq/trades/{hash}` answers, the oldest dropped first.
    #[serde(default = "rfq_defaults::max_trades")]
    pub max_trades: usize,
}

pub(crate) mod rfq_defaults {
    pub fn open_trades_per_client() -> u32 {
        1
    }
    pub fn max_trades() -> usize {
        1000
    }
}

/// The reference solver: fills open intents from the book through `SealRouteSolver`. Its operator
/// key is `SEAL_SOLVER_PRIVATE_KEY`, never the executor's, so the two never compete for a nonce.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Solver {
    /// The `SealRouteSolver` this service operates: its `adapter()` must be `intentAdapter`.
    pub contract: Address,
    /// A Uniswap V3 `SwapRouter02`, or anything with its `exactInputSingle`.
    pub swap_router: Address,
    /// The venue's wrapped ETH. Aave's Sepolia reserve uses a different WETH.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_native: Option<Address>,
    /// Fee tier swaps go through when no quoter is set, in hundredths of a basis point.
    #[serde(default = "solver_defaults::pool_fee")]
    pub pool_fee: u32,
    pub poll_seconds: u64,
    /// No fill is sent while twice the base fee plus the tip is above this.
    pub max_fee_per_gas_wei: String,
    /// A Uniswap V3 `QuoterV2` for `swapRouter`'s pools. With it, each fill is priced before it is
    /// simulated, and each swap goes through whichever of `feeTiers` pays the most.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quoter: Option<Address>,
    /// Fee tiers the quoter compares, in hundredths of a basis point.
    #[serde(
        default = "solver_defaults::fee_tiers",
        skip_serializing_if = "solver_defaults::is_fee_tiers"
    )]
    pub fee_tiers: Vec<u32>,
    /// Tokens a swap may go through when that returns more than the direct pool, or when there is
    /// none: two pools, sold token to one of these, then to the bought token, each through the
    /// best of `feeTiers`. Usually the chain's wrapped ETH and USDC. Needs a `quoter`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub via: Vec<Address>,
    /// Seeded, isolated Sepolia markets for pairs of faucet assets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mock_market: Option<MockMarket>,
    /// No intent whose purchase is worth less than this, in US dollars, is filled. Applies where
    /// the bought token has a price.
    #[serde(
        default = "solver_defaults::min_notional_usd",
        skip_serializing_if = "solver_defaults::is_min_notional_usd"
    )]
    pub min_notional_usd: u64,
    /// Extra surplus required over estimated network cost, in basis points of that cost.
    #[serde(default, skip_serializing_if = "solver_defaults::no_gas_margin")]
    pub min_gas_margin_bps: u64,
    /// An endpoint that keeps transactions out of the public mempool, such as Flashbots Protect
    /// or MEV Blocker. Fills are sent there, and broadcast publicly only if one stays unmined
    /// for `publicFallbackBlocks`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_rpc_url: Option<String>,
    #[serde(
        default = "solver_defaults::public_fallback_blocks",
        skip_serializing_if = "solver_defaults::is_public_fallback_blocks"
    )]
    pub public_fallback_blocks: u64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MockMarket {
    pub router: Address,
    pub quoter: Address,
    pub pool_fee: u32,
    pub hub: Address,
    pub assets: BTreeSet<Address>,
}

pub(crate) mod solver_defaults {
    /// The Uniswap V3 fee tiers: 0.01%, 0.05%, 0.3% and 1%.
    pub const FEE_TIERS: [u32; 4] = [100, 500, 3000, 10_000];
    pub fn pool_fee() -> u32 {
        3000
    }
    pub fn fee_tiers() -> Vec<u32> {
        FEE_TIERS.to_vec()
    }
    pub fn is_fee_tiers(tiers: &[u32]) -> bool {
        tiers == FEE_TIERS
    }
    pub fn min_notional_usd() -> u64 {
        10
    }
    pub fn is_min_notional_usd(usd: &u64) -> bool {
        *usd == min_notional_usd()
    }
    pub fn no_gas_margin(bps: &u64) -> bool {
        *bps == 0
    }
    /// About a minute on Ethereum.
    pub fn public_fallback_blocks() -> u64 {
        5
    }
    pub fn is_public_fallback_blocks(blocks: &u64) -> bool {
        *blocks == public_fallback_blocks()
    }
}

/// Admission limits that keep one client, or one market, from taking the whole service: write
/// slots per client, the service's request slots, a deadline for request bodies, admission work that grows with load, and the
/// intent book's minimum order and per-pair capacity. `limits` in the configuration; each
/// setting has a default.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Limits {
    /// Writes one client may have in progress at once. Onion clients count apart only when the
    /// onion service exports circuits (`SEAL_ONION_CIRCUITS=1`); otherwise they share the onion
    /// budget as before.
    pub write_slots_per_client: u32,
    /// Seconds a client has to send a request body. A slow body holds only its own client's slot.
    pub body_read_seconds: u64,
    /// Requests the service works on at once: quotes, writes and reads that need the database or
    /// the chain. Reads served from memory (`/relay/info`, `/relay/metrics`, `/history/logs` and
    /// `/relay/status/{id}`) take none.
    pub request_slots: u32,
    /// Account backup reads in progress at once. They may wait for peers, so they have their own
    /// slots and never hold one of `requestSlots`.
    pub backup_read_slots: u32,
    /// Milliseconds a request waits for a free slot before it is answered 503 with `Retry-After`.
    pub slot_wait_millis: u64,
    /// Admitted writes per minute above which admission work grows by one bit for each doubling.
    /// 0 keeps `workDifficulty` fixed.
    pub work_load_per_minute: u32,
    /// The hardest work asked for under load. Defaults to `workDifficulty` + 4, at most 25.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_work_difficulty: Option<u8>,
    /// The order book's minimum in US dollars, before any increase for busy pairs.
    /// Defaults to 1 on Ethereum, Base and Sepolia and 5 elsewhere.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minimum_intent_usd: Option<u64>,
    /// Open intents one pair (sold position to bought position) may hold.
    pub pair_intents: u32,
    /// Each time a pair gains this many open intents, the value an intent needs to join it
    /// doubles, starting from the minimum.
    pub pair_doubling_intents: u32,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            write_slots_per_client: 4,
            body_read_seconds: 10,
            request_slots: 32,
            backup_read_slots: 16,
            slot_wait_millis: 2_000,
            work_load_per_minute: 300,
            max_work_difficulty: None,
            minimum_intent_usd: None,
            pair_intents: 2_000,
            pair_doubling_intents: 250,
        }
    }
}
impl Limits {
    fn is_default(&self) -> bool {
        *self == Self::default()
    }
    /// The smallest intent the book lists on `chain_id`, in US dollars.
    pub fn minimum_intent_usd(&self, chain_id: u64) -> u64 {
        self.minimum_intent_usd.unwrap_or(match chain_id {
            1 | 8453 | 11155111 => 1,
            _ => 5,
        })
    }
    /// The hardest admission work asked for, given the base `workDifficulty`.
    pub fn max_work_difficulty(&self, base: u8) -> u8 {
        self.max_work_difficulty
            .unwrap_or(base.saturating_add(4))
            .clamp(base, 25)
    }
    fn validate(&self, base: u8) -> Result<()> {
        config_ensure!(
            (1..=64).contains(&self.write_slots_per_client)
                && (1..=60).contains(&self.body_read_seconds)
                && (1..=1_024).contains(&self.request_slots)
                && (1..=256).contains(&self.backup_read_slots)
                && self.slot_wait_millis <= 10_000
                && self.work_load_per_minute <= 1_000_000
                && self
                    .max_work_difficulty
                    .is_none_or(|max| (base..=25).contains(&max))
                && self.minimum_intent_usd.is_none_or(|usd| usd <= 1_000_000)
                && (1..=crate::storage::book::CAPACITY as u32).contains(&self.pair_intents)
                && (1..=crate::storage::book::CAPACITY as u32)
                    .contains(&self.pair_doubling_intents),
            "Invalid limits: writeSlotsPerClient 1 to 64, bodyReadSeconds 1 to 60, requestSlots 1 to 1024, backupReadSlots 1 to 256, slotWaitMillis at most 10000, maxWorkDifficulty from workDifficulty to 25, minimumIntentUsd at most 1000000, pairIntents and pairDoublingIntents 1 to 50000."
        );
        Ok(())
    }
}

/// Deposit addresses (`SealDepositAddressFactory`) this relayer watches and sweeps: the app
/// registers each address it shows, and once funds arrive the executor calls `sweep` for the
/// address's capped fee when that fee covers the gas, the markup and the profit floor.
/// `depositSweeps` in the configuration; every setting has a default, and with
/// `depositAddressFactory` set the relayer sweeps unless `enabled` is false.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct DepositSweeps {
    /// Whether this relayer registers and sweeps deposit addresses at all.
    pub enabled: bool,
    /// Addresses watched at once, from every client together. A full relayer refuses more.
    pub max_watched: u32,
    /// New addresses one client may register in a UTC day.
    pub per_client_per_day: u32,
    /// Days a funded address is watched after its last registration or deposit.
    pub expire_days: u32,
    /// Hours an address that never received funds is watched after its last registration. When
    /// the list is full, the oldest such address makes room for a new one.
    pub unfunded_hours: u32,
    /// Seconds between checks of an address registered in the last day. Older addresses are
    /// checked a tenth as often.
    pub poll_seconds: u64,
}
impl Default for DepositSweeps {
    fn default() -> Self {
        Self {
            enabled: true,
            max_watched: 10_000,
            per_client_per_day: 20,
            expire_days: 30,
            unfunded_hours: 24,
            poll_seconds: 30,
        }
    }
}
impl DepositSweeps {
    fn is_default(&self) -> bool {
        *self == Self::default()
    }
    fn validate(&self) -> Result<()> {
        config_ensure!(
            (1..=1_000_000).contains(&self.max_watched)
                && (1..=10_000).contains(&self.per_client_per_day)
                && (1..=365).contains(&self.expire_days)
                && (1..=720).contains(&self.unfunded_hours)
                && u64::from(self.unfunded_hours) <= u64::from(self.expire_days) * 24
                && (2..=3_600).contains(&self.poll_seconds),
            "Invalid depositSweeps: maxWatched 1 to 1000000, perClientPerDay 1 to 10000, expireDays 1 to 365, unfundedHours 1 to 720 and at most expireDays, pollSeconds 2 to 3600."
        );
        Ok(())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    #[serde(default)]
    pub deposit_screening: bool,
    #[serde(skip)]
    pub deposit_index: crate::runtime::deposit_screening::Index,
    #[serde(default)]
    pub code_hashes: BTreeMap<Address, String>,
    #[serde(default)]
    pub trusted_proxies: Vec<IpAddr>,
    #[serde(default)]
    pub pause_signing: bool,
    pub chain_id: u64,
    pub pool: Address,
    /// `SealDepositAdapter` on this pool: deposits the owner signs and this executor submits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deposit_adapter: Option<Address>,
    /// Optional immutable USDC sponsor for the active pair of margin adapters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub margin_sponsor: Option<Address>,
    /// The deployment's `BatchSettlement`, the pool's root verifier: with it this relayer offers
    /// the batch route (`batch`). From the selected run's `sealPool.batchSettlement`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_settlement: Option<Address>,
    /// How the batch route runs: see `Batch`.
    #[serde(default, skip_serializing_if = "Batch::is_default")]
    pub batch: Batch,
    /// `ConvertAdapter` for relayed idle/Aave conversions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub convert_adapter: Option<Address>,
    /// `IntentAdapter` whose Dutch-auction intents this service admits and publishes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent_adapter: Option<Address>,
    /// `SealDepositAddressFactory` of this pool: their owners' deposit addresses an exchange pays,
    /// which this executor sweeps into their owners' notes for each address's capped fee
    /// (`depositSweeps`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deposit_address_factory: Option<Address>,
    /// Finish existing watches under the previous factory. New registrations always use the current one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_deposit_address_factory: Option<Address>,
    /// The pool's first block, from the selected run: where `/history/logs` starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployment_block: Option<u64>,
    /// How this relayer watches and sweeps deposit addresses: see `DepositSweeps`.
    #[serde(default, skip_serializing_if = "DepositSweeps::is_default")]
    pub deposit_sweeps: DepositSweeps,
    /// Gas a sponsored deposit (`depositAdapter`) is quoted at; the fee check at submission
    /// prices the deposit's own estimate.
    #[serde(
        default = "deposit_gas",
        skip_serializing_if = "is_default_deposit_gas"
    )]
    pub deposit_gas: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub solver: Option<Solver>,
    /// Private RFQ: the hosted maker's adapter and limits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rfq: Option<Rfq>,
    /// Mainnet self-funding: a reserve key tops up the executor, earned tokens become ETH.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub treasury: Option<treasury::Policy>,
    /// The executor: every relayed action's `ctx.relayer`, which submits it and receives a public
    /// fee.
    pub executor: Address,
    pub submission_key: String,
    /// The pool's registered positions this relayer lists (the deployment's `sealPool.positions`).
    /// A fee is quoted in one whose token has an entry in `assets`.
    pub positions: Vec<PoolPosition>,
    /// How signed transactions reach a block (`runtime::submitter`).
    #[serde(default, skip_serializing_if = "Submitter::is_default")]
    pub submitter: Submitter,
    pub mode: String,
    /// Gas sponsorship; enabled by default for Sepolia test-subsidy mode only.
    #[serde(default)]
    pub subsidize_testnet_gas: bool,
    pub assets: BTreeMap<Address, Asset>,
    pub native_usd: Vec<Feed>,
    pub gas_price_oracle: Option<Address>,
    pub sequencer_uptime_feed: Option<Address>,
    pub max_block_age_seconds: u64,
    /// How long a quote stays valid, 60 to 600 seconds.
    #[serde(default = "pricing_defaults::quote_seconds")]
    pub quote_seconds: u64,
    pub gas_headroom_bps: u64,
    /// The markup on an action's network cost, in basis points: 1000 is 10%, 500 is 5%.
    #[serde(default = "pricing_defaults::service_markup_bps")]
    pub service_markup_bps: u64,
    /// Markups for particular operations, in basis points; the others use `serviceMarkupBps`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub service_markup_bps_by_operation: BTreeMap<String, u64>,
    /// Added to every quote after the markup, in wei.
    #[serde(default = "pricing_defaults::minimum_profit_wei")]
    pub minimum_profit_wei: String,
    pub max_fee_per_gas_wei: String,
    pub max_transaction_wei: String,
    pub daily_budget_wei: String,
    /// What root commits no fee has paid for yet may cost in a UTC day, in wei: those the batch
    /// route sends for `newRoot` slots and those sent ahead of `newRoot` direct spends. They count
    /// toward `dailyBudgetWei` too. Once it is used up, `newRoot` batch slots are refused and
    /// `newRoot` direct spends wait until the next day.
    #[serde(default = "pricing_defaults::root_commit_budget_wei")]
    pub root_commit_budget_wei: String,
    pub fee_claim_gas: u64,
    /// Other relayers whose transfer archives this one copies, as HTTPS origins. Every envelope
    /// copied is checked against the chain like an upload.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub archive_peers: Vec<String>,
    /// HTTPS origins whose public market and limit intents this hub follows.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub intent_peers: Vec<String>,
    /// Origin this operator consents to list in neighboring hubs' public directories.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent_public_url: Option<String>,
    pub action_gas: BTreeMap<String, u64>,
    pub unsigned_bytes: u64,
    pub confirmations: u64,
    pub work_difficulty: u8,
    /// This instance is one of several executor lanes: instances with their own executor keys
    /// and journals that share one database. Before signing, a lane reserves each note it spends
    /// in that database (`seal_lanes.reservations`), so no two lanes broadcast spends of one
    /// note. Without the database it signs nothing. Set it on every lane, or on none.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lane_reservations: bool,
    /// How much one client, and one pair of the book, may take. Every setting has a default.
    #[serde(default, skip_serializing_if = "Limits::is_default")]
    pub limits: Limits,
    /// Gas measured on this release's contracts, from `config/measured-gas.json`. Not part of the
    /// saved settings: `load_measured_gas` reads it at startup.
    #[serde(skip)]
    pub measured_gas: Option<MeasuredGas>,
    /// The policy settings the operator chose (`set`), as saved; every other `policy::FIELDS`
    /// setting is this release's default (`policy::defaults`).
    #[serde(default, skip_serializing_if = "serde_json::Map::is_empty")]
    pub overrides: serde_json::Map<String, serde_json::Value>,
}
fn deposit_gas() -> u64 {
    crate::domain::deposit::DEPOSIT_GAS
}
fn is_default_deposit_gas(gas: &u64) -> bool {
    *gas == deposit_gas()
}
/// A private submission endpoint: HTTPS, or HTTP on this machine for tests. It carries signed
/// transactions only, so it needs no credentials in the URL.
fn private_endpoint(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|parsed| {
        parsed.username().is_empty()
            && parsed.password().is_none()
            && (parsed.scheme() == "https"
                || (parsed.scheme() == "http"
                    && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"))))
    })
}
/// A JSON log line about loading the configuration, on stderr: commands such as `pin-code` print
/// their result on stdout, which callers parse.
fn notice(event: &str, details: serde_json::Value) {
    eprintln!(
        "{}",
        serde_json::json!({"time": crate::transport::rpc::now(), "level": "info", "event": event, "details": details})
    );
}

/// Where an operation's quoted gas comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GasSource {
    /// `config/measured-gas.json`.
    Measured,
    /// A configured action, claim or batch budget.
    Config,
}
impl GasSource {
    pub fn name(self) -> &'static str {
        match self {
            Self::Measured => "measured",
            Self::Config => "config",
        }
    }
}

/// Gas used by each action on this release's contracts, from `config/measured-gas.json`: receipts
/// of real-proof transactions, written by `just measure-gas`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MeasuredGas {
    /// SHA-256 over the measured sources, 64 hex digits.
    pub source_digest: String,
    /// Each measured source's SHA-256, by repository path.
    pub source_files: BTreeMap<String, String>,
    /// Gas one relayed action uses, by operation: its two-note variant where one was measured,
    /// and the dearest of its forms when a quote does not say which.
    pub actions: BTreeMap<String, u64>,
    /// Mode-specific receipts for direct operations, keyed by operation and position mode.
    pub variants: BTreeMap<String, BTreeMap<String, u64>>,
    /// Fee notes one claim consolidates.
    pub claim_batch: u64,
    /// Gas of that claim.
    pub consolidation: Option<u64>,
    /// Gas of `SealPool.commitRoot` (the `commitRoot` row), when measured.
    pub root_commit: Option<u64>,
    /// The batch route's four transactions (a `batch` row): the slots it settled and their gas.
    pub batch: Option<(u64, u64)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeasuredFile {
    version: u64,
    claim_batch: u64,
    sources: MeasuredSources,
    measurements: Vec<Measurement>,
}
#[derive(Deserialize)]
struct MeasuredSources {
    digest: String,
    files: BTreeMap<String, String>,
}
#[derive(Deserialize)]
struct Measurement {
    id: String,
    action: String,
    /// The relayer operation the transaction is, if any.
    #[serde(default)]
    operation: Option<String>,
    notes: u64,
    /// Submitted by a relayer, with its fee and executor checks: what a quote pays for.
    relayed: bool,
    gas: u64,
    /// The slots a `batch` row settled.
    #[serde(default)]
    slots: Option<u64>,
}

const STALE_MEASUREMENTS: &str = "config/measured-gas.json is stale: contracts changed since gas was measured. Run just measure-gas, or remove the file to quote actionGas.";

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}
fn is_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && value.bytes().any(|b| b != b'0')
}
/// A repository path the file may name: relative, with no `..`.
fn is_source_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && Path::new(path)
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
}

/// A direct receipt may name the mode of the fee position.
fn variant_of(operation: &str, m: &Measurement) -> Option<&'static str> {
    match operation {
        "withdraw" | "transfer" | "consolidate" if m.id.ends_with("-idle") => Some("idle"),
        "withdraw" | "transfer" | "consolidate" if m.id.ends_with("-aave") => Some("aave"),
        _ => None,
    }
}

impl MeasuredGas {
    /// Parses `config/measured-gas.json`. A malformed file, one whose digest is not the digest of
    /// its own source list, or one written in another file version, is refused: quotes never
    /// price gas from a file they cannot trust.
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let file: MeasuredFile = serde_json::from_slice(bytes).context(ConfigurationFailure(
            "config/measured-gas.json is malformed. Regenerate it with just measure-gas, or remove it to quote actionGas.",
        ))?;
        config_ensure!(
            file.version == 1,
            "config/measured-gas.json is stale: it was written in another file version. Regenerate it with just measure-gas."
        );
        let sources = &file.sources;
        config_ensure!(
            is_digest(&sources.digest)
                && !sources.files.is_empty()
                && sources.files.len() <= 4096
                && sources
                    .files
                    .iter()
                    .all(|(path, hash)| is_source_path(path) && is_digest(hash)),
            "config/measured-gas.json has a malformed source digest. Regenerate it with just measure-gas."
        );
        // `measuredGasDigest`: each file's hash and path, in path order.
        let listed = sources
            .files
            .iter()
            .map(|(path, hash)| format!("{hash}  {path}\n"))
            .collect::<String>();
        config_ensure!(
            sha256_hex(listed.as_bytes()) == sources.digest,
            "config/measured-gas.json has a source digest that does not match its source list. Regenerate it with just measure-gas."
        );
        // Gas measured on another pool's contracts prices nothing here.
        config_ensure!(
            sources
                .files
                .keys()
                .any(|path| path.ends_with("/SealPool.sol")),
            "config/measured-gas.json measures another pool's contracts. Run just measure-gas, or remove the file to quote actionGas."
        );
        let mut ids = BTreeSet::new();
        config_ensure!(
            (2..=64).contains(&file.claim_batch)
                && !file.measurements.is_empty()
                && file.measurements.len() <= 1024
                && file.measurements.iter().all(|m| {
                    !m.id.is_empty()
                        && m.id.len() <= 64
                        && !m.action.is_empty()
                        && m.action.len() <= 32
                        && m.notes <= 64
                        && (21_000..=30_000_000).contains(&m.gas)
                        && ids.insert(m.id.as_str())
                }),
            "config/measured-gas.json has a missing, duplicate or implausible measurement. Regenerate it with just measure-gas."
        );
        // What a relayer pays for: the relayed transaction, two notes where measured, else the
        // most expensive relayed form (a deposit into Aave over one into an idle position).
        let actions = OPERATIONS
            .iter()
            .filter_map(|operation| {
                let relayed = || {
                    file.measurements
                        .iter()
                        .filter(|m| m.relayed && m.operation.as_deref() == Some(*operation))
                };
                relayed()
                    // A collection quote covers any supported profile in each step.
                    .filter(|m| m.notes == QUOTED_NOTES)
                    .map(|m| m.gas)
                    .max()
                    .or_else(|| relayed().map(|m| m.gas).max())
                    .map(|gas| ((*operation).to_owned(), gas))
            })
            .collect();
        // The forms one operation's quote can name, each priced like the operation itself.
        let mut forms: BTreeMap<(String, String), Vec<&Measurement>> = BTreeMap::new();
        for m in file.measurements.iter().filter(|m| m.relayed) {
            if let Some(form) = m
                .operation
                .as_deref()
                .and_then(|operation| variant_of(operation, m))
            {
                forms
                    .entry((m.operation.clone().unwrap_or_default(), form.to_owned()))
                    .or_default()
                    .push(m);
            }
        }
        let mut variants: BTreeMap<String, BTreeMap<String, u64>> = BTreeMap::new();
        for ((operation, form), rows) in forms {
            let gas = rows
                .iter()
                .filter(|m| m.notes == QUOTED_NOTES)
                .map(|m| m.gas)
                .max()
                .or_else(|| rows.iter().map(|m| m.gas).max());
            if let Some(gas) = gas {
                variants.entry(operation).or_default().insert(form, gas);
            }
        }
        let consolidation = file
            .measurements
            .iter()
            .filter(|m| m.action == "consolidate" && m.notes == file.claim_batch)
            .map(|m| m.gas)
            .max();
        let root_commit = file
            .measurements
            .iter()
            .filter(|m| m.action == "commitRoot")
            .map(|m| m.gas)
            .max();
        // The batch route's measured fixed part is the dearest such row's gas less its slots'.
        let batch = file
            .measurements
            .iter()
            .filter(|m| m.action == "batch")
            .filter_map(|m| Some((m.slots.filter(|n| (1..=BATCH_SLOTS).contains(n))?, m.gas)))
            .max_by_key(|(slots, gas)| gas.saturating_sub(slots * BATCH_SLOT_GAS));
        Ok(Self {
            source_digest: sources.digest.clone(),
            source_files: sources.files.clone(),
            actions,
            variants,
            claim_batch: file.claim_batch,
            consolidation,
            root_commit,
            batch,
        })
    }
    /// Compares the measured sources with the checkout at `root`. A changed or missing source
    /// makes the measurements stale. Returns false when `root` holds none of them, as when the
    /// service runs from an installed copy, so nothing could be compared.
    pub fn check_sources(&self, root: &Path) -> Result<bool> {
        if !self
            .source_files
            .keys()
            .any(|path| root.join(path).is_file())
        {
            return Ok(false);
        }
        for (path, hash) in &self.source_files {
            let current =
                fs::read(root.join(path)).context(ConfigurationFailure(STALE_MEASUREMENTS))?;
            config_ensure!(
                sha256_hex(&current) == *hash,
                "config/measured-gas.json is stale: contracts changed since gas was measured. Run just measure-gas, or remove the file to quote actionGas."
            );
        }
        Ok(true)
    }
}
pub fn uint(value: &str) -> Result<U256> {
    ensure!(
        !value.is_empty()
            && value.len() <= 78
            && value.bytes().all(|b| b.is_ascii_digit())
            && (value == "0" || !value.starts_with('0')),
        "Invalid decimal integer"
    );
    Ok(U256::from_str_radix(value, 10)?)
}
impl Config {
    /// Unit of account for profitable quotes. Both production chains identify six-decimal USDC by address.
    pub(crate) fn quote_usdc(&self) -> Option<&Asset> {
        self.assets.values().find(|asset| match self.chain_id {
            1 => asset.underlying == treasury::ETHEREUM_USDC && asset.decimals == 6,
            8453 => asset.underlying == treasury::BASE_USDC && asset.decimals == 6,
            _ => asset.symbol.as_deref() == Some("USDC"),
        })
    }

    /// The markup this relayer charges on an operation's network cost, in basis points.
    pub fn markup_bps(&self, operation: &str) -> u64 {
        self.service_markup_bps_by_operation
            .get(operation)
            .copied()
            .unwrap_or(self.service_markup_bps)
    }
    /// Whether fees are priced at Ethereum mainnet's gas price and gas, what each action would
    /// cost there (`transport::reference_gas`): on Sepolia in test-subsidy mode. Its transactions
    /// are still signed, budgeted and paid at Sepolia's own.
    pub fn quotes_mainnet_gas(&self) -> bool {
        self.chain_id == 11155111 && self.mode == "test-subsidy"
    }
    /// The `actionGas` budget an unmeasured `operation` is quoted at: Ethereum mainnet's when this
    /// relayer quotes mainnet gas, never above its own.
    fn quoted_budget(&self, operation: &str) -> Option<u64> {
        let budget = *self.action_gas.get(operation)?;
        Some(
            match ETHEREUM_ACTION_GAS
                .iter()
                .find(|(name, _)| *name == operation)
                .filter(|_| self.quotes_mainnet_gas())
            {
                Some((_, gas)) => (*gas).min(budget),
                None => budget,
            },
        )
    }
    /// Gas one enabled `operation` is quoted at: its measurement with the allowance
    /// (`with_allowance`), else its `actionGas` budget (`quoted_budget`). Never above the budget,
    /// which bounds the gas the worker signs.
    pub fn quoted_gas(&self, operation: &str) -> Option<(u64, GasSource)> {
        let budget = *self.action_gas.get(operation)?;
        Some(
            match self
                .measured_gas
                .as_ref()
                .and_then(|measured| measured.actions.get(operation))
            {
                Some(gas) => (with_allowance(*gas).min(budget), GasSource::Measured),
                None => (self.quoted_budget(operation)?, GasSource::Config),
            },
        )
    }
    /// Gas for this exact form only. A generic receipt must not be advertised as
    /// an idle or Aave measurement.
    pub fn measured_variant_gas(&self, operation: &str, variant: &str) -> Option<u64> {
        let budget = *self.action_gas.get(operation)?;
        let gas = *self
            .measured_gas
            .as_ref()?
            .variants
            .get(operation)?
            .get(variant)?;
        Some(with_allowance(gas).min(budget))
    }
    /// Gas of one claim of eight fee notes: its measurement with the allowance, else
    /// `feeClaimGas` (no more than Ethereum mainnet's when this relayer quotes mainnet gas).
    pub fn claim_gas(&self) -> (u64, GasSource) {
        match self
            .measured_gas
            .as_ref()
            .and_then(|measured| measured.consolidation)
        {
            Some(gas) => (with_allowance(gas), GasSource::Measured),
            None if self.quotes_mainnet_gas() => (
                self.fee_claim_gas.min(ETHEREUM_CLAIM_GAS),
                GasSource::Config,
            ),
            None => (self.fee_claim_gas, GasSource::Config),
        }
    }
    /// Gas the commitment of the pool's root adds to a `newRoot` quote: the measured
    /// `commitRoot` with the allowance, else `ROOT_COMMIT_GAS`, never above it.
    pub fn root_commit_gas(&self) -> (u64, GasSource) {
        let cap = ROOT_COMMIT_GAS;
        match self
            .measured_gas
            .as_ref()
            .and_then(|measured| measured.root_commit)
        {
            Some(gas) => (with_allowance(gas).min(cap), GasSource::Measured),
            None => (cap, GasSource::Config),
        }
    }
    /// The batch route's fixed gas: the measured batch row's less its rows, with the measured
    /// allowance, else `BATCH_FIXED_GAS`.
    pub fn batch_fixed_gas(&self) -> (u64, GasSource) {
        match self
            .measured_gas
            .as_ref()
            .and_then(|measured| measured.batch)
        {
            Some((slots, gas)) => (
                with_allowance(gas.saturating_sub(slots * BATCH_SLOT_GAS)),
                GasSource::Measured,
            ),
            None => (BATCH_FIXED_GAS, GasSource::Config),
        }
    }
    /// Fee notes one claim consolidates: the measured claim's, else eight.
    pub fn claim_batch(&self) -> u64 {
        self.measured_gas
            .as_ref()
            .map_or(CLAIM_NOTES, |measured| measured.claim_batch)
    }
    /// Reads the gas measurements: `SEAL_MEASURED_GAS` (`off` for none), else
    /// `config/measured-gas.json` from the working directory. Without that file every quote uses `actionGas` and `feeClaimGas`,
    /// which is logged. A malformed file, or one whose measurements exceed this relayer's
    /// `actionGas` budgets, is refused.
    pub fn load_measured_gas(&mut self) -> Result<()> {
        // The measurements follow Ethereum mainnet's gas schedule. Sepolia prices state creation
        // several times higher (a sponsored deposit uses about 2M gas there, against 549k
        // measured). A profitable Sepolia relayer quotes its `actionGas` budgets
        // (`SEPOLIA_ACTION_GAS`), so it is paid for the gas it spends. In test-subsidy mode a
        // Sepolia relayer charges what each action would cost on Ethereum mainnet: these
        // measurements, at mainnet's gas price.
        if self.chain_id == 11155111 && !self.quotes_mainnet_gas() {
            self.measured_gas = None;
            return Ok(());
        }
        // A testnet relayer must start from `git pull` and `make run` alone: measurements it
        // cannot use leave it quoting Ethereum mainnet's budgets (`ETHEREUM_ACTION_GAS`).
        if self.quotes_mainnet_gas() {
            let loaded = self.load_measured_gas_from_env();
            if loaded.is_err() {
                self.measured_gas = None;
                notice(
                    "measured gas unusable, quoting Ethereum budgets",
                    serde_json::json!({}),
                );
            }
            return Ok(());
        }
        self.load_measured_gas_from_env()
    }
    /// `load_measured_gas` for the file `SEAL_MEASURED_GAS` names, else the checkout's.
    fn load_measured_gas_from_env(&mut self) -> Result<()> {
        match env::var_os("SEAL_MEASURED_GAS").filter(|path| !path.is_empty()) {
            // Quotes use `actionGas`: what `just measure-gas` runs with while it measures.
            Some(path) if path == "off" => {
                self.measured_gas = None;
                notice(
                    "measured gas off, quoting configured gas",
                    serde_json::json!({"operations": self.action_gas.keys().collect::<Vec<_>>()}),
                );
                Ok(())
            }
            Some(path) => self.load_measured_gas_at(&PathBuf::from(path), true),
            None => self.load_measured_gas_at(&PathBuf::from(MEASURED_GAS_FILE), false),
        }
    }
    /// `load_measured_gas` from `path`; a missing file is an error only when it was `required`.
    pub(crate) fn load_measured_gas_at(&mut self, path: &Path, required: bool) -> Result<()> {
        let measured = match fs::read(path) {
            Ok(bytes) => Some(MeasuredGas::parse(&bytes)?),
            Err(error) if error.kind() == ErrorKind::NotFound && !required => None,
            Err(_) => anyhow::bail!(ConfigurationFailure(
                "Cannot read the SEAL_MEASURED_GAS file. Point it at config/measured-gas.json, or unset it."
            )),
        };
        let mut sources_checked = false;
        if let Some(measured) = &measured {
            // `config/measured-gas.json` sits in the checkout's `config/`.
            let root = path
                .parent()
                .and_then(Path::parent)
                .unwrap_or_else(|| Path::new(""));
            let root = if root.as_os_str().is_empty() {
                Path::new(".")
            } else {
                root
            };
            sources_checked = measured.check_sources(root)?;
            self.check_measured_gas(measured)?;
        }
        self.measured_gas = measured;
        if let Some(measured) = &self.measured_gas {
            notice(
                "measured gas loaded",
                serde_json::json!({
                    "file": path.display().to_string(),
                    "sourceDigest": measured.source_digest,
                    "sourcesChecked": sources_checked,
                }),
            );
        }
        let fallback = self
            .action_gas
            .keys()
            .filter(|operation| {
                self.quoted_gas(operation)
                    .is_some_and(|(_, source)| source == GasSource::Config)
            })
            .cloned()
            .collect::<Vec<_>>();
        if !fallback.is_empty() || self.claim_gas().1 == GasSource::Config {
            notice(
                "measured gas missing, quoting configured gas",
                serde_json::json!({
                    "file": path.display().to_string(),
                    "found": self.measured_gas.is_some(),
                    "operations": fallback,
                    "claim": self.claim_gas().1 == GasSource::Config,
                }),
            );
        }
        Ok(())
    }
    /// Measurements above an `actionGas` budget are stale: the worker could not sign within the
    /// budget the gas the quote charged for.
    fn check_measured_gas(&self, measured: &MeasuredGas) -> Result<()> {
        let forms = measured
            .variants
            .iter()
            .flat_map(|(operation, forms)| forms.values().map(move |gas| (operation, gas)));
        config_ensure!(
            measured
                .actions
                .iter()
                .chain(forms)
                .all(|(operation, gas)| self
                    .action_gas
                    .get(operation)
                    .is_none_or(|budget| gas <= budget)),
            "config/measured-gas.json measures more gas than an actionGas budget allows. Regenerate it for this release, or raise that budget."
        );
        Ok(())
    }

    /// A quote lifetime saved by an earlier release, which allowed an hour, is lowered to
    /// `MAX_QUOTE_SECONDS`: quotes are priced at the current gas price and must not outlive it.
    /// `run` saves the lowered value like the rest of the selected configuration.
    pub(crate) fn apply_quote_policy(&mut self) {
        if self.quote_seconds > MAX_QUOTE_SECONDS && self.quote_seconds <= 3600 {
            notice(
                "quote lifetime lowered",
                serde_json::json!({"saved": self.quote_seconds, "quoteSeconds": MAX_QUOTE_SECONDS}),
            );
            self.quote_seconds = MAX_QUOTE_SECONDS;
        }
    }
    pub(crate) fn apply_sepolia_policy(&mut self) {
        if self.chain_id != 11155111 {
            return;
        }
        for (operation, minimum) in SEPOLIA_ACTION_GAS {
            if let Some(gas) = self.action_gas.get_mut(operation) {
                *gas = (*gas).max(minimum);
            }
        }
        if PRIVATE_FEE_OPERATIONS
            .iter()
            .any(|operation| self.action_gas.contains_key(*operation))
        {
            self.fee_claim_gas = self.fee_claim_gas.max(SEPOLIA_CLAIM_GAS);
        }
        // Mintable test tokens must not hold accepted test intents behind a
        // profitability check. Transaction, balance and daily caps still apply.
        if self.mode == "test-subsidy" {
            self.subsidize_testnet_gas = true;
        }
    }
    pub fn load() -> Result<Self> {
        let mut config = Self::read()?;
        config.apply_quote_policy();
        config.apply_sepolia_policy();
        config.validate().map_err(|error| {
            if error.is::<ConfigurationFailure>() {
                error
            } else {
                error.context(ConfigurationFailure(
                    "Worker configuration contains an invalid numeric, key or URL field.",
                ))
            }
        })?;
        config.load_measured_gas()?;
        Ok(config)
    }
    /// Parse saved operator settings before applying selected testnet bindings.
    pub(crate) fn read() -> Result<Self> {
        Self::parse(Self::read_value()?)
    }
    /// The saved operator settings as JSON, with this release's defaults for every policy setting
    /// the operator did not choose (`policy`), before checking their fields against this release.
    pub(crate) fn read_value() -> Result<serde_json::Value> {
        Self::resolve(Self::read_file()?)
    }
    /// The file `SEAL_RELAYER_CONFIG` names, as saved.
    pub(crate) fn read_file() -> Result<serde_json::Value> {
        let path = env::var("SEAL_RELAYER_CONFIG").context(ConfigurationFailure(
            "SEAL_RELAYER_CONFIG is missing. Select the initialized private environment with INTENT_ENV_FILE.",
        ))?;
        let bytes = fs::read(path).context(ConfigurationFailure(
            "Cannot read SEAL_RELAYER_CONFIG. Check that its JSON file exists and is readable by the worker.",
        ))?;
        serde_json::from_slice(&bytes).context(ConfigurationFailure(INVALID_FIELDS))
    }
    /// Resolve explicit overrides against the current release defaults.
    pub(crate) fn resolve(mut saved: serde_json::Value) -> Result<serde_json::Value> {
        // Earlier releases saved the switch of the removed testnet inbox in every configuration.
        // It configures nothing now; the next `run` saves the configuration without it.
        if let Some(fields) = saved.as_object_mut() {
            fields.remove("insecureTestnetInbox");
        }
        policy::effective(&saved)
    }
    /// What to save for this configuration: no policy setting the operator did not choose.
    pub(crate) fn saved_value(&self) -> Result<serde_json::Value> {
        policy::saved(serde_json::to_value(self)?)
    }
    /// Each policy setting, its value and whether it is a `default` or an `override`.
    pub fn policy_report(&self) -> Result<serde_json::Value> {
        Ok(policy::report(&serde_json::to_value(self)?))
    }
    pub(crate) fn parse(mut value: serde_json::Value) -> Result<Self> {
        // Serde's Policy::default is Ethereum. Apply Base defaults first, preserving
        // explicit fields so validation can reject a mismatched deployment.
        if value["chainId"] == 8453
            && let Some(settings) = value
                .get_mut("treasury")
                .and_then(serde_json::Value::as_object_mut)
        {
            let defaults = treasury::Policy::for_chain(8453);
            settings
                .entry("router")
                .or_insert(serde_json::to_value(defaults.router)?);
            settings
                .entry("quoter")
                .or_insert(serde_json::to_value(defaults.quoter)?);
            settings
                .entry("weth")
                .or_insert(serde_json::to_value(defaults.weth)?);
            settings
                .entry("tokens")
                .or_insert(serde_json::to_value(defaults.tokens)?);
        }
        serde_json::from_value(value).context(ConfigurationFailure(INVALID_FIELDS))
    }
    pub fn validate(&self) -> Result<()> {
        self.batch.validate()?;
        config_ensure!(
            self.overrides
                .keys()
                .all(|field| policy::FIELDS.contains(&field.as_str())),
            "overrides names a setting that is not pricing or a limit"
        );
        if let Some(policy) = &self.treasury {
            policy.validate(
                self.chain_id,
                self.executor,
                uint(&self.max_fee_per_gas_wei)?,
            )?;
            config_ensure!(
                !self.native_usd.is_empty(),
                "The treasury needs the ETH/USD feed in nativeUsd"
            );
        }
        if let Some(solver) = &self.solver {
            config_ensure!(
                self.intent_adapter.is_some(),
                "The solver requires an intent adapter"
            );
            config_ensure!(
                !solver.contract.is_zero()
                    && !solver.swap_router.is_zero()
                    && solver.wrapped_native.is_none_or(|weth| !weth.is_zero())
                    && solver.contract != solver.swap_router
                    && (1..1_000_000).contains(&solver.pool_fee)
                    && (1..=60).contains(&solver.poll_seconds),
                "Invalid solver route or poll interval"
            );
            config_ensure!(
                !uint(&solver.max_fee_per_gas_wei)?.is_zero()
                    && uint(&solver.max_fee_per_gas_wei)? <= uint(&self.max_fee_per_gas_wei)?,
                "Invalid solver gas price limit"
            );
            let tiers: BTreeSet<u32> = solver.fee_tiers.iter().copied().collect();
            config_ensure!(
                (1..=8).contains(&solver.fee_tiers.len())
                    && tiers.len() == solver.fee_tiers.len()
                    && tiers.iter().all(|tier| (1..1_000_000).contains(tier))
                    && solver.quoter.is_none_or(|quoter| {
                        !quoter.is_zero()
                            && quoter != solver.contract
                            && quoter != solver.swap_router
                    }),
                "Invalid solver fee tiers or quoter"
            );
            let via: BTreeSet<Address> = solver.via.iter().copied().collect();
            config_ensure!(
                solver.via.len() <= 4
                    && via.len() == solver.via.len()
                    && (solver.via.is_empty() || solver.quoter.is_some())
                    && via.iter().all(|token| {
                        !token.is_zero()
                            && *token != solver.contract
                            && *token != solver.swap_router
                    }),
                "Invalid solver route tokens: at most four distinct tokens, and only with a quoter"
            );
            if let Some(mock) = &solver.mock_market {
                config_ensure!(
                    self.chain_id == 11155111
                        && mock.router != mock.quoter
                        && [mock.router, mock.quoter].into_iter().all(|address| {
                            !address.is_zero()
                                && address != solver.contract
                                && self.code_hashes.contains_key(&address)
                        })
                        && (1..1_000_000).contains(&mock.pool_fee)
                        && mock.assets.len() >= 2
                        && mock.assets.contains(&mock.hub)
                        && mock.assets.iter().all(|asset| {
                            !asset.is_zero() && self.positions.iter().any(|p| p.token == *asset)
                        }),
                    "Invalid Sepolia mock market"
                );
            }
            config_ensure!(
                solver.min_notional_usd <= 1_000_000_000
                    && (1..=100).contains(&solver.public_fallback_blocks)
                    && solver
                        .private_rpc_url
                        .as_deref()
                        .is_none_or(private_endpoint),
                "Invalid solver minimum or private submission endpoint"
            );
            // On Ethereum a public fill is a sandwich's target: its floor bounds the loss to the
            // margin, but the margin is the solver's whole income.
            config_ensure!(
                self.chain_id != 1 || solver.private_rpc_url.is_some(),
                "On Ethereum the solver needs privateRpcUrl"
            );
        }

        config_ensure!(
            [1, 8453, 11155111, 31337, 31338, 31339].contains(&self.chain_id),
            "Unsupported intent service chain"
        );
        config_ensure!(
            !self.pool.is_zero() && !self.executor.is_zero() && self.pool != self.executor,
            "Invalid deployment identity"
        );
        config_ensure!(
            ["simulate", "profitable", "test-subsidy"].contains(&self.mode.as_str()),
            "Invalid execution mode"
        );
        config_ensure!(
            self.mode != "test-subsidy" || [11155111, 31337, 31338, 31339].contains(&self.chain_id),
            "Subsidies are testnet-only"
        );
        config_ensure!(
            !self.subsidize_testnet_gas
                || (self.chain_id == 11155111 && self.mode == "test-subsidy"),
            "Gas sponsorship requires Sepolia test-subsidy mode"
        );
        config_ensure!(
            !self.assets.is_empty() && self.assets.len() <= 128,
            "Invalid accepted assets"
        );
        config_ensure!(
            (60..=MAX_QUOTE_SECONDS).contains(&self.quote_seconds),
            "quoteSeconds must be 60 to 600. Remove it to use 180."
        );
        config_ensure!(
            (10000..=20000).contains(&self.gas_headroom_bps),
            "Invalid quote policy"
        );
        config_ensure!(
            self.service_markup_bps <= 10000,
            "serviceMarkupBps must be 0 to 10000 basis points: 1000 is 10%, 500 is 5%."
        );
        config_ensure!(
            self.service_markup_bps_by_operation
                .iter()
                .all(|(operation, bps)| OPERATIONS.contains(&operation.as_str()) && *bps <= 10000),
            "serviceMarkupBpsByOperation must name supported operations, each 0 to 10000 basis points."
        );
        config_ensure!(
            (1..=25).contains(&self.work_difficulty)
                && (1..=256).contains(&self.confirmations)
                && (1..=3600).contains(&self.max_block_age_seconds),
            "Invalid admission or confirmation policy"
        );
        config_ensure!(
            (4096..=294_912).contains(&self.unsigned_bytes),
            "Invalid transaction byte bound"
        );
        for value in [
            &self.max_fee_per_gas_wei,
            &self.max_transaction_wei,
            &self.daily_budget_wei,
            &self.root_commit_budget_wei,
        ] {
            config_ensure!(
                !uint(value)?.is_zero(),
                "An explicit positive budget is required"
            );
        }
        config_ensure!(
            self.intent_public_url
                .as_deref()
                .is_none_or(crate::transport::archive::valid_peer),
            "intentPublicUrl must be an HTTPS origin (or local HTTP for tests)"
        );
        for (peers, message) in [
            (
                &self.archive_peers,
                "archivePeers must list at most eight distinct HTTPS origins",
            ),
            (
                &self.intent_peers,
                "intentPeers must list at most eight distinct HTTPS origins",
            ),
        ] {
            ensure!(
                peers.len() <= 8
                    && peers
                        .iter()
                        .all(|peer| crate::transport::archive::valid_peer(peer))
                    && peers
                        .iter()
                        .collect::<std::collections::BTreeSet<_>>()
                        .len()
                        == peers.len(),
                ConfigurationFailure(message)
            );
        }
        self.limits.validate(self.work_difficulty)?;
        uint(&self.minimum_profit_wei)?;
        PublicKey::from_prefixed(&self.submission_key)?;
        self.submitter.validate()?;
        let mut ids = BTreeSet::new();
        config_ensure!(
            !self.positions.is_empty()
                && self.positions.len() <= 128
                && self.positions.iter().all(|position| {
                    ["idle", "aave"].contains(&position.mode.as_str())
                        && position.decimals <= 36
                        && !position.symbol.is_empty()
                        && position.symbol.len() <= 16
                        && position.id()
                            == U256::from_be_bytes(position.token.into_word().0)
                                | (U256::from(position.mode_number()) << 160)
                        && ids.insert(position.id)
                }),
            "Invalid positions: list the deployment's sealPool positions, each id = token | mode << 160"
        );
        for (operation, gas) in &self.action_gas {
            config_ensure!(
                OPERATIONS.contains(&operation.as_str()) && (21000..=20000000).contains(gas),
                "Unsupported action or gas budget"
            );
        }
        config_ensure!(!self.action_gas.is_empty(), "No enabled operations");
        if self.action_gas.contains_key("convert") {
            config_ensure!(
                self.convert_adapter.is_some_and(|adapter| {
                    !adapter.is_zero()
                        && adapter != self.pool
                        && adapter != self.executor
                        && [
                            self.deposit_adapter,
                            self.intent_adapter,
                            self.deposit_address_factory,
                            self.rfq.as_ref().map(|rfq| rfq.adapter),
                        ]
                        .iter()
                        .all(|other| *other != Some(adapter))
                        && self.code_hashes.contains_key(&adapter)
                }),
                "Relayed conversions require a pinned ConvertAdapter"
            );
        }
        if let Some(sponsor) = self.margin_sponsor {
            config_ensure!(
                !sponsor.is_zero()
                    && sponsor != self.pool
                    && sponsor != self.executor
                    && Some(sponsor) != self.deposit_adapter
                    && Some(sponsor) != self.intent_adapter
                    && Some(sponsor) != self.convert_adapter
                    && self.code_hashes.contains_key(&sponsor),
                "Margin sponsorship requires a distinct pinned contract"
            );
        }
        if let Some(adapter) = self.deposit_adapter {
            config_ensure!(
                !adapter.is_zero()
                    && adapter != self.pool
                    && adapter != self.executor
                    && Some(adapter) != self.intent_adapter,
                "Invalid deposit adapter"
            );
        }
        config_ensure!(
            (100_000..=2_000_000).contains(&self.deposit_gas),
            "depositGas must be 100000 to 2000000"
        );
        self.deposit_sweeps.validate()?;
        if let Some(previous) = self.previous_deposit_address_factory {
            config_ensure!(
                self.deposit_address_factory.is_some_and(
                    |active| active != previous && self.code_hashes.contains_key(&active)
                ) && self.code_hashes.contains_key(&previous),
                "A previous deposit factory requires two distinct pinned factories."
            );
        }
        for factory in [
            self.deposit_address_factory,
            self.previous_deposit_address_factory,
        ]
        .into_iter()
        .flatten()
        {
            config_ensure!(
                !factory.is_zero()
                    && factory != self.pool
                    && factory != self.executor
                    && [
                        self.deposit_adapter,
                        self.intent_adapter,
                        self.rfq.as_ref().map(|rfq| rfq.adapter),
                    ]
                    .iter()
                    .all(|other| *other != Some(factory)),
                "Invalid depositAddressFactory: it must be this pool's SealDepositAddressFactory, no other contract the service uses."
            );
        }
        if let Some(rfq) = &self.rfq {
            let adapter = rfq.adapter;
            config_ensure!(
                rfq.calldata.is_none_or(|address| {
                    !address.is_zero()
                        && address != self.pool
                        && address != adapter
                        && address != self.executor
                        && self.code_hashes.contains_key(&address)
                }),
                "RFQ calldata transport must be pinned"
            );
            config_ensure!(
                !adapter.is_zero()
                    && adapter != self.pool
                    && adapter != self.executor
                    && Some(adapter) != self.deposit_adapter
                    && Some(adapter) != self.intent_adapter,
                "Invalid RFQ adapter"
            );
            config_ensure!(
                (1..=64).contains(&rfq.open_trades_per_client)
                    && (16..=100_000).contains(&rfq.max_trades),
                "Invalid RFQ limits: openTradesPerClient 1 to 64, maxTrades 16 to 100000"
            );
        }
        // The claim of eight fee notes is one consolidation, a proof like a transfer's.
        if self.mode != "simulate"
            && let Some(transact_gas) = self.action_gas.get("transfer")
        {
            config_ensure!(
                self.fee_claim_gas >= *transact_gas,
                "feeClaimGas must be at least the transfer actionGas budget: the consolidation that claims fee notes is a proof like a transfer's."
            );
        }
        for feed in &self.native_usd {
            config_ensure!(
                !feed.address.is_zero()
                    && feed.decimals <= 18
                    && (1..=604800).contains(&feed.max_age_seconds),
                "Invalid native price feed"
            );
        }
        if matches!(self.chain_id, 1 | 8453) && self.mode == "profitable" {
            config_ensure!(
                self.quote_usdc().is_some(),
                "Production USDC valuation required"
            );
        }
        for asset in self.assets.values() {
            config_ensure!(
                !asset.underlying.is_zero(),
                "Invalid fee position underlying"
            );
            if self.chain_id == 11155111 && self.mode == "test-subsidy" {
                config_ensure!(
                    asset
                        .symbol
                        .as_deref()
                        .is_some_and(|symbol| IDS.iter().any(|(known, _)| *known == symbol)),
                    "Sepolia signing requires a supported reference symbol"
                );
            }
            if asset.native_wrapped && [1, 8453].contains(&self.chain_id) {
                let canonical: Address = if self.chain_id == 1 {
                    "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
                } else {
                    "0x4200000000000000000000000000000000000006"
                }
                .parse()?;
                config_ensure!(
                    asset.underlying == canonical,
                    "Only canonical WETH may use native valuation"
                );
            }
            config_ensure!(
                asset.decimals <= 18 && (!asset.native_wrapped || asset.decimals == 18),
                "Invalid asset decimals"
            );
            if self.mode == "profitable" && !asset.native_wrapped {
                config_ensure!(
                    !asset.usd.is_empty() && !self.native_usd.is_empty(),
                    "Missing price feed"
                );
            }
            if let Some(fee) = &asset.test_fee {
                config_ensure!(!uint(fee)?.is_zero(), "Invalid test fee");
            }
            for feed in &asset.usd {
                config_ensure!(
                    !feed.address.is_zero()
                        && feed.decimals <= 18
                        && (1..=604800).contains(&feed.max_age_seconds),
                    "Invalid price feed"
                );
            }
        }
        config_ensure!(
            self.chain_id != 8453
                || self.gas_price_oracle.is_some_and(|a| !a.is_zero())
                    && self.sequencer_uptime_feed.is_some_and(|a| !a.is_zero()),
            "Base requires its gas and sequencer uptime oracles"
        );
        // The pool history starts at the pool's first block. Without it no event is indexed, so no
        // memo is ever backed and the memos of relayed payments expire unread.
        config_ensure!(
            !matches!(self.chain_id, 1 | 8453)
                || self.deployment_block.is_some_and(|block| block > 0),
            "Ethereum and Base need deploymentBlock, the pool's first block, as the deployment run records it (sealPool.deploymentBlock in mainnet-config.json): without it the pool history never runs and no memo is ever backed."
        );
        match &self.measured_gas {
            Some(measured) => self.check_measured_gas(measured),
            None => Ok(()),
        }
    }
    pub fn transaction_target(&self, operation: &str) -> Result<Address> {
        ensure!(
            self.action_gas.contains_key(operation),
            "Unsupported operation"
        );
        if operation == "convert" {
            return self
                .convert_adapter
                .context("No conversion adapter configured");
        }
        Ok(self.pool)
    }
    pub fn aad(&self, id: &[u8; 32], kind: &str) -> Vec<u8> {
        format!(
            "seal.relay-{kind}:{}:{}:{}",
            hex::encode(id),
            self.chain_id,
            self.pool.to_string().to_lowercase()
        )
        .into_bytes()
    }
}

#[cfg(test)]
mod limit_tests {
    use super::Limits;

    #[test]
    fn the_order_book_uses_a_one_dollar_default_and_respects_operator_limits() {
        let defaults = Limits::default();
        for chain in [1, 8453, 11155111] {
            assert_eq!(defaults.minimum_intent_usd(chain), 1);
        }
        assert_eq!(defaults.minimum_intent_usd(31337), 5);
        for minimum in [0, 25] {
            let limits: Limits = serde_json::from_value(serde_json::json!({
                "minimumIntentUsd": minimum
            }))
            .unwrap();
            for chain in [1, 8453, 11155111, 31337] {
                assert_eq!(limits.minimum_intent_usd(chain), minimum);
            }
        }
    }
}

#[cfg(test)]
mod sepolia_policy_tests {
    use super::super::tests::support;

    #[test]
    fn testnet_policy_lifts_enabled_routes_and_keeps_spending_caps_and_mainnet_unchanged() {
        let mut c = support::config();
        for chain in [1, 8453, 31337] {
            c.chain_id = chain;
            let before = serde_json::to_value(&c).unwrap();
            c.apply_sepolia_policy();
            assert_eq!(serde_json::to_value(&c).unwrap(), before);
        }
        c.chain_id = 11155111;
        c.mode = "test-subsidy".into();
        c.pause_signing = true;
        let transaction = c.max_transaction_wei.clone();
        let daily = c.daily_budget_wei.clone();
        c.apply_sepolia_policy();
        assert!(c.subsidize_testnet_gas && c.pause_signing);
        assert_eq!(c.action_gas["withdraw"], 9_000_000);
        assert_eq!(c.action_gas["consolidate"], 18_500_000);
        assert_eq!(c.fee_claim_gas, 9_500_000);
        assert_eq!(c.max_transaction_wei, transaction);
        assert_eq!(c.daily_budget_wei, daily);
        c.action_gas.insert("withdraw".into(), 15_000_000);
        c.apply_sepolia_policy();
        assert_eq!(c.action_gas["withdraw"], 15_000_000);
    }
}

#[cfg(test)]
mod removed_settings_tests {
    use super::super::tests::support;
    use serde_json::json;

    /// An operator must take these out rather than believe they still do something.
    #[test]
    fn order_book_swap_and_pool_generation_settings_are_refused() {
        let saved = serde_json::to_value(support::config()).unwrap();
        let adapter = json!("0x0000000000000000000000000000000000000900");
        for (key, value) in [
            (
                "orderMatching",
                json!({"enabled":false,"gasLimit":12000000,"maxTransactionWei":"1"}),
            ),
            ("swapAdapter", adapter),
            ("unknownPool", json!(true)),
            // Intents are cancelled by spending a note, never by a sponsored signature.
            ("sponsorCancellations", json!(true)),
            ("dailyCancellationBudgetWei", json!("1")),
        ] {
            let mut config = saved.clone();
            config[key] = value;
            assert!(
                serde_json::from_value::<super::Config>(config).is_err(),
                "{key}"
            );
        }
        for operation in [
            "order",
            "swap",
            "match",
            "settle",
            "direct",
            "collection",
            "convert",
        ] {
            let mut config: super::Config = serde_json::from_value(saved.clone()).unwrap();
            config.action_gas.insert(operation.into(), 1_000_000);
            assert!(config.validate().is_err(), "{operation}");
        }
    }

    /// Each asset, keyed by the token its positions hold, names the token it pays out.
    #[test]
    fn every_asset_names_the_token_its_position_holds() {
        let saved = serde_json::to_value(support::config()).unwrap();
        let position = saved["assets"].as_object().unwrap().keys().next().unwrap();
        let mut missing = saved.clone();
        missing["assets"][position]
            .as_object_mut()
            .unwrap()
            .remove("underlying");
        assert!(serde_json::from_value::<super::Config>(missing).is_err());
        let mut config: super::Config = serde_json::from_value(saved.clone()).unwrap();
        config.validate().unwrap();
        config.assets.values_mut().next().unwrap().underlying = super::Address::ZERO;
        assert!(config.validate().is_err());
    }
}

#[cfg(test)]
mod earlier_release_tests {
    use super::super::tests::support;

    #[test]
    fn a_configuration_saved_with_the_testnet_inbox_switch_loads_and_saves_without_it() {
        let config = support::config();
        let mut saved = config.saved_value().unwrap();
        saved["insecureTestnetInbox"] = serde_json::json!(false);
        // This release refuses the field anywhere but here.
        assert!(super::Config::parse(super::policy::effective(&saved).unwrap()).is_err());
        let loaded = super::Config::parse(super::Config::resolve(saved).unwrap()).unwrap();
        let again = loaded.saved_value().unwrap();
        assert!(again.get("insecureTestnetInbox").is_none());
        assert_eq!(again, config.saved_value().unwrap());
    }
}
