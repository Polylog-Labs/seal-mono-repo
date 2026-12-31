//! Operator diagnostics. Request paths can contribute only to fixed counters. No IDs,
//! arguments, error strings or request times enter the buffer or the log.
use std::{
    collections::BTreeMap,
    sync::{Mutex, OnceLock},
};

use serde_json::{Value, json};

use crate::{domain::relay::OPERATIONS, transport::rpc::now};

const REASONS: &[&str] = &[
    "gas_price_limit",
    "stale_signing_snapshot",
    "admission_unavailable",
    "gas_limit",
    "executor_nonce_gap",
    "signing_paused",
    "production_busy",
    "not_profitable_or_pricing_unavailable",
    "insufficient_balance",
    "daily_budget",
    "root_commit_budget",
    "root_commit_pending",
    "root_commit_unavailable",
    "executor_busy",
    "payout_refused",
    "pending",
    "transaction_reverted",
    "rpc_unavailable",
    "rpc_lagging",
    "rpc_rejected",
    "rpc_timeout",
    "rpc_range",
    "rpc_invalid",
    "rpc_revert",
    "expired",
    "unavailable",
    "low_memory",
    "killed",
    "terms",
    "position",
    "redeem",
    "owed",
    "notional",
    "no_route",
    "below_auction",
    "reverts",
    "gas",
    "gas_cost",
    "set_aside",
    "unpriced",
    "batch_check",
    "reserve_empty",
    "price_unavailable",
    "revert",
    "underpriced",
    "nonce_consumed",
    "replacement",
    "fee_unavailable",
    "balance",
    "private_submission",
    "timeout",
    "storage_unavailable",
];

fn known(codes: &[&'static str], value: &str) -> &'static str {
    codes
        .iter()
        .copied()
        .find(|&code| code == value)
        .unwrap_or("other")
}

pub(crate) fn reason(value: &str) -> &'static str {
    known(REASONS, value)
}

pub(super) fn operation(value: &str) -> &'static str {
    known(&OPERATIONS, value)
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
struct Counter {
    event: &'static str,
    operation: Option<&'static str>,
    reason: Option<&'static str>,
}

#[derive(Default)]
struct Totals {
    count: u64,
    settled: u64,
    skipped: u64,
}

type Counts = BTreeMap<Counter, Totals>;
static COUNTS: Mutex<Counts> = Mutex::new(BTreeMap::new());

fn record(counts: &mut Counts, event: &'static str, fields: &Value) {
    let key = Counter {
        event,
        operation: fields["operation"].as_str().map(operation),
        reason: fields["reason"].as_str().map(reason),
    };
    let totals = counts.entry(key).or_default();
    totals.count = totals.count.saturating_add(1);
    if event == "batch settled" {
        totals.settled = totals
            .settled
            .saturating_add(fields["settled"].as_u64().unwrap_or_default());
        totals.skipped = totals
            .skipped
            .saturating_add(fields["skipped"].as_u64().unwrap_or_default());
    }
}

fn details(key: Counter, totals: Totals) -> Value {
    let mut fields = json!({"count": totals.count});
    if let Some(operation) = key.operation {
        fields["operation"] = json!(operation);
    }
    if let Some(reason) = key.reason {
        fields["reason"] = json!(reason);
    }
    if key.event == "batch settled" {
        fields["settled"] = json!(totals.settled);
        fields["skipped"] = json!(totals.skipped);
    }
    fields
}

static CHAIN: OnceLock<u64> = OnceLock::new();

/// Names the network on every later line: three workers can share one terminal.
pub(super) fn label(chain: u64) {
    let _ = CHAIN.set(chain);
}

fn line(event: &'static str, fields: Value, chain: Option<u64>) -> Value {
    let mut line =
        json!({"time":now(), "level":super::direct::level(event), "event":event, "details":fields});
    if let Some(chain) = chain {
        line["chainId"] = json!(chain);
    }
    line
}

fn emit(event: &'static str, fields: Value) {
    println!("{}", line(event, fields, CHAIN.get().copied()));
}

/// One interval per service. Swap before writing so the engine never holds this lock on I/O.
pub(crate) fn flush() {
    let counts = std::mem::take(&mut *COUNTS.lock().expect("diagnostic counters"));
    for (key, totals) in counts {
        emit(key.event, details(key, totals));
    }
}

fn select(fields: &Value, keys: &[&str]) -> Value {
    let mut result = json!({});
    for key in keys {
        if let Some(value) = fields.get(key) {
            result[*key] = value.clone();
        }
    }
    result
}

/// Only startup, service lifecycle, public publication metadata and pre-aggregated reports
/// have an immediate output. Adding a field to a call site never adds it to these logs.
fn status(event: &str, fields: &Value) -> Option<Value> {
    let keys: &[&str] = match event {
        "intent service ready" => &[
            "executor",
            "chainId",
            "policy",
            "bind",
            "runtime",
            "subsidizeTestnetGas",
            "testnetDispenser",
        ],
        "wallet balance" => &[
            "executor",
            "chainId",
            "balanceWei",
            "balanceEth",
            "fundingRequired",
            "unresolvedSigned",
        ],
        "batch route ready" => &[
            "settlement",
            "marginBps",
            "threads",
            "aggregateTimeoutSeconds",
            "choiceSeconds",
            "admissionSeconds",
            "minimumWindowSeconds",
            "windows",
        ],
        "deposit address sweeps on" => &["pollSeconds", "expireDays", "unfundedHours", "screening"],
        "rpc log span learned" => &["spanBlocks", "refusedBlocks"],
        "mirror site ready" => &["bind"],
        "onion mirror ready" => &["address", "proofOfWork"],
        "ipfs mirror pinned" => &["cid", "gateway", "keptReleases"],
        "mirror release verified" => &["cid", "signers", "threshold", "ignoredSigners"],
        "mirror release signature check skipped" => &["cid", "signedManifestPresent"],
        "mirror release rejected" | "mirror release unavailable; serving the local build" => {
            &["cid"]
        }
        "mirror process stopped; restarting" | "mirror process cannot start" => &["process"],
        "mirror part skipped" => &["part", "reason"],
        "public proxy check failed" => &["problems", "fix"],
        "pool history delayed" => &["fix"],
        "shutdown" => &["stage", "boundSeconds", "abandoned"],
        "summary" => &[
            "windowSeconds",
            "confirmed",
            "failed",
            "inFlight",
            "deferred",
        ],
        "batch route off" => {
            let reasons = &[
                "chain_unsupported",
                "signing_paused",
                "seal_stark_missing",
                "root_key_missing",
                "root_key_unreadable",
                "root_key_mismatch",
                "rpc_unavailable",
                "settlement_mismatch",
            ];
            let reason = fields["reason"].as_str().unwrap_or_default();
            return Some(json!({"reason": known(reasons, reason)}));
        }
        "solver_ready"
        | "solver_off"
        | "treasury_ready"
        | "treasury_off"
        | "onion proof-of-work unavailable"
        | "mirror off"
        | "wallet balance unavailable"
        | "pool history resumed"
        | "public proxy check skipped"
        | "public routes reach this relayer"
        | "database schema not applied"
        | "deployment check failed"
        | "recovery journal set aside"
        | "reserve key created"
        | "solver key created"
        | "sponsored deposits on" => &[],
        _ => return None,
    };
    Some(select(fields, keys))
}

/// A configuration-only report from the policy table. Never accept a request payload here.
pub(super) fn settings(config: &crate::config::Config) -> anyhow::Result<()> {
    emit("operator settings", config.policy_report()?);
    Ok(())
}

// The synthetic fork qualifier correlates local receipts with prover timings. Never enable
// this for real networks, publicly addressed services or ordinary local runs.
static QUALIFICATION: OnceLock<bool> = OnceLock::new();

fn local_qualification(enabled: bool, chain: u64, rpc: &str, public: Option<&str>) -> bool {
    let local = |url: &str| {
        reqwest::Url::parse(url).is_ok_and(|url| {
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.username().is_empty()
                && url.password().is_none()
        })
    };
    enabled && matches!(chain, 31337 | 31339) && local(rpc) && public.is_some_and(local)
}

pub(super) fn configure(config: &crate::config::Config, rpc: &str) {
    let enabled = std::env::var("SEAL_BATCH_REHEARSAL").as_deref() == Ok("1");
    let _ = QUALIFICATION.set(local_qualification(
        enabled,
        config.chain_id,
        rpc,
        config.intent_public_url.as_deref(),
    ));
}

fn qualification(event: &str, fields: &Value) -> Option<Value> {
    let keys: &[&str] = match event {
        "batch started" => &["batch", "oldestQueueSeconds", "shortestDeadlineSeconds"],
        "batch aggregated" => &["batch", "seconds"],
        "batch transaction sent" | "batch transaction replaced" => &["transactionHash", "signedAt"],
        "batch receipt observed" => &["transactionHash", "block"],
        "batch settled" => &["transactionHash"],
        "batch prover steps" => {
            let steps: Vec<_> = fields["steps"]
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .filter(|step| step.starts_with("[agg] ") && step.contains(" seconds="))
                .collect();
            return Some(json!({"finished":fields["finished"].as_bool(), "steps":steps}));
        }
        _ => return None,
    };
    Some(select(fields, keys))
}

pub fn log(event: &'static str, fields: Value) {
    if let Some(projected) = status(event, &fields) {
        emit(event, projected);
    } else if QUALIFICATION.get() == Some(&true)
        && let Some(timing) = qualification(event, &fields)
    {
        emit(event, timing);
    } else {
        record(
            &mut COUNTS.lock().expect("diagnostic counters"),
            event,
            &fields,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_reports_the_dispenser_switch_only_alongside_public_settings() {
        for enabled in [false, true] {
            let fields = json!({"testnetDispenser": enabled, "private": "redacted"});
            assert_eq!(
                status("intent service ready", &fields),
                Some(json!({"testnetDispenser": enabled}))
            );
        }
    }

    #[test]
    fn lines_name_their_network_beside_the_fields_readers_use() {
        let fields = json!({"count":2});
        for chain in [None, Some(8453)] {
            let line = line("summary", fields.clone(), chain);
            assert_eq!(line["event"], "summary");
            assert_eq!(line["details"], fields);
            assert!(line["time"].is_u64() && line["level"].is_string());
            assert_eq!(line.get("chainId").and_then(Value::as_u64), chain);
        }
    }

    #[test]
    fn requests_leave_only_coarse_counters() {
        let mut counts = Counts::new();
        for client in ["private-a", "private-b"] {
            let fields = json!({"operation":"transfer","reason":client, "intent":client, "transactionHash":client, "error":{"message":client}, "amount":99, "time":11});
            assert!(status("intent deferred", &fields).is_none());
            record(&mut counts, "intent deferred", &fields);
        }
        assert_eq!(counts.len(), 1);
        let (key, totals) = counts.pop_first().unwrap();
        assert_eq!(
            details(key, totals),
            json!({"operation":"transfer","reason":"other","count":2})
        );
        record(
            &mut counts,
            "batch settled",
            &json!({"settled":2,"skipped":1,"transactionHash":"private"}),
        );
        record(
            &mut counts,
            "batch settled",
            &json!({"settled":3,"skipped":0,"transactionHash":"other"}),
        );
        let (key, totals) = counts.pop_first().unwrap();
        assert_eq!(
            details(key, totals),
            json!({"count":2,"settled":5,"skipped":1})
        );
        assert_eq!(operation("private"), "other");
        assert_eq!(reason("executor_nonce_gap"), "executor_nonce_gap");
    }

    #[test]
    fn aggregation_failures_count_only_known_reasons() {
        let event = "batch aggregation failed";
        let mut counts = Counts::new();
        for reason in ["timeout", "timeout", "killed", "private detail"] {
            let fields = json!({"reason":reason,"batch":"private","error":"private", "seconds":42});
            assert!(status(event, &fields).is_none());
            assert!(qualification(event, &fields).is_none());
            record(&mut counts, event, &fields);
        }
        let rows: Vec<_> = counts
            .into_iter()
            .map(|(key, totals)| details(key, totals))
            .collect();
        assert_eq!(
            rows,
            [
                json!({"reason":"killed","count":1}),
                json!({"reason":"other","count":1}),
                json!({"reason":"timeout","count":2}),
            ]
        );
    }

    #[test]
    fn batch_startup_logs_only_known_reasons() {
        for (input, expected) in [
            ("root_key_mismatch", "root_key_mismatch"),
            ("private", "other"),
        ] {
            assert_eq!(
                status(
                    "batch route off",
                    &json!({"reason":input, "path":"private"})
                ),
                Some(json!({"reason":expected}))
            );
        }
    }

    #[test]
    fn publication_status_excludes_unexpected_details_and_errors() {
        assert_eq!(
            status(
                "onion mirror ready",
                &json!({"address":"public","request":"private","error":"raw"})
            ),
            Some(json!({"address":"public"}))
        );
        assert_eq!(
            status(
                "mirror process cannot start",
                &json!({"process":"tor","error":"secret"})
            ),
            Some(json!({"process":"tor"}))
        );
        for event in [
            "intent received",
            "solver_fill_sent",
            "batch started",
            "account backup stored",
            "memo received",
            "deposit address registered",
            "unrecognized",
        ] {
            assert!(status(event, &json!({})).is_none());
            assert!(
                qualification(event, &json!({"request":"private"}))
                    .is_none_or(|value| !value.to_string().contains("private"))
            );
        }
    }

    #[test]
    fn only_an_explicit_local_fork_can_emit_batch_timing() {
        let local = "http://127.0.0.1:8545";
        let remote = "https://example.org";
        assert!(local_qualification(true, 31337, local, Some(local)));
        assert!(!local_qualification(false, 31337, local, Some(local)));
        for chain in [1, 11155111] {
            assert!(!local_qualification(true, chain, local, Some(local)));
        }
        assert!(!local_qualification(true, 31337, remote, Some(local)));
        assert!(!local_qualification(true, 31337, local, Some(remote)));
        assert!(!local_qualification(true, 31337, local, None));
        let fields = json!({"steps":["scratch private", "[agg] Prove Root node=1 seconds=1.0 VmRSS: 20 kB"],"finished":true,"intent":"private"});
        assert!(
            !qualification("batch prover steps", &fields)
                .unwrap()
                .to_string()
                .contains("private")
        );
    }
}
