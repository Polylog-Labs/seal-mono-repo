//! The 30-day median base fee that `/relay/batch` reports beside the current price, so a wallet
//! can say when gas is high. It is the median of hourly medians: the base fee of every block is
//! grouped into buckets of `BUCKET_BLOCKS` (an hour of 12-second slots), each bucket keeps its
//! median, and the report takes the median of the last `WINDOW_BUCKETS`. The base fees are those
//! fees are quoted at: Ethereum mainnet's on a Sepolia test-subsidy relayer, the chain's own
//! elsewhere.
//!
//! The engine samples one base fee per block and fills the past from `eth_feeHistory`, one page
//! of `PAGE_BUCKETS` buckets a block, newest first, until 30 days are covered or the endpoint
//! stops serving history. Finished buckets are kept in PostgreSQL (`seal_batch.gas`), so a
//! restart neither loses nor fetches them again.

use alloy::primitives::U256;
use std::collections::BTreeMap;

/// Blocks in one bucket: an hour of Ethereum's 12-second slots.
pub const BUCKET_BLOCKS: u64 = 300;
/// Buckets the median spans: 30 days.
pub const WINDOW_BUCKETS: u64 = 720;
/// Buckets one `eth_feeHistory` page fills: 900 blocks, within the 1024 nodes serve at most.
pub const PAGE_BUCKETS: u64 = 3;
/// Failed history pages in a row after which the backfill stops: the endpoint keeps no history.
const MAX_PAGE_FAILURES: u32 = 5;

/// The median of `values`, the lower middle of an even count; none when empty.
pub fn median(values: &mut [U256]) -> Option<U256> {
    if values.is_empty() {
        return None;
    }
    values.sort_unstable();
    Some(values[(values.len() - 1) / 2])
}

/// What the report says of the median.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Median {
    pub wei: U256,
    /// Buckets behind it.
    pub hours: u64,
    /// The oldest of them, as a bucket number (`block / BUCKET_BLOCKS`).
    pub oldest: u64,
}

#[derive(Default)]
pub struct History {
    /// Finished buckets' medians.
    pub buckets: BTreeMap<u64, U256>,
    /// The bucket being sampled and its base fees so far.
    open: Option<(u64, Vec<U256>)>,
    /// The newest block the next history page ends at, once the first sample set it.
    next_page: Option<u64>,
    page_failures: u32,
    backfilled: bool,
}

impl History {
    pub fn from_saved(buckets: BTreeMap<u64, U256>) -> Self {
        Self {
            buckets,
            ..Self::default()
        }
    }

    /// Records the base fee of `block`. Returns the bucket it finished, if any, to be saved.
    pub fn sample(&mut self, block: u64, base_fee: U256) -> Option<(u64, U256)> {
        let bucket = block / BUCKET_BLOCKS;
        if self.next_page.is_none() && !self.backfilled {
            // History pages end where live sampling starts: the bucket before this one.
            self.next_page = Some((bucket * BUCKET_BLOCKS).saturating_sub(1));
        }
        let mut finished = None;
        match &mut self.open {
            Some((open, fees)) if *open == bucket => fees.push(base_fee),
            Some((open, fees)) if *open < bucket => {
                if let Some(value) = median(fees) {
                    self.buckets.insert(*open, value);
                    finished = Some((*open, value));
                }
                self.open = Some((bucket, vec![base_fee]));
            }
            // A sample older than the open bucket (an endpoint behind another) is dropped.
            Some(_) => {}
            None => self.open = Some((bucket, vec![base_fee])),
        }
        self.prune(bucket);
        finished
    }

    fn prune(&mut self, bucket: u64) {
        let oldest = bucket.saturating_sub(WINDOW_BUCKETS);
        self.buckets.retain(|&b, _| b >= oldest);
    }

    /// The next history page to fetch: `(newest block, block count)`, or none once 30 days are
    /// covered, the endpoint failed `MAX_PAGE_FAILURES` times in a row, or sampling has not begun.
    pub fn next_page(&mut self) -> Option<(u64, u64)> {
        if self.backfilled {
            return None;
        }
        let newest = self.next_page?;
        let current = self.open.as_ref().map(|(b, _)| *b)?;
        let oldest_wanted = current.saturating_sub(WINDOW_BUCKETS);
        let mut newest_bucket = newest / BUCKET_BLOCKS;
        // Skip the buckets already saved.
        while newest_bucket >= oldest_wanted && self.buckets.contains_key(&newest_bucket) {
            if newest_bucket == 0 {
                break;
            }
            newest_bucket -= 1;
        }
        if newest_bucket < oldest_wanted || newest_bucket == 0 {
            self.backfilled = true;
            return None;
        }
        let first_bucket = newest_bucket
            .saturating_sub(PAGE_BUCKETS - 1)
            .max(oldest_wanted);
        let count = (newest_bucket - first_bucket + 1) * BUCKET_BLOCKS;
        Some(((newest_bucket + 1) * BUCKET_BLOCKS - 1, count))
    }

    /// Takes a history page of base fees from `oldest_block` on. Returns the buckets it filled,
    /// to be saved. A bucket only part of the page covers is left for live sampling or the next
    /// page.
    pub fn absorb(&mut self, oldest_block: u64, fees: &[U256]) -> Vec<(u64, U256)> {
        self.page_failures = 0;
        let mut by_bucket: BTreeMap<u64, Vec<U256>> = BTreeMap::new();
        for (offset, fee) in fees.iter().enumerate() {
            by_bucket
                .entry((oldest_block + offset as u64) / BUCKET_BLOCKS)
                .or_default()
                .push(*fee);
        }
        let mut filled = Vec::new();
        for (bucket, mut values) in by_bucket {
            if values.len() as u64 != BUCKET_BLOCKS || self.buckets.contains_key(&bucket) {
                continue;
            }
            if let Some(value) = median(&mut values) {
                self.buckets.insert(bucket, value);
                filled.push((bucket, value));
            }
        }
        self.next_page = Some(oldest_block.saturating_sub(1));
        if let Some((current, _)) = &self.open {
            let current = *current;
            self.prune(current);
        }
        filled
    }

    /// A history page failed; after `MAX_PAGE_FAILURES` in a row the backfill stops.
    pub fn page_failed(&mut self) -> bool {
        self.page_failures += 1;
        if self.page_failures >= MAX_PAGE_FAILURES {
            self.backfilled = true;
        }
        self.backfilled
    }

    /// The median of the finished buckets of the last 30 days.
    pub fn median(&self) -> Option<Median> {
        let mut values: Vec<U256> = self.buckets.values().copied().collect();
        let oldest = *self.buckets.keys().next()?;
        Some(Median {
            hours: values.len() as u64,
            wei: median(&mut values)?,
            oldest,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wei(n: u64) -> U256 {
        U256::from(n)
    }

    #[test]
    fn the_median_is_of_hourly_medians_and_keeps_thirty_days() {
        let mut history = History::default();
        // Three buckets: medians 10, 20 and 30.
        for (bucket, fee) in [(1000u64, 10u64), (1001, 20), (1002, 30)] {
            for i in 0..BUCKET_BLOCKS {
                // A spike in each bucket does not move its median.
                let fee = if i == 7 { 1_000_000 } else { fee };
                history.sample(bucket * BUCKET_BLOCKS + i, wei(fee));
            }
        }
        // The third is still open.
        assert_eq!(history.buckets.len(), 2);
        history.sample(1003 * BUCKET_BLOCKS, wei(40));
        let median = history.median().unwrap();
        assert_eq!(
            (median.wei, median.hours, median.oldest),
            (wei(20), 3, 1000)
        );
        // Thirty days later the first buckets are gone.
        history.sample((1003 + WINDOW_BUCKETS + 2) * BUCKET_BLOCKS, wei(5));
        assert!(history.buckets.keys().all(|&b| b >= 1003 + 2));
    }

    #[test]
    fn the_backfill_pages_back_from_live_sampling_and_skips_saved_buckets() {
        let start = 10_000u64;
        let mut saved = BTreeMap::new();
        saved.insert(start - 2, wei(7));
        let mut history = History::from_saved(saved);
        assert_eq!(history.next_page(), None, "nothing before the first sample");
        history.sample(start * BUCKET_BLOCKS + 5, wei(1));
        // The newest unsaved bucket is start - 1; the page covers start-3 ..= start-1.
        let (newest, count) = history.next_page().unwrap();
        assert_eq!(newest, start * BUCKET_BLOCKS - 1);
        assert_eq!(count, PAGE_BUCKETS * BUCKET_BLOCKS);
        let oldest = newest + 1 - count;
        let fees: Vec<U256> = (0..count).map(|i| wei(100 + i / BUCKET_BLOCKS)).collect();
        let filled = history.absorb(oldest, &fees);
        // Bucket start - 2 was saved already and keeps its value.
        assert_eq!(filled.len(), 2);
        assert_eq!(history.buckets[&(start - 2)], wei(7));
        assert_eq!(history.buckets[&(start - 3)], wei(100));
        // The next page ends just before this one.
        let (next, _) = history.next_page().unwrap();
        assert_eq!(next, oldest - 1);
    }

    #[test]
    fn the_backfill_stops_when_the_endpoint_keeps_no_history() {
        let mut history = History::default();
        history.sample(5_000 * BUCKET_BLOCKS, wei(1));
        assert!(history.next_page().is_some());
        for _ in 0..MAX_PAGE_FAILURES - 1 {
            assert!(!history.page_failed());
        }
        assert!(history.page_failed());
        assert_eq!(history.next_page(), None);
    }
}
