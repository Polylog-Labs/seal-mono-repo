//! `GET /relay/health`: whether this relayer is live, what it holds and how its work went, for a
//! status page. Everything here is public onchain or about the service itself, never about a user.
//! One answer is reused for a few seconds, so polling costs a handful of RPC calls at most.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use alloy::{primitives::Address, signers::local::Secp256k1Signer};
use axum::{Json, extract::State};
use serde_json::{Value, json};

use super::{
    api::Api,
    rpc::{now, number, quantity},
};

/// How long one answer is served before it is computed again.
pub const CACHE_SECONDS: u64 = 5;
const DAY: u64 = 86_400;

/// What the running parts report about themselves.
pub struct Health {
    started_at: u64,
    book: Mutex<Book>,
    solver: Mutex<Solver>,
    /// The treasury's last report, and its reserve address, when it runs.
    treasury: Mutex<Option<(Address, Value)>>,
    /// The Sepolia relayer's own maker, when the selected run offers one: its state and addresses.
    maker: Mutex<Value>,
    answer: Mutex<Option<(u64, Value)>>,
    /// Held while one answer is computed, so requests that miss the cache together share it.
    computing: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct Book {
    last_sweep_at: Option<u64>,
    last_error: Option<&'static str>,
}

struct Solver {
    state: &'static str,
    contract: Option<Address>,
    filler: Option<Address>,
    reason: Option<&'static str>,
}

impl Default for Health {
    fn default() -> Self {
        Self {
            started_at: now(),
            book: Mutex::default(),
            solver: Mutex::new(Solver {
                state: "off",
                contract: None,
                filler: None,
                reason: Some("not_configured"),
            }),
            treasury: Mutex::new(None),
            maker: Mutex::new(Value::Null),
            answer: Mutex::new(None),
            computing: tokio::sync::Mutex::new(()),
        }
    }
}

impl Health {
    pub fn swept(&self, error: Option<&'static str>) {
        let mut book = self.book.lock().unwrap();
        if error.is_none() {
            book.last_sweep_at = Some(now());
        }
        book.last_error = error;
    }

    /// When the order book was last swept, and the stage that failed since, if any.
    pub fn book_state(&self) -> (Option<u64>, Option<&'static str>) {
        let book = self.book.lock().unwrap();
        (book.last_sweep_at, book.last_error)
    }

    pub fn started_at(&self) -> u64 {
        self.started_at
    }

    /// Records the solver's state once it has started, or why it did not.
    pub fn solver(
        &self,
        state: &'static str,
        contract: Option<Address>,
        key: Option<&str>,
        reason: Option<&'static str>,
    ) {
        let filler = key
            .and_then(|key| key.parse::<Secp256k1Signer>().ok())
            .map(|signer| signer.address());
        *self.solver.lock().unwrap() = Solver {
            state,
            contract,
            filler,
            reason,
        };
    }

    /// Records what the treasury holds and last did: pending conversions, unclaimed fee notes.
    pub fn treasury(&self, reserve: Address, report: Value) {
        *self.treasury.lock().unwrap() = Some((reserve, report));
    }

    /// Records whether the relayer's own test maker quotes, and why not when it does not.
    pub fn maker(&self, report: Value) {
        *self.maker.lock().unwrap() = report;
    }

    fn cached(&self) -> Option<Value> {
        match &*self.answer.lock().unwrap() {
            Some((at, answer)) if now() < at + CACHE_SECONDS => Some(answer.clone()),
            _ => None,
        }
    }

    /// The cached answer while it is fresh, else one computed by `compute`. Only one compute runs
    /// at a time: requests that miss the cache together wait for it and share its answer.
    async fn answer(&self, compute: impl Future<Output = Value>) -> Value {
        if let Some(answer) = self.cached() {
            return answer;
        }
        let _computing = self.computing.lock().await;
        if let Some(answer) = self.cached() {
            return answer;
        }
        let answer = compute.await;
        *self.answer.lock().unwrap() = Some((now(), answer.clone()));
        answer
    }
}

pub async fn health(State(api): State<Arc<Api>>) -> Json<Value> {
    Json(api.health.answer(compute(&api)).await)
}

async fn compute(api: &Api) -> Value {
    let config = &api.config;
    let rpc = &api.rpc.background();
    let at = now();
    let balance = |account: Address| async move {
        let wei = quantity(
            &rpc.request("eth_getBalance", json!([account, "latest"]))
                .await?,
        )?;
        anyhow::Ok(alloy::primitives::utils::format_ether(wei))
    };
    let (mut solver, filler) = {
        let solver = api.health.solver.lock().unwrap();
        (
            json!({"state":solver.state,"contract":solver.contract,"address":solver.filler,"reason":solver.reason}),
            solver.filler,
        )
    };
    // Independent public reads share the usual background budget. A slow
    // head must not hold up the balance requests the dashboard also needs.
    let treasury = api.health.treasury.lock().unwrap().clone();
    let (head, executor_balance, executor_nonce, solver_balance, treasury) = tokio::join!(
        rpc.head(config),
        balance(config.executor),
        rpc.request(
            "eth_getTransactionCount",
            json!([config.executor, "latest"])
        ),
        async { balance(filler?).await.ok() },
        async {
            let (reserve, mut report) = treasury?;
            report["reserve"] =
                json!({"address": reserve, "balanceEth": balance(reserve).await.ok()});
            Some(report)
        },
    );
    let head = head.ok();
    let head_age = head.as_ref().map(|head| at.saturating_sub(head.timestamp));
    let executor_balance = executor_balance.ok();
    if filler.is_some() {
        solver["balanceEth"] = json!(solver_balance);
    }
    let book = {
        let book = api.health.book.lock().unwrap();
        json!({"lastSweepAt":book.last_sweep_at,"lastError":book.last_error})
    };
    let mut book = book;
    book["open"] = json!(open_intents(api).await);
    let outcomes = match &api.direct {
        Some(direct) => direct.outcomes(at.saturating_sub(DAY)).await,
        None => Outcomes::default(),
    };
    let live = head_age.is_some_and(|age| age <= config.max_block_age_seconds);
    json!({
        "ok": live && executor_balance.is_some(),
        "version": env!("CARGO_PKG_VERSION"),
        "commit": std::env::var("SEAL_COMMIT").ok().filter(|commit| !commit.is_empty()),
        "chainId": config.chain_id,
        "testnetDispenser": api.dispenser.is_some(),
        "pool": config.pool,
        "mode": config.mode,
        "signingPaused": config.pause_signing,
        "operations": config.action_gas.keys().collect::<Vec<_>>(),
        "uptimeSeconds": at.saturating_sub(api.health.started_at),
        "head": {"number": head.as_ref().map(|head| head.number), "ageSeconds": head_age},
        "executor": {
            "address": config.executor,
            "balanceEth": executor_balance,
            "nonce": executor_nonce.ok().and_then(|nonce| number(&nonce).ok()),
            "unresolvedSigned": outcomes.unresolved,
            "fundingRequired": executor_balance.as_deref().is_some_and(|eth| eth.trim_start_matches(['0', '.']).is_empty()),
        },
        "solver": solver,
        "treasury": treasury,
        "maker": api.health.maker.lock().unwrap().clone(),
        "book": book,
        "deferred": {"count": deferred(api).await},
        "actions": {
            "last24h": outcomes.counts,
            "lastSuccessAt": outcomes.last_success_at,
            "lastFailureAt": outcomes.last_failure_at,
            "lastFailureReason": outcomes.last_failure_reason,
        },
        "checkedAt": at,
    })
}

async fn open_intents(api: &Api) -> Option<i64> {
    let adapter = api.config.intent_adapter?;
    let client = api.db.get().await.ok()?;
    let row = client
        .query_one(
            "SELECT count(*) FROM seal_book.intents WHERE chain_id=$1 AND adapter=$2 AND status='open'",
            &[&i64::try_from(api.config.chain_id).ok()?, &adapter.as_slice()],
        )
        .await
        .ok()?;
    Some(row.get(0))
}

async fn deferred(api: &Api) -> Option<i64> {
    let config = &api.config;
    let client = api.db.get().await.ok()?;
    let row = client
        .query_one(
            "SELECT count(*) FROM seal_deferred.intents WHERE chain_id=$1 AND lower(pool)=lower($2) AND lower(executor)=lower($3)",
            &[
                &i64::try_from(config.chain_id).ok()?,
                &config.pool.to_string(),
                &config.executor.to_string(),
            ],
        )
        .await
        .ok()?;
    Some(row.get(0))
}

/// The relayer's requests since a time, by how they ended.
#[derive(Default)]
pub struct Outcomes {
    /// `confirmed`, `rejected` and still in flight (`deferred`, `signed`, `broadcast`).
    pub counts: BTreeMap<&'static str, u64>,
    pub unresolved: u64,
    pub last_success_at: Option<u64>,
    pub last_failure_at: Option<u64>,
    pub last_failure_reason: Option<String>,
}

impl Outcomes {
    pub fn add(&mut self, status: &Value, since: u64) {
        let state = status["executionState"].as_str().unwrap_or_default();
        if state == "signed" || state == "broadcast" {
            self.unresolved += 1;
        }
        let at = status["progress"]["updatedAt"].as_u64().unwrap_or(0);
        if at < since {
            return;
        }
        let outcome = match state {
            "confirmed" => {
                self.last_success_at = self.last_success_at.max(Some(at));
                "confirmed"
            }
            "rejected" => {
                if self.last_failure_at.is_none_or(|last| at >= last) {
                    self.last_failure_at = Some(at);
                    self.last_failure_reason = status["reason"].as_str().map(str::to_owned);
                }
                "failed"
            }
            _ => "inFlight",
        };
        *self.counts.entry(outcome).or_default() += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn concurrent_cache_misses_share_one_compute() {
        let health = Arc::new(Health::default());
        let computes = Arc::new(AtomicUsize::new(0));
        let tasks: Vec<_> = (0..16)
            .map(|_| {
                let (health, computes) = (health.clone(), computes.clone());
                tokio::spawn(async move {
                    health
                        .answer(async {
                            computes.fetch_add(1, Ordering::SeqCst);
                            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                            json!({"ok":true})
                        })
                        .await
                })
            })
            .collect();
        for task in tasks {
            assert_eq!(task.await.unwrap(), json!({"ok":true}));
        }
        assert_eq!(computes.load(Ordering::SeqCst), 1);
        // A fresh answer is served without computing again.
        let again = health
            .answer(async {
                computes.fetch_add(1, Ordering::SeqCst);
                json!({"ok":false})
            })
            .await;
        assert_eq!(again, json!({"ok":true}));
        assert_eq!(computes.load(Ordering::SeqCst), 1);
    }
}
