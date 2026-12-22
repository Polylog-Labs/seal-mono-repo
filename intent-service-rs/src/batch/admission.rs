//! Admission of a batch slot: everything that can refuse it is checked before it is queued, so a
//! queued slot fails only by what the chain does later (a note spent first, a deadline passed,
//! Aave short of funds), and the pool skips such a slot without charging anyone.
//!
//! The submission is opened and checked as a direct one is (`relay::check`: the quote's terms,
//! context, scope, memo and fee), its proof's public values are read from the proof itself and
//! must be the ones sent, and `seal-stark batch-check` verifies the proof against the batch tag and
//! those terms. Its nullifiers must be unspent and held by no other slot; its root known to the
//! pool, or, under a `newRoot` quote, the pool's current root, which the engine then commits at
//! once, before a later note can change it (admission itself sends nothing), while today's root
//! commits no fee has paid for leave room in `rootCommitBudgetWei`. Its
//! deadline must leave the longest aggregation, four blocks and five minutes in the queue. A
//! refund must be able to settle before its deadline. An ETH payout to an address with code
//! must arrive within the gas the pool forwards (`host::eth_payout_arrives`).

use super::{
    Slot, Status, Statuses, host, pricing,
    prover::{self, Terms},
    settlement::Side,
    store::Store,
};
use crate::{
    config::Config,
    crypto,
    domain::{
        abi::SealPool,
        relay::{self, Checked, Route},
        stark::FeeKey,
    },
    runtime::direct,
    storage::journal,
    transport::{
        admission::{AdmissionError, Enqueue},
        rpc::{Head, Rpc, now},
    },
};
use alloy::primitives::{B256, U256};
use alloy_sol_types::SolCall;
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use zeroize::Zeroizing;

/// Montgomery's `R⁻¹ mod p` for KoalaBear: the proof stores public values as `x·2³² mod p`.
const MONTY_INVERSE: u64 = 1_057_030_144;
const P: u64 = 0x7f00_0001;

pub struct Admission {
    pub config: Config,
    pub rpc: Rpc,
    pub quote_key: [u8; 32],
    pub submission_key: crypto::SubmissionKeys,
    pub fee_key: FeeKey,
    pub store: Store,
    pub statuses: Statuses,
    /// Wakes the engine to commit a `newRoot` slot's root without waiting for the next block.
    pub wake: std::sync::Arc<tokio::sync::Notify>,
    /// The executor's load (`direct::Load`): a `newRoot` slot is refused once root commits no
    /// fee has paid for leave no room in `rootCommitBudgetWei` for its own.
    pub load: Option<direct::SharedLoad>,
    /// `seal-stark batch-check` runs at most `CHECKS` at a time: a flood of batch submissions
    /// waits, then is refused, and never takes the cores direct sends need.
    checks: tokio::sync::Semaphore,
}

/// Batch proofs checked at once.
const CHECKS: usize = 2;
/// How long a batch submission waits for a check before it is refused as over capacity.
const CHECK_WAIT_SECONDS: u64 = 10;

/// A refusal the API answers as a direct submission's.
fn refuse(error: AdmissionError) -> anyhow::Error {
    error.into()
}

/// Whether root commits no fee has paid for today (`direct::Load::root_commit_wei`) leave room in
/// `rootCommitBudgetWei` for one more at its signing cap. The executor rechecks with a
/// fresh gas estimate before signing.
pub(crate) fn root_commit_room(config: &Config, load: &direct::Load, head: &Head) -> bool {
    let Ok(budget) = crate::config::uint(&config.root_commit_budget_wei) else {
        return false;
    };
    let Ok(cap) = crate::config::uint(&config.max_fee_per_gas_wei) else {
        return false;
    };
    let commit =
        U256::from(config.root_commit_gas().0).saturating_mul(direct::sponsored_fee_cap(head, cap));
    load.root_commit_wei.saturating_add(commit) <= budget
}

/// The public values a postcard `ClientProof` ends with: a length of 76, then each value as four
/// little-endian bytes in Montgomery form. They are what the aggregate proves, so a slot whose
/// sent values differ from its proof's would fail the batch.
pub fn proof_values(proof: &[u8]) -> Option<Vec<u32>> {
    let tail = 1 + 76 * 4;
    let start = proof.len().checked_sub(tail)?;
    (proof[start] == 76).then(|| {
        proof[start + 1..]
            .chunks_exact(4)
            .map(|chunk| {
                let monty = u64::from(u32::from_le_bytes(chunk.try_into().unwrap()));
                ((monty * MONTY_INVERSE) % P) as u32
            })
            .collect()
    })
}

impl Admission {
    pub fn new(
        config: Config,
        rpc: Rpc,
        quote_key: [u8; 32],
        submission_key: crypto::SubmissionKeys,
        fee_key: FeeKey,
        store: Store,
        statuses: Statuses,
    ) -> Self {
        Self {
            config,
            rpc,
            quote_key,
            submission_key,
            fee_key,
            store,
            statuses,
            wake: Default::default(),
            load: None,
            checks: tokio::sync::Semaphore::new(CHECKS),
        }
    }

    /// Admits the submission `raw` (`input` parsed): its status, `queued`, or the one saved for
    /// the same submission before.
    pub async fn admit(&self, input: &Enqueue, raw: &Value) -> Result<Value> {
        let config = &self.config;
        let quote = &input.quote;
        ensure!(quote.route == Route::Batch, refuse(AdmissionError::Invalid));
        let id = journal::id(&quote.id).map_err(|_| refuse(AdmissionError::Invalid))?;
        let digest = direct::request_digest(raw)?;
        if let Some(saved) = self.saved(&id).await? {
            ensure!(saved.digest == digest, refuse(AdmissionError::Conflict));
            return Ok(saved.status_value());
        }
        quote
            .authenticate(config, &self.quote_key)
            .map_err(|_| refuse(AdmissionError::Invalid))?;
        input
            .envelope
            .parts()
            .map_err(|_| refuse(AdmissionError::Invalid))?;
        let id_hash = crypto::id_hash(&quote.id)?;
        let plaintext = self
            .submission_key
            .open_relay(&config.aad(&id_hash, "intent"), &input.envelope)
            .map(Zeroizing::new)
            .map_err(|_| refuse(AdmissionError::Invalid))?;
        let unframed = relay::unframe(&plaintext).map_err(|_| refuse(AdmissionError::Invalid))?;
        ensure!(
            serde_json::to_value(&unframed.submission.quote)? == serde_json::to_value(quote)?,
            refuse(AdmissionError::Invalid)
        );
        let deployment = relay::Deployment {
            chain_id: config.chain_id,
            pool: config.pool,
            relayer: config.executor,
            convert_adapter: config.convert_adapter,
        };
        let checked = relay::check(&unframed, &deployment, false)
            .map_err(|_| refuse(AdmissionError::Invalid))?;
        let [
            Checked::Transact {
                values,
                context,
                proof,
                memo,
                conversion: None,
            },
        ] = checked.as_slice()
        else {
            bail!(refuse(AdmissionError::Invalid));
        };
        ensure!(
            proof_values(proof).as_deref() == Some(values.values()),
            refuse(AdmissionError::Invalid)
        );
        // Room to wait in the queue, then for the longest aggregation and four blocks: a slot
        // is never admitted only to be released at the next block.
        let now = now();
        let horizon = config.batch.choice_seconds();
        ensure!(
            context.expiry >= now + config.batch.admission_seconds(),
            refuse(AdmissionError::SimulationFailed("Expired"))
        );
        // The proof itself, against the batch tag and the quote's terms.
        let fee_note = quote
            .fee_note
            .as_ref()
            .map(|note| (note.pre.to_string(), quote.fee.clone()));
        let terms = Terms {
            chain_id: config.chain_id,
            pool: config.pool,
            position: quote.fee_position,
            expiry: context.expiry,
            relayer: context.relayer,
            recipient: Some(context.recipient).filter(|r| !r.is_zero()),
            fee: context.fee.to_string(),
            memo_hash: context.memo_hash,
            hint: context.hint,
            public_out: values.public_out().to_string(),
            fee_note,
        };
        let file = tempfile::NamedTempFile::new()?;
        std::fs::write(file.path(), proof)?;
        let _check = tokio::time::timeout(
            std::time::Duration::from_secs(CHECK_WAIT_SECONDS),
            self.checks.acquire(),
        )
        .await
        .map_err(|_| refuse(AdmissionError::Capacity))?
        .map_err(|_| refuse(AdmissionError::Capacity))?;
        let nullifiers = prover::check(config, file.path(), &terms)
            .await
            .map_err(|error| {
                direct::log(
                    "batch slot refused",
                    json!({"slot":id,"reason":"batch_check","error":error.to_string()}),
                );
                refuse(AdmissionError::Invalid)
            })?;
        ensure!(
            nullifiers == values.nullifiers(),
            refuse(AdmissionError::Invalid)
        );
        // The chain: unspent inputs and a root the pool knows, or will once committed.
        let head = self
            .rpc
            .head(config)
            .await
            .map_err(|_| refuse(AdmissionError::RpcUnavailable))?;
        for nullifier in nullifiers {
            let spent: bool = self
                .read(SealPool::nullifierSpentCall(nullifier), &head)
                .await?;
            ensure!(
                !spent,
                refuse(AdmissionError::SimulationFailed("NullifierSpent"))
            );
        }
        let root = values.root();
        let mut commit = false;
        let known: bool = self.read(SealPool::knownRootCall { root }, &head).await?;
        if !known {
            let current: B256 = self.read(SealPool::currentRootCall {}, &head).await?;
            ensure!(
                current == root,
                refuse(AdmissionError::SimulationFailed("UnknownRoot"))
            );
            if !quote.new_root {
                return Ok(
                    json!({"state":"invalid","route":"batch","reason":"root_fee_unpaid","message":relay::ROOT_FEE_UNPAID}),
                );
            }
            // Its root is committed at once, and paid for only if the slot settles: today's
            // unpaid commits must leave room for this one.
            if let Some(load) = &self.load {
                let load = *load.lock().unwrap();
                if !root_commit_room(config, &load, &head) {
                    direct::log(
                        "batch slot refused",
                        json!({"slot":id,"reason":"root_commit_budget"}),
                    );
                    bail!(refuse(AdmissionError::Capacity));
                }
            }
            commit = true;
        }
        let refund_at = if values.refund() {
            ensure!(
                known,
                refuse(AdmissionError::SimulationFailed("RefundTooEarly"))
            );
            let at: U256 = self.read(SealPool::rootTimeCall(root), &head).await?;
            let delay: U256 = self.read(SealPool::REFUND_DELAYCall {}, &head).await?;
            let at = u64::try_from(at.saturating_add(delay)).unwrap_or(u64::MAX);
            ensure!(
                at.saturating_add(horizon) <= context.expiry,
                refuse(AdmissionError::SimulationFailed("RefundTooEarly"))
            );
            at
        } else {
            0
        };
        let public = !values.public_out().is_zero();
        let position = config
            .positions
            .iter()
            .find(|position| position.id == quote.fee_position)
            .ok_or_else(|| refuse(AdmissionError::Invalid))?;
        let pays_eth = quote.operation == "withdraw" && position.token.is_zero();
        let slot = Slot {
            id: id.clone(),
            digest,
            quote: quote.clone(),
            status: Status::Queued,
            reason: None,
            nullifiers,
            root,
            refund_at,
            aave: public && values.position() >> 160 == U256::from(1),
            eth_payout_shares: pays_eth.then(|| values.public_out()),
            commit,
            root_commit: None,
            commitments: values.commitments(),
            admitted_block: head.number,
            payout_gas: if public {
                pricing::payout_gas(&quote.operation, position)
            } else {
                0
            },
            failures: 0,
            certified: false,
            fee_note: quote.fee_note.as_ref().map(|_| {
                (
                    hex::encode(values.commitments()[2]),
                    self.fee_key
                        .ledger_row(&quote.id, quote.fee_position, &quote.fee)
                        .to_string(),
                )
            }),
            side: Side {
                recipient: context.recipient,
                relayer: context.relayer,
                fee: context.fee.to_string(),
                memo_hash: context.memo_hash,
                hint: context.hint,
                expiry: context.expiry,
            },
            batch: None,
            transaction_hash: None,
            admitted_at: now,
            finished_at: None,
        };
        if pays_eth
            && !host::eth_payout_arrives(config, &self.rpc, &head, &slot)
                .await
                .map_err(|_| refuse(AdmissionError::RpcUnavailable))?
        {
            return Ok(
                json!({"state":"invalid","route":"batch","reason":"payout_refused","message":relay::ETH_PAYOUT_REFUSED}),
            );
        }
        ensure!(
            !self.store.reserved(&nullifiers).await?,
            refuse(AdmissionError::InputsReserved)
        );
        if let Some(saved) = self
            .store
            .admit(&slot, proof, memo)
            .await
            .map_err(|error| {
                if error.is::<AdmissionError>() {
                    error
                } else {
                    refuse(AdmissionError::StorageUnavailable)
                }
            })?
        {
            ensure!(
                saved.digest == slot.digest,
                refuse(AdmissionError::Conflict)
            );
            return Ok(saved.status_value());
        }
        self.statuses
            .write()
            .await
            .insert(id.clone(), slot.status_value());
        direct::log(
            "batch slot queued",
            json!({"slot":id,"operation":quote.operation,"deadline":context.expiry,"commit":commit}),
        );
        if commit {
            self.wake.notify_one();
        }
        Ok(slot.status_value())
    }

    async fn saved(&self, id: &str) -> Result<Option<Slot>> {
        self.store
            .get(id)
            .await
            .map_err(|_| refuse(AdmissionError::StorageUnavailable))
    }

    async fn read<C: SolCall>(&self, call: C, head: &Head) -> Result<C::Return> {
        self.rpc
            .call(self.config.pool, call, head)
            .await
            .map_err(|_| refuse(AdmissionError::RpcUnavailable))
    }
}
