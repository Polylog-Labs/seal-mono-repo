//! The relayer's fees, kept hot: what `POST /relay/quote` answers from.
//!
//! Shared pricing inputs are read in the background on new blocks (periodically on Base)
//! by `run`: the head, its next base fee and tip, and the gas price fees are quoted at
//! (Ethereum mainnet's on a Sepolia test-subsidy relayer, `quote::fee_price`). That is a
//! `Snapshot`. Each price asked for (an operation, its fee position, `newRoot`, the route and a
//! batch tier) is made from the snapshot once (`quote::Terms::price`, its fee valued by
//! `market::valued`) and kept until the next one. Base prices each action on demand. Other
//! chains refresh prices requested within `WARM_SECONDS` in the background for each snapshot.
//! Requests that share a price still get their own signed quote ID, fee note and deadline.
//! `networkCost.blockNumber` names the block that supplied the price.
//!
//! When the background read fails, a snapshot older than `SNAPSHOT_SECONDS` is read again by the
//! request that needs it, as every quote once was; a relayer without the background task (the
//! `direct-quote` command, tests) does that every time.

use super::{
    market,
    quote::{self, FeePrice, Quote, Terms},
    relay::{self, BatchQuote, Route},
    stark::FeeKey,
};
use crate::{
    config::Config,
    transport::rpc::{Head, Rpc, now},
};
use alloy::primitives::B256;
use anyhow::{Result, ensure};
use futures_util::{StreamExt, stream};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

/// A snapshot older than this is read again before a fee is priced from it.
pub const SNAPSHOT_SECONDS: u64 = 30;
/// How long to keep a requested price in the grid. Outside Base it is also refreshed each block.
pub const WARM_SECONDS: u64 = 600;
/// Prices made again at once in the background.
const REFRESH_AT_ONCE: usize = 4;

/// What every fee of one block is priced at.
pub struct Snapshot {
    pub head: Head,
    pub fee_price: FeePrice,
    /// Which snapshot it is: a price made from it carries the same.
    seq: u64,
    read: Instant,
}

/// One price: an operation, its fee position, `newRoot`, the route and a batch tier.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Key {
    operation: &'static str,
    fee_position: B256,
    new_root: bool,
    batch: bool,
    tier: u8,
}

/// The price of a key as last made, from snapshot `seq`, and when it was last asked for.
#[derive(Default)]
struct Priced {
    seq: u64,
    price: Option<Quote>,
    asked: Option<Instant>,
}

#[derive(Default)]
pub struct FeeGrid {
    snapshot: Mutex<Option<Arc<Snapshot>>>,
    /// Held while a snapshot is read, so concurrent requests share one read.
    reading: tokio::sync::Mutex<()>,
    seq: AtomicU64,
    /// Each key's price, behind its own lock: one price is made once however many ask for it.
    prices: Mutex<HashMap<Key, Arc<tokio::sync::Mutex<Priced>>>>,
}

impl FeeGrid {
    /// A direct quote of `operation` with its fee in `fee_position`, lasting `seconds`.
    #[allow(clippy::too_many_arguments)]
    pub async fn direct(
        &self,
        config: &Config,
        rpc: &Rpc,
        secret: &[u8],
        fee_key: &FeeKey,
        operation: &str,
        fee_position: B256,
        new_root: bool,
        seconds: u64,
    ) -> Result<Quote> {
        self.price(
            config,
            rpc,
            operation,
            fee_position,
            new_root,
            Route::Direct,
            relay::DEFAULT_BATCH_TIER,
        )
        .await?
        .lasting(fee_key, seconds, secret)
    }

    /// Every batch slot of `operation` with its fee in `fee_position`: a quote for each of
    /// `BATCH_TIERS` at each wait window this relayer offers (`batch::windows`), tier by tier,
    /// windows ascending. Each is a quote of its own, so each serves one submission.
    #[allow(clippy::too_many_arguments)]
    pub async fn batch(
        &self,
        config: &Config,
        rpc: &Rpc,
        secret: &[u8],
        fee_key: &FeeKey,
        operation: &str,
        fee_position: B256,
        new_root: bool,
    ) -> Result<Vec<BatchQuote>> {
        let windows = crate::batch::windows(config);
        ensure!(!windows.is_empty(), "No batch window");
        let prices = futures_util::future::try_join_all(relay::BATCH_TIERS.map(|tier| {
            self.price(
                config,
                rpc,
                operation,
                fee_position,
                new_root,
                Route::Batch,
                tier,
            )
        }))
        .await?;
        let mut quotes = Vec::with_capacity(prices.len() * windows.len());
        for price in &prices {
            for &window in &windows {
                quotes.push(BatchQuote {
                    window,
                    quote: price.for_window(config, fee_key, window, secret)?,
                });
            }
        }
        Ok(quotes)
    }

    /// The price of one key from the current snapshot: kept, else made now and kept.
    #[allow(clippy::too_many_arguments)]
    async fn price(
        &self,
        config: &Config,
        rpc: &Rpc,
        operation: &str,
        fee_position: B256,
        new_root: bool,
        route: Route,
        tier: u8,
    ) -> Result<Quote> {
        let snapshot = self.snapshot(config, rpc).await?;
        // Terms a relayer does not quote are refused here, before anything is kept for them.
        let terms = Terms::at(
            config,
            operation,
            fee_position,
            route,
            &snapshot.head,
            snapshot.fee_price,
        )?;
        ensure!(relay::BATCH_TIERS.contains(&tier), "Unsupported batch tier");
        let key = Key {
            operation: relay::operation(operation).map_err(anyhow::Error::from)?,
            fee_position,
            new_root,
            batch: route == Route::Batch,
            tier: if route == Route::Batch {
                tier
            } else {
                relay::DEFAULT_BATCH_TIER
            },
        };
        let entry = self
            .prices
            .lock()
            .expect("fee grid")
            .entry(key.clone())
            .or_default()
            .clone();
        let mut priced = entry.lock().await;
        priced.asked = Some(Instant::now());
        if priced.seq >= snapshot.seq
            && let Some(price) = &priced.price
        {
            return Ok(price.clone());
        }
        let price = make(config, rpc, &snapshot.head, &terms, &key).await?;
        priced.seq = snapshot.seq;
        priced.price = Some(price.clone());
        Ok(price)
    }

    /// Public book and deposit pricing share the grid's read. Never use this
    /// in the executor, which obtains its own head and checks canonicality.
    pub(crate) async fn admission_head(&self, config: &Config, rpc: &Rpc) -> Result<Head> {
        let snapshot = self.snapshot(config, rpc).await?;
        ensure!(rpc.still_current(&snapshot.head), "Stale admission head");
        Ok(snapshot.head.clone())
    }

    /// The newest snapshot, or one read now when a new block arrived or it expired.
    async fn snapshot(&self, config: &Config, rpc: &Rpc) -> Result<Arc<Snapshot>> {
        let fresh = || {
            self.snapshot
                .lock()
                .expect("fee grid")
                .clone()
                .filter(|snapshot| {
                    snapshot.read.elapsed().as_secs() < SNAPSHOT_SECONDS
                        && now().saturating_sub(snapshot.head.timestamp)
                            <= config.max_block_age_seconds
                        && rpc.still_current(&snapshot.head)
                })
        };
        if let Some(snapshot) = fresh() {
            return Ok(snapshot);
        }
        let _reading = self.reading.lock().await;
        if let Some(snapshot) = fresh() {
            return Ok(snapshot);
        }
        self.read(config, rpc).await
    }

    /// Reads the head and the gas price fees are quoted at, as the newest snapshot.
    async fn read(&self, config: &Config, rpc: &Rpc) -> Result<Arc<Snapshot>> {
        let mut head = rpc.head(config).await?;
        // A Base block can arrive between the header and its oracle reads.
        // Retry once under the same lock, so all waiting clients share it.
        if config.chain_id == 8453 && !rpc.still_current(&head) {
            head = rpc.head(config).await?;
        }
        let fee_price = quote::fee_price(config, rpc, &head).await;
        // The provider may lag a block announcement, or a newer head can
        // arrive during the fee read. Never publish a known stale price.
        ensure!(rpc.still_current(&head), "Stale fee head");
        let snapshot = Arc::new(Snapshot {
            head,
            fee_price,
            seq: self.seq.fetch_add(1, Ordering::Relaxed) + 1,
            read: Instant::now(),
        });
        *self.snapshot.lock().expect("fee grid") = Some(snapshot.clone());
        Ok(snapshot)
    }

    /// On an announcement a public request can win the race to read the
    /// new block. Share its snapshot and any prices it has already made.
    /// A timer poll still fetches the head even if no block was announced.
    async fn refresh(&self, config: &Config, rpc: &Rpc, poll: bool) -> Result<()> {
        let snapshot = if poll {
            let _reading = self.reading.lock().await;
            self.read(config, rpc).await?
        } else {
            self.snapshot(config, rpc).await?
        };
        let warm = Duration::from_secs(WARM_SECONDS);
        let entries = {
            let mut prices = self.prices.lock().expect("fee grid");
            // One being made or read just now is kept.
            prices.retain(|_, entry| {
                entry.try_lock().map_or(true, |priced| {
                    priced.asked.is_some_and(|asked| asked.elapsed() < warm)
                })
            });
            // Base needs L1 data and operator fee calls for each action and claim.
            // Repricing even two idle quotes per block can exhaust the RPC budget
            // for the next ten minutes. Share the snapshot and price each key on
            // its first request, just as for a cold key on the other chains.
            if config.chain_id == 8453 {
                return Ok(());
            }
            prices
                .iter()
                .map(|(key, entry)| (key.clone(), entry.clone()))
                .collect::<Vec<_>>()
        };
        stream::iter(entries)
            .for_each_concurrent(REFRESH_AT_ONCE, |(key, entry)| {
                let snapshot = snapshot.clone();
                async move {
                    let mut priced = entry.lock().await;
                    if priced.seq >= snapshot.seq {
                        return;
                    }
                    let made = async {
                        let terms = Terms::at(
                            config,
                            key.operation,
                            key.fee_position,
                            if key.batch {
                                Route::Batch
                            } else {
                                Route::Direct
                            },
                            &snapshot.head,
                            snapshot.fee_price,
                        )?;
                        make(config, rpc, &snapshot.head, &terms, &key).await
                    }
                    .await;
                    if let Ok(price) = made {
                        priced.seq = snapshot.seq;
                        priced.price = Some(price);
                    }
                }
            })
            .await;
        Ok(())
    }
}

/// The price of `key` under `terms`, its fee valued as `market::valued` says.
async fn make(
    config: &Config,
    rpc: &Rpc,
    head: &Head,
    terms: &Terms<'_>,
    key: &Key,
) -> Result<Quote> {
    market::valued(config, rpc, head, key.fee_position, async |conversion| {
        terms
            .price(config, rpc, conversion.as_ref(), key.new_root, key.tier)
            .await
    })
    .await
}

/// On Base a single background snapshot costs three RPC requests. Refreshing on every
/// observed block can consume the whole public endpoint budget even with an empty book.
/// The periodic read keeps the grid warm. A client seeing a newer head still refreshes
/// on demand via `snapshot`, including while this loop sleeps.
async fn wait_for_refresh(chain_id: u64, blocks: &mut tokio::sync::watch::Receiver<u64>) -> bool {
    let every = Duration::from_secs(crate::batch::engine::BLOCK_SECONDS);
    if chain_id == 8453 {
        tokio::time::sleep(every).await;
        return true;
    }
    // The snapshot's own head read announced its block: wait for a newer one.
    blocks.borrow_and_update();
    match tokio::time::timeout(every, blocks.changed()).await {
        Ok(Ok(())) => false,
        Err(_) => true,
        Ok(Err(_)) => {
            tokio::time::sleep(every).await;
            true
        }
    }
}

/// Keeps `grid` hot until the service stops.
pub async fn run(grid: Arc<FeeGrid>, config: Config, rpc: Rpc) {
    let mut blocks = rpc.blocks();
    let mut failing = false;
    let mut poll = false;
    loop {
        let started = now();
        match grid.refresh(&config, &rpc, poll).await {
            Ok(()) if failing => {
                failing = false;
                crate::runtime::direct::log("fee snapshot restored", serde_json::json!({}));
            }
            Ok(()) => {}
            Err(error) if !failing => {
                failing = true;
                crate::runtime::direct::log(
                    "fee snapshot unavailable",
                    serde_json::json!({"error":error.to_string(),"since":started}),
                );
            }
            Err(_) => {}
        }
        poll = wait_for_refresh(config.chain_id, &mut blocks).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::support;
    use std::sync::atomic::Ordering;

    fn config() -> Config {
        let mut c = support::config();
        c.batch_settlement = Some(alloy::primitives::Address::repeat_byte(9));
        c
    }

    #[tokio::test]
    async fn admission_shares_a_head_until_a_block_announcement_or_replacement() {
        let c = config();
        let (rpc, chain, server) = support::mock_for(&c).await;
        let grid = FeeGrid::default();
        let public = rpc.background();
        chain.latency_ms.store(1, Ordering::SeqCst);
        let first = grid.admission_head(&c, &public).await.unwrap();
        assert!(chain.measured_calls.swap(0, Ordering::SeqCst) >= 2);
        for _ in 0..20 {
            assert_eq!(
                grid.admission_head(&c, &public).await.unwrap().hash,
                first.hash
            );
        }
        assert_eq!(chain.measured_calls.swap(0, Ordering::SeqCst), 0);
        rpc.saw_block(first.number + 1);
        // The first provider response still reports the old height.
        let prior = grid.snapshot.lock().unwrap().clone().unwrap();
        assert!(grid.refresh(&c, &public, false).await.is_err());
        assert!(Arc::ptr_eq(
            &prior,
            grid.snapshot.lock().unwrap().as_ref().unwrap()
        ));
        assert!(chain.measured_calls.swap(0, Ordering::SeqCst) >= 2);
        chain.block_number.store(first.number + 1, Ordering::SeqCst);
        let updated = grid.admission_head(&c, &public).await.unwrap();
        assert_eq!(updated.number, first.number + 1);
        assert!(chain.measured_calls.swap(0, Ordering::SeqCst) >= 2);
        grid.refresh(&c, &public, false).await.unwrap();
        assert_eq!(chain.measured_calls.swap(0, Ordering::SeqCst), 0);
        chain.reorg.store(true, Ordering::SeqCst);
        // A foreground check must see the replacement without waiting for the grid.
        let foreground = rpc.head(&c).await.unwrap();
        assert_eq!(foreground.number, updated.number);
        assert_ne!(foreground.hash, updated.hash);
        assert_eq!(
            grid.admission_head(&c, &public).await.unwrap().hash,
            foreground.hash
        );
        server.abort();
    }

    /// Once a price is made from a snapshot, a request for it reads nothing from the chain: it
    /// only issues its own quote of it.
    #[tokio::test]
    async fn a_price_asked_again_costs_no_call() {
        let c = config();
        let (rpc, chain, _server) = support::mock_for(&c).await;
        chain.latency_ms.store(1, Ordering::SeqCst);
        let grid = FeeGrid::default();
        let direct = async || {
            grid.direct(
                &c,
                &rpc,
                &support::QUOTE_KEY,
                &support::fee_key(),
                "transfer",
                support::position(),
                false,
                600,
            )
            .await
            .unwrap()
        };
        let first = direct().await;
        assert!(chain.measured_calls.load(Ordering::SeqCst) > 0);
        chain.measured_calls.store(0, Ordering::SeqCst);
        let second = direct().await;
        let slots = grid
            .batch(
                &c,
                &rpc,
                &support::QUOTE_KEY,
                &support::fee_key(),
                "transfer",
                support::position(),
                false,
            )
            .await
            .unwrap();
        // The batch prices are made once from the same snapshot (a fee note's shares each).
        let made = chain.measured_calls.swap(0, Ordering::SeqCst);
        assert!(made <= relay::BATCH_TIERS.len(), "{made}");
        let again = grid
            .batch(
                &c,
                &rpc,
                &support::QUOTE_KEY,
                &support::fee_key(),
                "transfer",
                support::position(),
                false,
            )
            .await
            .unwrap();
        assert_eq!(chain.measured_calls.load(Ordering::SeqCst), 0);
        // Each request issues quotes of its own: the same price, its own id and fee note.
        for quote in [&first, &second] {
            quote.authenticate(&c, &support::QUOTE_KEY).unwrap();
        }
        assert_eq!(first.fee, second.fee);
        assert_ne!(first.id, second.id);
        assert_ne!(first.fee_note, second.fee_note);
        for (slot, other) in slots.iter().zip(&again) {
            slot.quote.authenticate(&c, &support::QUOTE_KEY).unwrap();
            assert_eq!(
                (slot.window, &slot.quote.fee),
                (other.window, &other.quote.fee)
            );
            assert_ne!(slot.quote.id, other.quote.id);
        }
    }

    fn base_config() -> Config {
        let mut c = config();
        c.chain_id = 8453;
        c.gas_price_oracle = Some(
            "0x0000000000000000000000000000000000000702"
                .parse()
                .unwrap(),
        );
        c.sequencer_uptime_feed = Some(
            "0x0000000000000000000000000000000000000703"
                .parse()
                .unwrap(),
        );
        c
    }

    #[tokio::test]
    async fn base_retries_a_superseded_head_once_and_never_uses_a_stale_price() {
        let c = base_config();
        let (rpc, chain, server) = support::mock_for(&c).await;
        chain.latency_ms.store(1, Ordering::SeqCst);
        let grid = FeeGrid::default();
        let mut blocks = rpc.blocks();
        // The block watcher sees a new block while the first header's fee
        // history and uptime feed are in flight.
        let advance = async {
            blocks.changed().await.unwrap();
            chain.block_number.store(101, Ordering::SeqCst);
            rpc.saw_block(101);
        };
        let (head, ()) = tokio::join!(grid.admission_head(&c, &rpc), advance);
        assert_eq!(head.unwrap().number, 101);
        let accepted = grid.snapshot.lock().unwrap().clone().unwrap();
        chain.measured_calls.store(0, Ordering::SeqCst);
        rpc.saw_block(102);
        assert!(grid.admission_head(&c, &rpc).await.is_err());
        assert_eq!(chain.measured_calls.load(Ordering::SeqCst), 6);
        assert!(Arc::ptr_eq(
            &accepted,
            grid.snapshot.lock().unwrap().as_ref().unwrap()
        ));
        server.abort();
    }

    #[tokio::test]
    async fn base_refreshes_the_head_but_only_prices_requested_actions() {
        let c = base_config();
        let (rpc, chain, server) = support::mock_for(&c).await;
        chain.latency_ms.store(1, Ordering::SeqCst);
        let grid = FeeGrid::default();
        let quote = async |operation| {
            grid.direct(
                &c,
                &rpc,
                &support::QUOTE_KEY,
                &support::fee_key(),
                operation,
                support::position(),
                false,
                600,
            )
            .await
            .unwrap()
        };
        quote("transfer").await;
        quote("withdraw").await;
        chain.measured_calls.store(0, Ordering::SeqCst);
        chain.block_number.store(150, Ordering::SeqCst);
        grid.refresh(&c, &rpc, true).await.unwrap();
        // Head, fee history and sequencer only. Neither action was repriced.
        assert_eq!(chain.measured_calls.swap(0, Ordering::SeqCst), 3);
        let first = quote("withdraw").await;
        assert_eq!(first.network_cost.block_number, 150);
        assert!(chain.measured_calls.swap(0, Ordering::SeqCst) >= 2);
        let again = quote("withdraw").await;
        assert_eq!(first.fee, again.fee);
        assert_ne!(first.id, again.id);
        assert_eq!(chain.measured_calls.load(Ordering::SeqCst), 0);
        chain.block_number.store(151, Ordering::SeqCst);
        rpc.saw_block(151);
        assert_eq!(quote("withdraw").await.network_cost.block_number, 151);
        server.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn base_head_notifications_leave_room_for_live_quotes() {
        let (sender, mut blocks) = tokio::sync::watch::channel(0);
        let mut ethereum = blocks.clone();
        let mut refresh = std::pin::pin!(wait_for_refresh(8453, &mut blocks));
        let mut other = std::pin::pin!(wait_for_refresh(1, &mut ethereum));
        let step = Duration::from_millis(200);
        assert!(tokio::time::timeout(step, &mut refresh).await.is_err());
        assert!(tokio::time::timeout(step, &mut other).await.is_err());
        for n in 1..=20 {
            sender.send(n).unwrap();
            assert!(tokio::time::timeout(step, &mut refresh).await.is_err());
        }
        assert!(!other.await);
        assert!(refresh.await);
    }

    /// The background refresh reads a new snapshot and makes every warm price again from it, so
    /// a request after it is priced at the new head and still reads nothing.
    #[tokio::test]
    async fn a_refresh_prices_warm_quotes_at_the_new_head() {
        let c = config();
        let (rpc, chain, _server) = support::mock_for(&c).await;
        chain.latency_ms.store(1, Ordering::SeqCst);
        let grid = FeeGrid::default();
        let direct = async || {
            grid.direct(
                &c,
                &rpc,
                &support::QUOTE_KEY,
                &support::fee_key(),
                "withdraw",
                support::position(),
                false,
                600,
            )
            .await
            .unwrap()
        };
        let first = direct().await;
        chain.block_number.store(150, Ordering::SeqCst);
        grid.refresh(&c, &rpc, true).await.unwrap();
        chain.measured_calls.store(0, Ordering::SeqCst);
        let after = direct().await;
        assert_eq!(chain.measured_calls.load(Ordering::SeqCst), 0);
        assert_ne!(first.network_cost.block_number, 150);
        assert_eq!(after.network_cost.block_number, 150);
        after.authenticate(&c, &support::QUOTE_KEY).unwrap();
        // Terms the relayer doesn't quote are refused, and nothing is kept for them.
        assert!(
            grid.direct(
                &c,
                &rpc,
                &support::QUOTE_KEY,
                &support::fee_key(),
                "swap",
                support::position(),
                false,
                600,
            )
            .await
            .is_err()
        );
        assert_eq!(grid.prices.lock().unwrap().len(), 1);
    }
}
