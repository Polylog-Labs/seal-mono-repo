//! The pool's public event history (`GET /history/logs`), so an app on a new device need not read
//! it all from an RPC: `Deposit`, `Transact`, `Consolidate`, `RootCommitted`, the batch events and
//! the rest, raw. With the recovery words they rebuild an account (SPEC §4.14).
//!
//! Only finalized logs are kept, so nothing here is ever taken back. Every reader asks for the same
//! pages from the pool's first block on: a request says nothing about an account. Clients do not
//! trust this: they check it against the pool's own state and then against their RPC's logs.

use std::{
    collections::BTreeMap,
    sync::{Arc, RwLock},
};

use alloy::{
    primitives::{Address, B256, Bytes},
    sol_types::SolCall,
};
use anyhow::{Context, Result, ensure};
use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::domain::abi::SealPool;

use super::{
    api::{Api, fail},
    rpc::{self, Rpc},
};

/// Logs in one answer, before the last block's own are completed.
const MAX_PAGE: usize = 1_000;
/// Logs kept for the pages at most. Past it the pages stay complete up to where they stopped, and
/// the history reads on for the memo hashes alone, so memos are still backed.
const MAX_LOGS: usize = 250_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolLog {
    pub block: u64,
    pub block_hash: B256,
    pub time: u64,
    pub transaction_hash: B256,
    pub transaction_index: u64,
    pub index: u64,
    pub topics: Vec<B256>,
    pub data: Bytes,
}

#[derive(Default)]
struct Kept {
    delayed: bool,
    /// A refresh has read up to the finalized block.
    caught_up: bool,
    logs: Vec<PoolLog>,
    /// The last finalized block the logs reach, and its hash: where the pages end.
    served: Option<(u64, B256)>,
    /// The last finalized block read, and its hash. Past `served` once the logs are full.
    through: Option<(u64, B256)>,
    /// When the block `through` was produced. Block times only increase, so every block produced
    /// by then is read.
    through_time: Option<u64>,
    /// First finalized block binding each memo, including blocks beyond the page limit.
    memo_blocks: BTreeMap<B256, u64>,
}

/// The memo hash a `Transact` or `Consolidate` log binds (SPEC §4.13).
pub fn memo_hash(log: &PoolLog) -> Option<B256> {
    use alloy::sol_types::SolEvent;
    let word = match log.topics.first()? {
        topic if *topic == SealPool::Transact::SIGNATURE_HASH => 4,
        topic if *topic == SealPool::Consolidate::SIGNATURE_HASH => 10,
        _ => return None,
    };
    log.data
        .get(word * 32..word * 32 + 32)
        .map(B256::from_slice)
        .filter(|hash| !hash.is_zero())
}

/// Follows one pool from its deployment block.
pub struct History {
    pool: Address,
    from: Option<u64>,
    /// Logs kept for the pages at most.
    max_logs: usize,
    kept: RwLock<Kept>,
    tip: RwLock<Option<PoolTip>>,
    reading: tokio::sync::Mutex<()>,
}

/// An unfinalized hint for idle wallets. Never part of the finalized log pages.
#[derive(Clone, Copy, Serialize)]
pub struct PoolTip {
    block: u64,
    timestamp: u64,
    leaves: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    from_block: u64,
    /// Null until the pool's first block is finalized and read.
    through: Option<u64>,
    hash: Option<B256>,
    logs: Vec<PoolLog>,
    /// The block to ask after next, when more follows.
    next: Option<u64>,
}

async fn block(rpc: &Rpc, tag: Value) -> Result<(u64, B256, u64)> {
    let block = rpc
        .request("eth_getBlockByNumber", json!([tag, false]))
        .await?;
    Ok((
        rpc::number(&block["number"])?,
        serde_json::from_value(block["hash"].clone()).context("Invalid block hash")?,
        rpc::number(&block["timestamp"])?,
    ))
}

impl History {
    pub fn new(pool: Address, from: Option<u64>) -> Self {
        Self {
            pool,
            from,
            max_logs: MAX_LOGS,
            kept: RwLock::default(),
            tip: RwLock::default(),
            reading: tokio::sync::Mutex::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_max_logs(mut self, max_logs: usize) -> Self {
        self.max_logs = max_logs;
        self
    }

    /// Read once per observed block, independently of how many wallets ask for /relay/info.
    pub async fn refresh_tip(&self, rpc: &Rpc, height: u64) -> Result<()> {
        let (block, hash, timestamp) = block(rpc, json!(format!("{height:#x}"))).await?;
        ensure!(block == height, "Unexpected pool block");
        let data = Bytes::from(SealPool::nextIndexCall {}.abi_encode());
        let result = rpc
            .request(
                "eth_call",
                json!([{"to": self.pool, "data": data}, {"blockHash": hash}]),
            )
            .await?;
        let leaves = rpc::number(&result)?.try_into()?;
        *self.tip.write().expect("pool tip") = Some(PoolTip {
            block,
            timestamp,
            leaves,
        });
        Ok(())
    }

    pub fn tip(&self) -> Option<PoolTip> {
        *self.tip.read().expect("pool tip")
    }

    /// Reads on to the finalized block. Nothing is kept unless it is that block's chain.
    pub async fn refresh(&self, rpc: &Rpc) -> Result<()> {
        let Some(first) = self.from else {
            return Ok(());
        };
        let _reading = self.reading.lock().await;
        let result = self.read_finalized(rpc, first).await;
        let mut kept = self.kept.write().expect("pool history");
        kept.delayed = result.is_err();
        kept.caught_up |= result.is_ok();
        result
    }

    /// When the last finalized block read was produced, once a refresh has read up to the
    /// finalized block and the last one did not fail; `None` before, as after a restart. Every
    /// event of a block produced by then is read, so a memo still unbacked whose hour ended by then
    /// was not bound within its hour (`runtime::archive`).
    pub fn indexed_time(&self) -> Option<u64> {
        let kept = self.kept.read().expect("pool history");
        kept.through_time
            .filter(|_| kept.caught_up && !kept.delayed)
    }

    /// Only report the indexer's progress. RPC errors may contain private endpoint details.
    pub fn status(&self) -> Option<Value> {
        self.from?;
        let kept = self.kept.read().expect("pool history");
        Some(json!({
            "through": kept.served.map(|(height, _)| height),
            "delayed": kept.delayed || self.pages_full(&kept),
        }))
    }

    fn pages_full(&self, kept: &Kept) -> bool {
        kept.logs.len() >= self.max_logs || kept.served != kept.through
    }

    async fn read_finalized(&self, rpc: &Rpc, first: u64) -> Result<()> {
        let (finalized, finalized_hash, finalized_time) = block(rpc, json!("finalized")).await?;
        loop {
            let (next, full) = {
                let kept = self.kept.read().expect("pool history");
                (
                    kept.through.map_or(first, |(block, _)| block + 1),
                    self.pages_full(&kept),
                )
            };
            if next > finalized {
                return Ok(());
            }
            // Publish one full RPC range at a time. A later failure resumes at
            // the first missing block without discarding earlier finalized logs.
            // Once the pages are full, only the events that bind memos are read: the memo store
            // promotes from them, and must never stop where the pages do.
            let to = finalized.min(next.saturating_add(rpc::MAX_LOG_SPAN - 1));
            let logs = self.read(rpc, next, to, !full).await?;
            let (hash, time) = if to == finalized {
                (finalized_hash, finalized_time)
            } else {
                let (height, hash, time) = block(rpc, json!(format!("{to:#x}"))).await?;
                ensure!(height == to, "Unexpected history checkpoint");
                (hash, time)
            };
            let mut kept = self.kept.write().expect("pool history");
            for log in &logs {
                if let Some(memo) = memo_hash(log) {
                    kept.memo_blocks.entry(memo).or_insert(log.block);
                }
            }
            if !full {
                if let Some(overflow) = logs.get(self.max_logs - kept.logs.len()) {
                    // Stop before the first block that cannot fit. Later blocks still contribute
                    // their memo bindings, but a page must never imply that it covers a gap.
                    let count = logs.partition_point(|log| log.block < overflow.block);
                    if count > 0 {
                        let last = &logs[count - 1];
                        kept.served = Some((last.block, last.block_hash));
                        kept.logs.extend(logs.into_iter().take(count));
                    }
                } else {
                    kept.logs.extend(logs);
                    kept.served = Some((to, hash));
                }
            }
            kept.through = Some((to, hash));
            kept.through_time = Some(time);
        }
    }

    /// The pool's logs from `from` through `to`. Only the `Transact` and `Consolidate` logs when
    /// not `kept`, with no time: they are read for their memo hashes alone.
    async fn read(&self, rpc: &Rpc, from: u64, to: u64, kept: bool) -> Result<Vec<PoolLog>> {
        use alloy::sol_types::SolEvent;
        let mut logs = Vec::new();
        // Times a provider's logs leave out, read once per block.
        let mut times: BTreeMap<u64, u64> = BTreeMap::new();
        let filter = if kept {
            json!({"address": self.pool})
        } else {
            json!({"address": self.pool, "topics": [[
                SealPool::Transact::SIGNATURE_HASH,
                SealPool::Consolidate::SIGNATURE_HASH,
            ]]})
        };
        for log in rpc.logs(&filter, from, to).await?.iter() {
            ensure!(log["removed"] != true, "Pool log was removed");
            let address: Address = serde_json::from_value(log["address"].clone())?;
            let number = rpc::number(&log["blockNumber"])?;
            ensure!(
                address == self.pool && (from..=to).contains(&number),
                "Unexpected pool log"
            );
            let block_hash: B256 = serde_json::from_value(log["blockHash"].clone())?;
            let time = match (&log["blockTimestamp"], times.get(&number)) {
                _ if !kept => 0,
                (Value::Null, Some(time)) => *time,
                (Value::Null, None) => {
                    let (_, hash, time) = block(rpc, json!(format!("{number:#x}"))).await?;
                    ensure!(hash == block_hash, "Pool log is not on the chain");
                    times.insert(number, time);
                    time
                }
                (time, _) => rpc::number(time)?,
            };
            logs.push(PoolLog {
                block: number,
                block_hash,
                time,
                transaction_hash: serde_json::from_value(log["transactionHash"].clone())?,
                transaction_index: rpc::number(&log["transactionIndex"])?,
                index: rpc::number(&log["logIndex"])?,
                topics: serde_json::from_value(log["topics"].clone())?,
                data: serde_json::from_value(log["data"].clone())?,
            });
        }
        logs.sort_by_key(|log| (log.block, log.index));
        Ok(logs)
    }

    /// The wallet's link transfer is the first output of Transact. Index only
    /// finalized payments, and only on a relayer running the Sepolia dispenser.
    pub(crate) fn visit_transfers(
        &self,
        offset: usize,
        mut visit: impl FnMut(B256, u32, u64),
    ) -> usize {
        use alloy::sol_types::SolEvent;
        let kept = self.kept.read().expect("pool history");
        for log in kept.logs.iter().skip(offset) {
            if log.topics.first() == Some(&SealPool::Transact::SIGNATURE_HASH)
                && let Ok(tx) =
                    SealPool::Transact::decode_raw_log(log.topics.iter().copied(), &log.data)
                && let Ok(index) = u32::try_from(tx.firstIndex)
            {
                visit(tx.cm0, index, log.time);
            }
        }
        kept.logs.len()
    }

    /// The block of the finalized event that binds `memo`, if any.
    pub fn memo_block(&self, memo: &B256) -> Option<u64> {
        self.kept
            .read()
            .expect("pool history")
            .memo_blocks
            .get(memo)
            .copied()
    }
    /// The logs after block `after`: whole blocks, about `limit` of them. `None` when the pool's
    /// first block isn't known.
    pub fn page(&self, after: u64, limit: usize) -> Option<Page> {
        let kept = self.kept.read().expect("pool history");
        let (through, hash) = kept.served.unzip();
        let start = kept.logs.partition_point(|log| log.block <= after);
        let mut end = kept.logs.len().min(start + limit);
        if let Some(last) = end.checked_sub(1).filter(|last| *last >= start) {
            let block = kept.logs[last].block;
            end = kept.logs.partition_point(|log| log.block <= block);
        }
        let logs = kept.logs[start..end].to_vec();
        let next = (end < kept.logs.len())
            .then(|| logs.last().map(|log| log.block))
            .flatten();
        Some(Page {
            from_block: self.from?,
            through,
            hash,
            logs,
            next,
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Range {
    #[serde(default)]
    after: u64,
    #[serde(default = "default_limit")]
    limit: usize,
}
fn default_limit() -> usize {
    MAX_PAGE
}

/// `GET /history/logs?after=&limit=`: the pool's finalized logs after block `after`, in chain order,
/// with the block they reach (`through`, `hash`) and where the next page starts (`next`).
pub async fn logs(State(api): State<Arc<Api>>, Query(range): Query<Range>) -> Response {
    if !(1..=MAX_PAGE).contains(&range.limit) {
        return fail(StatusCode::BAD_REQUEST, "Invalid pagination");
    }
    let Some(page) = api.history.page(range.after, range.limit) else {
        return fail(StatusCode::SERVICE_UNAVAILABLE, "Pool history unavailable");
    };
    let mut answer = json!(page);
    answer["chainId"] = json!(api.config.chain_id.to_string());
    answer["pool"] = json!(api.config.pool);
    Json(answer).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::support;

    fn log(pool: Address, block: u64, index: u64, time: Option<u64>) -> Value {
        let mut log = json!({
            "address": pool, "blockNumber": format!("{block:#x}"),
            "blockHash": format!("0x{}", "aa".repeat(32)), "transactionHash": B256::with_last_byte(index as u8),
            "transactionIndex": "0x0", "logIndex": format!("{index:#x}"),
            "topics": [B256::with_last_byte(7)], "data": "0x1234", "removed": false,
        });
        if let Some(time) = time {
            log["blockTimestamp"] = json!(format!("{time:#x}"));
        }
        log
    }

    #[tokio::test]
    async fn finalized_logs_are_read_once_and_served_in_whole_blocks() {
        let config = support::config();
        let (rpc, chain, server) = support::mock().await;
        chain
            .block_number
            .store(50, std::sync::atomic::Ordering::SeqCst);
        chain.payment_logs.lock().unwrap().extend([
            log(config.pool, 12, 1, Some(900)),
            log(config.pool, 12, 2, Some(900)),
            log(config.pool, 12, 3, None),
            log(config.pool, 40, 0, Some(1000)),
            log(config.pool, 60, 0, Some(2000)),
            log(Address::with_last_byte(1), 12, 0, Some(900)),
        ]);
        let history = History::new(config.pool, Some(10));
        assert_eq!(history.page(0, 10).unwrap().through, None);
        history.refresh(&rpc).await.unwrap();

        // A page ends with its last block, however many logs that takes.
        let page = history.page(0, 1).unwrap();
        assert_eq!((page.from_block, page.through), (10, Some(50)));
        assert_eq!(
            page.logs.iter().map(|l| l.index).collect::<Vec<_>>(),
            [1, 2, 3]
        );
        assert_eq!(page.logs[2].time, chain.timestamp, "read from the header");
        assert_eq!(page.next, Some(12));
        let page = history.page(12, 10).unwrap();
        assert_eq!(page.logs.iter().map(|l| l.block).collect::<Vec<_>>(), [40]);
        assert_eq!(page.next, None);
        assert!(history.page(50, 10).unwrap().logs.is_empty());

        // Newer logs follow once finalized; older ones are never read again.
        chain
            .block_number
            .store(70, std::sync::atomic::Ordering::SeqCst);
        chain.payment_logs.lock().unwrap().remove(0);
        history.refresh(&rpc).await.unwrap();
        let page = history.page(0, 100).unwrap();
        assert_eq!(page.through, Some(70));
        assert_eq!(
            page.logs.iter().map(|l| l.block).collect::<Vec<_>>(),
            [12, 12, 12, 40, 60]
        );
        server.abort();
    }

    #[tokio::test]
    async fn a_full_history_never_splits_a_block_or_skips_it_to_keep_a_later_one() {
        use std::sync::atomic::Ordering;
        let pool = support::config().pool;
        let (rpc, chain, server) = support::mock().await;
        chain.block_number.store(10, Ordering::SeqCst);
        chain.payment_logs.lock().unwrap().extend([
            log(pool, 1, 0, Some(901)),
            log(pool, 2, 0, Some(902)),
            log(pool, 2, 1, Some(902)),
        ]);
        let history = History::new(pool, Some(1)).with_max_logs(2);
        history.refresh(&rpc).await.unwrap();
        chain.block_number.store(11, Ordering::SeqCst);
        chain
            .payment_logs
            .lock()
            .unwrap()
            .push(log(pool, 11, 0, Some(911)));
        history.refresh(&rpc).await.unwrap();
        let page = history.page(0, 10).unwrap();
        assert_eq!((page.through, page.logs.len()), (Some(1), 1));
        assert_eq!(page.hash, Some(page.logs[0].block_hash));
        assert_eq!(
            history.status(),
            Some(json!({"through": 1, "delayed":true}))
        );
        server.abort();
    }

    #[tokio::test]
    async fn memos_are_read_past_the_pages_cap() {
        use alloy::sol_types::SolEvent;
        use std::sync::atomic::Ordering;
        let pool = support::config().pool;
        let (rpc, chain, server) = support::mock().await;
        let span = rpc::MAX_LOG_SPAN;
        chain.block_number.store(3 * span, Ordering::SeqCst);
        let bind = |block: u64, index: u64, memo: u8, consolidate: bool| {
            let (topic, word) = if consolidate {
                (SealPool::Consolidate::SIGNATURE_HASH, 10)
            } else {
                (SealPool::Transact::SIGNATURE_HASH, 4)
            };
            let mut data = vec![0u8; 32 * (word + 1)];
            data[32 * word + 31] = memo;
            let mut log = log(pool, block, index, Some(900 + block));
            log["topics"] = json!([topic]);
            log["data"] = json!(Bytes::from(data));
            log
        };
        chain.payment_logs.lock().unwrap().extend([
            bind(5, 0, 1, false),
            log(pool, 6, 0, Some(906)),
            // Past the pages: only the events that bind memos are read, with no time.
            log(pool, span + 1, 0, None),
            bind(span + 1, 1, 2, false),
            bind(2 * span + 3, 0, 3, true),
        ]);
        let history = History::new(pool, Some(1)).with_max_logs(2);
        history.refresh(&rpc).await.unwrap();
        // The pages stay complete up to where they stopped.
        let page = history.page(0, 100).unwrap();
        assert_eq!(
            (page.through, page.logs.len(), page.next),
            (Some(span), 2, None)
        );
        assert_eq!(
            history.status(),
            Some(json!({"through": span, "delayed": true}))
        );
        // The memo hashes are read on (#372).
        let memo = B256::with_last_byte;
        assert_eq!(history.memo_block(&memo(2)), Some(span + 1));
        assert_eq!(history.memo_block(&memo(3)), Some(2 * span + 3));
        assert_eq!(history.memo_block(&memo(1)), Some(5));
        // Later refreshes keep reading from the last indexed range.
        chain.block_number.store(4 * span, Ordering::SeqCst);
        chain
            .payment_logs
            .lock()
            .unwrap()
            .push(bind(3 * span + 7, 0, 4, false));
        history.refresh(&rpc).await.unwrap();
        assert_eq!(history.memo_block(&memo(4)), Some(3 * span + 7));
        assert_eq!(history.memo_block(&memo(1)), Some(5));
        assert_eq!(history.page(0, 100).unwrap().through, Some(span));
        server.abort();
    }

    #[tokio::test]
    async fn a_failed_range_resumes_after_the_last_complete_checkpoint() {
        let pool = support::config().pool;
        let (rpc, chain, server) = support::mock().await;
        let end = rpc::MAX_LOG_SPAN;
        chain
            .block_number
            .store(end + 10, std::sync::atomic::Ordering::SeqCst);
        let mut invalid = log(pool, end + 1, 2, Some(901));
        invalid["removed"] = json!(true);
        chain.payment_logs.lock().unwrap().extend([
            log(pool, end, 1, Some(900)),
            invalid,
            log(pool, end + 2, 3, Some(902)),
        ]);
        let history = History::new(pool, Some(1));
        assert!(history.refresh(&rpc).await.is_err());
        assert_eq!(
            history.status(),
            Some(json!({"through":end, "delayed":true}))
        );
        assert_eq!(history.page(0, 10).unwrap().logs.len(), 1);

        // The first range is no longer available. The missing range is now valid.
        *chain.payment_logs.lock().unwrap() = vec![
            log(pool, end + 1, 2, Some(901)),
            log(pool, end + 2, 3, Some(902)),
        ];
        history.refresh(&rpc).await.unwrap();
        assert_eq!(
            history.status(),
            Some(json!({"through":end + 10, "delayed":false}))
        );
        let page = history.page(0, 10).unwrap();
        assert_eq!(
            page.logs.iter().map(|log| log.index).collect::<Vec<_>>(),
            [1, 2, 3]
        );
        server.abort();
    }

    #[tokio::test]
    async fn the_indexed_time_waits_for_a_complete_read_and_is_lost_while_one_fails() {
        use std::sync::atomic::Ordering;
        let pool = support::config().pool;
        let (rpc, chain, server) = support::mock().await;
        let span = rpc::MAX_LOG_SPAN;
        let removed = |block: u64| {
            let mut entry = log(pool, block, 0, Some(900));
            entry["removed"] = json!(true);
            entry
        };
        let history = History::new(pool, Some(1));
        // Nothing is read yet, as after a restart.
        assert_eq!(history.indexed_time(), None);
        // A first read that stops part way is not current, though it kept its first range.
        chain.block_number.store(2 * span, Ordering::SeqCst);
        chain.payment_logs.lock().unwrap().push(removed(span + 1));
        assert!(history.refresh(&rpc).await.is_err());
        assert_eq!(
            history.status(),
            Some(json!({"through":span, "delayed":true}))
        );
        assert_eq!(history.indexed_time(), None);
        // Once a read reaches the finalized block: when that block was produced.
        chain.payment_logs.lock().unwrap().clear();
        chain.head_at(3 * span, 5_000);
        history.refresh(&rpc).await.unwrap();
        assert_eq!(history.indexed_time(), Some(5_000));
        // A later read that fails leaves it unknown until one succeeds again.
        chain.head_at(4 * span, 6_000);
        chain
            .payment_logs
            .lock()
            .unwrap()
            .push(removed(3 * span + 1));
        assert!(history.refresh(&rpc).await.is_err());
        assert_eq!(history.indexed_time(), None);
        chain.payment_logs.lock().unwrap().clear();
        history.refresh(&rpc).await.unwrap();
        assert_eq!(history.indexed_time(), Some(6_000));
        // Without a first block nothing is ever read.
        let unknown = History::new(pool, None);
        unknown.refresh(&rpc).await.unwrap();
        assert_eq!(unknown.indexed_time(), None);
        server.abort();
    }

    #[tokio::test]
    async fn a_log_off_the_chain_is_not_kept_and_no_first_block_means_no_history() {
        let config = support::config();
        let (rpc, chain, server) = support::mock().await;
        chain
            .block_number
            .store(50, std::sync::atomic::Ordering::SeqCst);
        let mut other = log(config.pool, 12, 1, None);
        other["blockHash"] = json!(format!("0x{}", "cc".repeat(32)));
        chain.payment_logs.lock().unwrap().push(other);
        let history = History::new(config.pool, Some(10));
        assert!(history.refresh(&rpc).await.is_err());
        assert_eq!(history.page(0, 10).unwrap().through, None);
        assert_eq!(
            history.status(),
            Some(json!({"through":null,"delayed":true}))
        );
        chain.payment_logs.lock().unwrap().clear();
        history.refresh(&rpc).await.unwrap();
        assert_eq!(
            history.status(),
            Some(json!({"through":50,"delayed":false}))
        );
        let unknown = History::new(config.pool, None);
        assert!(unknown.status().is_none());
        unknown.refresh(&rpc).await.unwrap();
        assert!(unknown.page(0, 10).is_none());
        server.abort();
    }

    #[tokio::test]
    async fn the_endpoint_answers_pages_and_says_when_it_has_none() {
        use axum::{
            body::{self, Body},
            extract::ConnectInfo,
            http::Request,
        };
        use std::net::SocketAddr;
        use tower::ServiceExt;

        let (rpc, chain, server) = support::mock().await;
        chain
            .block_number
            .store(50, std::sync::atomic::Ordering::SeqCst);
        let mut config = support::config();
        config.deployment_block = Some(10);
        chain
            .payment_logs
            .lock()
            .unwrap()
            .push(log(config.pool, 12, 1, Some(900)));
        let pool =
            crate::storage::db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require")
                .unwrap();
        let api = Arc::new(Api::new(config, rpc.clone(), pool, [7; 32], [8; 32]));
        let app = super::super::api::router(api.clone());
        let get = async |path: &str| {
            let mut request = Request::builder()
                .uri(path)
                .header("origin", "https://any.example")
                .body(Body::empty())
                .unwrap();
            request
                .extensions_mut()
                .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 1))));
            let response = app.clone().oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
            (
                status,
                serde_json::from_slice::<Value>(&bytes).unwrap_or_default(),
            )
        };
        // Nothing is read yet, which is not a failure.
        let (status, page) = get("/history/logs").await;
        assert_eq!((status, &page["through"]), (StatusCode::OK, &Value::Null));
        assert_eq!(page["logs"], json!([]));
        assert_eq!(get("/relay/info").await.1["history"]["tip"], Value::Null);
        api.history.refresh_tip(&rpc, 50).await.unwrap();
        let tip = json!({"block":50, "timestamp":chain.timestamp, "leaves":8});
        assert_eq!(get("/relay/info").await.1["history"]["tip"], tip);
        assert_eq!(get("/history/logs").await.1["through"], Value::Null);
        // An unavailable next block cannot refresh the count's timestamp.
        chain.lagging.store(10, std::sync::atomic::Ordering::SeqCst);
        assert!(api.history.refresh_tip(&rpc, 51).await.is_err());
        chain.lagging.store(0, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(get("/relay/info").await.1["history"]["tip"], tip);
        api.history.refresh(&rpc).await.unwrap();
        let (status, page) = get("/history/logs?after=9&limit=1000").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(page["chainId"], "31337");
        assert_eq!(page["pool"], json!(api.config.pool));
        assert_eq!(
            (&page["fromBlock"], &page["through"]),
            (&json!(10), &json!(50))
        );
        assert_eq!(page["next"], Value::Null);
        assert_eq!(page["logs"][0]["block"], 12);
        assert_eq!(page["logs"][0]["time"], 900);
        assert_eq!(page["logs"][0]["data"], "0x1234");
        for bad in ["limit=0", "limit=1001", "after=-1", "account=1"] {
            let (status, _) = get(&format!("/history/logs?{bad}")).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
        }
        server.abort();
    }
}
