//! The batch route's transactions (`crate::batch`), signed by the direct engine with the batch
//! signer (`batch_signer`), a key derived from the executor's: one at a time, at the batch
//! signer's next nonce, under the caps the batch engine checked its fees cover, and saved in the
//! journal before they are broadcast. Its own nonce means a batch transaction waiting to be mined
//! never holds up a direct one. When its balance is short, the executor tops it up with one
//! sponsored transfer and the batch waits for it. A replacement keeps the nonce, target, data and
//! gas limit, and raises both fee caps by at least 12.5%, as an intent's does (`nonce::plan`).

use super::super::super::{
    config::uint,
    domain::quote,
    transport::{
        admission::AdmissionError,
        rpc::{self, now},
    },
};
use super::super::{nonce, submitter};
use super::{BATCH_CANCEL_GAS, BatchCall, BatchCommand, BatchSent, Engine, log};
use alloy::{
    consensus::{SignableTransaction, Transaction, TxEip1559},
    eips::Encodable2718,
    primitives::{B256, Bytes, TxKind, U256, keccak256},
    signers::{SignerSync, local::Secp256k1Signer},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

/// The domain the batch signer's key is derived under.
const BATCH_SIGNER_DOMAIN: &[u8] = b"seal/batch-signer/v1";
/// How long a top-up of the batch signer is waited for before another is sent: five blocks. A
/// second top-up sent while the first is still unmined only leaves more of the relayer's ETH with
/// its own batch signer.
const TOP_UP_SECONDS: u64 = 60;
/// A top-up sends this many times what the transaction that needed it may cost, so a batch's
/// four transactions rarely need more than one.
const TOP_UP_MULTIPLE: u64 = 6;

/// The batch route's signer: `keccak256(BATCH_SIGNER_DOMAIN ‖ executor key)`. It needs no
/// configuration, and its nonce is its own, so the executor's direct transactions never wait
/// behind a batch's.
pub fn batch_signer(executor: &Secp256k1Signer) -> Result<Secp256k1Signer> {
    let mut input = BATCH_SIGNER_DOMAIN.to_vec();
    input.extend_from_slice(executor.to_bytes().as_slice());
    Secp256k1Signer::from_slice(keccak256(&input).as_slice()).context("Invalid batch signer key")
}

impl Engine {
    /// The batch signer of this executor, while signing is on.
    fn batch_key(&self) -> Result<Secp256k1Signer> {
        let config = &self.worker.config;
        let signer = self
            .worker
            .signer
            .as_ref()
            .filter(|signer| signer.address() == config.executor)
            .ok_or(nonce::Delay("signing_paused"))?;
        batch_signer(signer)
    }

    pub(super) async fn batch(&mut self, command: BatchCommand) -> Result<BatchSent> {
        match command {
            BatchCommand::Send(call) => self.batch_send(call).await,
            BatchCommand::Bump { max_fee, priority } => {
                self.batch_bump(max_fee, priority, false).await
            }
            BatchCommand::Cancel { max_fee, priority } => {
                self.batch_bump(max_fee, priority, true).await
            }
            BatchCommand::Poll => self.batch_poll().await,
            BatchCommand::Finish(hash) => {
                if let Some(saved) = &self.journal.data.batch
                    && saved["mined"]["hash"] == json!(hash)
                {
                    let mut next = self.journal.data.clone();
                    next.batch = None;
                    self.journal
                        .commit(next)
                        .context(AdmissionError::StorageUnavailable)?;
                }
                Ok(BatchSent::Idle)
            }
            BatchCommand::Settled {
                fee_notes,
                token_fees,
                memos,
                root_commits,
            } => {
                let mut next = self.journal.data.clone();
                next.fee_notes.extend(fee_notes);
                for (id, credit) in token_fees {
                    next.credit(Some(id), credit);
                }
                for hash in root_commits {
                    if let Some(charge) = next.charges.get_mut(&format!("{hash:#x}")) {
                        charge.root_commit = false;
                    }
                }
                if next != self.journal.data {
                    self.journal
                        .commit(next)
                        .context(AdmissionError::StorageUnavailable)?;
                }
                for (id, memo) in memos {
                    self.keep_transfer(&id, &[json!(memo)]);
                }
                Ok(BatchSent::Idle)
            }
        }
    }

    /// The transaction's worst cost at `max_fee`, after the signing checks every executor
    /// transaction passes: signing on, the fee cap within policy, and the transaction, daily and
    /// balance budgets with `reserved` (what the replaced transaction already holds) counted once.
    async fn batch_budget(
        &mut self,
        gas: u64,
        max_fee: U256,
        reserved: U256,
    ) -> Result<(U256, U256)> {
        let config = &self.worker.config;
        let rpc = &self.worker.rpc;
        ensure!(
            !config.pause_signing && config.mode != "simulate",
            nonce::Delay("signing_paused")
        );
        ensure!(
            max_fee <= uint(&config.max_fee_per_gas_wei)?,
            nonce::Delay("gas_price_limit")
        );
        let head = rpc.head(config).await?;
        let priced = rpc::Head { max_fee, ..head };
        let (execution, l1, operator) = rpc
            .costs(config, &priced, gas, config.unsigned_bytes)
            .await?;
        let cost = quote::add(quote::add(execution, l1)?, operator)?;
        ensure!(
            cost <= uint(&config.max_transaction_wei)?,
            nonce::Delay("transaction_budget")
        );
        let extra = cost.saturating_sub(reserved);
        let daily = uint(
            self.journal
                .data
                .budgets
                .get(&(now() / 86400).to_string())
                .map(String::as_str)
                .unwrap_or("0"),
        )?;
        ensure!(
            quote::add(daily, extra)? <= uint(&config.daily_budget_wei)?,
            nonce::Delay("daily_budget")
        );
        let address = self.batch_key()?.address();
        let balance = rpc::quantity(
            &rpc.request("eth_getBalance", json!([address, "pending"]))
                .await?,
        )?;
        // A replacement's balance already holds what the replaced one reserved.
        if balance < cost {
            self.top_up(address, cost).await?;
            return Err(nonce::Delay("batch_signer_funding").into());
        }
        Ok((cost, extra))
    }

    /// Sends the batch signer `TOP_UP_MULTIPLE` times `cost` from the executor, unless a top-up
    /// sent less than `TOP_UP_SECONDS` ago may still land.
    async fn top_up(&mut self, address: alloy::primitives::Address, cost: U256) -> Result<()> {
        if self
            .batch_topped_up_at
            .is_some_and(|at| now() < at + TOP_UP_SECONDS)
        {
            return Ok(());
        }
        let value = cost.saturating_mul(U256::from(TOP_UP_MULTIPLE));
        let hash = self
            .sponsor(super::Sponsored {
                to: address,
                value,
                input: Bytes::new(),
            })
            .await?;
        self.batch_topped_up_at = Some(now());
        log(
            "batch signer topped up",
            json!({"batchSigner":address,"valueWei":value.to_string(),"transactionHash":hash}),
        );
        Ok(())
    }

    fn batch_sign(&self, call: &BatchCall, nonce: u64) -> Result<(Vec<u8>, B256)> {
        let config = &self.worker.config;
        let signer = self.batch_key()?;
        ensure!(
            call.priority <= call.max_fee
                && call.gas <= crate::batch::host::gas_ceiling(config, call.to, &call.input),
            "Invalid batch transaction"
        );
        let tx = TxEip1559 {
            chain_id: config.chain_id,
            nonce,
            gas_limit: call.gas,
            max_fee_per_gas: call.max_fee.try_into()?,
            max_priority_fee_per_gas: call.priority.try_into()?,
            to: TxKind::Call(call.to),
            input: call.input.clone(),
            ..Default::default()
        };
        let signature = signer.sign_hash_sync(&tx.signature_hash())?;
        let raw = tx.into_signed(signature).encoded_2718();
        let hash = keccak256(&raw);
        Ok((raw, hash))
    }

    /// Commits `saved` as the batch transaction, charging `extra` to today's budget. Its receipt
    /// replaces what it was charged (`batch_poll`) when all of it was charged to one day.
    fn batch_commit(&mut self, mut saved: Value, extra: U256) -> Result<()> {
        let today = now() / 86400;
        if saved["budgetDay"].as_u64() != Some(today) {
            saved["budgetDay"] = Value::Null;
        }
        let day = today.to_string();
        let mut next = self.journal.data.clone();
        let daily = uint(next.budgets.get(&day).map(String::as_str).unwrap_or("0"))?;
        next.budgets
            .insert(day, quote::add(daily, extra)?.to_string());
        next.batch = Some(saved);
        self.journal
            .commit(next)
            .context(AdmissionError::StorageUnavailable)
    }

    async fn batch_send(&mut self, call: BatchCall) -> Result<BatchSent> {
        ensure!(
            self.journal.data.batch.is_none(),
            nonce::Delay("batch_in_flight")
        );
        let address = self.batch_key()?.address();
        let rpc = &self.worker.rpc;
        let count = |tag: Value| async move {
            rpc::number(
                &rpc.request("eth_getTransactionCount", json!([address, tag]))
                    .await?,
            )
        };
        let latest = count(json!("latest")).await?;
        let pending = count(json!("pending")).await?;
        // Only the batch route signs with this key: anything else pending is a lost journal.
        ensure!(pending == latest, nonce::Delay("batch_signer_busy"));
        let (cost, _) = self
            .batch_budget(call.gas, call.max_fee, U256::ZERO)
            .await?;
        ensure!(!super::priority::waiting(), nonce::Delay("executor_busy"));
        let (raw, hash) = self.batch_sign(&call, latest)?;
        let raw = format!("0x{}", hex::encode(&raw));
        let signed_at = now();
        let saved = json!({"raw":raw,"hash":hash,"nonce":latest,"cost":cost.to_string(),
            "signedAt":signed_at,"gas":call.gas,"maxFee":call.max_fee.to_string(),
            "priority":call.priority.to_string(),"previousRaw":[],"budgetDay":signed_at / 86400});
        self.batch_commit(saved, cost)?;
        let _ = submitter::send(&self.worker.config, &self.worker.rpc, &raw).await;
        log(
            "batch transaction sent",
            json!({"target":call.to,"transactionHash":hash,"nonce":latest,"gas":call.gas,"maxFeePerGas":call.max_fee.to_string(),"signedAt":signed_at}),
        );
        Ok(BatchSent::Pending {
            hash,
            signed_at,
            gas: call.gas,
            max_fee: call.max_fee,
            priority: call.priority,
            confirming: false,
        })
    }

    /// Replaces the pending transaction at its nonce with both caps raised: the same call, or with
    /// `cancel` a zero-value transfer from the batch signer to itself.
    async fn batch_bump(
        &mut self,
        max_fee: U256,
        priority: U256,
        cancel: bool,
    ) -> Result<BatchSent> {
        let saved = self
            .journal
            .data
            .batch
            .clone()
            .filter(|saved| saved["mined"].is_null())
            .context("No batch transaction pending")?;
        let tx = nonce::decode(saved["raw"].as_str().unwrap_or(""))?;
        ensure!(
            max_fee >= nonce::bumped(tx.max_fee_per_gas())?
                && priority >= nonce::bumped(tx.max_priority_fee_per_gas().unwrap_or_default())?,
            "A replacement raises both fee caps by at least 12.5%"
        );
        let to = tx.to().context("Invalid batch transaction")?;
        let call = if cancel {
            BatchCall {
                to: self.batch_key()?.address(),
                input: Bytes::new(),
                gas: BATCH_CANCEL_GAS,
                max_fee,
                priority,
            }
        } else {
            BatchCall {
                to,
                input: Bytes::copy_from_slice(tx.input()),
                gas: tx.gas_limit(),
                max_fee,
                priority,
            }
        };
        let old = uint(saved["cost"].as_str().unwrap_or(""))?;
        let (cost, extra) = self.batch_budget(call.gas, max_fee, old).await?;
        let (raw, hash) = self.batch_sign(&call, tx.nonce())?;
        let raw = format!("0x{}", hex::encode(&raw));
        let signed_at = now();
        let mut next = saved.clone();
        let mut previous: Vec<Value> =
            serde_json::from_value(saved["previousRaw"].clone()).unwrap_or_default();
        ensure!(
            previous.len() < nonce::MAX_REPLACEMENTS,
            nonce::Delay("replacement_limit")
        );
        previous.push(saved["raw"].clone());
        next["previousRaw"] = json!(previous);
        next["raw"] = json!(raw);
        next["hash"] = json!(hash);
        next["cost"] = json!(cost.max(old).to_string());
        next["signedAt"] = json!(signed_at);
        next["maxFee"] = json!(max_fee.to_string());
        next["priority"] = json!(priority.to_string());
        next["gas"] = json!(call.gas);
        if cancel {
            next["cancel"] = json!(true);
        }
        self.batch_commit(next, extra)?;
        let _ = submitter::send(&self.worker.config, &self.worker.rpc, &raw).await;
        log(
            if cancel {
                "batch transaction cancelled"
            } else {
                "batch transaction replaced"
            },
            json!({"transactionHash":hash,"nonce":tx.nonce(),"maxFeePerGas":max_fee.to_string(),"signedAt":signed_at}),
        );
        Ok(BatchSent::Pending {
            hash,
            signed_at,
            gas: call.gas,
            max_fee,
            priority,
            confirming: false,
        })
    }

    /// The transaction's receipt, by any of its fees, once it has the confirmations policy asks;
    /// until it is in a block its current bytes are sent again. A nonce another transaction took counts only
    /// once no receipt of any of its forms shows for two blocks: an endpoint that has not caught
    /// up is never read as a lost nonce.
    async fn batch_poll(&mut self) -> Result<BatchSent> {
        let Some(saved) = self.journal.data.batch.clone() else {
            return Ok(BatchSent::Idle);
        };
        if let Some(mined) = mined(&saved["mined"]) {
            return Ok(mined);
        }
        let config = &self.worker.config;
        let rpc = &self.worker.rpc;
        let mut candidates: Vec<String> =
            serde_json::from_value(saved["previousRaw"].clone()).unwrap_or_default();
        let raw = saved["raw"].as_str().unwrap_or_default().to_owned();
        candidates.push(raw.clone());
        let head = rpc::number(&rpc.request("eth_blockNumber", json!([])).await?)?;
        let mut result = None;
        let mut receipt_cost = None;
        let mut unconfirmed = false;
        for candidate in &candidates {
            let bytes = crate::crypto::decode(candidate)?;
            let hash = keccak256(&bytes);
            let receipt = rpc
                .request("eth_getTransactionReceipt", json!([hash]))
                .await?;
            if receipt.is_null() {
                continue;
            }
            let block = rpc::number(&receipt["blockNumber"])?;
            if block.saturating_add(config.confirmations.max(1)) > head.saturating_add(1) {
                unconfirmed = true;
                break;
            }
            let tx = nonce::decode(candidate)?;
            let gas_used = rpc::number(&receipt["gasUsed"])?;
            log(
                "batch receipt observed",
                json!({"transactionHash":hash,"block":block,"head":head}),
            );
            let price = rpc::quantity(&receipt["effectiveGasPrice"]).unwrap_or(U256::ZERO);
            receipt_cost = rpc::receipt_fee(config.chain_id, &receipt);
            result = Some(
                json!({"hash":hash,"success":rpc::number(&receipt["status"])? == 1,
                "gasUsed":gas_used,"logs":receipt["logs"],"input":keccak256(tx.input()),
                "feeWei":(U256::from(gas_used) * price).to_string()}),
            );
            break;
        }
        let nonce = saved["nonce"]
            .as_u64()
            .context("Invalid batch transaction")?;
        let mut next = saved.clone();
        if result.is_none() && !unconfirmed {
            let address = self.batch_key()?.address();
            let latest = rpc::number(
                &rpc.request("eth_getTransactionCount", json!([address, "latest"]))
                    .await?,
            )?;
            if latest > nonce {
                match saved["takenAt"].as_u64() {
                    // Another transaction took the nonce: this one never ran.
                    Some(at) if now() >= at + 2 * crate::batch::engine::BLOCK_SECONDS => {
                        result = Some(json!({"hash":saved["hash"],"success":false,"gasUsed":0,
                            "logs":[],"input":B256::ZERO,"feeWei":"0"}));
                    }
                    Some(_) => {}
                    None => next["takenAt"] = json!(now()),
                }
            } else if let Some(fields) = next.as_object_mut() {
                fields.remove("takenAt");
            }
        }
        if let Some(found) = result {
            next["mined"] = found.clone();
        }
        if next != saved {
            let mut data = self.journal.data.clone();
            // Mined: the day's budget keeps what it cost, not what it was charged.
            if let (Some(day), Some(fee)) = (saved["budgetDay"].as_u64(), receipt_cost) {
                super::release(
                    &mut data.budgets,
                    day,
                    uint(saved["cost"].as_str().unwrap_or(""))?,
                    fee,
                );
            }
            data.batch = Some(next.clone());
            self.journal
                .commit(data)
                .context(AdmissionError::StorageUnavailable)?;
        }
        if let Some(found) = mined(&next["mined"]) {
            return Ok(found);
        }
        if !unconfirmed {
            let _ = submitter::send(config, rpc, &raw).await;
        }
        Ok(BatchSent::Pending {
            hash: serde_json::from_value(saved["hash"].clone())?,
            signed_at: saved["signedAt"].as_u64().unwrap_or_default(),
            gas: saved["gas"].as_u64().unwrap_or_default(),
            max_fee: uint(saved["maxFee"].as_str().unwrap_or("0"))?,
            priority: uint(saved["priority"].as_str().unwrap_or("0"))?,
            confirming: unconfirmed,
        })
    }
}

fn mined(value: &Value) -> Option<BatchSent> {
    Some(BatchSent::Mined {
        hash: serde_json::from_value(value.get("hash")?.clone()).ok()?,
        success: value["success"].as_bool()?,
        gas_used: value["gasUsed"].as_u64()?,
        logs: value["logs"].as_array().cloned().unwrap_or_default(),
        input: serde_json::from_value(value["input"].clone()).unwrap_or_default(),
        fee_wei: uint(value["feeWei"].as_str().unwrap_or("0")).unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_batch_signer_is_its_own_key_derived_from_the_executor_s() {
        let executor = Secp256k1Signer::random();
        let batch = batch_signer(&executor).unwrap();
        assert_ne!(batch.address(), executor.address());
        assert_eq!(batch_signer(&executor).unwrap().address(), batch.address());
        let other = Secp256k1Signer::random();
        assert_ne!(batch_signer(&other).unwrap().address(), batch.address());
    }
}
