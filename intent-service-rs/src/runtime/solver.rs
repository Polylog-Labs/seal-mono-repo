//! The reference solver: fills open intents from the hub's book through `SealRouteSolver`.
//!
//! Each tick walks the book, oldest first, and plans each intent's fill: the sold tokens the
//! pool redeems for it, what the auction pulls for it, read from the adapter with its fill fee,
//! and the swap that pays for it. Ethereum ERC-20 orders compare direct and two-hop
//! Uniswap V3 routes, pinned Curve pools and disjoint two-leg splits. Each fill is
//! simulated alone and kept only when what it leaves the solver covers its gas, converted to the
//! bought token at the oracle prices, and its purchase is worth at least the configured minimum.
//! Every swap carries that floor as its `amountOutMinimum`, so a price moved against the fill, by
//! the market or a sandwich, reverts it instead of costing the solver. On Ethereum and Base
//! nothing is filled without both prices. A revert is the ordinary answer for an auction that has
//! not yet decayed to the market: the intent is left for a later tick and said once.
//!
//! One intent per transaction (`domain::solver`): the first one that pays is sent, straight after
//! a successful simulation of exactly that transaction and a check at the newest block that
//! neither of its proof's nullifiers was spent. One transaction is in flight at a time. A fill
//! that is mined and reverts, or that reverts right before sending, lowers the priority of its
//! intent and of the notes it spends for a while, so one intent that cannot fill does not take
//! every tick. With a private endpoint the fill goes there, out of the public mempool, and is
//! broadcast publicly only if it stays unmined for a few blocks and still succeeds at the newest
//! block. On Ethereum the solver does not start without one. A fill's gas is priced at the tip it
//! is signed with, a replacement's 12.5% raise included.
//!
//! Nothing here needs saving. A fill that was broadcast settles onchain whether or not this
//! process is alive, and everything else is read again from the book and the chain, so stopping
//! the solver is dropping its task. A fill it sees mined closes its intent in the book at once.
//!
//! `SealRouteSolver` lets anyone fill and pays what a fill leaves over to its sender, so the key
//! that signs fills is the solver's whole identity. It must not be the executor's: the relayer
//! signs the executor's nonces from its journal, and a second sender would invalidate them.

use futures_util::{StreamExt, TryStreamExt, stream};
mod ethereum;
pub(crate) use ethereum::ethereum_defaults;

use std::{
    collections::{HashMap, HashSet},
    result::Result as StdResult,
    str::FromStr,
    sync::Arc,
    time::Duration,
};

use alloy::{
    consensus::{SignableTransaction, TxEip1559},
    eips::Encodable2718,
    primitives::{Address, B256, Bytes, TxKind, U256, aliases::U24, keccak256},
    signers::{SignerSync, local::Secp256k1Signer},
    sol_types::SolCall,
};
use anyhow::{Context, Result, ensure};
use deadpool_postgres::Pool;
use serde_json::{Value, json};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time,
};

use super::{
    direct::{Direct, Sponsored},
    nonce::{Delay, bumped},
};
use crate::{
    config::{Config, MockMarket, uint},
    crypto,
    domain::{
        abi::SealPool,
        auction::{self, Fill, Intent, WireIntent, adapterCall, owedCall, poolCall},
        quote::muldiv,
        solver::{self, Swap, Venue, Via},
        stark,
        treasury::transferCall,
    },
    storage::book::{self, Open, Outcome},
    transport::rpc::{
        Head, Limiter, Mined, Rpc, SimulationRevert, decimalsCall, now, number, quantity, rpc_cause,
    },
};

/// The private environment entry holding the key that signs fills.
pub const KEY: &str = "SEAL_SOLVER_PRIVATE_KEY";
/// Below this balance the filler is topped up from the executor.
const FILLER_FLOOR_WEI: u128 = 5_000_000_000_000_000;
const FILLER_TOP_UP_WEI: u128 = 15_000_000_000_000_000;
/// The executor keeps at least this much for the transactions it relays.
const EXECUTOR_RESERVE_WEI: u128 = 20_000_000_000_000_000;
/// How long a top-up is watched for its receipt.
const FUNDING_WAIT_SECONDS: u64 = 120;
/// How often the filler's balance is checked.
const FUNDING_CHECK_SECONDS: u64 = 300;
/// The most gas one fill may take: the transact proof's verification, the pool's withdrawal and
/// deposit, and a two-pool swap with an unwrap. A fill that needs more is never sent, and the log
/// says so once per intent (`solver_fill_skipped`, reason `gas`).
const GAS_CAP: u64 = 9_000_000;
/// The gas a fill is first simulated with, the per-transaction limit (EIP-7825), so a fill that
/// only needs more than `GAS_CAP` is told apart from one that reverts.
const PROBE_GAS: u64 = 1 << 24;
/// What a market swap's quote assumes one fill costs: its gas, and its calldata for an L2's data
/// fee (one transact proof, its public values and the route).
pub(crate) const FILL_GAS: u64 = 5_000_000;
pub(crate) const FILL_BYTES: u64 = 96_000;
/// Intents examined per tick. A longer book is covered over several ticks.
const PAGE: i32 = 200;
const MAX_BACKOFF_SECONDS: u64 = 60;
/// A fill still unmined after this long no longer holds back the next one, which replaces it.
const REPLACE_SECONDS: u64 = 120;
/// A token transfer from the filler. Nothing larger is simulated or sent.
const SWEEP_GAS_CAP: u64 = 200_000;
/// A fill that reverted sets its intent and notes aside for this long, doubled with each further
/// revert up to `MAX_STRIKES` times.
const PENALTY_SECONDS: u64 = 30;
const MAX_STRIKES: u32 = 6;
const MAX_PENALTIES: usize = 4_096;
/// Requests per second, and burst, to a private submission endpoint. It sees one transaction
/// and a lookup or two per fill.
const PRIVATE_RATE: f64 = 2.0;
const PRIVATE_BURST: f64 = 4.0;
/// Chains where nothing is filled unless its gas is known to be covered: without both prices a
/// fill could cost the solver more than it earns.
pub(crate) const PRICED_CHAINS: [u64; 2] = [1, 8453];
/// Token decimals beyond this are not priced: no listed token comes close.
const MAX_DECIMALS: u8 = 36;

/// How the filler is kept funded from the executor: below `floor` it is topped up to `target`,
/// while the executor keeps at least `keep` for the transactions it relays.
pub struct Funding {
    pub floor: U256,
    pub target: U256,
    pub keep: U256,
}

impl Funding {
    /// Sepolia's fixed amounts.
    pub fn sepolia() -> Self {
        Self {
            floor: U256::from(FILLER_FLOOR_WEI),
            target: U256::from(FILLER_TOP_UP_WEI),
            keep: U256::from(EXECUTOR_RESERVE_WEI),
        }
    }
}

/// A request to move the filler's earnings of one token to the executor. The solver sends it
/// between fills, from its own nonces, and answers with the transaction hash; `None` when the
/// transfer would revert. The recipient is always the configured executor.
pub struct Sweep {
    pub token: Address,
    pub amount: U256,
    pub reply: oneshot::Sender<Result<Option<B256>>>,
}

struct Sent {
    /// The intent a fill was for, none for a sweep.
    intents: Vec<B256>,
    hash: B256,
    nonce: u64,
    max_fee: u128,
    priority: u128,
    at: u64,
    gas: u64,
    /// The signed transaction, kept to broadcast it publicly if the private endpoint sits on it.
    raw: Bytes,
    /// The head it was sent at.
    block: u64,
    /// Whether the public mempool has it.
    public: bool,
    /// The call it makes, to check at the newest block before a public fallback.
    to: Address,
    data: Bytes,
    /// The nullifiers its intent's proof spends: one spent elsewhere reverts the fill.
    notes: Vec<B256>,
    /// The fallback was refused because the fill no longer succeeds, which is said once.
    stale: bool,
}

/// `transfer(executor, amount)`: the only call a sweep makes.
fn sweep_call(executor: Address, amount: U256) -> Bytes {
    transferCall {
        to: executor,
        amount,
    }
    .abi_encode()
    .into()
}

/// An endpoint that keeps fills out of the public mempool, and how many blocks a fill may wait
/// there before it is broadcast publicly too.
struct Private {
    rpc: Rpc,
    fallback_blocks: u64,
}

/// USD per whole native token and per whole bought token, with 18 decimals, and the bought
/// token's decimals: what converts a fill's gas into the bought token.
#[derive(Clone, Copy)]
pub(crate) struct Pricing {
    pub native: U256,
    pub token: U256,
    pub decimals: u8,
}

/// A swap's pools and what the quoter says they return: the `fee` pool, or that pool into a
/// route token and `via`'s pool on.
#[derive(Clone, Copy)]
pub(crate) struct Quoted {
    pub fee: U24,
    pub via: Option<Via>,
    pub output: U256,
}

/// What one block answered: the quoter's answers by pool (token in, token out, tier) and amount
/// (what it returns and the gas it estimates, `None` where it reverted), and the prices read, by
/// token, `None` where a feed is missing or failed. Another intent, or a quote, at the same block
/// asks nothing again.
#[derive(Default)]
struct Answers {
    block_hash: String,
    quotes: HashMap<QuoteKey, Option<(U256, U256)>>,
    curve: HashMap<Address, bool>,
    native: Option<Option<U256>>,
    tokens: HashMap<Address, Option<U256>>,
}

/// One quote: token in, token out, tier and amount in.
type QuoteKey = (Address, Address, U24, U256);

/// Where a swap can go and what it returns: the solver's router and quoter with its fee tiers and
/// route tokens, and the oracle prices that weigh a route's gas. The solver plans fills with it,
/// and `POST /relay/intents/quote` prices a market swap with the same answers.
pub(crate) struct Routes {
    config: Config,
    rpc: Rpc,
    pub(crate) venue: Venue,
    /// The tier swaps go through without a quoter.
    pool_fee: U24,
    /// With a quoter, the tiers compared for each swap, and the tokens a two-hop route may go
    /// through.
    pub(crate) quoter: Option<Address>,
    tiers: Vec<U24>,
    via: Vec<Address>,
    answers: Answers,
    /// Decimals of each token seen so far.
    decimals: HashMap<Address, u8>,
    mock: Option<(MockMarket, Box<Routes>)>,
}

/// What a fill delivers of the bought token, before its gas: exactly the redeemed amount (one
/// token, or ETH and WETH), what a quote says its swap returns, or unknown until its swap runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Delivered {
    Exact(U256),
    Quoted(U256),
    Unquoted,
}

/// Whether a fill that owes `owed` and whose gas costs `gas_cost` in the bought token pays: the
/// floor its swap must return, or why not. `Unquoted` fills keep their floor but must still show,
/// by simulating with it, that the swap returns it (`check`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    Fill { floor: U256, check: bool },
    BelowAuction,
    GasCost,
}

fn verdict(owed: U256, gas_cost: U256, delivered: Delivered) -> Result<Verdict> {
    let floor = owed.checked_add(gas_cost).context("Floor overflow")?;
    Ok(match delivered {
        Delivered::Exact(amount) | Delivered::Quoted(amount) if amount < owed => {
            Verdict::BelowAuction
        }
        Delivered::Exact(amount) | Delivered::Quoted(amount) if amount < floor => Verdict::GasCost,
        Delivered::Exact(_) | Delivered::Quoted(_) => Verdict::Fill {
            floor,
            check: false,
        },
        Delivered::Unquoted => Verdict::Fill {
            floor,
            check: !gas_cost.is_zero(),
        },
    })
}

#[derive(Clone, Copy)]
pub(crate) struct MarketQuote {
    pub output: U256,
    pub gas: Option<u64>,
    route: Option<ethereum::Route>,
    fee: U24,
    via: Option<Via>,
}

/// An intent's fill before it is simulated: the intent, the swap that pays for it (its minimum
/// what the auction pulls), what the auction pulls, what it delivers, and how its gas converts to
/// the bought token (`None` only on a chain where fills may go unpriced).
struct Planned {
    intent: Intent,
    venue: Venue,
    nullifiers: [B256; 2],
    swap: Swap,
    route: Option<ethereum::Route>,
    candidates: Vec<MarketQuote>,
    owed: U256,
    delivered: Delivered,
    pricing: Option<Pricing>,
}

impl Planned {
    fn encode(&self) -> Result<Bytes> {
        match self.route {
            Some(route) => route.fill(self.venue, &self.intent, self.swap.minimum),
            None => Ok(solver::fill(&self.venue, &self.intent, &self.swap)),
        }
    }
}

struct Solver {
    config: Config,
    adapter: Address,
    routes: Routes,
    /// No purchase worth less than this, in USD with 18 decimals, is filled when it has a price.
    min_notional: U256,
    min_gas_margin_bps: u64,
    private: Option<Private>,
    max_fee: U256,
    signer: Secp256k1Signer,
    rpc: Rpc,
    db: Pool,
    /// Tokens already reported as without a price, so each is said once.
    unpriced: HashSet<Address>,
    /// Why each intent was last left unfilled, and when it expires: a reason is said once, and
    /// again only when it changes. Forgotten once the intent can no longer be filled.
    skipped: HashMap<B256, (&'static str, i64)>,
    /// Intents and nullifiers whose fills reverted: how often, and until when they are passed
    /// over.
    penalties: HashMap<B256, (u32, u64)>,
    /// Whether gas is above the solver's limit, said once when it rises above it.
    priced_out: bool,
    /// Book sequence of the last intent examined.
    cursor: i64,
    sent: Option<Sent>,
    /// Sweeps the treasury asks for, sent between fills.
    sweeps: Option<mpsc::Receiver<Sweep>>,
}

impl Routes {
    /// The routes of the configured solver, whose pools trade `weth` for ETH. `None` without one.
    pub(crate) fn new(config: &Config, rpc: Rpc, weth: Address) -> Option<Self> {
        let settings = config.solver.as_ref()?;
        let mut routes = Self::for_quoter(
            config,
            rpc.clone(),
            Venue {
                solver: settings.contract,
                router: settings.swap_router,
                weth: settings.wrapped_native.unwrap_or(weth),
            },
            settings.pool_fee,
            settings.quoter,
            &settings.fee_tiers,
            &settings.via,
        );
        if let Some(mock) = &settings.mock_market {
            let market = Self::for_quoter(
                config,
                rpc,
                Venue {
                    router: mock.router,
                    ..routes.venue
                },
                mock.pool_fee,
                Some(mock.quoter),
                &[mock.pool_fee],
                &[mock.hub],
            );
            routes.mock = Some((mock.clone(), Box::new(market)));
        }
        Some(routes)
    }

    pub(crate) fn for_pair(&mut self, sell: Address, buy: Address) -> &mut Self {
        if self
            .mock
            .as_ref()
            .is_some_and(|(mock, _)| mock.assets.contains(&sell) && mock.assets.contains(&buy))
        {
            return &mut self.mock.as_mut().expect("selected mock market").1;
        }
        self
    }

    pub(crate) fn for_quoter(
        config: &Config,
        rpc: Rpc,
        venue: Venue,
        pool_fee: u32,
        quoter: Option<Address>,
        tiers: &[u32],
        via: &[Address],
    ) -> Self {
        Self {
            config: config.clone(),
            rpc,
            venue,
            pool_fee: U24::from(pool_fee),
            quoter,
            tiers: if tiers.is_empty() {
                vec![U24::from(pool_fee)]
            } else {
                tiers.iter().map(|tier| U24::from(*tier)).collect()
            },
            via: via.to_vec(),
            answers: Answers::default(),
            decimals: HashMap::new(),
            mock: None,
        }
    }

    /// Forgets what an earlier block answered.
    fn at(&mut self, head: &Head) {
        if self.answers.block_hash != head.hash {
            self.answers = Answers {
                block_hash: head.hash.clone(),
                ..Answers::default()
            };
        }
    }

    /// The fee tier that returns the most for `amount` of `sell` in `buy` (pool tokens): the tier,
    /// what it returns and the gas the quoter estimates for that swap. `None` when no tier has a
    /// pool that can take it.
    async fn best_tier(
        &mut self,
        sell: Address,
        buy: Address,
        amount: U256,
        head: &Head,
    ) -> Result<Option<(U24, U256, U256)>> {
        let Some(quoter) = self.quoter else {
            return Ok(None);
        };
        self.at(head);
        let rpc = &self.rpc;
        let missing: Vec<_> = self
            .tiers
            .iter()
            .copied()
            .map(|tier| (sell, buy, tier, amount))
            .filter(|key| !self.answers.quotes.contains_key(key))
            .map(|key| async move {
                // A tier without a pool, or without the liquidity, reverts.
                let quote = answered(
                    rpc.call(quoter, solver::quote(sell, buy, amount, key.2), head)
                        .await,
                )?
                .map(|quote| (quote.amountOut, quote.gasEstimate));
                Ok::<_, anyhow::Error>((key, quote))
            })
            .collect();
        let mut answers = stream::iter(missing).buffered(super::CONCURRENT_CHECKS);
        while let Some((key, quote)) = answers.try_next().await? {
            self.answers.quotes.insert(key, quote);
        }
        let mut best: Option<(U24, U256, U256)> = None;
        for &tier in &self.tiers {
            let answer = self.answers.quotes[&(sell, buy, tier, amount)];
            let Some((output, gas)) = answer.filter(|(output, _)| !output.is_zero()) else {
                continue;
            };
            if best.is_none_or(|(_, most, _)| output > most) {
                best = Some((tier, output, gas));
            }
        }
        Ok(best)
    }

    /// The route that returns the most for `amount` of `sell` in `buy` (token 0 is ETH, priced as
    /// WETH): the best tier of the direct pool, or of two pools through a `via` token, each hop on
    /// its own best tier. Where the bought token has a price (`cost`: the price per gas and the
    /// token's pricing), each route's swap gas, as the quoter estimates it, is taken off what it
    /// returns before routes are compared, so a second pool is used only when it pays for itself.
    /// ETH and WETH are one wrap or unwrap of exactly the amount. `None` when no route quotes.
    pub(crate) async fn best_route(
        &mut self,
        sell: Address,
        buy: Address,
        amount: U256,
        cost: Option<(U256, Pricing)>,
        head: &Head,
    ) -> Result<Option<Quoted>> {
        let (sell, buy) = (self.venue.pooled(sell), self.venue.pooled(buy));
        if sell == buy {
            return Ok(Some(Quoted {
                fee: self.pool_fee,
                via: None,
                output: amount,
            }));
        }
        let worth = |output: U256, gas: U256| -> Result<U256> {
            let Some((price, pricing)) = cost else {
                return Ok(output);
            };
            let wei = gas.saturating_mul(price);
            let gas = solver::gas_in_token(wei, pricing.native, pricing.token, pricing.decimals)?;
            Ok(output.saturating_sub(gas))
        };
        let mut best: Option<(Quoted, U256)> = None;
        if let Some((fee, output, gas)) = self.best_tier(sell, buy, amount, head).await? {
            let direct = Quoted {
                fee,
                via: None,
                output,
            };
            best = Some((direct, worth(output, gas)?));
        }
        for token in self.via.clone() {
            if token == sell || token == buy {
                continue;
            }
            let Some((fee, middle, first)) = self.best_tier(sell, token, amount, head).await?
            else {
                continue;
            };
            let Some((second, output, last)) = self.best_tier(token, buy, middle, head).await?
            else {
                continue;
            };
            let value = worth(output, first.saturating_add(last))?;
            if best.as_ref().is_none_or(|(_, most)| value > *most) {
                let via = Via {
                    token,
                    fee: second,
                    amount: middle,
                };
                let route = Quoted {
                    fee,
                    via: Some(via),
                    output,
                };
                best = Some((route, value));
            }
        }
        Ok(best.map(|(route, _)| route))
    }

    /// Only public intents use the expanded venue set. RFQ mid-price checks
    /// need a single V3 path and continue to use best_route.
    pub(crate) async fn market_quotes(
        &mut self,
        sell: Address,
        buy: Address,
        amount: U256,
        cost: Option<(U256, Pricing)>,
        head: &Head,
    ) -> Result<Vec<MarketQuote>> {
        if self.ethereum_market(sell, buy)
            && let Ok(paths) = self.market_paths(sell, buy, amount, cost, head).await
            && !paths.is_empty()
        {
            return Ok(paths
                .into_iter()
                .map(|route| MarketQuote {
                    output: route.output(),
                    gas: Some(route.gas()),
                    route: Some(route),
                    fee: self.pool_fee,
                    via: None,
                })
                .collect());
        }
        // Providers without Multicall3 can still quote and execute V3.
        Ok(self
            .best_route(sell, buy, amount, cost, head)
            .await?
            .into_iter()
            .map(|q| MarketQuote {
                output: q.output,
                gas: None,
                route: None,
                fee: q.fee,
                via: q.via,
            })
            .collect())
    }

    /// The tier a swap goes through without a quoter.
    fn unquoted(&self) -> U24 {
        self.pool_fee
    }

    /// What converts a fill's gas into `token` (0: ETH), or `None` when ETH or the token has no
    /// working price feed.
    pub(crate) async fn pricing(&mut self, token: Address, head: &Head) -> Result<Option<Pricing>> {
        self.at(head);
        let Some(native) = self.native_usd(head).await else {
            return Ok(None);
        };
        let Some(price) = self.token_usd(token, head).await else {
            return Ok(None);
        };
        let Some(decimals) = self.token_decimals(token, head).await? else {
            return Ok(None);
        };
        Ok(Some(Pricing {
            native,
            token: price,
            decimals,
        }))
    }

    async fn native_usd(&mut self, head: &Head) -> Option<U256> {
        if let Some(known) = self.answers.native {
            return known;
        }
        let price = if self.config.native_usd.is_empty() {
            None
        } else {
            self.rpc.price(&self.config.native_usd, head).await.ok()
        };
        self.answers.native = Some(price);
        price
    }

    /// The configured asset of `token`: the asset it keys, else the one paying it out.
    fn asset(&self, token: Address) -> Option<&crate::config::Asset> {
        self.config.assets.get(&token).or_else(|| {
            self.config
                .assets
                .values()
                .find(|asset| asset.underlying == token)
        })
    }

    /// The token's USD price from its configured asset's feeds: ETH's for ETH and WETH.
    async fn token_usd(&mut self, token: Address, head: &Head) -> Option<U256> {
        if token.is_zero() || token == self.venue.weth {
            return self.native_usd(head).await;
        }
        if let Some(known) = self.answers.tokens.get(&token) {
            return *known;
        }
        let asset = self
            .asset(token)
            .filter(|asset| asset.native_wrapped || !asset.usd.is_empty())
            .cloned();
        let price = match asset {
            Some(asset) if asset.native_wrapped => self.native_usd(head).await,
            Some(asset) => self.rpc.price(&asset.usd, head).await.ok(),
            None => None,
        };
        self.answers.tokens.insert(token, price);
        price
    }

    async fn token_decimals(&mut self, token: Address, head: &Head) -> Result<Option<u8>> {
        if token.is_zero() {
            return Ok(Some(18));
        }
        if let Some(decimals) = self.decimals.get(&token) {
            return Ok(Some(*decimals));
        }
        let decimals = match self.asset(token).map(|asset| asset.decimals) {
            Some(decimals) => Some(decimals),
            None => answered(self.rpc.call(token, decimalsCall {}, head).await)?,
        }
        .filter(|decimals| *decimals <= MAX_DECIMALS);
        if let Some(decimals) = decimals {
            self.decimals.insert(token, decimals);
        }
        Ok(decimals)
    }
}

/// The token a position holds and pays out: `address(uint160(position))`, ETH for 0, the
/// underlying for an Aave position.
pub(crate) fn position_token(position: U256) -> Result<Address> {
    Ok(stark::position_parts(position)?.0)
}

fn log(event: &'static str, details: Value) {
    super::direct::log(event, details);
}

/// A revert is an answer about the intent. Anything else is a failure to ask.
fn answered<T>(result: Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.is::<SimulationRevert>() => Ok(None),
        Err(error) => Err(error),
    }
}

/// Sends a signed transaction to `rpc`. True once the node has it: it accepted it, or took it and
/// lost the reply.
async fn broadcast(rpc: &Rpc, raw: &Bytes, hash: B256) -> bool {
    let sent = rpc
        .request(
            "eth_sendRawTransaction",
            json!([format!("0x{}", hex::encode(raw))]),
        )
        .await;
    sent.is_ok()
        || rpc
            .request("eth_getTransactionByHash", json!([hash]))
            .await
            .is_ok_and(|known| !known.is_null())
}

/// Starts the solver if one is configured, its key is present and signing is not paused. Without
/// a key the service runs without filling and says so once. A contract that serves another
/// adapter, or an adapter of another pool, fails, so a misconfigured solver never runs silently
/// idle. On Ethereum it does not start without a private endpoint.
/// `rpc` is the service's shared client: the solver draws on the same rate limit as the engine.
pub async fn start(
    config: &Config,
    rpc: Rpc,
    db: Pool,
    key: Option<&str>,
    sweeps: Option<mpsc::Receiver<Sweep>>,
) -> Result<Option<JoinHandle<()>>> {
    let (Some(settings), Some(adapter)) = (&config.solver, config.intent_adapter) else {
        return Ok(None);
    };
    if config.pause_signing || config.mode == "simulate" {
        return Ok(None);
    }
    let Some(key) = key.filter(|key| !key.is_empty()) else {
        log(
            "solver_off",
            json!({"contract":settings.contract,"reason":"Add SEAL_SOLVER_PRIVATE_KEY to the private environment to fill intents."}),
        );
        return Ok(None);
    };
    ensure!(
        config.chain_id != 1 || settings.private_rpc_url.is_some(),
        "On Ethereum the solver needs privateRpcUrl"
    );
    let signer = Secp256k1Signer::from_str(key)?;
    ensure!(
        signer.address() != config.executor,
        "The solver key must not be the executor's"
    );
    let head = rpc.head(config).await?;
    ensure!(
        rpc.call(settings.contract, adapterCall {}, &head).await? == adapter,
        "Solver contract serves another adapter"
    );
    ensure!(
        rpc.call(adapter, poolCall {}, &head).await? == config.pool,
        "Intent adapter serves another pool"
    );
    let weth = rpc.call(config.pool, SealPool::wethCall {}, &head).await?;
    let private = match &settings.private_rpc_url {
        Some(url) => Some(Private {
            rpc: Rpc::with_limiter(url.clone(), Limiter::new(PRIVATE_RATE, PRIVATE_BURST))?,
            fallback_blocks: settings.public_fallback_blocks,
        }),
        None => None,
    };
    let routes = Routes::new(config, rpc.clone(), weth).context("Solver settings")?;
    let solver = Solver {
        adapter,
        routes,
        min_notional: U256::from(settings.min_notional_usd) * U256::from(10).pow(U256::from(18)),
        min_gas_margin_bps: settings.min_gas_margin_bps,
        private,
        max_fee: uint(&settings.max_fee_per_gas_wei)?,
        signer,
        rpc,
        db,
        unpriced: HashSet::new(),
        skipped: HashMap::new(),
        penalties: HashMap::new(),
        priced_out: false,
        cursor: 0,
        sent: None,
        sweeps,
        config: config.clone(),
    };
    log(
        "solver_ready",
        json!({"contract":settings.contract,"filler":solver.signer.address(),
            "router":settings.swap_router,"quoter":settings.quoter,"feeTiers":settings.fee_tiers,
            "via":settings.via,"weth":solver.routes.venue.weth,"private":settings.private_rpc_url.is_some()}),
    );
    Ok(Some(tokio::spawn(solver.run(settings.poll_seconds))))
}

/// Keeps the filler funded from the executor on Sepolia: whenever it runs low and the executor
/// can spare it, the relayer's engine sends a top-up at its next nonce, as it does every executor
/// transaction. Checks once at start, then every few minutes. Never stops the service. On mainnet
/// the treasury does the same with its own amounts.
pub async fn keep_funded(config: Config, rpc: Rpc, relayer: Arc<Direct>, filler: Address) {
    if config.chain_id != 11155111 {
        return;
    }
    let funding = Funding::sepolia();
    let mut last: Option<&'static str> = None;
    loop {
        let outcome = top_up(&config, &rpc, &relayer, filler, &funding).await;
        // A reason that repeats every check is said once.
        if let Err(reason) = outcome
            && last != Some(reason)
            && reason != "executor_busy"
        {
            log(
                "solver_funding_skipped",
                json!({"filler":filler,"reason":reason}),
            );
        }
        last = outcome.err();
        let wait = if last == Some("executor_busy") {
            15
        } else {
            FUNDING_CHECK_SECONDS
        };
        time::sleep(Duration::from_secs(wait)).await;
    }
}

/// One check. `Ok(true)` once a top-up was mined, `Ok(false)` when the filler holds enough;
/// otherwise why not.
pub async fn top_up(
    config: &Config,
    rpc: &Rpc,
    relayer: &Direct,
    filler: Address,
    funding: &Funding,
) -> StdResult<bool, &'static str> {
    let balance = |account: Address| async move {
        rpc.request("eth_getBalance", json!([account, "pending"]))
            .await
            .and_then(|value| quantity(&value))
            .map_err(|_| "unavailable")
    };
    let held = balance(filler).await?;
    if held >= funding.floor {
        return Ok(false);
    }
    let amount = funding.target - held;
    if balance(config.executor).await? < amount + funding.keep {
        return Err("executor_balance");
    }
    // The engine estimates gas: sending to an account that does not exist yet creates it, and
    // Sepolia prices that far above 21,000 (about 207,000 gas measured).
    let sent = relayer
        .sponsor(Sponsored {
            to: filler,
            value: amount,
            input: Bytes::new(),
        })
        .await;
    let hash = match sent {
        Ok(hash) => hash,
        Err(error) => {
            return Err(error.downcast_ref::<Delay>().map_or("unavailable", |d| d.0));
        }
    };
    match rpc.mined(hash, FUNDING_WAIT_SECONDS).await {
        Mined::Succeeded(_) => {
            log(
                "solver_funded",
                json!({"filler":filler,"amountWei":amount.to_string(),"hash":hash}),
            );
            Ok(true)
        }
        // A mined transfer can still have failed, and then moved nothing but gas.
        Mined::Reverted(receipt) => {
            log(
                "solver_funding_failed",
                json!({"filler":filler,"hash":hash,"gasUsed":receipt["gasUsed"]}),
            );
            Err("transfer_failed")
        }
        Mined::Unconfirmed => {
            log(
                "solver_funding_unconfirmed",
                json!({"filler":filler,"hash":hash}),
            );
            Err("transfer_unconfirmed")
        }
    }
}

impl Solver {
    async fn run(mut self, poll_seconds: u64) {
        let mut failures = 0u32;
        loop {
            let wait = match self.tick().await {
                Ok(()) => {
                    failures = 0;
                    poll_seconds
                }
                // Only a reason this module names is printed, never provider or database text.
                Err(error) => {
                    failures = (failures + 1).min(6);
                    let mut details = json!({
                        "reason": error.downcast_ref::<Delay>().map_or("unavailable", |d| d.0)
                    });
                    // Say when the RPC is what failed, and which request.
                    if let Some((cause, method)) = rpc_cause(&error) {
                        details["reason"] = json!(cause);
                        details["rpcMethod"] = json!(method);
                    }
                    log("solver_waiting", details);
                    (poll_seconds << failures).min(MAX_BACKOFF_SECONDS)
                }
            };
            time::sleep(Duration::from_secs(wait)).await;
        }
    }

    async fn next_page(&self) -> Result<Vec<Open>> {
        book::page(
            &self.db,
            self.config.chain_id,
            self.adapter,
            self.cursor,
            PAGE,
        )
        .await
    }

    async fn tick(&mut self) -> Result<()> {
        // A Base head includes fee history and the sequencer check. Look in the
        // local book first when there is no fill to settle or balance to sweep.
        // A pending fill always gets its receipt check, even with an empty book.
        let ready = if self.config.chain_id == 8453
            && self.sent.is_none()
            && self.sweeps.as_ref().is_none_or(|queue| queue.is_empty())
        {
            if super::priority::waiting() {
                return Ok(());
            }
            let page = self.next_page().await?;
            if page.is_empty() {
                self.cursor = 0;
                return Ok(());
            }
            Some(page)
        } else {
            None
        };
        let head = self.rpc.head(&self.config).await?;
        if !self.settled(&head).await? || super::priority::waiting() {
            return Ok(());
        }
        // Nothing is filled while gas costs more than the solver may pay: said once.
        if head.max_fee > self.max_fee {
            if !std::mem::replace(&mut self.priced_out, true) {
                log(
                    "solver_waiting",
                    json!({"reason":"gas_price_limit","maxFeePerGasWei":head.max_fee.to_string(),
                        "limitWei":self.max_fee.to_string()}),
                );
            }
            return Ok(());
        }
        self.priced_out = false;
        // Between fills: nothing of the filler's is in flight.
        if let Some(sweep) = self
            .sweeps
            .as_mut()
            .and_then(|sweeps| sweeps.try_recv().ok())
        {
            let sent = self.sweep(sweep.token, sweep.amount, &head).await;
            let _ = sweep.reply.send(sent);
            return Ok(());
        }
        let page = match ready {
            Some(page) => page,
            None => self.next_page().await?,
        };
        // A short page ends the book, so the next tick starts again from the oldest intent.
        let restart = page.len() < PAGE as usize;
        if self.fill_page(page, &head).await? {
            return Ok(());
        }
        if restart {
            self.cursor = 0;
        }
        Ok(())
    }

    /// Sends the fill of the oldest intent on `page` that pays for its gas, alone. True once a
    /// fill is in flight. The cursor ends at the last intent examined.
    async fn fill_page(&mut self, page: Vec<Open>, head: &Head) -> Result<bool> {
        for open in page {
            // Moved past it, so an intent that fails this tick does not hold up those behind it.
            self.cursor = open.sequence;
            let Some((planned, _)) = self.priced(&open, head, PROBE_GAS).await? else {
                continue;
            };
            // A note spent since `head` would revert the fill.
            if self.spent(&planned.nullifiers).await? {
                log(
                    "solver_closed_intents_dropped",
                    json!({"intents":[open.id]}),
                );
                continue;
            }
            let data = planned.encode()?;
            let Some(sent) = self.send(planned.venue.solver, data, GAS_CAP, head).await? else {
                // It succeeded moments ago: the market or the note moved. Set aside for a while.
                self.penalize(open.id, &planned.nullifiers);
                continue;
            };
            crate::transport::metrics::METRICS.batch("intent_fill", 1, sent.gas);
            log("solver_fill_sent", json!({}));
            self.sent = Some(Sent {
                intents: vec![open.id],
                notes: planned.nullifiers.to_vec(),
                ..sent
            });
            return Ok(true);
        }
        Ok(false)
    }

    /// Plans `open`'s fill, simulates it alone and prices its gas: the plan, with its swap's floor
    /// at what the auction pulls plus that gas in the bought token, and the fill's gas estimate.
    /// `None` when the fill reverts, needs more than `GAS_CAP`, would not cover its gas, or buys
    /// less than the minimum, and the log says which (`skip`). It is simulated with up to `probe`
    /// gas, so a fill that only needs more than its cap is told apart from one that reverts.
    async fn priced(
        &mut self,
        open: &Open,
        head: &Head,
        probe: u64,
    ) -> Result<Option<(Planned, u64)>> {
        let Some(mut planned) = self.plan(open, head).await? else {
            return Ok(None);
        };
        let candidates = std::mem::take(&mut planned.candidates);
        if candidates.is_empty() {
            return match self.price_candidate(head, probe, &mut planned).await? {
                Ok((estimate, _)) => Ok(Some((planned, estimate))),
                Err((reason, details)) => {
                    self.skip(open, reason, details, head.timestamp);
                    Ok(None)
                }
            };
        }
        let mut winner = None;
        let mut skipped = None;
        for quote in candidates {
            planned.swap.minimum = planned.owed;
            planned.swap.fee = quote.fee;
            planned.swap.via = quote.via;
            planned.route = quote.route;
            planned.delivered = Delivered::Quoted(quote.output);
            match self.price_candidate(head, probe, &mut planned).await? {
                Ok((estimate, cost)) => {
                    let net = quote.output.saturating_sub(cost);
                    if winner.as_ref().is_none_or(|(best, _, _, _)| net > *best) {
                        winner = Some((net, estimate, quote, planned.swap.clone()));
                    }
                }
                Err(why) => {
                    skipped.get_or_insert(why);
                }
            }
        }
        if winner.is_none()
            && let Some((reason, details)) = skipped
        {
            self.skip(open, reason, details, head.timestamp);
        }
        Ok(winner.map(|(_, estimate, quote, swap)| {
            planned.delivered = Delivered::Quoted(quote.output);
            planned.route = quote.route;
            planned.swap = swap;
            (planned, estimate)
        }))
    }

    /// Transport errors abort this pass. A rejected route only rules out that candidate.
    async fn price_candidate(
        &mut self,
        head: &Head,
        probe: u64,
        planned: &mut Planned,
    ) -> Result<StdResult<(u64, U256), (&'static str, Value)>> {
        let amounts = |key: &str, value: U256, floor: U256| json!({key:value.to_string(),"floor":floor.to_string()});
        // Below what the auction pulls, nothing needs simulating.
        if let Delivered::Exact(amount) | Delivered::Quoted(amount) = planned.delivered
            && amount < planned.owed
        {
            let key = if matches!(planned.delivered, Delivered::Exact(_)) {
                "redeemed"
            } else {
                "quoted"
            };
            return Ok(Err(("below_auction", amounts(key, amount, planned.owed))));
        }
        let data = planned.encode()?;
        let estimate = match self
            .attempt(planned.venue.solver, &data, probe.max(GAS_CAP), head)
            .await?
        {
            Ok(estimate) => estimate,
            Err(error) => {
                return Ok(Err(("reverts", json!({ "error": error }))));
            }
        };
        if estimate > GAS_CAP {
            return Ok(Err(("gas", json!({"gas":estimate,"cap":GAS_CAP}))));
        }
        let gas_cost = match planned.pricing {
            Some(pricing) => {
                let (execution, l1, operator) = self
                    .rpc
                    .costs_at(
                        &self.config,
                        head,
                        self.fill_gas_price(head)?,
                        estimate,
                        data.len() as u64,
                    )
                    .await?;
                let wei = execution
                    .checked_add(l1)
                    .and_then(|wei| wei.checked_add(operator))
                    .context("Gas cost overflow")?;
                let with_margin = muldiv(
                    wei,
                    U256::from(10_000) + U256::from(self.min_gas_margin_bps),
                    U256::from(10_000),
                    true,
                )?;
                solver::gas_in_token(with_margin, pricing.native, pricing.token, pricing.decimals)?
            }
            None if self.min_gas_margin_bps > 0 => {
                return Ok(Err(("unpriced", json!({}))));
            }
            None => U256::ZERO,
        };
        let (floor, check) = match verdict(planned.owed, gas_cost, planned.delivered)? {
            Verdict::Fill { floor, check } => (floor, check),
            Verdict::BelowAuction | Verdict::GasCost => {
                let (key, value) = match planned.delivered {
                    Delivered::Exact(amount) => ("redeemed", amount),
                    Delivered::Quoted(amount) => ("quoted", amount),
                    Delivered::Unquoted => ("quoted", U256::ZERO),
                };
                let floor = planned.owed.saturating_add(gas_cost);
                return Ok(Err(("gas_cost", amounts(key, value, floor))));
            }
        };
        if !matches!(planned.delivered, Delivered::Exact(_)) {
            planned.swap.minimum = floor;
        }
        // Unquoted, only the swap itself can say whether it returns the floor.
        if check || planned.route.is_some() {
            let data = planned.encode()?;
            if !self
                .succeeds(planned.venue.solver, &data, GAS_CAP, head)
                .await?
            {
                return Ok(Err(("gas_cost", json!({"floor":floor.to_string()}))));
            }
        }
        Ok(Ok((estimate, gas_cost)))
    }

    /// Counts a skipped fill once per intent until its reason changes. An auction waiting
    /// for the market to reach its price contributes a single skip across repeated passes.
    /// Intents expired at `now` are forgotten.
    ///
    /// The reasons: `terms` (the intent no longer checks, or expires too soon to be mined),
    /// `position` (a position names no token), `redeem` (the pool will not redeem the sold
    /// shares), `owed` (the adapter will not price the fill), `notional` (it buys less than
    /// `minNotionalUsd`), `no_route` (no pool of the quoter's tiers, direct or through a `via`
    /// token, quotes it), `below_auction` (the market returns less than the auction asks now),
    /// `reverts` (its simulation reverts, with the contract error), `gas` (it needs more than
    /// `GAS_CAP`), `gas_cost` (what it leaves would not pay for its gas) and `set_aside` (its fill,
    /// or another of its notes, reverted lately).
    fn skip(&mut self, open: &Open, reason: &'static str, mut details: Value, now: u64) {
        if !self.noted(open, reason, now) {
            return;
        }
        // Only the static reason is counted. Never associate it with an order ID.
        details["reason"] = json!(reason);
        log("solver_fill_skipped", details);
    }

    /// Records `reason` as why `open` was last left unfilled. True when it is new for the intent.
    fn noted(&mut self, open: &Open, reason: &'static str, now: u64) -> bool {
        let now = i64::try_from(now).unwrap_or(i64::MAX);
        self.skipped.retain(|_, (_, expires)| *expires >= now);
        let said = self.skipped.insert(open.id, (reason, open.expires_at));
        said.is_none_or(|(said, _)| said != reason)
    }

    /// Sets an intent and the notes it spends aside after its fill reverted: for
    /// `PENALTY_SECONDS`, doubled with each further revert.
    fn penalize(&mut self, id: B256, nullifiers: &[B256]) {
        let time = now();
        if self.penalties.len() >= MAX_PENALTIES {
            self.penalties.retain(|_, (_, until)| *until > time);
        }
        for key in std::iter::once(&id).chain(nullifiers) {
            if self.penalties.len() >= MAX_PENALTIES && !self.penalties.contains_key(key) {
                continue;
            }
            let (strikes, until) = self.penalties.entry(*key).or_insert((0, 0));
            *strikes = (*strikes + 1).min(MAX_STRIKES);
            *until = time + (PENALTY_SECONDS << (*strikes - 1));
        }
    }

    /// Whether any of `keys` is set aside at `time`.
    fn set_aside(&self, keys: &[B256], time: u64) -> bool {
        keys.iter().any(|key| {
            self.penalties
                .get(key)
                .is_some_and(|(_, until)| *until > time)
        })
    }

    /// The price per gas the next fill pays: the next block's base fee plus the tip it is signed
    /// with. While an earlier fill is still in flight the next one replaces it at its nonce, and
    /// nodes take a replacement only with both fee caps raised by 12.5% (`bumped`), so the
    /// replacement's tip is priced, within its fee cap. A fill priced at the head's tip alone would
    /// be underpriced exactly when it is a replacement.
    fn fill_gas_price(&self, head: &Head) -> Result<U256> {
        let (mut max_fee, mut priority) = (head.max_fee, head.priority);
        if let Some(sent) = &self.sent {
            max_fee = max_fee.max(bumped(sent.max_fee)?);
            priority = priority.max(bumped(sent.priority)?);
        }
        Ok(head.next_base_fee.saturating_add(priority).min(max_fee))
    }

    /// The gas limit signing gives a call estimated at `estimate`.
    fn padded(&self, estimate: u64) -> u64 {
        estimate.saturating_mul(self.config.gas_headroom_bps) / 10_000
    }

    /// False while a fill is in flight. Reports the fill once it is mined: a fill that succeeded
    /// closes its intent in the book; one that reverted sets its intent and notes aside.
    async fn settled(&mut self, head: &Head) -> Result<bool> {
        let Some(sent) = &self.sent else {
            return Ok(true);
        };
        let receipt = self
            .rpc
            .request("eth_getTransactionReceipt", json!([sent.hash]))
            .await?;
        if receipt.is_null() {
            self.fall_back(head).await;
            // Kept even when overdue: the next fill takes its nonce and must outbid it.
            return Ok(self
                .sent
                .as_ref()
                .is_some_and(|sent| now() >= sent.at + REPLACE_SECONDS));
        }
        // A reverted fill lost a race: another solver took the intent, or the market moved.
        let succeeded = number(&receipt["status"])? == 1;
        let event = match (sent.intents.is_empty(), succeeded) {
            (true, _) => "solver_sweep_mined",
            (false, true) => "solver_fill_confirmed",
            (false, false) => "solver_fill_reverted",
        };
        log(event, json!({}));
        let Some(sent) = self.sent.take() else {
            return Ok(true);
        };
        if succeeded {
            let logs = receipt["logs"].as_array().map_or(&[][..], Vec::as_slice);
            for fill in Fill::from_logs(self.adapter, logs) {
                // The sweep closes it otherwise.
                let _ = book::close(&self.db, fill.id, &Outcome::Filled(fill.wire())).await;
            }
        } else {
            for id in &sent.intents {
                self.penalize(*id, &sent.notes);
            }
        }
        Ok(true)
    }

    /// A transaction sent privately and still unmined `fallback_blocks` after it was sent is
    /// broadcast publicly too: the same signed bytes, so it can only be mined once. Only while it
    /// still succeeds at the newest block: a fill whose note was spent or whose swap no longer
    /// meets its floor would revert, and a reverted transaction still costs its gas. It then
    /// stays private, and the next fill takes its nonce once it is `REPLACE_SECONDS` old. A
    /// refusal, or a check that could not be made, is tried again on the next tick.
    async fn fall_back(&mut self, head: &Head) {
        let (Some(private), Some(sent)) = (&self.private, self.sent.as_ref()) else {
            return;
        };
        if sent.public || head.number < sent.block.saturating_add(private.fallback_blocks) {
            return;
        }
        match self.succeeds_latest(sent).await {
            Ok(true) => {}
            Ok(false) => {
                if let Some(sent) = self.sent.as_mut().filter(|sent| !sent.stale) {
                    sent.stale = true;
                    log(
                        "solver_public_fallback_skipped",
                        json!({"intents":sent.intents,"hash":sent.hash,"reason":"reverts"}),
                    );
                }
                return;
            }
            Err(_) => return,
        }
        let Some(sent) = self.sent.as_mut() else {
            return;
        };
        if broadcast(&self.rpc, &sent.raw, sent.hash).await {
            sent.public = true;
            log(
                "solver_public_fallback",
                json!({"intents":sent.intents,"hash":sent.hash,"blocks":head.number - sent.block}),
            );
        }
    }

    /// Whether `sent` would still succeed at the newest block: none of its notes spent, and its
    /// exact call does not revert. `Err` when that cannot be read.
    async fn succeeds_latest(&self, sent: &Sent) -> Result<bool> {
        if self.spent(&sent.notes).await? {
            return Ok(false);
        }
        let call = json!({"from":self.signer.address(),"to":sent.to,"data":sent.data,
            "gas":format!("0x{:x}", sent.gas)});
        let simulated = self.rpc.request("eth_call", json!([call, "latest"])).await;
        Ok(answered(simulated)?.is_some())
    }

    /// What filling `open` delivers and owes, or `None` when the intent cannot be attempted now,
    /// and the log says why (`skip`).
    async fn plan(&mut self, open: &Open, head: &Head) -> Result<Option<Planned>> {
        let now = head.timestamp;
        // The hub verified this intent's proof when it was published, so the only failure left is
        // an expiry too close for a transaction to be mined in time.
        let (chain, pool, adapter) = (self.config.chain_id, self.config.pool, self.adapter);
        let checked = serde_json::from_value::<WireIntent>(open.intent.clone())
            .map_err(anyhow::Error::from)
            .and_then(|intent| intent.check(chain, pool, adapter, now));
        let checked = match checked {
            Ok(checked) => checked,
            Err(error) => {
                self.skip(open, "terms", json!({"detail":format!("{error:#}")}), now);
                return Ok(None);
            }
        };
        let nullifiers = checked.nullifiers();
        if self.set_aside(&[checked.id, nullifiers[0], nullifiers[1]], now) {
            self.skip(open, "set_aside", json!({}), now);
            return Ok(None);
        }
        let terms = checked.intent.terms.clone();
        let (Ok(sell), Ok(buy)) = (
            position_token(terms.sellPosition),
            position_token(terms.buyPosition),
        ) else {
            let positions = json!({"sell":terms.sellPosition,"buy":terms.buyPosition});
            self.skip(open, "position", positions, now);
            return Ok(None);
        };
        let redeem = SealPool::previewRedeemCall {
            id: terms.sellPosition,
            shares: U256::from(terms.sellShares),
        };
        // A withdrawal to the adapter carries no relayer fee, so the solver receives every
        // redeemed token.
        let Some(amount) = answered(self.rpc.call(pool, redeem, head).await)? else {
            self.skip(open, "redeem", json!({"position":terms.sellPosition}), now);
            return Ok(None);
        };
        // What the fill pulls is read from the adapter, its fee included, never assumed. It is
        // priced at `head`: the auction only decays after it, so a later fill owes no more.
        let credit = auction::amount_at(&terms, now);
        let Some(owed) = answered(self.rpc.call(adapter, owedCall { credit }, head).await)? else {
            self.skip(open, "owed", json!({"credit":credit.to_string()}), now);
            return Ok(None);
        };
        let owed = owed.buyAmount;
        let pricing = self.routes.pricing(buy, head).await?;
        match pricing {
            Some(pricing) => {
                if solver::usd_value(owed, pricing.token, pricing.decimals)? < self.min_notional {
                    self.skip(open, "notional", json!({"owed":owed.to_string()}), now);
                    return Ok(None);
                }
            }
            None if PRICED_CHAINS.contains(&self.config.chain_id) => {
                if self.unpriced.insert(buy) {
                    log(
                        "solver_fill_skipped",
                        json!({"token":buy,"reason":"unpriced",
                            "detail":"No working price for the bought token or for ETH: on this network a fill is sent only when its gas is known to be covered."}),
                    );
                }
                return Ok(None);
            }
            None => {}
        }
        let gas_price = self.fill_gas_price(head);
        let routes = self.routes.for_pair(sell, buy);
        let venue = routes.venue;
        let (mut fee, mut via) = (routes.unquoted(), None);
        let mut candidates = Vec::new();
        let delivered = if venue.pooled(sell) == venue.pooled(buy) {
            // One token, or ETH and WETH: exactly the redeemed amount.
            Delivered::Exact(amount)
        } else if routes.quoter.is_some() {
            let cost = pricing
                .map(|pricing| gas_price.map(|price| (price, pricing)))
                .transpose()?;
            candidates = routes.market_quotes(sell, buy, amount, cost, head).await?;
            let Some(best) = candidates.first() else {
                let pair = json!({"sell":sell,"buy":buy,"amount":amount.to_string()});
                self.skip(open, "no_route", pair, now);
                return Ok(None);
            };
            (fee, via) = (best.fee, best.via);
            Delivered::Quoted(best.output)
        } else {
            Delivered::Unquoted
        };
        let exact = matches!(delivered, Delivered::Exact(_));
        Ok(Some(Planned {
            intent: checked.intent,
            route: None,
            candidates,
            venue,
            nullifiers,
            swap: Swap {
                sell,
                buy,
                amount,
                fee,
                via,
                minimum: if exact { U256::ZERO } else { owed },
            },
            owed,
            delivered,
            pricing,
        }))
    }

    /// Whether the newest block has any of `nullifiers` spent. A fill that spends one reverts.
    async fn spent(&self, nullifiers: &[B256]) -> Result<bool> {
        for nullifier in nullifiers {
            let call = SealPool::nullifierSpentCall(*nullifier);
            if self.latest(self.config.pool, call).await? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// A view call at the newest block rather than at a tick's head: what the next block starts
    /// from.
    async fn latest<C: SolCall>(&self, to: Address, call: C) -> Result<C::Return> {
        let data = format!("0x{}", hex::encode(call.abi_encode()));
        let value = self
            .rpc
            .request("eth_call", json!([{"to":to,"data":data}, "latest"]))
            .await?;
        Ok(C::abi_decode_returns(&crypto::decode(
            value.as_str().context("Invalid call result")?,
        )?)?)
    }

    /// Simulates a call from the filler with at most `cap` gas: its gas estimate, or the contract
    /// error its revert names (`errors::name`). Running out of `cap` reads as a revert.
    async fn attempt(
        &self,
        to: Address,
        data: &Bytes,
        cap: u64,
        head: &Head,
    ) -> Result<StdResult<u64, &'static str>> {
        let call = json!({"from":self.signer.address(),"to":to,"data":data,
            "gas":format!("0x{cap:x}")});
        let reverted = |error: anyhow::Error| match error.downcast_ref::<SimulationRevert>() {
            Some(revert) => Ok(Err(revert.0)),
            None => Err(error),
        };
        if let Err(error) = self.rpc.request("eth_call", json!([call, head.at()])).await {
            return reverted(error);
        }
        match self
            .rpc
            .request("eth_estimateGas", json!([call, head.tag()]))
            .await
        {
            Ok(estimate) => Ok(Ok(number(&estimate)?)),
            Err(error) => reverted(error),
        }
    }

    /// Simulates a call from the filler with at most `cap` gas. Its gas estimate, or `None` when
    /// it reverts or needs more than `cap`.
    async fn simulate(
        &self,
        to: Address,
        data: &Bytes,
        cap: u64,
        head: &Head,
    ) -> Result<Option<u64>> {
        if !self.succeeds(to, data, cap, head).await? {
            return Ok(None);
        }
        let call = json!({"from":self.signer.address(),"to":to,"data":data,
            "gas":format!("0x{cap:x}")});
        let estimate = self
            .rpc
            .request("eth_estimateGas", json!([call, head.tag()]))
            .await;
        let Some(estimate) = answered(estimate)? else {
            return Ok(None);
        };
        Ok(Some(number(&estimate)?).filter(|estimate| *estimate <= cap))
    }

    /// Whether a call from the filler with at most `cap` gas succeeds at `head`.
    async fn succeeds(&self, to: Address, data: &Bytes, cap: u64, head: &Head) -> Result<bool> {
        let call = json!({"from":self.signer.address(),"to":to,"data":data,
            "gas":format!("0x{cap:x}")});
        let simulated = self.rpc.request("eth_call", json!([call, head.at()])).await;
        Ok(answered(simulated)?.is_some())
    }

    /// Moves `amount` of the filler's `token` to the executor, like a fill: simulated, sent at the
    /// filler's next nonce, and in flight until mined.
    async fn sweep(&mut self, token: Address, amount: U256, head: &Head) -> Result<Option<B256>> {
        let data = sweep_call(self.config.executor, amount);
        let Some(sent) = self.send(token, data, SWEEP_GAS_CAP, head).await? else {
            return Ok(None);
        };
        let hash = sent.hash;
        log(
            "filler_sweep_sent",
            json!({"token":token,"amount":amount.to_string(),"hash":hash,"to":self.config.executor}),
        );
        self.sent = Some(sent);
        Ok(Some(hash))
    }

    /// Simulates a call from the filler and, if it succeeds, signs and broadcasts exactly that
    /// call at the filler's next nonce: to the private endpoint when one is set, else, or when it
    /// refuses, to the public mempool. `None` when the simulation reverts or needs more than
    /// `cap` gas.
    async fn send(
        &mut self,
        to: Address,
        data: Bytes,
        cap: u64,
        head: &Head,
    ) -> Result<Option<Sent>> {
        let _lease = super::priority::enter();
        let operator = self.signer.address();
        let Some(estimate) = self.simulate(to, &data, cap, head).await? else {
            return Ok(None);
        };
        let gas = self.padded(estimate).min(cap);
        let nonce = number(
            &self
                .rpc
                .request("eth_getTransactionCount", json!([operator, head.at()]))
                .await?,
        )?;
        let (mut max_fee, mut priority) = (head.max_fee, head.priority);
        // An overdue fill still holds this nonce in the mempool. Nodes accept a replacement only
        // at a higher price.
        if let Some(overdue) = self.sent.as_ref().filter(|sent| sent.nonce == nonce) {
            max_fee = max_fee.max(bumped(overdue.max_fee)?);
            priority = priority.max(bumped(overdue.priority)?);
        }
        ensure!(max_fee <= self.max_fee, Delay("gas_price_limit"));
        let balance = quantity(
            &self
                .rpc
                .request("eth_getBalance", json!([operator, head.at()]))
                .await?,
        )?;
        ensure!(
            balance >= U256::from(gas).saturating_mul(max_fee),
            Delay("operator_balance")
        );
        let (max_fee, priority): (u128, u128) = (max_fee.try_into()?, priority.try_into()?);
        ensure!(!super::priority::waiting(), Delay("production_busy"));
        let tx = TxEip1559 {
            chain_id: self.config.chain_id,
            nonce,
            gas_limit: gas,
            max_fee_per_gas: max_fee,
            max_priority_fee_per_gas: priority,
            to: TxKind::Call(to),
            input: data,
            ..Default::default()
        };
        let input = tx.input.clone();
        let signature = self.signer.sign_hash_sync(&tx.signature_hash())?;
        let raw = Bytes::from(tx.into_signed(signature).encoded_2718());
        let hash = keccak256(&raw);
        let mut public = true;
        if let Some(private) = &self.private {
            if broadcast(&private.rpc, &raw, hash).await {
                public = false;
            } else {
                // The swap's floor still bounds what the public mempool can take to the margin.
                log("solver_private_submission_failed", json!({"hash":hash}));
            }
        }
        if public {
            ensure!(
                broadcast(&self.rpc, &raw, hash).await,
                Delay("broadcast_refused")
            );
        }
        Ok(Some(Sent {
            intents: Vec::new(),
            hash,
            nonce,
            max_fee,
            priority,
            at: now(),
            gas,
            raw,
            block: head.number,
            public,
            to,
            data: input,
            notes: Vec::new(),
            stale: false,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::{Asset, Feed},
        domain::{
            auction::{IntentTerms, fillCall, intent_hash, tests::fabricated},
            solver::{exactInputSingleCall, quoteExactInputSingleCall, unwrapWETH9Call},
        },
        transport::rpc::latestRoundDataCall,
    };
    use alloy::{
        consensus::{Transaction, TxEnvelope},
        eips::Decodable2718,
        primitives::I256,
        sol_types::SolValue,
    };
    use axum::{Json, Router, extract::State, routing::post};
    use std::{
        collections::{BTreeMap, BTreeSet},
        sync::Mutex,
    };

    const USDC: Address = Address::repeat_byte(0x0C);
    const WETH: Address = Address::repeat_byte(0x0E);
    const DAI: Address = Address::repeat_byte(0x0D);
    const ADAPTER: Address = Address::repeat_byte(0xAD);
    const QUOTER: Address = Address::repeat_byte(0x70);
    const ETH_FEED: Address = Address::repeat_byte(0xFE);
    const REDEEMED: u64 = 1000;
    const FILL_GAS: u64 = 1_500_000;
    const GWEI: u64 = 1_000_000_000;

    /// The idle position of `token`.
    fn position(token: Address) -> U256 {
        U256::from_be_slice(token.as_slice())
    }

    /// A chain where a fill reverts when its intent is reverting, its swap cannot pay its floor,
    /// or it is given less gas than it needs. Intents are named by their nonce's first byte.
    /// Reads at "latest" also see what was spent since the tick's head.
    #[derive(Default)]
    struct Chain {
        pool: Address,
        solver: Address,
        router: Address,
        /// Gas each named intent's fill needs; `FILL_GAS` where absent. A call given less reverts,
        /// as running out inside the adapter's call does on a node.
        gas: BTreeMap<u8, u64>,
        reverting: BTreeSet<u8>,
        /// Nullifiers spent after the head.
        spent_since: BTreeSet<B256>,
        /// Intents whose fills revert at the newest block, though not at the head.
        reverting_since: BTreeSet<u8>,
        /// The adapter's fill fee, which `owed` adds.
        fee_bps: u64,
        /// What one sold unit of USDC buys of WETH, by fee tier. A tier without a rate has no
        /// pool.
        rates: BTreeMap<u32, U256>,
        /// Other pools: what one unit of the first token buys of the second, by tier.
        pools: BTreeMap<(Address, Address, u32), U256>,
        /// USD per ETH with 8 decimals; no feed answers without it.
        eth_usd: Option<u64>,
        /// The private endpoint refuses every transaction.
        refuse: bool,
        sent: Mutex<Vec<Bytes>>,
        /// The intent of every fill simulated, in order.
        simulated: Mutex<Vec<u8>>,
        /// The fee tier of every quote asked for.
        quoted: Mutex<Vec<u32>>,
    }

    fn revert(id: &Value) -> Json<Value> {
        Json(json!({"jsonrpc":"2.0","id":id,
            "error":{"code":3,"message":"execution reverted","data":"0x"}}))
    }

    fn output(
        chain: &Chain,
        (sell, buy): (Address, Address),
        amount: U256,
        tier: u32,
    ) -> Option<U256> {
        if (sell, buy) != (USDC, WETH) {
            return chain
                .pools
                .get(&(sell, buy, tier))
                .map(|rate| amount * *rate);
        }
        chain.rates.get(&tier).map(|rate| amount * *rate)
    }

    async fn answer(State(chain): State<Arc<Chain>>, Json(q): Json<Value>) -> Json<Value> {
        let (method, p) = (q["method"].as_str().unwrap(), &q["params"]);
        let reply = |result: Value| Json(json!({"jsonrpc":"2.0","id":q["id"],"result":result}));
        let word = |bytes: Vec<u8>| reply(json!(format!("0x{}", hex::encode(bytes))));
        let latest = p[1] == "latest";
        match method {
            "eth_call" | "eth_estimateGas" => {
                let to: Address = p[0]["to"].as_str().unwrap().parse().unwrap();
                let data = crypto::decode(p[0]["data"].as_str().unwrap()).unwrap();
                if to == chain.pool {
                    if let Ok(call) = SealPool::nullifierSpentCall::abi_decode(&data) {
                        let spent = latest && chain.spent_since.contains(&call.0);
                        return word(spent.abi_encode());
                    }
                    assert!(SealPool::previewRedeemCall::abi_decode(&data).is_ok());
                    return word(U256::from(REDEEMED).abi_encode());
                }
                if to == ADAPTER {
                    let call = owedCall::abi_decode(&data).unwrap();
                    let fee =
                        (call.credit * U256::from(chain.fee_bps)).div_ceil(U256::from(10_000));
                    return word((call.credit + fee, fee).abi_encode_params());
                }
                if to == QUOTER {
                    let params = quoteExactInputSingleCall::abi_decode(&data).unwrap().params;
                    let tier = params.fee.to::<u32>();
                    chain.quoted.lock().unwrap().push(tier);
                    let pair = (params.tokenIn, params.tokenOut);
                    return match output(&chain, pair, params.amountIn, tier) {
                        Some(out) => word(
                            (out, U256::ZERO, U256::ZERO, U256::from(100_000)).abi_encode_params(),
                        ),
                        None => revert(&q["id"]),
                    };
                }
                if to == ETH_FEED {
                    if latestRoundDataCall::abi_decode(&data).is_ok() {
                        let price = I256::from_raw(U256::from(chain.eth_usd.unwrap()));
                        let updated = U256::from(now() - 10);
                        return word(
                            (U256::from(1), price, updated, updated, U256::from(1))
                                .abi_encode_params(),
                        );
                    }
                    return word(U256::from(8).abi_encode());
                }
                assert_eq!(to, chain.solver);
                let fill = fillCall::abi_decode(&data).unwrap();
                assert_eq!(fill.intents.len(), 1, "one intent per fill");
                let name = fill.intents[0].terms.nonce[0];
                if method == "eth_call" {
                    chain.simulated.lock().unwrap().push(name);
                }
                // Every swap goes through a pool that exists and returns at least its floor.
                let short = fill.route.iter().any(|call| {
                    call.target == chain.router
                        && exactInputSingleCall::abi_decode(&call.data).is_ok_and(|swap| {
                            let swap = swap.params;
                            let pair = (swap.tokenIn, swap.tokenOut);
                            output(&chain, pair, swap.amountIn, swap.fee.to())
                                .is_none_or(|out| out < swap.amountOutMinimum)
                        })
                });
                let reverting = chain.reverting.contains(&name)
                    || (latest && chain.reverting_since.contains(&name));
                let needed = chain.gas.get(&name).copied().unwrap_or(FILL_GAS);
                let starved = p[0]["gas"]
                    .as_str()
                    .is_some_and(|gas| needed > number(&json!(gas)).unwrap());
                if short || starved || reverting {
                    return revert(&q["id"]);
                }
                if method == "eth_call" {
                    reply(json!("0x"))
                } else {
                    reply(json!(format!("0x{needed:x}")))
                }
            }
            "eth_getTransactionCount" => reply(json!("0x0")),
            "eth_getBalance" => reply(json!(format!("0x{:x}", 10u128.pow(19)))),
            "eth_sendRawTransaction" if chain.refuse => Json(json!({"jsonrpc":"2.0","id":q["id"],
                "error":{"code":-32000,"message":"refused"}})),
            "eth_sendRawTransaction" => {
                let raw = crypto::decode(p[0].as_str().unwrap()).unwrap();
                chain.sent.lock().unwrap().push(raw.clone().into());
                reply(json!(keccak256(&raw)))
            }
            _ => reply(Value::Null),
        }
    }

    /// An open intent selling USDC for WETH, named `name`, asking 110 falling to 100.
    fn open(name: u8, now: u64) -> Open {
        asking(name, now, 110, 100)
    }

    /// An open intent named `name` selling 5000 shares of USDC for `buy`, whose auction asks
    /// `start` falling to `end` over 300 seconds from `now`, as the book stores it.
    fn selling(name: u8, now: u64, buy: Address, start: u128, end: u128) -> Open {
        let config = crate::tests::support::config();
        let terms = IntentTerms {
            sellPosition: position(USDC),
            sellShares: 5000,
            buyPosition: position(buy),
            startAmount: start,
            endAmount: end,
            auctionStart: now,
            auctionEnd: now + 300,
            expiresAt: now + 600,
            receivePrecommitment: B256::repeat_byte(7),
            nonce: B256::repeat_byte(name),
        };
        let wire = fabricated(config.chain_id, config.pool, ADAPTER, &terms, name);
        Open {
            sequence: i64::from(name) * 10,
            id: intent_hash(config.chain_id, ADAPTER, &terms),
            intent: serde_json::to_value(wire).unwrap(),
            expires_at: (now + 600) as i64,
        }
    }

    fn asking(name: u8, now: u64, start: u128, end: u128) -> Open {
        selling(name, now, WETH, start, end)
    }

    /// The nullifiers `open`'s proof spends.
    fn nullifiers(open: &Open) -> [B256; 2] {
        let config = crate::tests::support::config();
        serde_json::from_value::<WireIntent>(open.intent.clone())
            .unwrap()
            .check(config.chain_id, config.pool, ADAPTER, now())
            .unwrap()
            .nullifiers()
    }

    async fn serve(chain: Arc<Chain>) -> Rpc {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = Router::new().route("/", post(answer)).with_state(chain);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Rpc::at(format!("http://{address}")).unwrap()
    }

    /// A market where every tier but 0.05% is missing and one sold unit buys one bought unit.
    fn market() -> Chain {
        Chain {
            rates: BTreeMap::from([(500, U256::from(1))]),
            ..Chain::default()
        }
    }

    async fn solver(reverting: &[u8]) -> (Solver, Arc<Chain>, Head) {
        solver_on(
            Chain {
                reverting: reverting.iter().copied().collect(),
                ..market()
            },
            |_| {},
        )
        .await
    }

    /// A solver on `chain`, at a head whose gas costs 10 gwei, adjusted by `tweak` before it
    /// sees the chain.
    async fn solver_on(
        mut chain: Chain,
        tweak: impl FnOnce(&mut Solver),
    ) -> (Solver, Arc<Chain>, Head) {
        let mut config = crate::tests::support::config();
        config.intent_adapter = Some(ADAPTER);
        config.solver = Some(crate::config::Solver {
            contract: Address::repeat_byte(0x50),
            swap_router: Address::repeat_byte(0x60),
            wrapped_native: None,
            pool_fee: 500,
            poll_seconds: 5,
            max_fee_per_gas_wei: (100 * GWEI).to_string(),
            quoter: None,
            fee_tiers: crate::config::solver_defaults::fee_tiers(),
            via: Vec::new(),
            mock_market: None,
            min_notional_usd: 0,
            min_gas_margin_bps: 0,
            private_rpc_url: None,
            public_fallback_blocks: 3,
        });
        let settings = config.solver.clone().unwrap();
        (chain.pool, chain.solver, chain.router) =
            (config.pool, settings.contract, settings.swap_router);
        let chain = Arc::new(chain);
        let head = Head {
            number: 100,
            timestamp: now(),
            hash: format!("0x{}", "aa".repeat(32)),
            max_fee: U256::from(20 * GWEI),
            priority: U256::from(1),
            base_fee: U256::from(10 * GWEI),
            next_base_fee: U256::from(10 * GWEI - 1),
        };
        let rpc = serve(chain.clone()).await;
        let mut solver = Solver {
            adapter: ADAPTER,
            routes: Routes::new(&config, rpc.clone(), WETH).unwrap(),
            min_notional: U256::ZERO,
            min_gas_margin_bps: 0,
            private: None,
            max_fee: U256::from(100 * GWEI),
            signer: Secp256k1Signer::random(),
            rpc,
            db: crate::storage::db::lazy_pool(
                "postgresql://test:test@127.0.0.1:1/test?sslmode=require",
            )
            .unwrap(),
            unpriced: HashSet::new(),
            skipped: HashMap::new(),
            penalties: HashMap::new(),
            priced_out: false,
            cursor: 0,
            sent: None,
            sweeps: None,
            config,
        };
        tweak(&mut solver);
        (solver, chain, head)
    }

    /// ETH at $2,000 from a feed; WETH is priced as ETH.
    fn priced(solver: &mut Solver) {
        let feeds = vec![Feed {
            address: ETH_FEED,
            decimals: 8,
            max_age_seconds: 3600,
        }];
        solver.config.native_usd = feeds.clone();
        solver.routes.config.native_usd = feeds;
        solver.routes.config.assets.insert(
            Address::ZERO,
            Asset {
                underlying: WETH,
                symbol: Some("ETH".into()),
                decimals: 18,
                native_wrapped: true,
                usd: Vec::new(),
                test_fee: None,
            },
        );
    }

    fn with_quoter(solver: &mut Solver, via: &[Address]) {
        solver.routes.quoter = Some(QUOTER);
        solver.routes.via = via.to_vec();
    }

    fn fills(data: &[Bytes]) -> Vec<fillCall> {
        data.iter()
            .map(|data| {
                let raw = data.to_vec();
                let tx = TxEnvelope::decode_2718(&mut raw.as_slice()).unwrap();
                assert!(tx.value().is_zero());
                fillCall::abi_decode(tx.input()).unwrap()
            })
            .collect()
    }

    fn sent_intents(chain: &Chain) -> Vec<u8> {
        fills(&chain.sent.lock().unwrap())
            .iter()
            .map(|fill| fill.intents[0].terms.nonce[0])
            .collect()
    }

    /// The swaps of the first fill sent: tier, amount in and floor.
    fn sent_swaps(chain: &Chain) -> Vec<(u32, U256, U256)> {
        fills(&chain.sent.lock().unwrap())[0]
            .route
            .iter()
            .filter_map(|call| exactInputSingleCall::abi_decode(&call.data).ok())
            .map(|swap| {
                let swap = swap.params;
                (swap.fee.to(), swap.amountIn, swap.amountOutMinimum)
            })
            .collect()
    }

    /// The pools the first fill sent swaps through, in order: token in, token out, tier, amount
    /// in and the least it must return.
    fn sent_steps(chain: &Chain) -> Vec<(Address, Address, u32, U256, U256)> {
        fills(&chain.sent.lock().unwrap())[0]
            .route
            .iter()
            .filter_map(|call| {
                let swap = exactInputSingleCall::abi_decode(&call.data).ok()?.params;
                assert_eq!((call.token, call.allowance), (swap.tokenIn, swap.amountIn));
                Some((
                    swap.tokenIn,
                    swap.tokenOut,
                    swap.fee.to(),
                    swap.amountIn,
                    swap.amountOutMinimum,
                ))
            })
            .collect()
    }

    async fn routed(chain: Chain, via: &[Address]) -> (Solver, Arc<Chain>, Head) {
        let via = via.to_vec();
        solver_on(chain, move |solver| with_quoter(solver, &via)).await
    }

    /// The profitability rule: a fill is sent only when what it delivers covers what the auction
    /// pulls plus its gas in the bought token; unquoted, its swap carries that floor and a
    /// simulation with it decides.
    #[test]
    fn a_fill_pays_only_when_it_covers_the_auction_and_its_gas() {
        let n = U256::from;
        assert_eq!(
            verdict(n(100), n(5), Delivered::Quoted(n(99))).unwrap(),
            Verdict::BelowAuction
        );
        assert_eq!(
            verdict(n(100), n(5), Delivered::Quoted(n(104))).unwrap(),
            Verdict::GasCost
        );
        assert_eq!(
            verdict(n(100), n(5), Delivered::Exact(n(105))).unwrap(),
            Verdict::Fill {
                floor: n(105),
                check: false
            }
        );
        assert_eq!(
            verdict(n(100), n(5), Delivered::Unquoted).unwrap(),
            Verdict::Fill {
                floor: n(105),
                check: true
            }
        );
        // Unpriced, an unquoted swap's floor is the auction's, which its own swap enforces.
        assert_eq!(
            verdict(n(100), U256::ZERO, Delivered::Unquoted).unwrap(),
            Verdict::Fill {
                floor: n(100),
                check: false
            }
        );
        assert!(verdict(U256::MAX, n(1), Delivered::Unquoted).is_err());
    }

    /// A pair with no direct pool fills through a route token: each of its two pools on the tier
    /// that returns the most, the first returning at least what the second sells.
    #[tokio::test]
    async fn a_pair_without_a_direct_pool_fills_through_a_route_token() {
        let pools = BTreeMap::from([
            ((USDC, DAI, 500), U256::from(2)),
            ((USDC, DAI, 3000), U256::from(3)),
            ((DAI, WETH, 100), U256::from(7)),
            ((DAI, WETH, 10_000), U256::from(5)),
        ]);
        let chain = Chain {
            pools,
            ..Chain::default()
        };
        let (mut solver, chain, head) = routed(chain, &[WETH, DAI]).await;
        let page = vec![open(1, head.timestamp)];
        assert!(solver.fill_page(page, &head).await.unwrap());
        let middle = U256::from(3 * REDEEMED);
        assert_eq!(
            sent_steps(&chain),
            [
                (USDC, DAI, 3000, U256::from(REDEEMED), middle),
                (DAI, WETH, 100, middle, U256::from(110)),
            ]
        );
    }

    /// Where the bought token has no price, the route that returns more is taken.
    #[tokio::test]
    async fn the_route_that_returns_the_most_is_taken() {
        for (through, hops) in [(6u64, 2), (4, 1)] {
            let chain = Chain {
                rates: BTreeMap::from([(500, U256::from(5))]),
                pools: BTreeMap::from([
                    ((USDC, DAI, 3000), U256::from(1)),
                    ((DAI, WETH, 3000), U256::from(through)),
                ]),
                ..Chain::default()
            };
            let (mut solver, chain, head) = routed(chain, &[DAI]).await;
            let page = vec![open(1, head.timestamp)];
            assert!(solver.fill_page(page, &head).await.unwrap());
            assert_eq!(sent_steps(&chain).len(), hops, "{through} through DAI");
        }
    }

    /// Where it has one, each route's swap gas, as the quoter estimates it (100,000 a pool here),
    /// comes off what it returns: a second pool that returns 0.0005 WETH more but costs 0.001 WETH
    /// more gas loses to the direct pool, and one that returns 0.005 WETH more wins.
    #[tokio::test]
    async fn a_second_pool_is_taken_only_when_it_pays_for_its_gas() {
        let milli = 10u128.pow(15);
        let per_unit = |total: u128| U256::from(total) / U256::from(REDEEMED);
        for (through, hops) in [(1_020_500 * milli / 1000, 1), (1_025 * milli, 2)] {
            let chain = Chain {
                rates: BTreeMap::from([(500, per_unit(1_020 * milli))]),
                pools: BTreeMap::from([
                    ((USDC, DAI, 3000), U256::from(1)),
                    ((DAI, WETH, 3000), per_unit(through)),
                ]),
                eth_usd: Some(2000_0000_0000),
                ..Chain::default()
            };
            let (mut solver, chain, head) = solver_on(chain, |solver| {
                priced(solver);
                with_quoter(solver, &[DAI]);
            })
            .await;
            let ask = 10u128.pow(18);
            let page = vec![asking(1, head.timestamp, ask, ask)];
            assert!(solver.fill_page(page, &head).await.unwrap());
            assert_eq!(sent_steps(&chain).len(), hops, "{through} through DAI");
        }
    }

    /// An intent left unfilled says why, once: no pool quotes its pair, the market returns less
    /// than its auction asks, or its fill reverts.
    #[tokio::test]
    async fn an_unfilled_intent_says_why() {
        let (mut solver, _, head) = routed(Chain::default(), &[DAI]).await;
        let intent = open(1, head.timestamp);
        let id = intent.id;
        assert!(!solver.fill_page(vec![intent], &head).await.unwrap());
        assert_eq!(solver.skipped[&id].0, "no_route");
        let (mut solver, _, head) = routed(market(), &[]).await;
        let costly = asking(1, head.timestamp, 5000, 5000);
        let costly_id = costly.id;
        assert!(!solver.fill_page(vec![costly], &head).await.unwrap());
        assert_eq!(solver.skipped[&costly_id].0, "below_auction");
        let (mut solver, _, head) = super::tests::solver(&[1]).await;
        let intent = open(1, head.timestamp);
        let id = intent.id;
        assert!(!solver.fill_page(vec![intent], &head).await.unwrap());
        assert_eq!(solver.skipped[&id].0, "reverts");
    }

    /// One intent per transaction: the oldest that fills is sent alone, an older one whose fill
    /// reverts is passed over, and the rest wait for the next tick.
    #[tokio::test]
    async fn the_oldest_fillable_intent_is_sent_alone() {
        let (mut solver, chain, head) = solver(&[1]).await;
        let page = (1..=4).map(|name| open(name, head.timestamp)).collect();
        assert!(solver.fill_page(page, &head).await.unwrap());
        assert_eq!(sent_intents(&chain), [2]);
        // Tried alone, then exactly what was sent.
        assert_eq!(*chain.simulated.lock().unwrap(), [1, 2, 2]);
        let sent = solver.sent.as_ref().unwrap();
        assert_eq!(sent.intents, [open(2, head.timestamp).id]);
        assert_eq!(sent.notes, nullifiers(&open(2, head.timestamp)).to_vec());
        assert_eq!(sent.gas, solver.padded(FILL_GAS));
        assert!(sent.public);
        assert_eq!(solver.cursor, 20);
    }

    /// A fill that needs more than its cap is told apart from one that reverts, and said once.
    #[tokio::test]
    async fn a_fill_over_the_gas_cap_is_left_out_and_said_once() {
        let (mut solver, chain, head) = solver_on(
            Chain {
                gas: BTreeMap::from([(1, GAS_CAP + 1)]),
                ..market()
            },
            |_| {},
        )
        .await;
        let page = || vec![open(1, head.timestamp), open(2, head.timestamp)];
        assert!(solver.fill_page(page(), &head).await.unwrap());
        assert_eq!(sent_intents(&chain), [2]);
        let heavy = open(1, head.timestamp).id;
        assert_eq!(solver.skipped.get(&heavy).unwrap().0, "gas");
        assert!(!solver.noted(&open(1, head.timestamp), "gas", head.timestamp));
    }

    /// What a fill pulls comes from the adapter's `owed`, so the swap's floor carries the fill
    /// fee the chain charges: none, or 30 basis points of the owner's credit.
    #[tokio::test]
    async fn the_floor_includes_the_fill_fee_the_adapter_reports() {
        for (fee_bps, floor) in [(0, 1_000_000u64), (30, 1_003_000)] {
            let (mut solver, chain, head) = solver_on(
                Chain {
                    fee_bps,
                    rates: BTreeMap::from([(500, U256::from(10_000))]),
                    ..Chain::default()
                },
                |_| {},
            )
            .await;
            let page = vec![asking(1, head.timestamp, 1_000_000, 1_000_000)];
            assert!(solver.fill_page(page, &head).await.unwrap());
            assert_eq!(
                sent_swaps(&chain),
                [(500, U256::from(REDEEMED), U256::from(floor))]
            );
        }
    }

    /// With a quoter, every configured tier is asked and the swap goes through the one that
    /// returns the most.
    #[tokio::test]
    async fn the_swap_goes_through_the_tier_that_returns_the_most() {
        let rates = BTreeMap::from([
            (500, U256::from(150)),
            (3000, U256::from(400)),
            (10_000, U256::from(300)),
        ]);
        let (mut solver, chain, head) = routed(
            Chain {
                rates,
                ..Chain::default()
            },
            &[],
        )
        .await;
        let page = vec![open(1, head.timestamp)];
        assert!(solver.fill_page(page, &head).await.unwrap());
        let mut tiers = chain.quoted.lock().unwrap().clone();
        tiers.sort_unstable();
        assert_eq!(tiers, [100, 500, 3000, 10_000]);
        assert_eq!(
            sent_swaps(&chain),
            [(3000, U256::from(REDEEMED), U256::from(110))]
        );
    }

    #[tokio::test]
    async fn equal_tier_quotes_follow_configuration_order_and_expire_on_a_reorg() {
        let (mut solver, chain, mut head) = solver_on(
            Chain {
                rates: BTreeMap::from([(500, U256::ONE), (3000, U256::ONE)]),
                ..Chain::default()
            },
            |solver| {
                with_quoter(solver, &[]);
                solver.routes.tiers = vec![U24::from(3000), U24::from(500)];
            },
        )
        .await;
        for (block_hash, calls) in [("aa", 2), ("aa", 2), ("bb", 4)] {
            head.hash = format!("0x{}", block_hash.repeat(32));
            let best = solver
                .routes
                .best_tier(USDC, WETH, U256::from(REDEEMED), &head)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(best.0, U24::from(3000));
            assert_eq!(chain.quoted.lock().unwrap().len(), calls);
        }
    }

    /// Selling USDC for ETH: the swap pays WETH to the router, which unwraps it all to the solver
    /// contract, and both carry the floor. The quote is asked for WETH.
    #[tokio::test]
    async fn buying_eth_swaps_into_weth_and_unwraps_it() {
        let (mut solver, chain, head) = routed(market(), &[]).await;
        let page = vec![selling(1, head.timestamp, Address::ZERO, 110, 100)];
        assert!(solver.fill_page(page, &head).await.unwrap());
        let fill = &fills(&chain.sent.lock().unwrap())[0];
        assert_eq!(fill.route.len(), 2);
        let swap = exactInputSingleCall::abi_decode(&fill.route[0].data)
            .unwrap()
            .params;
        assert_eq!((swap.tokenIn, swap.tokenOut), (USDC, WETH));
        assert_eq!(swap.recipient, solver::ADDRESS_THIS);
        let unwrap = unwrapWETH9Call::abi_decode(&fill.route[1].data).unwrap();
        assert_eq!(
            (unwrap.amountMinimum, unwrap.recipient),
            (U256::from(110), solver.routes.venue.solver)
        );
    }

    /// Where ETH and the bought token have prices, a fill is sent only if its surplus covers its
    /// gas in the bought token, and the swap's floor is what the auction pulls plus that gas.
    /// A quoter's answer decides before anything is simulated; without one a second simulation,
    /// with the floor, does.
    #[tokio::test]
    async fn a_fill_is_sent_only_when_its_surplus_pays_for_its_gas() {
        let ether = U256::from(10).pow(U256::from(18));
        // 1.5 million gas at 10 gwei: 0.015 ETH, paid in WETH.
        let gas = U256::from(FILL_GAS) * U256::from(10 * GWEI);
        let ask = 10u128.pow(18);
        let thin = ether * U256::from(101) / U256::from(100) / U256::from(REDEEMED);
        let wide = ether * U256::from(102) / U256::from(100) / U256::from(REDEEMED);
        for (quoter, rate, fills) in [
            (false, thin, false),
            (false, wide, true),
            (true, thin, false),
            (true, wide, true),
        ] {
            let (mut solver, chain, head) = solver_on(
                Chain {
                    rates: BTreeMap::from([(500, rate)]),
                    eth_usd: Some(2000_0000_0000),
                    ..Chain::default()
                },
                |solver| {
                    priced(solver);
                    if quoter {
                        with_quoter(solver, &[]);
                    }
                },
            )
            .await;
            let page = vec![asking(1, head.timestamp, ask, ask)];
            assert_eq!(solver.fill_page(page, &head).await.unwrap(), fills);
            let simulated = chain.simulated.lock().unwrap().len();
            if fills {
                assert_eq!(
                    sent_swaps(&chain),
                    [(500, U256::from(REDEEMED), U256::from(ask) + gas)]
                );
            } else {
                assert!(chain.sent.lock().unwrap().is_empty());
                assert_eq!(simulated, if quoter { 1 } else { 2 });
            }
        }
    }

    #[tokio::test]
    async fn configured_gas_margin_changes_the_minimum_fill_and_swap_floor() {
        let ask = 10u128.pow(18);
        let gas = U256::from(FILL_GAS) * U256::from(10 * GWEI);
        // A fill returning 1.016 WETH pays for its gas, 0.015 WETH. It does not cover 110% of
        // the gas cost, which is 0.0165 WETH.
        for (output_bps, margin_bps, fills) in [
            (10_160, 0, true),
            (10_160, 1_000, false),
            (10_170, 1_000, true),
        ] {
            let rate = U256::from(ask) * U256::from(output_bps)
                / U256::from(10_000)
                / U256::from(REDEEMED);
            let (mut solver, chain, head) = solver_on(
                Chain {
                    rates: BTreeMap::from([(500, rate)]),
                    eth_usd: Some(2000_0000_0000),
                    ..Chain::default()
                },
                |solver| {
                    priced(solver);
                    with_quoter(solver, &[]);
                    solver.min_gas_margin_bps = margin_bps;
                },
            )
            .await;
            let page = vec![asking(1, head.timestamp, ask, ask)];
            assert_eq!(solver.fill_page(page, &head).await.unwrap(), fills);
            if fills {
                assert_eq!(
                    sent_swaps(&chain),
                    [(
                        500,
                        U256::from(REDEEMED),
                        U256::from(ask)
                            + gas * U256::from(10_000 + margin_bps) / U256::from(10_000)
                    )]
                );
            } else {
                assert!(chain.sent.lock().unwrap().is_empty());
            }
        }
    }

    /// A purchase worth less than the minimum notional is not even simulated.
    #[tokio::test]
    async fn a_purchase_under_the_minimum_notional_is_left_alone() {
        let finney = 10u128.pow(15);
        for (ask, fills) in [(4 * finney, false), (6 * finney, true)] {
            let (mut solver, chain, head) = solver_on(
                Chain {
                    rates: BTreeMap::from([(500, U256::from(10u128.pow(17)))]),
                    eth_usd: Some(2000_0000_0000),
                    ..Chain::default()
                },
                |solver| {
                    priced(solver);
                    // $10: 0.005 WETH at $2,000.
                    solver.min_notional = U256::from(10) * U256::from(10).pow(U256::from(18));
                },
            )
            .await;
            let page = vec![asking(1, head.timestamp, ask, ask)];
            assert_eq!(solver.fill_page(page, &head).await.unwrap(), fills);
            assert_eq!(chain.simulated.lock().unwrap().is_empty(), !fills);
        }
    }

    /// On Ethereum and Base nothing is filled without a price; the same intent fills once ETH has
    /// a feed.
    #[tokio::test]
    async fn on_mainnet_an_unpriced_fill_is_refused() {
        for (eth_usd, fills) in [(None, false), (Some(2000_0000_0000u64), true)] {
            let (mut solver, chain, head) = solver_on(
                Chain {
                    rates: BTreeMap::from([(500, U256::from(10u128.pow(17)))]),
                    eth_usd,
                    ..Chain::default()
                },
                |solver| {
                    solver.config.chain_id = 1;
                    priced(solver);
                    if eth_usd.is_none() {
                        solver.routes.config.native_usd.clear();
                    }
                },
            )
            .await;
            let ask = 10u128.pow(17);
            let page = vec![asking(1, head.timestamp, ask, ask)];
            // The chain id is part of the intent hash and its proof's context.
            let page: Vec<Open> = page
                .into_iter()
                .map(|open| {
                    let mut wire: WireIntent = serde_json::from_value(open.intent).unwrap();
                    let terms = wire.terms.terms().unwrap();
                    wire = fabricated(1, solver.config.pool, ADAPTER, &terms, 1);
                    Open {
                        intent: serde_json::to_value(wire).unwrap(),
                        id: intent_hash(1, ADAPTER, &terms),
                        ..open
                    }
                })
                .collect();
            assert_eq!(solver.fill_page(page, &head).await.unwrap(), fills);
            assert_eq!(chain.simulated.lock().unwrap().is_empty(), !fills);
            assert_eq!(solver.unpriced.contains(&WETH), !fills);
        }
    }

    /// An intent one of whose notes was spent after the tick's head is not sent.
    #[tokio::test]
    async fn an_intent_whose_note_was_spent_since_the_head_is_not_sent() {
        let now = now();
        let (mut solver, chain, head) = solver_on(
            Chain {
                spent_since: BTreeSet::from([nullifiers(&open(1, now))[1]]),
                ..market()
            },
            |_| {},
        )
        .await;
        let page = (1..=2).map(|name| open(name, head.timestamp)).collect();
        assert!(solver.fill_page(page, &head).await.unwrap());
        assert_eq!(sent_intents(&chain), [2]);
    }

    /// A fill that reverts once mined sets its intent and its notes aside, longer with each
    /// revert: another intent spending one of those notes waits too.
    #[tokio::test]
    async fn a_reverted_fill_sets_its_intent_and_notes_aside() {
        let (mut solver, chain, head) = solver(&[]).await;
        let first = open(1, head.timestamp);
        solver.penalize(first.id, &nullifiers(&first));
        assert!(
            !solver
                .fill_page(vec![open(1, head.timestamp)], &head)
                .await
                .unwrap()
        );
        assert_eq!(solver.skipped[&first.id].0, "set_aside");
        assert!(chain.simulated.lock().unwrap().is_empty());
        let (strikes, until) = solver.penalties[&first.id];
        assert_eq!(strikes, 1);
        assert!(until <= now() + PENALTY_SECONDS);
        solver.penalize(first.id, &[]);
        assert!(solver.penalties[&first.id].1 > now() + PENALTY_SECONDS);
        // Once the wait ends it is tried again.
        for (_, until) in solver.penalties.values_mut() {
            *until = 0;
        }
        assert!(solver.fill_page(vec![first], &head).await.unwrap());
    }

    /// With a private endpoint a fill goes there alone. Unmined after `fallback_blocks`, the
    /// same signed transaction is broadcast publicly, once.
    #[tokio::test]
    async fn a_private_fill_falls_back_to_the_public_mempool() {
        let private = Arc::new(Chain::default());
        let endpoint = serve(private.clone()).await;
        let (mut solver, public, head) = solver_on(market(), |solver| {
            solver.private = Some(Private {
                rpc: endpoint,
                fallback_blocks: 3,
            });
        })
        .await;
        assert!(
            solver
                .fill_page(vec![open(1, head.timestamp)], &head)
                .await
                .unwrap()
        );
        assert_eq!(private.sent.lock().unwrap().len(), 1);
        assert!(public.sent.lock().unwrap().is_empty());
        assert!(!solver.sent.as_ref().unwrap().public);
        let at = |number: u64| Head {
            number,
            ..head.clone()
        };
        assert!(!solver.settled(&at(102)).await.unwrap());
        assert!(public.sent.lock().unwrap().is_empty());
        assert!(!solver.settled(&at(103)).await.unwrap());
        assert_eq!(*public.sent.lock().unwrap(), *private.sent.lock().unwrap());
        assert!(solver.sent.as_ref().unwrap().public);
        assert!(!solver.settled(&at(110)).await.unwrap());
        assert_eq!(public.sent.lock().unwrap().len(), 1);
    }

    /// A private fill that no longer succeeds at the newest block is never broadcast publicly:
    /// its swap misses its floor or its note was spent.
    #[tokio::test]
    async fn a_private_fill_that_now_reverts_is_not_broadcast_publicly() {
        let spent = nullifiers(&open(1, now()))[0];
        for later in [
            Chain {
                reverting_since: BTreeSet::from([1]),
                ..market()
            },
            Chain {
                spent_since: BTreeSet::from([spent]),
                ..market()
            },
        ] {
            let private = Arc::new(Chain::default());
            let private_rpc = serve(private.clone()).await;
            let fallback = |rpc: &Rpc| Private {
                rpc: rpc.clone(),
                fallback_blocks: 3,
            };
            let (mut first, _, head) = solver_on(market(), |solver| {
                solver.private = Some(fallback(&private_rpc))
            })
            .await;
            let sent = first
                .fill_page(vec![open(1, head.timestamp)], &head)
                .await
                .unwrap();
            assert!(sent);
            let (mut solver, public, _) = solver_on(later, |solver| {
                solver.private = Some(fallback(&private_rpc))
            })
            .await;
            solver.sent = first.sent.take();
            let at = Head {
                number: 110,
                ..head.clone()
            };
            assert!(!solver.settled(&at).await.unwrap());
            assert!(public.sent.lock().unwrap().is_empty());
            let sent = solver.sent.as_ref().unwrap();
            assert!(!sent.public && sent.stale);
        }
    }

    /// While an earlier fill is still in flight the next one replaces it with its tip raised by
    /// 12.5%, and its gas is priced at that tip.
    #[tokio::test]
    async fn a_replacement_fill_prices_its_raised_tip() {
        let ether = U256::from(10).pow(U256::from(18));
        let ask = 10u128.pow(18);
        let wide = ether * U256::from(102) / U256::from(100) / U256::from(REDEEMED);
        let rich = ether * U256::from(105) / U256::from(100) / U256::from(REDEEMED);
        for (rate, fills) in [(wide, false), (rich, true)] {
            let (mut solver, chain, head) = solver_on(
                Chain {
                    rates: BTreeMap::from([(500, rate)]),
                    eth_usd: Some(2000_0000_0000),
                    ..Chain::default()
                },
                |solver| {
                    priced(solver);
                    with_quoter(solver, &[]);
                },
            )
            .await;
            // An overdue fill at nonce 0 that tipped 8 gwei: its replacement tips 9 gwei + 1.
            solver.sent = Some(Sent {
                intents: vec![B256::with_last_byte(9)],
                hash: B256::repeat_byte(9),
                nonce: 0,
                max_fee: u128::from(20 * GWEI),
                priority: u128::from(8 * GWEI),
                at: 0,
                gas: FILL_GAS,
                raw: Bytes::new(),
                block: 1,
                public: true,
                to: solver.routes.venue.solver,
                data: Bytes::new(),
                notes: Vec::new(),
                stale: false,
            });
            let page = vec![asking(1, head.timestamp, ask, ask)];
            assert_eq!(solver.fill_page(page, &head).await.unwrap(), fills);
            if fills {
                let gas = U256::from(FILL_GAS) * U256::from(19 * GWEI);
                assert_eq!(
                    sent_swaps(&chain),
                    [(500, U256::from(REDEEMED), U256::from(ask) + gas)]
                );
                let raw = chain.sent.lock().unwrap()[0].to_vec();
                let tx = TxEnvelope::decode_2718(&mut raw.as_slice()).unwrap();
                assert_eq!(
                    tx.max_priority_fee_per_gas(),
                    Some(u128::from(9 * GWEI) + 1)
                );
            } else {
                assert!(chain.sent.lock().unwrap().is_empty());
            }
        }
    }

    /// A private endpoint that refuses a fill does not hold it back: it goes public at once.
    #[tokio::test]
    async fn a_refused_private_fill_is_broadcast_publicly() {
        let private = Arc::new(Chain {
            refuse: true,
            ..Chain::default()
        });
        let endpoint = serve(private.clone()).await;
        let (mut solver, public, head) = solver_on(market(), |solver| {
            solver.private = Some(Private {
                rpc: endpoint,
                fallback_blocks: 3,
            });
        })
        .await;
        assert!(
            solver
                .fill_page(vec![open(1, head.timestamp)], &head)
                .await
                .unwrap()
        );
        assert!(private.sent.lock().unwrap().is_empty());
        assert_eq!(public.sent.lock().unwrap().len(), 1);
        assert!(solver.sent.as_ref().unwrap().public);
    }

    /// A sweep can only pay the executor: it is built from the configured address alone.
    #[test]
    fn a_sweep_transfers_to_the_executor_only() {
        let executor = Address::with_last_byte(0x77);
        let call = transferCall::abi_decode(&sweep_call(executor, U256::from(5u64))).unwrap();
        assert_eq!((call.to, call.amount), (executor, U256::from(5u64)));
    }

    #[test]
    fn sepolia_funding_keeps_its_fixed_amounts() {
        let funding = Funding::sepolia();
        assert_eq!(funding.floor, U256::from(5_000_000_000_000_000u128));
        assert_eq!(funding.target, U256::from(15_000_000_000_000_000u128));
        assert_eq!(funding.keep, U256::from(20_000_000_000_000_000u128));
    }
}
