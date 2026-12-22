//! Sends the sponsored deposits this relayer accepted (`POST /relay/deposits`) and follows them to
//! their receipts.
//!
//! A job is sent at once when it is accepted; when the executor is busy, or its budgets or the gas
//! price hold it, it waits `queued` and is tried again here every few seconds until its deadline.
//! Each attempt prices the deposit again from its own gas estimate (`domain::deposit::price`) and
//! charges the fee the request's cap allows (`domain::deposit::charge`): never more than the cap,
//! and nothing is sent at a loss. The transaction goes through the engine's serialized signer
//! (`Direct::sponsor`), which simulates it and holds it to the transaction and daily budgets.

use crate::{
    config::Config,
    domain::deposit::{self, DepositRequest, Refusal, depositCall, noncesCall},
    runtime::{
        direct::{self, Direct, Sponsored},
        nonce::Delay,
    },
    storage::sponsored_deposits::{self as store, Job, Scope, State},
    transport::{
        admission::AdmissionError,
        api::Api,
        rpc::{self, Rpc, SimulationRevert, now, rpc_cause},
    },
};
use alloy::{
    primitives::{Address, B256, Bytes, U256},
    sol_types::SolCall,
};
use anyhow::Result;
use deadpool_postgres::Pool;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::time;

/// Seconds between rounds, and before a held job is tried again.
pub const POLL_SECONDS: u64 = 4;
/// A sent deposit's receipt is looked for this often.
const RECEIPT_SECONDS: u64 = 12;
/// A sent deposit with no receipt after this long was dropped or replaced.
const SEND_TIMEOUT_SECONDS: u64 = 600;
/// Jobs taken in one round.
const BATCH: i64 = 16;

/// The queue this relayer serves, when it sponsors deposits: an adapter is configured, the
/// engine runs and it signs.
pub fn scope(api: &Api) -> Option<Scope> {
    let config = &api.config;
    let adapter = config.deposit_adapter?;
    (api.direct.is_some() && config.mode != "simulate").then_some(Scope {
        chain_id: config.chain_id,
        adapter,
    })
}

/// Why a deposit is not sent now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hold {
    /// The request itself is refused.
    Refused(Refusal),
    /// It would revert with this contract error.
    Revert(&'static str),
    /// It waits: the executor is busy, a budget or the gas price holds it, the RPC failed.
    Wait(&'static str),
}

/// The adapter's `deposit` call for `request` at `fee`.
pub fn call(request: &DepositRequest, fee: U256, signature: &Bytes, permit: &Bytes) -> Bytes {
    depositCall {
        r: request.clone(),
        fee,
        signature: signature.clone(),
        permitSignature: permit.clone(),
    }
    .abi_encode()
    .into()
}

/// The fee this relayer charges for `request` now, from the deposit's own gas estimate at the
/// head (on Sepolia in test-subsidy mode, from its quoted budget): a revert in the estimate names
/// the contract error.
pub async fn fee(
    config: &Config,
    rpc: &Rpc,
    adapter: Address,
    request: &DepositRequest,
    signature: &Bytes,
    permit: &Bytes,
) -> Result<U256, Hold> {
    let (_, asset) = deposit::position(config, B256::from(request.position.to_be_bytes::<32>()))
        .map_err(Hold::Refused)?;
    let head = rpc.head(config).await.map_err(|error| {
        Hold::Wait(if rpc_cause(&error).is_some() {
            "rpc_unavailable"
        } else {
            "gas_price_limit"
        })
    })?;
    // Estimated at the cap: the fee's transfer is part of the gas.
    let input = call(request, request.maxFee, signature, permit);
    let estimate = json!({"from":config.executor,"to":adapter,"data":input,"value":"0x0"});
    let gas = match rpc
        .request("eth_estimateGas", json!([estimate, head.tag()]))
        .await
    {
        Ok(value) => rpc::number(&value).map_err(|_| Hold::Wait("rpc_invalid"))?,
        Err(error) => {
            return Err(match error.downcast_ref::<SimulationRevert>() {
                Some(revert) => Hold::Revert(revert.0),
                None => Hold::Wait("rpc_unavailable"),
            });
        }
    };
    let (gas, source) = charged_gas(config, gas);
    let priced = deposit::price(config, rpc, &head, asset, gas, source)
        .await
        .map_err(|_| Hold::Wait("valuation_unavailable"))?;
    deposit::charge(config, request.maxFee, &priced).map_err(Hold::Refused)
}

/// The gas a deposit estimated at `estimate` is charged for, and its `gasSource`: the estimate.
/// Sepolia's fees in test-subsidy mode price what the deposit would cost on Ethereum mainnet, so
/// they charge the deposit budget its quote charged (`depositGas`), not Sepolia's estimate:
/// Sepolia prices state creation several times higher. The estimate still finds a revert.
pub fn charged_gas(config: &Config, estimate: u64) -> (u64, &'static str) {
    if config.quotes_mainnet_gas() {
        (config.deposit_gas, "config")
    } else {
        (estimate, "estimate")
    }
}

/// Why the engine did not send a deposit: its own delay, a revert in its simulation, or the RPC.
fn held(error: &anyhow::Error) -> Hold {
    if let Some(delay) = error.chain().find_map(|e| e.downcast_ref::<Delay>()) {
        return Hold::Wait(delay.0);
    }
    if let Some(revert) = error
        .chain()
        .find_map(|e| e.downcast_ref::<SimulationRevert>())
    {
        return Hold::Revert(revert.0);
    }
    if error.chain().any(|e| {
        matches!(
            e.downcast_ref::<AdmissionError>(),
            Some(AdmissionError::Capacity)
        )
    }) {
        return Hold::Wait("executor_busy");
    }
    if rpc_cause(error).is_some() {
        return Hold::Wait("rpc_unavailable");
    }
    Hold::Wait("unavailable")
}

/// One attempt to send a queued job: priced again, then signed by the engine. The job comes back
/// `sent`, still `queued` with the reason it waits, `failed` or `expired`.
pub async fn send(
    config: &Config,
    rpc: &Rpc,
    direct: &Direct,
    adapter: Address,
    mut job: Job,
    now: u64,
) -> Job {
    job.next_check_at = now + POLL_SECONDS;
    if now >= job.deadline {
        job.state = State::Expired;
        job.reason = Some("deadline_passed".into());
        return job;
    }
    let submission = &job.submission;
    let checked = submission.request.parsed(config).and_then(|request| {
        let signature =
            deposit::owner_signature(config.chain_id, adapter, &request, &submission.signature)?;
        let permit = deposit::permit_signature(&submission.permit_signature)?;
        Ok((request, signature, permit))
    });
    let (request, signature, permit) = match checked {
        Ok(checked) => checked,
        Err(refusal) => {
            job.state = State::Failed;
            job.reason = Some(refusal.code().into());
            return job;
        }
    };
    let hold = match fee(config, rpc, adapter, &request, &signature, &permit).await {
        Ok(fee) => {
            job.fee = fee;
            let input = call(&request, fee, &signature, &permit);
            match direct
                .sponsor(Sponsored {
                    to: adapter,
                    value: U256::ZERO,
                    input,
                })
                .await
            {
                Ok(hash) => {
                    job.state = State::Sent;
                    job.transaction_hash = Some(hash);
                    job.sent_at = Some(now);
                    job.reason = None;
                    job.next_check_at = now + RECEIPT_SECONDS;
                    direct::log(
                        "sponsored deposit sent",
                        json!({"transactionHash":hash,"fee":fee.to_string()}),
                    );
                    return job;
                }
                Err(error) => held(&error),
            }
        }
        Err(hold) => hold,
    };
    match hold {
        Hold::Refused(Refusal::FeeTooLow) => job.reason = Some("fee_below_cost".into()),
        Hold::Refused(refusal) => {
            job.state = State::Failed;
            job.reason = Some(refusal.code().into());
        }
        Hold::Revert(reason) => {
            job.state = State::Failed;
            job.reason = Some(reason.into());
        }
        Hold::Wait(reason) => job.reason = Some(reason.into()),
    }
    job
}

pub async fn run(api: Arc<Api>) {
    let (Some(scope), Some(direct)) = (scope(&api), api.direct.clone()) else {
        return;
    };
    let runner = Runner {
        config: api.config.clone(),
        rpc: api.rpc.background(),
        db: api.db.clone(),
        direct,
        scope,
    };
    direct::log("sponsored deposits on", json!({"adapter":scope.adapter}));
    let mut prune_at = 0;
    loop {
        let now = now();
        if now >= prune_at {
            let _ = store::prune(&runner.db, scope, now).await;
            prune_at = now + 600;
        }
        if let Err(error) = runner.round(now).await {
            let reason = rpc_cause(&error)
                .map(|(cause, _)| cause)
                .unwrap_or_else(|| "storage_unavailable".into());
            direct::log("sponsored deposits delayed", json!({"reason":reason}));
        }
        time::sleep(Duration::from_secs(POLL_SECONDS)).await;
    }
}

pub struct Runner {
    pub config: Config,
    pub rpc: Rpc,
    pub db: Pool,
    pub direct: Arc<Direct>,
    pub scope: Scope,
}

impl Runner {
    /// One round over the due jobs. Returns how many were due.
    pub async fn round(&self, now: u64) -> Result<usize> {
        let jobs = store::due(&self.db, self.scope, now, BATCH, store::LEASE_SECONDS).await?;
        let count = jobs.len();
        for job in jobs {
            let job = self.step(job, now).await;
            store::save(&self.db, self.scope, &job).await?;
        }
        Ok(count)
    }

    async fn step(&self, mut job: Job, now: u64) -> Job {
        let adapter = self.scope.adapter;
        if job.state == State::Queued {
            return send(&self.config, &self.rpc, &self.direct, adapter, job, now).await;
        }
        job.next_check_at = now + RECEIPT_SECONDS;
        let Some(hash) = job.transaction_hash else {
            job.state = State::Queued;
            return job;
        };
        match self
            .rpc
            .request("eth_getTransactionReceipt", json!([hash]))
            .await
        {
            Ok(receipt) if !receipt.is_null() => {
                if rpc::number(&receipt["status"]).is_ok_and(|status| status == 1) {
                    if let Ok((position, _)) =
                        deposit::position(&self.config, job.request().position)
                        && let Some(credit) = crate::storage::journal::earnings::Credit::new(
                            &self.config,
                            position.token,
                            job.fee,
                        )
                        && self.direct.credit(hash, credit).await.is_err()
                    {
                        // The confirmed receipt can safely be retried without sending the deposit again.
                        return job;
                    }
                    job.state = State::Confirmed;
                    job.reason = None;
                    direct::log(
                        "sponsored deposit confirmed",
                        json!({"transactionHash":hash}),
                    );
                } else {
                    job.state = State::Failed;
                    job.reason = Some("deposit_reverted".into());
                }
            }
            _ if now.saturating_sub(job.sent_at.unwrap_or(0)) >= SEND_TIMEOUT_SECONDS => {
                // Dropped or replaced: sent again while the owner's nonce is unused.
                let owner = job.request().owner;
                let unused = self
                    .rpc
                    .request(
                        "eth_call",
                        json!([{"to":adapter,"data":format!("0x{}", hex::encode(noncesCall(owner).abi_encode()))}, "latest"]),
                    )
                    .await
                    .ok()
                    .and_then(|value| crate::crypto::decode(value.as_str()?).ok())
                    .and_then(|data| noncesCall::abi_decode_returns(&data).ok())
                    .zip(crate::config::uint(&job.request().nonce).ok())
                    .map(|(next, nonce)| next == nonce);
                match unused {
                    Some(true) => {
                        job.state = State::Queued;
                        job.transaction_hash = None;
                        job.reason = Some("deposit_unconfirmed".into());
                        job.next_check_at = now;
                    }
                    Some(false) => {
                        job.state = State::Failed;
                        job.reason = Some("nonce_used".into());
                    }
                    None => {}
                }
            }
            _ => {}
        }
        job
    }
}
