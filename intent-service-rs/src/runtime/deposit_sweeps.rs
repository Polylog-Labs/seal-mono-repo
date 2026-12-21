//! The deposit-address watcher: reads the registered addresses on a schedule and sweeps those
//! that received funds, from the executor's wallet, for each address's capped fee.
//!
//! Every few seconds it takes the addresses that are due (`storage::deposit_addresses::due`) and
//! reads them all in one Multicall3 `eth_call` at background priority: the factory's `quote` of
//! each address's terms (its sweepable balance, ETH included for WETH, and its fee cap) and
//! whether the address has code. An address registered in the last day is read every
//! `depositSweeps.pollSeconds`, an older one a tenth as often, so the watch list costs about one
//! request per hundred due addresses. Nothing is read when nothing is due.
//!
//! Funds that arrived are swept only when the cap pays: the sweep's estimated gas at the next
//! block's price, with this relayer's markup and profit floor, as any quote charges
//! (`deposit_address::required_wei`). On Sepolia with sponsored test gas every deposit is swept.
//! The sweep goes through the engine's serialized signer (`Direct::sponsor`), which simulates it
//! and holds it to the transaction and daily budgets, so it never races the executor's other
//! transactions. Everything after is read back from the chain: a sweep someone else made first, a
//! reorg, a second deposit, or the rest of a partial one, each shows up on the next read
//! (`deposit_address::step`).
//!
//! With `depositScreening` on, a funded address is swept only once its funders are known and none
//! is listed (`deposit_screening::funders`); otherwise it waits, saying why. Nothing is swept
//! before the relayer's address computation has been checked against the factory's `addressOf`.
//!
//! The same task sends the sponsored deposits the relayer accepted (`sponsored_deposits`).

use crate::{
    config::{Config, uint},
    domain::{
        deposit_address::{
            self as da, DepositTerms, MULTICALL3, Reading, Sent, State, Step, aggregate3Call,
        },
        quote,
    },
    runtime::{
        deposit_screening,
        direct::{self, Direct, Sponsored},
        nonce::Delay,
        worker,
    },
    storage::deposit_addresses::{self as store, Scope, Watched},
    transport::{
        admission::AdmissionError,
        api::Api,
        deposit_addresses::{previous_scope, scope},
        rpc::{self, Head, Rpc, SimulationRevert, now, rpc_cause},
    },
};
use alloy::{
    primitives::{B256, Bytes, U256},
    sol_types::SolCall,
};
use anyhow::Result;
use deadpool_postgres::Pool;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::time;

/// Addresses read in one Multicall3 call: two calls each, about 1.5 million gas in all.
const BATCH: i64 = 100;
/// Addresses read one by one in a round, on a chain without Multicall3.
const BATCH_WITHOUT_MULTICALL: i64 = 8;
/// A taken address waits this long for its round to save it before another round may take it.
const LEASE_SECONDS: u64 = 120;
/// Expired addresses are deleted this often.
const PRUNE_SECONDS: u64 = 600;

/// Deposit-address sweeps and sponsored deposits, each while this relayer offers it.
pub async fn run(api: Arc<Api>) {
    tokio::join!(sweeps(api.clone()), super::sponsored_deposits::run(api));
}

async fn sweeps(api: Arc<Api>) {
    let Some(active) = scope(&api) else {
        return;
    };
    if let Some(previous) = previous_scope(&api) {
        tokio::join!(watch(&api, active), watch(&api, previous));
    } else {
        watch(&api, active).await;
    }
}

async fn watch(api: &Api, scope: Scope) {
    let Some(direct) = api.direct.clone() else {
        return;
    };
    // Checked once against the deployment; a disagreement leaves every address unswept.
    loop {
        match crate::transport::deposit_addresses::derivation(&api.config, &api.rpc, scope.factory)
            .await
        {
            Some(true) => break,
            Some(false) => return,
            None => time::sleep(Duration::from_secs(30)).await,
        }
    }
    let mut watcher = Watcher {
        config: api.config.clone(),
        rpc: api.rpc.background(),
        db: api.db.clone(),
        direct,
        scope,
        multicall: None,
        prune_at: 0,
    };
    direct::log(
        "deposit address sweeps on",
        json!({"factory":scope.factory,"pollSeconds":watcher.config.deposit_sweeps.poll_seconds,"expireDays":watcher.config.deposit_sweeps.expire_days,"unfundedHours":watcher.config.deposit_sweeps.unfunded_hours,"screening":watcher.config.deposit_screening}),
    );
    let tick = Duration::from_secs(watcher.config.deposit_sweeps.poll_seconds.min(5));
    let mut last: Option<String> = None;
    loop {
        match watcher.round(now()).await {
            Ok(_) => last = None,
            Err(error) => {
                // A reason that repeats every round is said once.
                let reason = rpc_cause(&error)
                    .map(|(cause, _)| cause)
                    .unwrap_or_else(|| "storage_unavailable".into());
                if last.as_ref() != Some(&reason) {
                    direct::log("deposit address sweeps delayed", json!({"reason":reason}));
                    last = Some(reason);
                }
            }
        }
        time::sleep(tick).await;
    }
}

pub struct Watcher {
    pub config: Config,
    pub rpc: Rpc,
    pub db: Pool,
    pub direct: Arc<Direct>,
    pub scope: Scope,
    /// Whether the chain has Multicall3, once known.
    pub multicall: Option<bool>,
    pub prune_at: u64,
}

/// Why a funded address is not swept this time.
enum Hold {
    /// It waits: the fee does not pay yet, signing is paused, the executor is busy.
    Wait(&'static str),
    /// Its sweep would revert for this contract error: counted as a failed attempt.
    Revert(&'static str),
}

impl Watcher {
    /// One round: the due addresses, read and moved on. Returns how many were due.
    pub async fn round(&mut self, now: u64) -> Result<usize> {
        if now >= self.prune_at {
            let deleted = store::prune(&self.db, self.scope, now).await?;
            if deleted > 0 {
                direct::log("deposit addresses expired", json!({"count":deleted}));
            }
            self.prune_at = now + PRUNE_SECONDS;
        }
        let multicall = self.has_multicall().await;
        let limit = if multicall {
            BATCH
        } else {
            BATCH_WITHOUT_MULTICALL
        };
        let rows = store::due(&self.db, self.scope, now, limit, LEASE_SECONDS).await?;
        if rows.is_empty() {
            return Ok(0);
        }
        let readings = if multicall {
            self.read_batch(&rows).await
        } else {
            self.read_each(&rows).await
        };
        let mut head = None;
        let count = rows.len();
        for (row, reading) in rows.into_iter().zip(readings) {
            let row = self.check(row, reading, now, &mut head).await?;
            store::save(&self.db, self.scope, &row).await?;
        }
        Ok(count)
    }

    async fn has_multicall(&mut self) -> bool {
        if let Some(known) = self.multicall {
            return known;
        }
        match self
            .rpc
            .request("eth_getCode", json!([MULTICALL3, "latest"]))
            .await
        {
            Ok(code) => {
                let present = code.as_str().is_some_and(|code| code.len() > 2);
                self.multicall = Some(present);
                present
            }
            Err(_) => false,
        }
    }

    /// Every due address in one `eth_call`. A failed read leaves them all unread this round.
    async fn read_batch(&self, rows: &[Watched]) -> Vec<Option<Reading>> {
        let terms: Vec<Option<DepositTerms>> =
            rows.iter().map(|row| row.terms.checked().ok()).collect();
        let calls = rows
            .iter()
            .zip(&terms)
            .filter_map(|(row, terms)| terms.as_ref().map(|t| (row, t)))
            .flat_map(|(row, terms)| da::read_calls(self.scope.factory, row.address, terms))
            .collect::<Vec<_>>();
        let data = aggregate3Call { calls }.abi_encode();
        let results = self
            .rpc
            .request(
                "eth_call",
                json!([{"to":MULTICALL3,"data":format!("0x{}", hex::encode(data))}, "latest"]),
            )
            .await
            .ok()
            .and_then(|value| crate::crypto::decode(value.as_str()?).ok())
            .and_then(|data| aggregate3Call::abi_decode_returns(&data).ok());
        let Some(results) = results else {
            return vec![None; rows.len()];
        };
        let mut pairs = results.chunks_exact(2);
        rows.iter()
            .zip(&terms)
            .map(|(row, terms)| {
                terms.as_ref()?;
                let pair = pairs.next()?;
                da::reading(row.address, &pair[0], &pair[1])
            })
            .collect()
    }

    /// Each address with its own `quote` and `eth_getCode`, where the chain has no Multicall3.
    async fn read_each(&self, rows: &[Watched]) -> Vec<Option<Reading>> {
        let mut readings = Vec::with_capacity(rows.len());
        for row in rows {
            readings.push(self.read_one(row).await);
        }
        readings
    }

    async fn read_one(&self, row: &Watched) -> Option<Reading> {
        let terms = row.terms.checked().ok()?;
        let data = da::quoteCall { terms }.abi_encode();
        let quoted = self
            .rpc
            .request(
                "eth_call",
                json!([{"to":self.scope.factory,"data":format!("0x{}", hex::encode(data))}, "latest"]),
            )
            .await
            .ok()?;
        let quoted =
            da::quoteCall::abi_decode_returns(&crate::crypto::decode(quoted.as_str()?).ok()?)
                .ok()?;
        let code = self
            .rpc
            .request("eth_getCode", json!([row.address, "latest"]))
            .await
            .ok()?;
        (quoted.account == row.address).then_some(Reading {
            amount: quoted.amount,
            cap: quoted.cap,
            deployed: code.as_str()?.len() > 2,
        })
    }

    async fn receipt(&self, hash: Option<B256>) -> Sent {
        let Some(hash) = hash else {
            return Sent::Pending;
        };
        match self
            .rpc
            .request("eth_getTransactionReceipt", json!([hash]))
            .await
        {
            Ok(receipt) if receipt.is_null() => Sent::Pending,
            Ok(receipt) if rpc::number(&receipt["status"]).is_ok_and(|status| status == 1) => {
                Sent::Succeeded
            }
            Ok(_) => Sent::Reverted,
            Err(_) => Sent::Pending,
        }
    }

    /// Moves one address on from what the chain shows now.
    async fn check(
        &self,
        mut row: Watched,
        reading: Option<Reading>,
        now: u64,
        head: &mut Option<Head>,
    ) -> Result<Watched> {
        let limits = &self.config.deposit_sweeps;
        let poll = limits.poll_seconds;
        // Unfunded addresses live a day; funded ones are read often for a day after.
        let fresh = row.funded_at.is_none_or(|at| at + 86_400 > now);
        let Some(reading) = reading else {
            // Unread: the RPC failed, or the factory disagrees on the address. Read it again.
            row.next_check_at = now + poll;
            return Ok(row);
        };
        if row.funded_at.is_none() && (!reading.amount.is_zero() || reading.deployed) {
            // Funded: watched for `expireDays` from now.
            row.funded_at = Some(now);
            row.expires_at = row
                .expires_at
                .max(store::expiry(now, store::funded_seconds(limits)));
        }
        let sent = match row.state {
            State::Sweeping => Some(self.receipt(row.transaction_hash).await),
            _ => None,
        };
        match da::step(row.state, row.attempts, row.sent_at, &reading, sent, now) {
            Step::Wait => {}
            Step::Gone { swept } => {
                row.state = if swept { State::Swept } else { State::Watching };
                row.by_relayer = swept.then_some(false);
                row.sweeps += u32::from(swept);
                row.amount = None;
                row.fee = None;
                row.reason = None;
                row.transaction_hash = None;
            }
            Step::Swept => {
                if let (Some(hash), Some(fee), Ok(token)) =
                    (row.transaction_hash, row.fee, row.terms.token(&self.config))
                    && let Some(credit) =
                        crate::storage::journal::earnings::Credit::new(&self.config, token, fee)
                {
                    self.direct.credit(hash, credit).await?;
                }
                row.state = State::Swept;
                row.by_relayer = Some(true);
                row.sweeps += 1;
                row.attempts = 0;
                row.reason = None;
                direct::log(
                    "deposit address swept",
                    json!({"transactionHash":row.transaction_hash,"fee":row.fee.map(|fee| fee.to_string())}),
                );
            }
            Step::Retry { failed, reason } => {
                row.attempts += 1;
                row.state = if failed {
                    State::Failed
                } else {
                    State::Received
                };
                row.reason = Some(reason.into());
                direct::log(
                    "deposit address sweep failed",
                    json!({"transactionHash":row.transaction_hash,"reason":reason,"attempts":row.attempts}),
                );
            }
            Step::Sweep => {
                if !matches!(row.state, State::Received | State::Failed) {
                    row.state = State::Received;
                    row.amount = Some(reading.amount);
                    row.fee = None;
                    row.reason = None;
                    row.transaction_hash = None;
                    row.sent_at = None;
                    row.by_relayer = None;
                    // Publish receipt before screening and signing. The row still holds its lease.
                    store::save(&self.db, self.scope, &row).await?;
                }
                self.sweep(&mut row, &reading, now, head).await;
            }
        }
        row.next_check_at = da::next_check(row.state, fresh, poll, now);
        Ok(row)
    }

    async fn sweep(&self, row: &mut Watched, reading: &Reading, now: u64, head: &mut Option<Head>) {
        row.amount = Some(reading.amount);
        row.fee = Some(reading.cap);
        let (Ok(terms), Ok(token)) = (row.terms.checked(), row.terms.token(&self.config)) else {
            row.state = State::Failed;
            row.reason = Some("invalid_terms".into());
            return;
        };
        if self.config.deposit_screening
            && let Err(reason) = self.screen(row, token, reading.amount).await
        {
            row.reason = Some(reason.into());
            if reason == "funder_listed" {
                row.state = State::Failed;
            }
            return;
        }
        // The factory's cap, and never more than this relayer computes it to be.
        let fee = reading.cap.min(da::fee_cap(reading.amount, &terms));
        row.fee = Some(fee);
        let input: Bytes = da::sweepCall { terms, fee }.abi_encode().into();
        let hold = match self.worth(row, &input, head).await {
            Ok(()) => match self
                .direct
                .sponsor(Sponsored {
                    to: self.scope.factory,
                    value: U256::ZERO,
                    input,
                })
                .await
            {
                Ok(hash) => {
                    row.state = State::Sweeping;
                    row.transaction_hash = Some(hash);
                    row.sent_at = Some(now);
                    row.reason = None;
                    direct::log(
                        "deposit address sweep sent",
                        json!({"transactionHash":hash,"fee":fee.to_string()}),
                    );
                    return;
                }
                Err(error) => held(&error),
            },
            Err(hold) => hold,
        };
        match hold {
            // Swept by someone else since the read: the next read shows it.
            Hold::Revert("NothingToSweep") => row.reason = None,
            Hold::Revert(reason) => {
                row.attempts += 1;
                if row.attempts >= da::MAX_ATTEMPTS {
                    row.state = State::Failed;
                }
                row.reason = Some(reason.into());
            }
            Hold::Wait(reason) => row.reason = Some(reason.into()),
        }
    }

    /// Whether the address's funders, from its first watched block to the head, may be swept: none
    /// listed, the list loaded, and together they sent at least `amount`.
    async fn screen(
        &self,
        row: &Watched,
        token: alloy::primitives::Address,
        amount: U256,
    ) -> std::result::Result<(), &'static str> {
        // Fail closed before reading the chain.
        if self.config.deposit_index.check(row.address)
            == Err(deposit_screening::Screen::Unavailable)
        {
            return Err("screening_unavailable");
        }
        let head = rpc::number(
            &self
                .rpc
                .request("eth_blockNumber", json!([]))
                .await
                .map_err(|_| "rpc_unavailable")?,
        )
        .map_err(|_| "rpc_invalid")?;
        let funders =
            deposit_screening::funders(&self.rpc, token, row.address, row.from_block, head)
                .await
                .map_err(|_| "funders_unavailable")?;
        deposit_screening::screen_funders(&self.config, &funders, amount)
    }

    /// Whether the address's fee pays for its sweep now: its estimated gas at the next block's
    /// price, the markup and the profit floor, against what the fee's tokens are worth.
    async fn worth(
        &self,
        row: &Watched,
        input: &Bytes,
        head: &mut Option<Head>,
    ) -> std::result::Result<(), Hold> {
        let config = &self.config;
        if config.pause_signing || config.mode == "simulate" {
            return Err(Hold::Wait("signing_paused"));
        }
        if head.is_none() {
            *head = Some(self.rpc.head(config).await.map_err(|error| {
                Hold::Wait(if rpc_cause(&error).is_some() {
                    "rpc_unavailable"
                } else {
                    "gas_price_limit"
                })
            })?);
        }
        let Some(head) = head.as_ref() else {
            return Err(Hold::Wait("rpc_unavailable"));
        };
        let token = row
            .terms
            .token(config)
            .map_err(|_| Hold::Wait("unsupported_position"))?;
        let asset = config
            .assets
            .get(&token)
            .ok_or(Hold::Wait("unsupported_position"))?;
        let call =
            json!({"from":config.executor,"to":self.scope.factory,"data":input,"value":"0x0"});
        let estimate = match self
            .rpc
            .request("eth_estimateGas", json!([call, head.tag()]))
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
        if estimate > da::MAX_SWEEP_GAS {
            return Err(Hold::Revert("SweepGasTooHigh"));
        }
        // Sepolia's test tokens are worth nothing: the operator sponsors their gas.
        if config.subsidize_testnet_gas {
            return Ok(());
        }
        let fee = row.fee.unwrap_or_default();
        if fee.is_zero() {
            return Err(Hold::Wait("fee_below_cost"));
        }
        let unpriced = || Hold::Wait("valuation_unavailable");
        let price = quote::gas_price(head).price().map_err(|_| unpriced())?;
        let (execution, l1, operator) = self
            .rpc
            .costs_at(config, head, price, estimate, config.unsigned_bytes)
            .await
            .map_err(|_| unpriced())?;
        let cost = quote::add(quote::add(execution, l1).map_err(|_| unpriced())?, operator)
            .map_err(|_| unpriced())?;
        let floor = uint(&config.minimum_profit_wei).map_err(|_| unpriced())?;
        let required =
            da::required_wei(cost, config.service_markup_bps, floor).map_err(|_| unpriced())?;
        let value = worker::value_wei(config, &self.rpc, asset, token.is_zero(), fee, head)
            .await
            .map_err(|_| unpriced())?;
        if value < required {
            return Err(Hold::Wait("fee_below_cost"));
        }
        Ok(())
    }
}

/// Why the engine did not send a sweep: its own delay, a revert in its simulation, or the RPC.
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
