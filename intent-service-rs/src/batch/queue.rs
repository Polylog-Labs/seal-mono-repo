//! When the queue starts a batch, and what `GET /relay/batch` says of it.
//!
//! A batch can start once its slots' fees cover it with the margin (`pricing::choose`). It then
//! starts if it is full (sixteen slots), if one of its slots would otherwise miss its deadline
//! (then the thinner `batch.urgentMarginBps` is enough, so the relayer settles at a small profit
//! rather than release the slot), if no slot has joined for `QUIET_SECONDS` (one wallet's several
//! slots, sent together, land in one batch), or if its oldest slot has waited
//! `batch.targetWaitSeconds`. Slots are taken urgent first, by deadline, then by what their fees
//! are worth, then first admitted.
//!
//! The report (`Report::value`) gives the queue's size, how much of the batch its fees cover at
//! today's price, the gas price at which they would cover it, how many more slots of each tier
//! would, the batch in flight, the gas price against its 30-day median (`gas`), the recent
//! history, and for a new slot of each tier and window how likely it is to settle and when. The
//! forecast takes arrivals as a Poisson process at the last 24 hours' rate, each worth a slot of
//! the default tier at today's price.

use super::pricing;
use crate::{
    config::{BATCH_SLOTS, Config},
    domain::{
        quote::{marked_up, muldiv},
        relay::{BATCH_TIERS, DEFAULT_BATCH_TIER},
    },
};
use alloy::primitives::U256;
use serde_json::{Value, json};

/// How long the queue must be quiet before a covered batch starts: two blocks.
pub const QUIET_SECONDS: u64 = 2 * super::engine::BLOCK_SECONDS;
/// Blocks before the engine would release a slot for its deadline at which it becomes urgent.
pub const URGENT_BLOCKS: u64 = 2;

/// Why a covered batch starts now, or none while it should wait for more slots.
pub fn trigger(
    slots: usize,
    urgent: bool,
    newest_admitted: u64,
    oldest_admitted: u64,
    now: u64,
    target_wait: u64,
) -> Option<&'static str> {
    if slots >= BATCH_SLOTS as usize {
        Some("full")
    } else if urgent {
        Some("deadline")
    } else if now >= newest_admitted.saturating_add(QUIET_SECONDS) {
        Some("quiet")
    } else if now >= oldest_admitted.saturating_add(target_wait) {
        Some("waited")
    } else {
        None
    }
}

/// What a slot of `tier` pays at `price` with `margin_bps`, without its payout or fee-note
/// claim: its share of a batch of `tier`, marked up.
pub fn tier_value(config: &Config, tier: u8, price: U256, margin_bps: u64) -> U256 {
    let k = u64::from(tier).clamp(1, BATCH_SLOTS);
    let gas = pricing::route_gas(config, k, 1, 0).div_ceil(k);
    marked_up(
        U256::from(gas).saturating_mul(price),
        margin_bps,
        U256::ZERO,
    )
    .map(|(_, value)| value)
    .unwrap_or(U256::MAX)
}

/// The queued slots as the report sees them.
#[derive(Clone, Copy, Debug, Default)]
pub struct Queued {
    pub count: u64,
    /// What their fees are worth now.
    pub value: U256,
    pub payout_gas: u64,
    /// One of them needs the root committed.
    pub commit: bool,
}

/// Gas of a batch of the queued slots and `more` slots without payouts.
fn gas_with(config: &Config, queued: &Queued, more: u64) -> u64 {
    pricing::route_gas(
        config,
        queued.count + more,
        u64::from(queued.commit),
        queued.payout_gas,
    )
}

/// Whether the queued slots and `more` slots worth `each` cover their batch at `price`.
fn covered(
    config: &Config,
    queued: &Queued,
    more: u64,
    each: U256,
    price: U256,
    margin_bps: u64,
) -> bool {
    let value = queued
        .value
        .saturating_add(each.saturating_mul(U256::from(more)));
    let cost = U256::from(gas_with(config, queued, more)).saturating_mul(price);
    pricing::covers(value, cost, margin_bps)
}

/// How many more slots worth `each` the queued ones need to cover a batch at `price`, or none
/// when no batch of sixteen would be covered.
pub fn to_fill(
    config: &Config,
    queued: &Queued,
    each: U256,
    price: U256,
    margin_bps: u64,
) -> Option<u64> {
    (0..=BATCH_SLOTS.saturating_sub(queued.count))
        .find(|&more| covered(config, queued, more, each, price, margin_bps))
}

/// The share of their batch the queued slots' fees cover at `price`, in basis points.
pub fn coverage_bps(config: &Config, queued: &Queued, price: U256, margin_bps: u64) -> u64 {
    if queued.count == 0 {
        return 0;
    }
    let cost = U256::from(gas_with(config, queued, 0)).saturating_mul(price);
    let needed = muldiv(
        cost,
        U256::from(10_000 + margin_bps),
        U256::from(10_000),
        true,
    )
    .unwrap_or(U256::MAX);
    if needed.is_zero() {
        return 10_000;
    }
    muldiv(queued.value, U256::from(10_000), needed, false)
        .ok()
        .and_then(|bps| u64::try_from(bps).ok())
        .unwrap_or(u64::MAX)
        .min(1_000_000)
}

/// The start price at or below which the queued slots' fees cover their batch.
pub fn trigger_price(config: &Config, queued: &Queued, margin_bps: u64) -> Option<U256> {
    if queued.count == 0 {
        return None;
    }
    let gas = gas_with(config, queued, 0);
    let budget = queued.value.saturating_mul(U256::from(10_000)) / U256::from(10_000 + margin_bps);
    Some(budget / U256::from(gas.max(1)))
}

/// `P[N ≥ d]` for `N` Poisson with mean `mu`.
pub fn poisson_at_least(mu: f64, d: u64) -> f64 {
    if d == 0 {
        return 1.0;
    }
    if mu <= 0.0 {
        return 0.0;
    }
    let mut term = (-mu).exp();
    let mut below = term;
    for i in 1..d {
        term *= mu / i as f64;
        below += term;
    }
    (1.0 - below).clamp(0.0, 1.0)
}

/// A new slot's outlook: when it should settle and how likely it is to before its window ends.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Outlook {
    pub eta_seconds: Option<u64>,
    pub probability: f64,
}

/// The outlook of a new slot of `tier` waiting `window` seconds, given the queue, arrivals at
/// `rate` slots a second worth a default-tier slot each, and `settle_seconds` from a batch's
/// start to its settlement.
#[allow(clippy::too_many_arguments)]
pub fn outlook(
    config: &Config,
    queued: &Queued,
    tier: u8,
    window: u64,
    rate: f64,
    settle_seconds: u64,
    price: U256,
    margin_bps: u64,
) -> Outlook {
    let own = tier_value(config, tier, price, margin_bps);
    let with_own = Queued {
        count: queued.count + 1,
        value: queued.value.saturating_add(own),
        ..*queued
    };
    let each = tier_value(config, DEFAULT_BATCH_TIER, price, margin_bps);
    let Some(needed) = to_fill(config, &with_own, each, price, margin_bps) else {
        return Outlook {
            eta_seconds: None,
            probability: 0.0,
        };
    };
    let usable = window.saturating_sub(settle_seconds) as f64;
    if needed == 0 {
        return Outlook {
            eta_seconds: Some(QUIET_SECONDS + settle_seconds),
            probability: 1.0,
        };
    }
    if rate <= 0.0 {
        return Outlook {
            eta_seconds: None,
            probability: 0.0,
        };
    }
    Outlook {
        eta_seconds: Some((needed as f64 / rate) as u64 + QUIET_SECONDS + settle_seconds),
        probability: poisson_at_least(rate * usable, needed),
    }
}

/// The batch in flight, as the report gives it.
#[derive(Clone, Debug)]
pub struct InFlight {
    pub stage: &'static str,
    pub slots: usize,
    pub started_at: u64,
    pub eta_seconds: u64,
}

/// Everything the report is built from.
pub struct Report {
    pub block: u64,
    pub now: u64,
    pub queued: Queued,
    pub oldest_admitted: Option<u64>,
    pub next_deadline: Option<u64>,
    pub in_flight: Option<InFlight>,
    pub start_price: U256,
    pub base_fee: U256,
    pub median: Option<super::gas::Median>,
    pub gas_source: &'static str,
    pub admitted_24h: u64,
    pub settled_24h: u64,
    pub batches_24h: u64,
    pub median_wait: Option<u64>,
    pub last_settled_at: Option<u64>,
    pub aggregation_seconds: Option<u64>,
    /// From a batch's start to its settlement: aggregation and four blocks.
    pub settle_seconds: u64,
}

impl Report {
    pub fn value(&self, config: &Config) -> Value {
        let margin = config.batch.margin_bps;
        let price = self.start_price;
        let to_fill: serde_json::Map<String, Value> = BATCH_TIERS
            .iter()
            .map(|&tier| {
                (
                    tier.to_string(),
                    json!(to_fill(
                        config,
                        &self.queued,
                        tier_value(config, tier, price, margin),
                        price,
                        margin
                    )),
                )
            })
            .collect();
        let rate = self.admitted_24h as f64 / 86_400.0;
        let windows = super::windows(config);
        let forecast: Vec<Value> = BATCH_TIERS
            .iter()
            .flat_map(|&tier| windows.iter().map(move |&window| (tier, window)))
            .map(|(tier, window)| {
                let outlook = outlook(
                    config,
                    &self.queued,
                    tier,
                    window,
                    rate,
                    self.settle_seconds,
                    price,
                    margin,
                );
                json!({"tier":tier,"window":window,"etaSeconds":outlook.eta_seconds,
                    "probability":(outlook.probability * 1000.0).round() / 1000.0})
            })
            .collect();
        let bucket_seconds = super::gas::BUCKET_BLOCKS * super::engine::BLOCK_SECONDS;
        let current_bucket = self.block / super::gas::BUCKET_BLOCKS;
        json!({
            "enabled": true,
            "operations": crate::domain::relay::BATCH_OPERATIONS,
            "slots": BATCH_SLOTS,
            "tiers": BATCH_TIERS,
            "defaultTier": DEFAULT_BATCH_TIER,
            "windows": windows,
            "marginBps": margin,
            "block": self.block,
            "updatedAt": self.now,
            "queue": {
                "queued": self.queued.count,
                "oldestWaitSeconds": self.oldest_admitted.map(|at| self.now.saturating_sub(at)),
                "coverageBps": coverage_bps(config, &self.queued, price, margin),
                "triggerGasPriceWei": trigger_price(config, &self.queued, margin).map(|p| p.to_string()),
                "toFill": to_fill,
                "nextDeadline": self.next_deadline,
            },
            "inFlight": self.in_flight.as_ref().map(|f| json!({
                "stage": f.stage, "slots": f.slots, "startedAt": f.started_at,
                "etaSeconds": f.eta_seconds,
            })),
            "gas": {
                "priceWei": price.to_string(),
                "baseFeeWei": self.base_fee.to_string(),
                "median30dWei": self.median.map(|m| m.wei.to_string()),
                "hours": self.median.map_or(0, |m| m.hours),
                "since": self.median.map(|m| self.now.saturating_sub(
                    current_bucket.saturating_sub(m.oldest) * bucket_seconds)),
                "source": self.gas_source,
            },
            "forecast": forecast,
            "history": {
                "admitted24h": self.admitted_24h,
                "settled24h": self.settled_24h,
                "batches24h": self.batches_24h,
                "medianWaitSeconds": self.median_wait,
                "lastSettledAt": self.last_settled_at,
                "aggregationSeconds": self.aggregation_seconds,
            },
        })
    }
}

/// What `/relay/batch` answers while the route is off.
pub fn off(reason: &str) -> Value {
    json!({"enabled": false, "reason": reason})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Config {
        crate::tests::support::config()
    }
    const GWEI: u64 = 1_000_000_000;

    #[test]
    fn a_covered_batch_starts_when_full_urgent_quiet_or_waited_long_enough() {
        let now = 10_000;
        assert_eq!(trigger(16, false, now, now, now, 1200), Some("full"));
        assert_eq!(trigger(3, true, now, now, now, 1200), Some("deadline"));
        // A slot joined this block: wait for the rest of its wallet's.
        assert_eq!(trigger(3, false, now, now - 100, now, 1200), None);
        assert_eq!(
            trigger(3, false, now - QUIET_SECONDS, now - 100, now, 1200),
            Some("quiet")
        );
        // Slots keep arriving, but the oldest has waited long enough.
        assert_eq!(
            trigger(3, false, now, now - 1200, now, 1200),
            Some("waited")
        );
    }

    #[test]
    fn tier_sixteen_is_the_cheapest_and_k_slots_of_tier_k_cover_their_batch() {
        let c = config();
        let price = U256::from(GWEI);
        let margin = c.batch.margin_bps;
        let values: Vec<U256> = BATCH_TIERS
            .iter()
            .map(|&t| tier_value(&c, t, price, margin))
            .collect();
        assert!(values[0] > values[1] && values[1] > values[2]);
        for &tier in &BATCH_TIERS {
            let each = tier_value(&c, tier, price, margin);
            let empty = Queued::default();
            // A commit allowance is priced in each tier's share, so no commit is needed here.
            assert_eq!(
                to_fill(&c, &empty, each, price, margin),
                Some(u64::from(tier)),
                "tier {tier}"
            );
        }
    }

    #[test]
    fn coverage_and_trigger_price_describe_the_same_threshold() {
        let c = config();
        let price = U256::from(GWEI);
        let margin = c.batch.margin_bps;
        let each = tier_value(&c, 8, price, margin);
        let queued = Queued {
            count: 4,
            value: each * U256::from(4),
            ..Queued::default()
        };
        let bps = coverage_bps(&c, &queued, price, margin);
        assert!((5_000..6_000).contains(&bps), "{bps}");
        let trigger = trigger_price(&c, &queued, margin).unwrap();
        // At the trigger price the queued fees just cover the batch.
        assert!(coverage_bps(&c, &queued, trigger, margin) >= 9_999);
        assert!(trigger < price);
    }

    #[test]
    fn the_outlook_follows_the_queue_and_the_arrival_rate() {
        let c = config();
        let price = U256::from(GWEI);
        let margin = c.batch.margin_bps;
        let settle = 300;
        // Nobody waiting and nobody arriving: a tier-8 slot will not settle.
        let none = outlook(
            &c,
            &Queued::default(),
            8,
            43_200,
            0.0,
            settle,
            price,
            margin,
        );
        assert_eq!(none.probability, 0.0);
        assert_eq!(none.eta_seconds, None);
        // Seven tier-8 slots waiting: the eighth starts the batch.
        let each = tier_value(&c, 8, price, margin);
        let seven = Queued {
            count: 7,
            value: each * U256::from(7),
            ..Queued::default()
        };
        let full = outlook(&c, &seven, 8, 3_600, 0.0, settle, price, margin);
        assert_eq!(full.probability, 1.0);
        assert_eq!(full.eta_seconds, Some(QUIET_SECONDS + settle));
        // Four waiting, four an hour arriving: likely within 12 hours, less so within one.
        let four = Queued {
            count: 4,
            value: each * U256::from(4),
            ..Queued::default()
        };
        let rate = 4.0 / 3600.0;
        let long = outlook(&c, &four, 8, 43_200, rate, settle, price, margin);
        let short = outlook(&c, &four, 8, 3_600, rate, settle, price, margin);
        assert!(long.probability > 0.99, "{long:?}");
        assert!(short.probability < long.probability);
        assert!(long.eta_seconds.unwrap() < 3_600 + settle + QUIET_SECONDS);
    }

    #[test]
    fn poisson_tail() {
        assert_eq!(poisson_at_least(0.0, 1), 0.0);
        assert_eq!(poisson_at_least(3.0, 0), 1.0);
        assert!((poisson_at_least(1.0, 1) - (1.0 - (-1.0f64).exp())).abs() < 1e-12);
    }
}
