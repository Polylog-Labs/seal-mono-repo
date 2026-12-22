//! `GET /relay/metrics`: the relayer's own health in the Prometheus text format, for alerts. RPC
//! requests, errors and latency by method, admission outcomes by stage, deferrals by reason, the
//! executor's nonce lag and balance runway, the age of the chain head, and the service's capacity:
//! request slots, rate-limit and capacity refusals, the database pool and the engine's queue. Nothing here is about a
//! user, and serving it makes no RPC call.

use std::{
    collections::BTreeMap,
    fmt::Write,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use alloy::primitives::U256;
use axum::{
    extract::State,
    http::header,
    response::{IntoResponse, Response},
};

use super::{api::Api, rpc::now};
use crate::runtime::{diagnostics, direct::View};

/// The process's counters. Gauges are read from their owners when the metrics are served.
pub static METRICS: LazyLock<Metrics> = LazyLock::new(Metrics::default);

/// Upper bounds, in seconds, of the RPC latency histogram's buckets.
const BUCKETS: [f64; 9] = [0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 4.0, 8.0, 16.0];

#[derive(Default)]
pub struct Metrics {
    rpc: Mutex<BTreeMap<&'static str, Method>>,
    admission: Mutex<BTreeMap<&'static str, u64>>,
    deferrals: Mutex<BTreeMap<&'static str, u64>>,
    /// The learned `eth_getLogs` span and the smallest span refused, once a log query ran.
    log_span: Mutex<Option<(u64, Option<u64>)>>,
    /// Batched transactions by kind: how many were sent, the actions in them and their gas.
    batches: Mutex<BTreeMap<&'static str, (u64, u64, u64)>>,
    /// Requests refused 503 for want of a slot, by slot class.
    capacity_refusals: Mutex<BTreeMap<&'static str, u64>>,
    /// Requests refused 429 by a per-client or shared budget, by budget.
    rate_limited: Mutex<BTreeMap<&'static str, u64>>,
}

#[derive(Default)]
struct Method {
    requests: u64,
    retries: u64,
    errors: BTreeMap<&'static str, u64>,
    /// Requests that took at most each bucket's bound; the last counts every request.
    buckets: [u64; BUCKETS.len()],
    seconds: f64,
}

/// What the served metrics read from the rest of the service.
#[derive(Default)]
pub struct Gauges {
    pub now: u64,
    /// The newest head read: its block number and timestamp.
    pub head: Option<(u64, u64)>,
    /// The executor, when this process signs for it.
    pub executor: Option<View>,
    /// Request slots by class: in use, and how many there are.
    pub slots: Vec<(&'static str, usize, usize)>,
    /// The main database pool.
    pub db: Option<deadpool_postgres::Status>,
    /// Submissions waiting for the engine, and how many its queue holds, in `run`.
    pub engine_queue: Option<(usize, usize)>,
}

/// A label must come from a fixed vocabulary, even when a provider supplies an error.
fn rpc_method(value: &str) -> &'static str {
    const METHODS: &[&str] = &[
        "eth_blockNumber",
        "eth_call",
        "eth_chainId",
        "eth_createAccessList",
        "eth_estimateGas",
        "eth_feeHistory",
        "eth_getBalance",
        "eth_getBlockByNumber",
        "eth_getCode",
        "eth_getLogs",
        "eth_getTransactionByHash",
        "eth_getTransactionCount",
        "eth_getTransactionReceipt",
        "eth_maxPriorityFeePerGas",
        "eth_sendBundle",
        "eth_sendRawTransaction",
        "web3_clientVersion",
    ];
    METHODS
        .iter()
        .copied()
        .find(|&method| method == value)
        .unwrap_or("other")
}

fn wei(value: U256) -> f64 {
    value.to_string().parse().unwrap_or(f64::INFINITY)
}

impl Metrics {
    /// One request as its caller saw it, retries included: how long it took and, when it failed,
    /// the `RpcError` kind or `revert`.
    pub fn rpc(&self, method: &str, took: Duration, error: Option<&'static str>) {
        let mut methods = self.rpc.lock().expect("metrics");
        let entry = methods.entry(rpc_method(method)).or_default();
        entry.requests += 1;
        let seconds = took.as_secs_f64();
        entry.seconds += seconds;
        for (bound, count) in BUCKETS.iter().zip(entry.buckets.iter_mut()) {
            if seconds <= *bound {
                *count += 1;
            }
        }
        if let Some(kind) = error {
            *entry.errors.entry(kind).or_default() += 1;
        }
    }
    pub fn rpc_retry(&self, method: &str) {
        self.rpc
            .lock()
            .expect("metrics")
            .entry(rpc_method(method))
            .or_default()
            .retries += 1;
    }
    /// A submission reached `stage`: `submitted`, `work_required`, `accepted`, or the code of the
    /// admission error it was refused with.
    pub fn admission(&self, stage: &'static str) {
        *self
            .admission
            .lock()
            .expect("metrics")
            .entry(stage)
            .or_default() += 1;
    }
    /// A batched transaction of `kind` was sent with `actions` actions and `gas` gas.
    pub fn batch(&self, kind: &'static str, actions: usize, gas: u64) {
        let mut batches = self.batches.lock().expect("metrics");
        let entry = batches.entry(kind).or_default();
        entry.0 += 1;
        entry.1 += actions as u64;
        entry.2 += gas;
    }
    /// The `eth_getLogs` span the RPC client uses now, and the smallest span it saw refused.
    pub fn log_span(&self, span: u64, refused: Option<u64>) {
        *self.log_span.lock().expect("metrics") = Some((span, refused));
    }
    /// A request found no free `class` slot in time and was refused 503.
    pub fn capacity_refused(&self, class: &'static str) {
        *self
            .capacity_refusals
            .lock()
            .expect("metrics")
            .entry(class)
            .or_default() += 1;
    }
    /// A request was refused 429 by `budget`: `client`, `status`, `book`, `onion` or `writes`.
    pub fn rate_limited(&self, budget: &'static str) {
        *self
            .rate_limited
            .lock()
            .expect("metrics")
            .entry(budget)
            .or_default() += 1;
    }
    /// An intent was deferred for `reason`, or its deferral changed to it.
    pub fn deferral(&self, reason: &str) {
        *self
            .deferrals
            .lock()
            .expect("metrics")
            .entry(diagnostics::reason(reason))
            .or_default() += 1;
    }

    pub fn render(&self, gauges: &Gauges) -> String {
        let mut out = String::new();
        let family = |out: &mut String, name: &str, kind: &str, help: &str| {
            let _ = writeln!(out, "# HELP {name} {help}\n# TYPE {name} {kind}");
        };
        {
            let methods = self.rpc.lock().expect("metrics");
            family(
                &mut out,
                "seal_rpc_requests_total",
                "counter",
                "RPC requests by method, each counted once however often it was retried.",
            );
            for (method, m) in methods.iter() {
                let _ = writeln!(
                    out,
                    "seal_rpc_requests_total{{method=\"{method}\"}} {}",
                    m.requests
                );
            }
            family(
                &mut out,
                "seal_rpc_retries_total",
                "counter",
                "RPC attempts repeated after a rate limit, server error, dropped connection or lagging backend.",
            );
            for (method, m) in methods.iter() {
                let _ = writeln!(
                    out,
                    "seal_rpc_retries_total{{method=\"{method}\"}} {}",
                    m.retries
                );
            }
            family(
                &mut out,
                "seal_rpc_errors_total",
                "counter",
                "RPC requests that failed after their retries, by method and kind.",
            );
            for (method, m) in methods.iter() {
                for (kind, count) in &m.errors {
                    let _ = writeln!(
                        out,
                        "seal_rpc_errors_total{{method=\"{method}\",kind=\"{kind}\"}} {count}"
                    );
                }
            }
            family(
                &mut out,
                "seal_rpc_request_duration_seconds",
                "histogram",
                "RPC request latency by method, retries included.",
            );
            for (method, m) in methods.iter() {
                for (bound, count) in BUCKETS.iter().zip(m.buckets) {
                    let _ = writeln!(
                        out,
                        "seal_rpc_request_duration_seconds_bucket{{method=\"{method}\",le=\"{bound}\"}} {count}"
                    );
                }
                let _ = writeln!(
                    out,
                    "seal_rpc_request_duration_seconds_bucket{{method=\"{method}\",le=\"+Inf\"}} {}\nseal_rpc_request_duration_seconds_sum{{method=\"{method}\"}} {}\nseal_rpc_request_duration_seconds_count{{method=\"{method}\"}} {}",
                    m.requests, m.seconds, m.requests
                );
            }
        }
        family(
            &mut out,
            "seal_admission_total",
            "counter",
            "Submissions by the stage they reached: submitted, work_required, accepted, or the error they were refused with.",
        );
        for (stage, count) in self.admission.lock().expect("metrics").iter() {
            let _ = writeln!(out, "seal_admission_total{{stage=\"{stage}\"}} {count}");
        }
        family(
            &mut out,
            "seal_deferrals_total",
            "counter",
            "Intents deferred, by reason; a deferral that changes reason counts again.",
        );
        for (reason, count) in self.deferrals.lock().expect("metrics").iter() {
            let _ = writeln!(out, "seal_deferrals_total{{reason=\"{reason}\"}} {count}");
        }
        {
            let batches = self.batches.lock().expect("metrics");
            for (name, help, value) in [
                (
                    "seal_batch_transactions_total",
                    "Batched transactions sent, by kind.",
                    0,
                ),
                (
                    "seal_batch_actions_total",
                    "Actions in batched transactions, by kind; divided by transactions, actions per transaction.",
                    1,
                ),
                (
                    "seal_batch_gas_total",
                    "Gas limit of batched transactions, by kind; divided by transactions, gas per batch.",
                    2,
                ),
            ] {
                if batches.is_empty() {
                    break;
                }
                family(&mut out, name, "counter", help);
                for (kind, counts) in batches.iter() {
                    let count = [counts.0, counts.1, counts.2][value];
                    let _ = writeln!(out, "{name}{{kind=\"{kind}\"}} {count}");
                }
            }
        }
        if let Some((span, refused)) = *self.log_span.lock().expect("metrics") {
            family(
                &mut out,
                "seal_rpc_log_span_blocks",
                "gauge",
                "Blocks one eth_getLogs asks for, learned from the provider's range refusals.",
            );
            let _ = writeln!(out, "seal_rpc_log_span_blocks {span}");
            if let Some(refused) = refused {
                family(
                    &mut out,
                    "seal_rpc_log_span_refused_blocks",
                    "gauge",
                    "The smallest eth_getLogs span the provider refused; queries stay below it.",
                );
                let _ = writeln!(out, "seal_rpc_log_span_refused_blocks {refused}");
            }
        }
        if !gauges.slots.is_empty() {
            family(
                &mut out,
                "seal_request_slots_in_use",
                "gauge",
                "Request slots held now, by class.",
            );
            for (class, used, _) in &gauges.slots {
                let _ = writeln!(out, "seal_request_slots_in_use{{class=\"{class}\"}} {used}");
            }
            family(
                &mut out,
                "seal_request_slots",
                "gauge",
                "Request slots there are, by class.",
            );
            for (class, _, total) in &gauges.slots {
                let _ = writeln!(out, "seal_request_slots{{class=\"{class}\"}} {total}");
            }
        }
        family(
            &mut out,
            "seal_capacity_refusals_total",
            "counter",
            "Requests refused 503 because no slot of their class came free in time.",
        );
        for (class, count) in self.capacity_refusals.lock().expect("metrics").iter() {
            let _ = writeln!(
                out,
                "seal_capacity_refusals_total{{class=\"{class}\"}} {count}"
            );
        }
        family(
            &mut out,
            "seal_rate_limited_total",
            "counter",
            "Requests refused 429, by the budget they were over.",
        );
        for (budget, count) in self.rate_limited.lock().expect("metrics").iter() {
            let _ = writeln!(
                out,
                "seal_rate_limited_total{{budget=\"{budget}\"}} {count}"
            );
        }
        if let Some(db) = gauges.db {
            family(
                &mut out,
                "seal_db_pool_connections",
                "gauge",
                "Main database pool connections: in use, idle, and the most it opens.",
            );
            let idle = db.available;
            let _ = writeln!(
                out,
                "seal_db_pool_connections{{state=\"in_use\"}} {}\nseal_db_pool_connections{{state=\"idle\"}} {idle}\nseal_db_pool_connections{{state=\"max\"}} {}",
                db.size.saturating_sub(idle),
                db.max_size
            );
            family(
                &mut out,
                "seal_db_pool_waiting",
                "gauge",
                "Requests waiting now for a main database connection.",
            );
            let _ = writeln!(out, "seal_db_pool_waiting {}", db.waiting);
        }
        if let Some((depth, capacity)) = gauges.engine_queue {
            family(
                &mut out,
                "seal_engine_queue_depth",
                "gauge",
                "Submissions waiting for the signing engine.",
            );
            let _ = writeln!(out, "seal_engine_queue_depth {depth}");
            family(
                &mut out,
                "seal_engine_queue_capacity",
                "gauge",
                "Submissions the engine's queue holds.",
            );
            let _ = writeln!(out, "seal_engine_queue_capacity {capacity}");
        }
        if let Some((number, timestamp)) = gauges.head {
            family(
                &mut out,
                "seal_chain_head_number",
                "gauge",
                "The newest block a head read returned.",
            );
            let _ = writeln!(out, "seal_chain_head_number {number}");
            family(
                &mut out,
                "seal_chain_head_age_seconds",
                "gauge",
                "Seconds since the newest head read's block was produced.",
            );
            let _ = writeln!(
                out,
                "seal_chain_head_age_seconds {}",
                gauges.now.saturating_sub(timestamp)
            );
        }
        if let Some(executor) = &gauges.executor {
            family(
                &mut out,
                "seal_deferred_records",
                "gauge",
                "Intents the executor holds deferred now, by reason.",
            );
            for (reason, count) in &executor.deferred {
                let _ = writeln!(
                    out,
                    "seal_deferred_records{{reason=\"{}\"}} {count}",
                    diagnostics::reason(reason)
                );
            }
            family(
                &mut out,
                "seal_executor_next_nonce",
                "gauge",
                "The nonce the executor signs next.",
            );
            let _ = writeln!(out, "seal_executor_next_nonce {}", executor.next_nonce);
            if let Some(latest) = executor.latest_nonce {
                family(
                    &mut out,
                    "seal_executor_latest_nonce",
                    "gauge",
                    "The executor's transaction count at the latest block, as last read.",
                );
                let _ = writeln!(out, "seal_executor_latest_nonce {latest}");
                family(
                    &mut out,
                    "seal_executor_nonce_lag",
                    "gauge",
                    "next_nonce - latest: signed transactions not yet mined.",
                );
                let _ = writeln!(
                    out,
                    "seal_executor_nonce_lag {}",
                    i128::from(executor.next_nonce) - i128::from(latest)
                );
                family(
                    &mut out,
                    "seal_executor_nonce_lag_blocks",
                    "gauge",
                    "Blocks since the latest nonce fell behind next_nonce; 0 when caught up.",
                );
                let _ = writeln!(
                    out,
                    "seal_executor_nonce_lag_blocks {}",
                    executor.lag_blocks()
                );
            }
            if let Some(balance) = executor.balance_wei {
                family(
                    &mut out,
                    "seal_executor_balance_wei",
                    "gauge",
                    "The executor's balance, as last read.",
                );
                let _ = writeln!(out, "seal_executor_balance_wei {}", wei(balance));
                family(
                    &mut out,
                    "seal_executor_runway_days",
                    "gauge",
                    "Days the balance lasts: at the full daily budget, and at the last week's average spend.",
                );
                if !executor.daily_budget_wei.is_zero() {
                    let _ = writeln!(
                        out,
                        "seal_executor_runway_days{{basis=\"budget\"}} {}",
                        wei(balance) / wei(executor.daily_budget_wei)
                    );
                }
                let spend = executor.average_daily_spend_wei();
                if spend > 0.0 {
                    let _ = writeln!(
                        out,
                        "seal_executor_runway_days{{basis=\"spend\"}} {}",
                        wei(balance) / spend
                    );
                }
            }
        }
        out
    }
}

pub async fn metrics(State(api): State<Arc<Api>>) -> Response {
    let gauges = Gauges {
        now: now(),
        head: api.rpc.last_head(),
        executor: api.direct.as_ref().map(|direct| direct.view()),
        slots: api
            .slots_in_use()
            .iter()
            .map(|(class, used, total)| (class.label(), *used, *total))
            .collect(),
        db: Some(api.db.status()),
        engine_queue: api.direct.as_ref().map(|direct| direct.queue()),
    };
    (
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        METRICS.render(&gauges),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batches_report_actions_per_transaction_and_gas_per_batch() {
        let metrics = Metrics::default();
        let gauges = Gauges::default();
        assert!(!metrics.render(&gauges).contains("seal_batch_"));
        metrics.batch("intent_fill", 10, 15_000_000);
        metrics.batch("intent_fill", 3, 4_500_000);
        let text = metrics.render(&gauges);
        assert!(text.contains("seal_batch_transactions_total{kind=\"intent_fill\"} 2"));
        assert!(text.contains("seal_batch_actions_total{kind=\"intent_fill\"} 13"));
        assert!(text.contains("seal_batch_gas_total{kind=\"intent_fill\"} 19500000"));
    }

    #[test]
    fn renders_counters_histograms_and_gauges_in_prometheus_text() {
        let metrics = Metrics::default();
        metrics.rpc("eth_call", Duration::from_millis(80), None);
        metrics.rpc("eth_call", Duration::from_millis(3000), Some("timeout"));
        metrics.rpc_retry("eth_call");
        metrics.admission("accepted");
        metrics.admission("deployment_unavailable");
        metrics.deferral("executor_nonce_gap");
        let executor = View {
            earnings: Default::default(),
            next_nonce: 9,
            latest_nonce: Some(7),
            lagging_since: Some(100),
            block: Some(104),
            balance_wei: Some(U256::from(3_000_000_000_000_000_000u128)),
            daily_budget_wei: U256::from(2_000_000_000_000_000_000u128),
            spent_wei: BTreeMap::from([
                (1, U256::from(500_000_000_000_000_000u128)),
                (2, U256::from(1_500_000_000_000_000_000u128)),
            ]),
            deferred: BTreeMap::from([("gas_price_limit".into(), 2)]),
        };
        metrics.capacity_refused("request");
        metrics.rate_limited("status");
        let text = metrics.render(&Gauges {
            now: 1_000,
            head: Some((104, 988)),
            executor: Some(executor),
            slots: vec![("request", 3, 32), ("backup_read", 0, 16)],
            db: Some(deadpool_postgres::Status {
                max_size: 16,
                size: 5,
                available: 2,
                waiting: 1,
            }),
            engine_queue: Some((4, 32)),
        });
        for line in [
            "seal_rpc_requests_total{method=\"eth_call\"} 2",
            "seal_rpc_retries_total{method=\"eth_call\"} 1",
            "seal_rpc_errors_total{method=\"eth_call\",kind=\"timeout\"} 1",
            "seal_rpc_request_duration_seconds_bucket{method=\"eth_call\",le=\"0.1\"} 1",
            "seal_rpc_request_duration_seconds_bucket{method=\"eth_call\",le=\"4\"} 2",
            "seal_rpc_request_duration_seconds_bucket{method=\"eth_call\",le=\"+Inf\"} 2",
            "seal_rpc_request_duration_seconds_count{method=\"eth_call\"} 2",
            "seal_admission_total{stage=\"accepted\"} 1",
            "seal_admission_total{stage=\"deployment_unavailable\"} 1",
            "seal_deferrals_total{reason=\"executor_nonce_gap\"} 1",
            "seal_deferred_records{reason=\"gas_price_limit\"} 2",
            "seal_chain_head_age_seconds 12",
            "seal_executor_nonce_lag 2",
            "seal_executor_nonce_lag_blocks 4",
            "seal_executor_runway_days{basis=\"budget\"} 1.5",
            "seal_executor_runway_days{basis=\"spend\"} 3",
            "# TYPE seal_rpc_request_duration_seconds histogram",
            "seal_request_slots_in_use{class=\"request\"} 3",
            "seal_request_slots{class=\"backup_read\"} 16",
            "seal_capacity_refusals_total{class=\"request\"} 1",
            "seal_rate_limited_total{budget=\"status\"} 1",
            "seal_db_pool_connections{state=\"in_use\"} 3",
            "seal_db_pool_connections{state=\"idle\"} 2",
            "seal_db_pool_connections{state=\"max\"} 16",
            "seal_db_pool_waiting 1",
            "seal_engine_queue_depth 4",
            "seal_engine_queue_capacity 32",
        ] {
            assert!(text.lines().any(|l| l == line), "missing {line}:\n{text}");
        }
        // Every sample line is `name{labels} value` or `name value`.
        for sample in text.lines().filter(|l| !l.starts_with('#')) {
            let (_, value) = sample.rsplit_once(' ').unwrap();
            assert!(value.parse::<f64>().is_ok(), "{sample}");
        }
    }

    #[test]
    fn a_caught_up_executor_has_no_lag_and_unknown_labels_are_discarded() {
        let metrics = Metrics::default();
        metrics.deferral("bad\"label\n");
        metrics.rpc("private-client", Duration::ZERO, None);
        let text = metrics.render(&Gauges {
            now: 10,
            executor: Some(View {
                next_nonce: 4,
                latest_nonce: Some(4),
                ..View::default()
            }),
            ..Gauges::default()
        });
        assert!(text.contains("seal_deferrals_total{reason=\"other\"} 1"));
        assert!(text.contains("seal_rpc_requests_total{method=\"other\"} 1"));
        assert!(!text.contains("private-client"));
        assert!(!text.contains("bad"));
        assert!(text.contains("seal_executor_nonce_lag 0"));
        assert!(text.contains("seal_executor_nonce_lag_blocks 0"));
        assert!(!text.contains("seal_chain_head_age_seconds"));
    }
}
