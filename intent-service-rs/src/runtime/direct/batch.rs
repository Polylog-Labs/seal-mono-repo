//! The batch route's transactions (`crate::batch`), signed by the direct engine: one at a time, at
//! the next executable nonce, under the caps the batch engine checked its fees cover, and saved in
//! the journal before they are broadcast. A replacement keeps the nonce, target, data and gas
//! limit, and raises both fee caps by at least 12.5%, as an intent's does (`nonce::plan`).

use super::super::super::{
    config::uint,
    domain::quote,
    transport::{
        admission::AdmissionError,
        rpc::{self, now},
    },
};
use super::super::{nonce, submitter, worker};
use super::{BATCH_CANCEL_GAS, BatchCall, BatchCommand, BatchSent, Engine, log};
use alloy::{
    consensus::{SignableTransaction, Transaction, TxEip1559},
    eips::Encodable2718,
    primitives::{B256, Bytes, TxKind, U256, keccak256},
    signers::SignerSync,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

impl Engine {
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
            BatchCommand::Settled { fee_notes, memos } => {
                if !fee_notes.is_empty() {
                    let mut next = self.journal.data.clone();
                    next.fee_notes.extend(fee_notes);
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
    async fn batch_budget(&self, gas: u64, max_fee: U256, reserved: U256) -> Result<(U256, U256)> {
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
        let balance = rpc::quantity(
            &rpc.request("eth_getBalance", json!([config.executor, "pending"]))
                .await?,
        )?;
        ensure!(
            balance >= quote::add(self.outstanding_wei(None)?, extra)?,
            nonce::Delay("insufficient_balance")
        );
        Ok((cost, extra))
    }

    fn batch_sign(&self, call: &BatchCall, nonce: u64) -> Result<(Vec<u8>, B256)> {
        let config = &self.worker.config;
        let signer = self
            .worker
            .signer
            .as_ref()
            .filter(|signer| signer.address() == config.executor)
            .ok_or(nonce::Delay("signing_paused"))?;
        ensure!(
            call.priority <= call.max_fee && call.gas <= worker::MAX_TRANSACTION_GAS,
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

    /// Commits `saved` as the batch transaction, charging `extra` to today's budget.
    fn batch_commit(&mut self, saved: Value, extra: U256, next_nonce: Option<u64>) -> Result<()> {
        let day = (now() / 86400).to_string();
        let mut next = self.journal.data.clone();
        let daily = uint(next.budgets.get(&day).map(String::as_str).unwrap_or("0"))?;
        next.budgets
            .insert(day, quote::add(daily, extra)?.to_string());
        if let Some(nonce) = next_nonce {
            next.next_nonce = nonce;
        }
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
        let config = &self.worker.config;
        let rpc = &self.worker.rpc;
        let count = |tag: Value| async move {
            rpc::number(
                &rpc.request("eth_getTransactionCount", json!([config.executor, tag]))
                    .await?,
            )
        };
        let latest = count(json!("latest")).await?;
        let pending = count(json!("pending")).await?;
        ensure!(
            self.journal.data.next_nonce <= latest
                && pending == latest
                && self.journal.data.nonce_repair.is_none(),
            nonce::Delay("executor_busy")
        );
        let (cost, _) = self
            .batch_budget(call.gas, call.max_fee, U256::ZERO)
            .await?;
        let (raw, hash) = self.batch_sign(&call, latest)?;
        let raw = format!("0x{}", hex::encode(&raw));
        let signed_at = now();
        let saved = json!({"raw":raw,"hash":hash,"nonce":latest,"cost":cost.to_string(),
            "signedAt":signed_at,"gas":call.gas,"maxFee":call.max_fee.to_string(),
            "priority":call.priority.to_string(),"previousRaw":[]});
        self.batch_commit(saved, cost, Some(latest + 1))?;
        let _ = submitter::send(&self.worker.config, &self.worker.rpc, &raw).await;
        log(
            "batch transaction sent",
            json!({"target":call.to,"transactionHash":hash,"nonce":latest,"gas":call.gas,"maxFeePerGas":call.max_fee.to_string()}),
        );
        Ok(BatchSent::Pending {
            hash,
            signed_at,
            gas: call.gas,
            max_fee: call.max_fee,
            priority: call.priority,
        })
    }

    /// Replaces the pending transaction at its nonce with both caps raised: the same call, or with
    /// `cancel` a zero-value transfer to the executor.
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
                to: self.worker.config.executor,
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
        self.batch_commit(next, extra, None)?;
        let _ = submitter::send(&self.worker.config, &self.worker.rpc, &raw).await;
        log(
            if cancel {
                "batch transaction cancelled"
            } else {
                "batch transaction replaced"
            },
            json!({"transactionHash":hash,"nonce":tx.nonce(),"maxFeePerGas":max_fee.to_string()}),
        );
        Ok(BatchSent::Pending {
            hash,
            signed_at,
            gas: call.gas,
            max_fee,
            priority,
        })
    }

    /// The transaction's receipt, by any of its fees, once it has the confirmations policy asks;
    /// until then its current bytes are sent again. A nonce another transaction took counts only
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
            let price = rpc::quantity(&receipt["effectiveGasPrice"]).unwrap_or(U256::ZERO);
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
            let latest = rpc::number(
                &rpc.request(
                    "eth_getTransactionCount",
                    json!([config.executor, "latest"]),
                )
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
            data.batch = Some(next.clone());
            self.journal
                .commit(data)
                .context(AdmissionError::StorageUnavailable)?;
        }
        if let Some(found) = mined(&next["mined"]) {
            return Ok(found);
        }
        let _ = submitter::send(config, rpc, &raw).await;
        Ok(BatchSent::Pending {
            hash: serde_json::from_value(saved["hash"].clone())?,
            signed_at: saved["signedAt"].as_u64().unwrap_or_default(),
            gas: saved["gas"].as_u64().unwrap_or_default(),
            max_fee: uint(saved["maxFee"].as_str().unwrap_or("0"))?,
            priority: uint(saved["priority"].as_str().unwrap_or("0"))?,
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
