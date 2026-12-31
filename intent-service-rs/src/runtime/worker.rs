use super::super::{
    config::{Config, uint},
    crypto,
    domain::{
        abi::{ConvertAdapter, SealPool},
        market,
        quote::{self, Quote, add, muldiv},
        relay,
        stark::FeeKey,
    },
    transport::{
        admission::{AdmissionError, Enqueue},
        rpc::{self, Head, Rpc, Simulation, SimulationRevert, number, quantity},
    },
};
use crate::storage::progress;
use alloy::{
    consensus::{
        SignableTransaction, Transaction, TxEip1559, TxEnvelope, transaction::SignerRecoverable,
    },
    eips::{Decodable2718, Encodable2718},
    primitives::{Address, B256, Bytes, TxKind, U256, keccak256},
    signers::{SignerSync, local::Secp256k1Signer},
    sol_types::SolCall,
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::json;
use std::{env, str::FromStr};
use zeroize::Zeroizing;

pub struct Worker {
    pub config: Config,
    pub rpc: Rpc,
    pub db: deadpool_postgres::Pool,
    pub quote_key: [u8; 32],
    pub submission_key: crypto::SubmissionKeys,
    pub fee_key: FeeKey,
    pub signer: Option<Secp256k1Signer>,
}

/// EIP-7825 execution cap. The Sepolia batch settlement can also reserve state
/// gas under EIP-8037. See `batch::host::gas_ceiling`.
pub(crate) const MAX_TRANSACTION_GAS: u64 = 1 << 24;

/// Pad the successful simulation within the operator's priced envelope.
fn execution_gas(estimate: u64, budget: u64, headroom_bps: u64) -> Result<Option<u64>> {
    let budget = budget.min(MAX_TRANSACTION_GAS);
    if estimate > budget {
        return Ok(None);
    }
    let padded: u64 = muldiv(
        U256::from(estimate),
        U256::from(headroom_bps),
        U256::from(10000),
        true,
    )?
    .try_into()?;
    Ok(Some(padded.min(budget)))
}

// The simple service keeps its nonce, budget and exact signed bytes in a local
// encrypted journal. These commands never open a database or broadcast before
// the caller has durably saved the returned transaction.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectInput {
    pub enqueue: Enqueue,
    pub next_nonce: u64,
    pub outstanding_wei: String,
    pub daily_spent_wei: String,
}

pub async fn evaluate_direct(
    config: &Config,
    rpc: &Rpc,
    input: DirectInput,
    quote_key: &[u8; 32],
    submission_key: &crypto::SubmissionKeys,
    fee_key: &FeeKey,
    signer: Option<&Secp256k1Signer>,
) -> Result<serde_json::Value> {
    let budget = (
        input.next_nonce,
        input.outstanding_wei.clone(),
        input.daily_spent_wei.clone(),
    );
    // Boxed: the engine's futures are deep, and this one is large.
    let prepared = match Box::pin(prepare_direct(
        config,
        rpc,
        input.enqueue,
        quote_key,
        submission_key,
        None,
    ))
    .await?
    {
        Evaluated::Ready(prepared) => prepared,
        Evaluated::Decided(decision) => return Ok(decision),
    };
    let mut decision = Box::pin(sign_call(
        config,
        rpc,
        &prepared,
        SigningBudget {
            next_nonce: budget.0,
            outstanding_wei: budget.1,
            daily_spent_wei: budget.2,
        },
        quote_key,
        signer,
    ))
    .await?;
    decision["nullifiers"] = json!(prepared.nullifiers);
    if config.lane_reservations
        && matches!(decision["state"].as_str(), Some("signed" | "commit_root"))
    {
        decision["laneKeys"] = json!(prepared.lane_keys);
    }
    if decision["state"] == "signed" {
        if let Some(credit) =
            crate::storage::journal::earnings::Credit::from_quote(config, &prepared.quote)
        {
            decision["tokenFee"] = json!(credit);
        }
        decision["feeCommitment"] = json!(prepared.fee_commitment.map(hex::encode));
        decision["feePayload"] = json!(prepared.fee_payload(fee_key));
        if !prepared.memos.is_empty() {
            decision["transferPayloads"] = json!(prepared.memos);
        }
        if let Some(follow_up) = &prepared.follow_up {
            decision["followUp"] =
                json!({"kind":"consolidate","data":follow_up,"memo":prepared.follow_up_memo});
        }
    }
    Ok(decision)
}

/// A relayed submission checked and its first transaction simulated at `head`, not yet signed.
pub struct Prepared {
    pub quote: Quote,
    pub to: Address,
    pub data: Bytes,
    pub head: Head,
    pub simulated: Simulation,
    /// Gas the fee check prices: the transaction's, plus a consolidation's that follows it.
    pub priced_gas: u64,
    /// The inputs' nullifiers, tagged with this instance's submission key.
    pub nullifiers: Vec<String>,
    /// What executor lanes sharing a database reserve (`lane_key`).
    pub lane_keys: Vec<String>,
    /// Output 2 when it is this relayer's fee note.
    pub fee_commitment: Option<[u8; 32]>,
    /// The memos of the submission's actions, in hex: the memo store keeps them once mined.
    pub memos: Vec<String>,
    /// A consolidation's calldata, sent once the transact that pays for it is included.
    pub follow_up: Option<Bytes>,
    pub follow_up_memo: Option<String>,
    /// The first action proves against the pool's current root, not yet committed (`newRoot`).
    pub commits_root: bool,
}
impl Prepared {
    /// The fee note's ledger row (`FeeKey::ledger_row`), as the journal keeps it.
    pub fn fee_payload(&self, fee_key: &FeeKey) -> Option<String> {
        self.fee_commitment?;
        Some(
            fee_key
                .ledger_row(&self.quote.id, self.quote.fee_position, &self.quote.fee)
                .to_string(),
        )
    }
}
pub enum Evaluated {
    Ready(Box<Prepared>),
    /// Deferred, rejected or invalid, before anything is signed.
    Decided(serde_json::Value),
}

/// Whether proofs are verified natively before anything is simulated. Unit tests run the engine on
/// consistent placeholder proofs (as `tests::relay_wire` builds them); `domain::stark` tests the
/// verifier on real ones, and the Anvil fork test runs the whole path.
const VERIFY_PROOFS: bool = !cfg!(test);

/// The calldata of a checked action.
fn calldata(action: &relay::Checked) -> Bytes {
    let words = |values: &[u32]| values.iter().map(|v| U256::from(*v)).collect::<Vec<_>>();
    match action {
        relay::Checked::Transact {
            values,
            context,
            proof,
            conversion: Some(conversion),
            ..
        } => ConvertAdapter::convertCall {
            proof: Bytes::copy_from_slice(proof),
            pv: words(values.values()).try_into().expect("76 values"),
            relayer: context.relayer,
            fee: context.fee,
            toPosition: conversion.to_position,
            ownerPrecommitment: conversion.owner_precommitment,
            memoHash: context.memo_hash,
            hint: context.hint,
            expiry: U256::from(context.expiry),
        }
        .abi_encode()
        .into(),
        relay::Checked::Transact {
            values,
            context,
            proof,
            ..
        } => SealPool::transactCall {
            proof: Bytes::copy_from_slice(proof),
            pv: words(values.values()).try_into().expect("76 values"),
            recipient: context.recipient,
            relayer: context.relayer,
            fee: context.fee,
            actionHash: context.action_hash,
            memoHash: context.memo_hash,
            hint: context.hint,
            expiry: U256::from(context.expiry),
        }
        .abi_encode()
        .into(),
        relay::Checked::Consolidate {
            values,
            context,
            proof,
            ..
        } => SealPool::consolidateCall {
            proof: Bytes::copy_from_slice(proof),
            pv: words(values.values()).try_into().expect("93 values"),
            relayer: context.relayer,
            memoHash: context.memo_hash,
            hint: context.hint,
            expiry: U256::from(context.expiry),
        }
        .abi_encode()
        .into(),
    }
}

/// Opens, checks and simulates one relayed submission: everything `evaluate_direct` does before
/// it signs. The proofs are verified natively (`seal_core::verify`) and every action's context
/// and scope are checked against the quote (`relay::check`). Each proves against a committed root,
/// or against the pool's current root: only under a quote that priced its commit (`newRoot`), and
/// a consolidation's pair names one root. Such a root is simulated committed inline, but the
/// engine commits it first and signs once the pool knows it (`Prepared::commits_root`). Any other
/// root is refused as the contract would (`UnknownRoot`), so the client proves again.
pub async fn prepare_direct(
    config: &Config,
    rpc: &Rpc,
    enqueue: Enqueue,
    quote_key: &[u8; 32],
    submission_key: &crypto::SubmissionKeys,
    batch_head: Option<&Head>,
) -> Result<Evaluated> {
    progress::report("processing").await;
    let invalid = || Evaluated::Decided(json!({"state":"invalid","reason":"invalid_intent"}));
    if enqueue
        .quote
        .authenticate_for_signing(config, quote_key)
        .is_err()
        || enqueue.envelope.parts().is_err()
    {
        return Ok(invalid());
    }
    let id = crypto::id_hash(&enqueue.quote.id)?;
    let Ok(plaintext) = submission_key
        .open_relay(&config.aad(&id, "intent"), &enqueue.envelope)
        .map(Zeroizing::new)
    else {
        return Ok(invalid());
    };
    let Ok(unframed) = relay::unframe(&plaintext) else {
        return Ok(invalid());
    };
    if serde_json::to_value(&unframed.submission.quote)? != serde_json::to_value(&enqueue.quote)? {
        return Ok(invalid());
    }
    let deployment = relay::Deployment {
        chain_id: config.chain_id,
        pool: config.pool,
        relayer: config.executor,
        convert_adapter: config.convert_adapter,
    };
    let Ok(checked) = relay::check(&unframed, &deployment, VERIFY_PROOFS) else {
        return Ok(invalid());
    };
    progress::report("picked_up").await;
    let head = if let Some(head) = batch_head {
        head.clone()
    } else {
        let head = rpc
            .head(config)
            .await
            .map_err(|_| AdmissionError::RpcUnavailable)?;
        rpc.verify_deployment(config, &head)
            .await
            .map_err(|_| AdmissionError::DeploymentUnavailable)?;
        head
    };
    if !enqueue.quote.has_direct_window(head.timestamp)? {
        return Ok(Evaluated::Decided(
            json!({"state":"rejected","reason":"expired"}),
        ));
    }
    let all: Vec<[u8; 32]> = checked
        .iter()
        .flat_map(relay::Checked::nullifiers)
        .filter(|n| !n.is_zero())
        .map(|n| n.0)
        .collect();
    let nullifiers: Vec<String> = all.iter().map(|n| submission_key.mac(n)).collect();
    // What executor lanes sharing a database reserve: the same for every lane, unlike
    // `nullifiers`, which each instance tags with its own key.
    let lane_keys: Vec<String> = all.iter().map(|n| lane_key(config, n)).collect();
    // Whether the first action needs the executor to commit the current root first.
    let mut commits = false;
    for (index, action) in checked.iter().enumerate() {
        let root = action.root();
        let known = rpc
            .call(config.pool, SealPool::knownRootCall { root }, &head)
            .await
            .map_err(|_| AdmissionError::RpcUnavailable)?;
        if known {
            continue;
        }
        let current = rpc
            .call(config.pool, SealPool::currentRootCall {}, &head)
            .await
            .map_err(|_| AdmissionError::RpcUnavailable)?;
        // A leaf landed since the proof (or its pair's first action names another root, whose
        // inserts leave this one behind): the client proves again against the new current root.
        if current != root || index > 0 && checked[0].root() != root {
            return Err(AdmissionError::SimulationFailed("UnknownRoot").into());
        }
        if !enqueue.quote.new_root {
            return Ok(Evaluated::Decided(
                json!({"state":"invalid","reason":"root_fee_unpaid","message":relay::ROOT_FEE_UNPAID}),
            ));
        }
        commits |= index == 0;
    }
    let first = &checked[0];
    let target = config.transaction_target(&enqueue.quote.operation)?;
    let data = calldata(first);
    progress::report("simulating").await;
    let at = &head;
    let simulate = |to, data: Bytes| async move {
        match rpc.simulate(config, to, &data, at, 1).await {
            Ok(simulated) => Ok(simulated),
            Err(e) if e.is::<SimulationRevert>() => Err(AdmissionError::SimulationFailed(
                e.downcast_ref::<SimulationRevert>().unwrap().0,
            )
            .into()),
            Err(_) => Err(anyhow::Error::from(AdmissionError::RpcUnavailable)),
        }
    };
    let simulated = simulate(target, data.clone()).await?;
    let mut priced_gas = simulated.gas_used;
    // A consolidation is independent of the transact that pays for it, so it is simulated now
    // and its gas priced with the transact's; it is sent once that transact is mined.
    let follow_up = match checked.get(1) {
        Some(action) => {
            let data = calldata(action);
            let mut gas = simulate(config.pool, data.clone()).await?.gas_used;
            // Simulated before the first action lands, the consolidation commits the shared root
            // too; mined after it, it finds the root committed. Its commit is priced once.
            if commits {
                gas = gas.saturating_sub(config.root_commit_gas().0);
            }
            priced_gas = priced_gas.saturating_add(gas);
            Some(data)
        }
        None => None,
    };
    let fee_commitment = match first {
        relay::Checked::Transact { values, .. } if enqueue.quote.fee_note.is_some() => {
            Some(values.commitments()[2].0)
        }
        _ => None,
    };
    // The first action's memo; a follow-up's is kept once the follow-up is mined.
    let memos = vec![format!("0x{}", hex::encode(first.memo().1))];
    Ok(Evaluated::Ready(Box::new(Prepared {
        quote: enqueue.quote,
        to: target,
        data,
        head,
        simulated,
        priced_gas,
        nullifiers,
        lane_keys,
        fee_commitment,
        follow_up_memo: checked
            .get(1)
            .map(|action| format!("0x{}", hex::encode(action.memo().1))),
        memos: memos.into_iter().take(1).collect(),
        follow_up,
        commits_root: commits,
    })))
}

/// A note's key in `seal_lanes.reservations`: one digest per chain, pool and nullifier.
pub(crate) fn lane_key(config: &Config, nullifier: &[u8; 32]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(format!(
        "seal.lane-reservation|{}|{}|{}",
        config.chain_id,
        config.pool.to_string().to_lowercase(),
        hex::encode(nullifier)
    )))
}

struct SigningBudget {
    next_nonce: u64,
    outstanding_wei: String,
    daily_spent_wei: String,
}

// Base Denim produces a block every 200 ms. Keep the four-second window
// two Base blocks used to give a proof simulation and the signing checks.
// A lagging endpoint cannot vouch for a snapshot it has not reached.
fn signing_snapshot_current(chain_id: u64, simulated: u64, latest: u64) -> bool {
    let max_lag = if chain_id == 8453 { 20 } else { 2 };
    latest
        .checked_sub(simulated)
        .is_some_and(|lag| lag <= max_lag)
}

async fn sign_call(
    config: &Config,
    rpc: &Rpc,
    prepared: &Prepared,
    budget: SigningBudget,
    quote_key: &[u8; 32],
    signer: Option<&Secp256k1Signer>,
) -> Result<serde_json::Value> {
    let deferred = |reason: &str| json!({"state":"deferred","reason":reason});
    let q = &prepared.quote;
    let priced_gas = prepared.priced_gas;
    // Signed with the tip the quote charged, under the gas-price cap.
    let Ok(head) = &quote::signing_head(config, q, &prepared.head) else {
        return Ok(deferred("gas_price_limit"));
    };
    if !q.has_direct_window(head.timestamp)? {
        return Ok(json!({"state":"rejected","reason":"expired"}));
    }
    let estimate = prepared.simulated.estimate;
    let gas_budget = quote::gas_budget(config, q)?;
    let Some(gas) = execution_gas(estimate, gas_budget, config.gas_headroom_bps)? else {
        let mut decision = deferred("gas_limit");
        decision["gasEstimate"] = json!(estimate);
        decision["gasBudget"] = json!(gas_budget);
        decision["operation"] = json!(q.operation);
        return Ok(decision);
    };
    // Only sign the next executable nonce. A pending transaction, or a locally
    // reserved nonce missing from this RPC's mempool, must be recovered first.
    let (latest, pending) = rpc.executor_nonces(config, head).await?;
    if config.mode != "simulate" && (budget.next_nonce > latest || pending > latest) {
        let mut decision = deferred("executor_nonce_gap");
        decision["blockingNonce"] = json!(latest);
        decision["nextNonce"] = json!(budget.next_nonce.max(pending));
        return Ok(decision);
    }
    if config.pause_signing {
        return Ok(deferred("signing_paused"));
    }
    if config.mode == "simulate" {
        return Ok(json!({"state":"rejected","reason":"simulation_complete"}));
    }
    let Ok(cost) = economics(config, rpc, q, head, priced_gas, gas).await else {
        return Ok(deferred("not_profitable_or_pricing_unavailable"));
    };
    let balance = quantity(
        &rpc.request("eth_getBalance", json!([config.executor, "pending"]))
            .await?,
    )?;
    if balance < add(cost, uint(&budget.outstanding_wei)?)? {
        return Ok(deferred("insufficient_balance"));
    }
    if add(cost, uint(&budget.daily_spent_wei)?)? > uint(&config.daily_budget_wei)? {
        return Ok(deferred("daily_budget"));
    }
    // A production request may have arrived while this Sepolia intent was in simulation.
    if super::priority::waiting() {
        return Ok(deferred("production_busy"));
    }
    let nonce = latest;
    ensure!(nonce < u64::MAX, "Nonce overflow");
    rpc.canonical(head).await?;
    let latest_block = number(&rpc.request("eth_blockNumber", json!([])).await?)?;
    if !signing_snapshot_current(config.chain_id, head.number, latest_block) {
        // The proof passed validation. Keep it unsigned in the normal retry
        // queue so the engine simulates and prices it again at a fresh head.
        return Ok(deferred("stale_signing_snapshot"));
    }
    q.authenticate_for_signing(config, quote_key)?;
    ensure!(
        q.has_direct_window(head.timestamp)?,
        "Quote too close to expiry"
    );
    let signer = signer.ok_or_else(|| anyhow::anyhow!("Executor key missing"))?;
    ensure!(signer.address() == config.executor, "Executor mismatch");
    // The pool has to know the root before any spend bytes are signed. Still run the
    // signing checks above so the relayer only commits for an otherwise ready spend.
    if prepared.commits_root {
        return Ok(json!({"state":"commit_root","cost":cost.to_string(),"operation":q.operation}));
    }
    let tx = TxEip1559 {
        chain_id: config.chain_id,
        nonce,
        gas_limit: gas,
        max_fee_per_gas: head.max_fee.try_into()?,
        max_priority_fee_per_gas: head.priority.try_into()?,
        to: TxKind::Call(prepared.to),
        input: prepared.data.clone(),
        ..Default::default()
    };
    let signature = signer.sign_hash_sync(&tx.signature_hash())?;
    let raw = tx.into_signed(signature).encoded_2718();
    progress::report("executing").await;
    Ok(
        json!({"state":"signed","raw":format!("0x{}",hex::encode(&raw)),"hash":keccak256(&raw),
        "nonce":nonce,"cost":cost.to_string(),"signedAt":rpc::now(),"quote":q,"gas":gas,"pricedGas":priced_gas}),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectSigned {
    pub raw: String,
    pub quote: Quote,
    pub cost: String,
    /// Gas the fee check priced (`Prepared::priced_gas`), absent in records of an earlier form.
    #[serde(default)]
    pub priced_gas: Option<u64>,
}
pub async fn recover_direct(
    config: &Config,
    rpc: &Rpc,
    saved: DirectSigned,
    quote_key: &[u8; 32],
) -> Result<serde_json::Value> {
    recover_direct_with_policy(config, rpc, saved, quote_key, false).await
}

/// Receipt-only recovery never rebroadcasts a rejected intent's signed bytes.
pub(crate) async fn recover_direct_with_policy(
    config: &Config,
    rpc: &Rpc,
    saved: DirectSigned,
    quote_key: &[u8; 32],
    receipt_only: bool,
) -> Result<serde_json::Value> {
    saved.quote.authenticate_retry(config, quote_key)?;
    let raw = crypto::decode(&saved.raw)?;
    let mut remaining = raw.as_slice();
    let tx = TxEnvelope::decode_2718(&mut remaining)?;
    ensure!(
        remaining.is_empty()
            && tx.chain_id() == Some(config.chain_id)
            && tx.to() == Some(config.transaction_target(&saved.quote.operation)?)
            && tx.value().is_zero()
            && tx.recover_signer()? == config.executor,
        "Signed transaction mismatch"
    );
    let hash = keccak256(&raw);
    let head = rpc.head(config).await?;
    rpc.verify_deployment(config, &head).await?;
    if let Some(receipt) = transaction_receipt(config, rpc, hash, &head).await? {
        return Ok(receipt);
    }
    // Receipt-only callers must not rebroadcast a rejected intent.
    if receipt_only {
        return Ok(json!({"state":"receipt_pending","hash":hash}));
    }
    if !saved.quote.has_direct_window(head.timestamp)? {
        return Ok(json!({"state":"rejected","reason":"expired","hash":hash}));
    }
    saved.quote.authenticate(config, quote_key)?;
    ensure!(config.mode != "simulate", "Simulation cannot broadcast");
    let simulated = match rpc
        .simulate(
            config,
            config.transaction_target(&saved.quote.operation)?,
            tx.input(),
            &head,
            1,
        )
        .await
    {
        Ok(simulated) => simulated,
        Err(error) if error.is::<SimulationRevert>() => {
            let reason = error.downcast_ref::<SimulationRevert>().unwrap().0;
            rpc.canonical(&head).await?;
            return Ok(
                json!({"state":"rejected","reason":"simulation_failed","contractError":reason,"hash":hash}),
            );
        }
        Err(_) => return Err(AdmissionError::RpcUnavailable.into()),
    };
    // The cap signing would set now with the transaction's own tip must still fit its cap.
    let mut head = quote::with_tip(
        &head,
        U256::from(tx.max_priority_fee_per_gas().unwrap_or_default()),
    )?;
    ensure!(
        head.max_fee <= U256::from(tx.max_fee_per_gas()),
        "Signed fee cap too low"
    );
    ensure!(
        simulated.estimate <= tx.gas_limit(),
        "Signed gas limit too low"
    );
    head.max_fee = U256::from(tx.max_fee_per_gas());
    let priced = saved
        .priced_gas
        .unwrap_or(simulated.gas_used)
        .max(simulated.gas_used);
    let cost = economics(config, rpc, &saved.quote, &head, priced, tx.gas_limit()).await?;
    ensure!(cost <= uint(&saved.cost)?, "Reserved budget exceeded");
    rpc.canonical(&head).await?;
    progress::report("executing").await;
    if !saved.quote.has_direct_window(head.timestamp)? {
        return Ok(json!({"state":"rejected","reason":"expired","hash":hash}));
    }
    let result = super::submitter::send(config, rpc, &saved.raw).await;
    let seen = match result {
        Ok(value) => value
            .as_str()
            .is_some_and(|h| h.eq_ignore_ascii_case(&format!("{hash:#x}"))),
        Err(_) => !rpc
            .request("eth_getTransactionByHash", json!([hash]))
            .await?
            .is_null(),
    };
    Ok(json!({"state":if seen {"broadcast"} else {"signed"},"hash":hash}))
}
pub(crate) async fn transaction_receipt(
    config: &Config,
    rpc: &Rpc,
    hash: B256,
    head: &Head,
) -> Result<Option<serde_json::Value>> {
    let receipt = rpc
        .request("eth_getTransactionReceipt", json!([hash]))
        .await?;
    if !receipt.is_null() {
        ensure!(
            receipt["transactionHash"]
                .as_str()
                .is_some_and(|h| h.eq_ignore_ascii_case(&format!("{hash:#x}"))),
            "Wrong receipt"
        );
        let success = number(&receipt["status"])?;
        ensure!(success <= 1, "Invalid receipt status");
        let block = number(&receipt["blockNumber"])?;
        let canonical = rpc
            .request(
                "eth_getBlockByNumber",
                json!([receipt["blockNumber"], false]),
            )
            .await?;
        let mut confirmed = head.number >= block.saturating_add(config.confirmations - 1)
            && canonical["hash"] == receipt["blockHash"];
        if confirmed && [1, 8453].contains(&config.chain_id) {
            confirmed = number(
                &rpc.request("eth_getBlockByNumber", json!(["finalized", false]))
                    .await?["number"],
            )? >= block;
        }
        let mut status = json!({"state":if confirmed {"confirmed"} else {"broadcast"},"hash":hash,"success":success==1,"included":canonical["hash"] == receipt["blockHash"]});
        // What it cost: the journal replaces the reservation with this once it is confirmed.
        if let Some(fee) = rpc::receipt_fee(config.chain_id, &receipt) {
            status["feeWei"] = json!(fee.to_string());
        }
        return Ok(Some(status));
    }
    Ok(None)
}

impl Worker {
    pub fn signer(config: &Config) -> Result<Option<Secp256k1Signer>> {
        if config.mode == "simulate" {
            return Ok(None);
        }
        let signer = Secp256k1Signer::from_str(&env::var("SEAL_EXECUTOR_PRIVATE_KEY")?)?;
        ensure!(signer.address() == config.executor, "Executor key mismatch");
        Ok(Some(signer))
    }
    pub fn validate_keys(&self) -> Result<()> {
        ensure!(
            self.submission_key.public().prefixed() == self.config.submission_key,
            "Worker submission key mismatch"
        );
        Ok(())
    }
}

/// What a quote's fee is worth to the relayer at `head`, in wei: the tokens it pays, valued by the
/// oracle (Sepolia's reference prices for test tokens), or what its fee shares redeem for.
pub(crate) async fn revenue(
    config: &Config,
    rpc: &Rpc,
    quote: &Quote,
    head: &Head,
) -> Result<U256> {
    let position = config
        .positions
        .iter()
        .find(|position| position.id == quote.fee_position)
        .context("Unsupported fee asset")?;
    let asset = config
        .assets
        .get(&position.token)
        .context("Unsupported fee asset")?;
    let fee = uint(&quote.fee)?;
    let amount = if quote::token_fee(&quote.operation) {
        fee
    } else {
        // The relayer later spends these shares. They are worth what the pool would redeem them
        // for now.
        rpc.call(
            config.pool,
            SealPool::previewRedeemCall {
                id: quote.fee_position(),
                shares: fee,
            },
            head,
        )
        .await?
    };
    let native = position.token.is_zero();
    value_wei(config, rpc, asset, native, amount, head).await
}

/// What `amount` of `asset`'s token is worth to the relayer at `head`, in wei: valued by the
/// oracle (Sepolia's reference prices for test tokens), or at par for WETH.
pub(crate) async fn value_wei(
    config: &Config,
    rpc: &Rpc,
    asset: &crate::config::Asset,
    native: bool,
    amount: U256,
    head: &Head,
) -> Result<U256> {
    let revenue = if config.chain_id == 11155111 && config.mode == "test-subsidy" {
        // Mintable Sepolia assets have no realizable revenue. Apply the same
        // coverage gate using fresh reference prices, without a subsidy bypass.
        market::testnet_revenue(
            asset
                .symbol
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("Missing testnet reference symbol"))?,
            amount,
            asset.decimals,
        )
        .await?
    } else if asset.native_wrapped || native {
        amount
    } else {
        let token = rpc.price(&asset.usd, head).await?;
        let native = rpc.price(&config.native_usd, head).await?;
        let usd = muldiv(
            amount,
            token,
            U256::from(10).pow(U256::from(asset.decimals)),
            false,
        )?;
        muldiv(usd, U256::from(10).pow(U256::from(18)), native, false)?
    };
    Ok(revenue)
}

/// Prices a transaction about to be signed or broadcast. Returns its cost at the signing cap, `gas`
/// times the cap plus Base's L1 data and operator fees, which the transaction and daily budgets
/// reserve. Outside simulation and Sepolia sponsorship, the fee must also cover the simulated
/// cost: `gas_used`, the gas the simulation says the call uses (`Simulation::gas_used`, not the
/// padded `eth_estimateGas` limit), at the next block's base fee plus the tip it is signed with
/// (the head's), the share of the fee note's claim, and the profit floor, as the quote priced
/// them. The quote charged measured gas with its allowance (`MEASURED_GAS_ALLOWANCE_BPS`), so
/// real contracts using somewhat more than the measurement still sign; a price rise the markup
/// absorbs still signs too. Beyond either the action waits: the relayer never signs at a loss.
pub(crate) async fn economics(
    config: &Config,
    rpc: &Rpc,
    quote: &Quote,
    head: &Head,
    gas_used: u64,
    gas: u64,
) -> Result<U256> {
    let (execution, l1, operator) = rpc.costs(config, head, gas, config.unsigned_bytes).await?;
    let cost = add(add(execution, l1)?, operator)?;
    ensure!(
        cost <= uint(&config.max_transaction_wei)?,
        "Transaction budget exceeded"
    );
    if config.subsidize_testnet_gas {
        ensure!(
            config.chain_id == 11155111 && config.mode == "test-subsidy",
            "Gas sponsorship requires Sepolia test-subsidy mode"
        );
        // Test tokens have no realizable revenue. The operator sponsors gas
        // without depending on reference-price availability or fee coverage.
        // Callers still enforce simulation, deadlines, balance and daily budgets.
        return Ok(cost);
    }
    if config.mode != "simulate" {
        let revenue = revenue(config, rpc, quote, head).await?;
        // The price the quote charges now, with the tip this transaction is signed with.
        let price = quote::gas_price(head).price()?;
        let simulated = quote::network_cost(
            config,
            rpc,
            head,
            price,
            &quote.operation,
            quote.batch_size(),
            gas_used,
        )
        .await?
        .total()?;
        ensure!(
            revenue >= add(simulated, uint(&config.minimum_profit_wei)?)?,
            "Not profitable at current prices"
        );
    }
    Ok(cost)
}

#[cfg(test)]
mod gas_envelope_tests {
    use super::{execution_gas, signing_snapshot_current};

    #[test]
    fn signing_snapshot_bounds_follow_base_block_time() {
        assert!(signing_snapshot_current(8453, 100, 120));
        assert!(!signing_snapshot_current(8453, 100, 121));
        for chain in [1, 11_155_111, 31337] {
            assert!(signing_snapshot_current(chain, 100, 102));
            assert!(!signing_snapshot_current(chain, 100, 103));
        }
        assert!(!signing_snapshot_current(8453, 100, 99));
    }

    #[test]
    fn headroom_fits_the_priced_budget_without_deferring_a_simulated_transaction() {
        assert_eq!(
            execution_gas(2_700_000, 3_000_000, 12500).unwrap(),
            Some(3_000_000)
        );
        assert_eq!(
            execution_gas(2_000_000, 3_000_000, 12500).unwrap(),
            Some(2_500_000)
        );
        assert_eq!(execution_gas(3_000_001, 3_000_000, 12500).unwrap(), None);
        assert_eq!(
            execution_gas(3_000_000, 3_000_000, 12500).unwrap(),
            Some(3_000_000)
        );
        // A 20M budget still signs within the per-transaction cap.
        let cap = super::MAX_TRANSACTION_GAS;
        assert_eq!(
            execution_gas(14_000_000, 20_000_000, 12500).unwrap(),
            Some(cap)
        );
        assert_eq!(execution_gas(cap + 1, 20_000_000, 12500).unwrap(), None);
    }
}
