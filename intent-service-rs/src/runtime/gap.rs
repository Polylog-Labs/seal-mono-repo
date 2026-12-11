//! Fill missing historical nonce slots without changing any signed intent.

use super::super::{
    config::uint,
    crypto,
    domain::quote::add,
    storage::journal::Data,
    transport::rpc::{Head, now, number, quantity},
};
use super::{
    nonce::{self, Delay, Plan},
    worker::{self, Worker},
};
use alloy::{
    consensus::{SignableTransaction, Transaction, TxEip1559, transaction::SignerRecoverable},
    eips::Encodable2718,
    primitives::{TxKind, U256, keccak256},
    signers::SignerSync,
};
use anyhow::{Result, ensure};
use serde_json::json;
use std::{collections::BTreeSet, iter};

pub(super) fn reserved(data: &Data) -> Result<U256> {
    data.nonce_repair
        .as_ref()
        .map(|saved| uint(saved["cost"].as_str().unwrap_or("")))
        .transpose()
        .map(Option::unwrap_or_default)
}
/// What the batch route's unmined transaction may still spend.
pub(super) fn batch_reserved(data: &Data) -> Result<U256> {
    data.batch
        .as_ref()
        .filter(|batch| batch["mined"].is_null())
        .map(|batch| uint(batch["cost"].as_str().unwrap_or("")))
        .transpose()
        .map(Option::unwrap_or_default)
}

pub(super) async fn plan(worker: &Worker, data: &Data) -> Result<Option<Plan>> {
    if data.next_nonce == 0 && data.nonce_repair.is_none() {
        return Ok(None);
    }
    let config = &worker.config;
    let rpc = &worker.rpc;
    let head = rpc.head(config).await?;
    let latest = number(
        &rpc.request(
            "eth_getTransactionCount",
            json!([config.executor, head.at()]),
        )
        .await?,
    )?;
    let mut occupied = BTreeSet::new();
    let mut outstanding = U256::ZERO;
    // Never infer an empty slot from corrupt/missing metadata. Decode all saved
    // candidates and give their existing recovery path priority over repair.
    for signed in data.records.values().filter_map(|r| r.signed.as_ref()) {
        let tx = nonce::decode(signed["raw"].as_str().unwrap_or(""))?;
        ensure!(
            tx.chain_id() == Some(config.chain_id)
                && tx.recover_signer()? == config.executor
                && signed["nonce"].as_u64() == Some(tx.nonce()),
            Delay("invalid_saved_nonce")
        );
        occupied.insert(tx.nonce());
        if signed["nonceConsumed"] != true {
            outstanding = add(outstanding, uint(signed["cost"].as_str().unwrap_or(""))?)?;
        }
    }
    // The batch route's transaction holds its nonce like a signed intent.
    outstanding = add(outstanding, batch_reserved(data)?)?;
    if let Some(batch) = &data.batch {
        let tx = nonce::decode(batch["raw"].as_str().unwrap_or(""))?;
        ensure!(
            tx.chain_id() == Some(config.chain_id)
                && tx.recover_signer()? == config.executor
                && batch["nonce"].as_u64() == Some(tx.nonce()),
            Delay("invalid_saved_nonce")
        );
        occupied.insert(tx.nonce());
    }
    if data.nonce_repair.is_none() && (latest >= data.next_nonce || occupied.contains(&latest)) {
        return Ok(None);
    }
    rpc.verify_deployment(config, &head).await?;
    let mut previous: Vec<String> = vec![];
    let mut prior = None;
    if let Some(saved) = &data.nonce_repair {
        previous = serde_json::from_value(saved["previousRaw"].clone())?;
        ensure!(
            previous.len() <= nonce::MAX_REPLACEMENTS,
            Delay("replacement_limit")
        );
        let raw = saved["raw"].as_str().unwrap_or("");
        let original = nonce::decode(raw)?;
        ensure!(
            saved["hash"] == json!(keccak256(crypto::decode(raw)?))
                && saved["nonce"].as_u64() == Some(original.nonce())
                && original.nonce() < data.next_nonce
                && !occupied.contains(&original.nonce()),
            Delay("invalid_saved_nonce")
        );
        // Validate every candidate before using any receipt as evidence.
        for candidate in iter::once(raw).chain(previous.iter().map(String::as_str)) {
            let tx = nonce::decode(candidate)?;
            ensure!(
                tx.chain_id() == Some(config.chain_id)
                    && tx.recover_signer()? == config.executor
                    && tx.nonce() == original.nonce()
                    && tx.to() == Some(config.executor)
                    && tx.value().is_zero()
                    && tx.input().is_empty()
                    && tx.gas_limit() == 21000
                    && tx.access_list().is_none_or(|a| a.0.is_empty()),
                Delay("invalid_saved_nonce")
            );
        }
        for candidate in iter::once(raw).chain(previous.iter().map(String::as_str)) {
            let hash = keccak256(crypto::decode(candidate)?);
            if let Some(receipt) = worker::transaction_receipt(config, rpc, hash, &head).await? {
                return Ok(Some(Plan::Status(receipt)));
            }
        }
        if original.nonce() < latest {
            let state = if nonce::finalized_nonce(config, rpc, &head, original.nonce()).await? {
                "nonce_consumed"
            } else {
                "receipt_pending"
            };
            return Ok(Some(Plan::Status(
                json!({"state":state,"hash":saved["hash"]}),
            )));
        }
        ensure!(original.nonce() == latest, Delay("executor_nonce_gap"));
        prior = Some(original);
    } else {
        // An unknown transaction already at the executable nonce belongs to the
        // operator. Do not replace it merely because it is absent locally.
        let pending = number(
            &rpc.request(
                "eth_getTransactionCount",
                json!([config.executor, "pending"]),
            )
            .await?,
        )?;
        ensure!(pending == latest, Delay("executor_pending_nonce"));
    }
    ensure!(
        rpc.request("eth_getCode", json!([config.executor, head.at()]))
            .await?
            == "0x",
        Delay("executor_not_plain_account")
    );
    if let Some(saved) = &data.nonce_repair {
        rpc.canonical(&head).await?;
        let sent = rpc
            .request("eth_sendRawTransaction", json!([saved["raw"]]))
            .await;
        if now().saturating_sub(saved["signedAt"].as_u64().unwrap_or(0)) < nonce::RETRY_SECONDS {
            let sent = sent.map_err(|_| Delay("nonce_repair_broadcast_pending"))?;
            ensure!(
                sent == saved["hash"],
                Delay("nonce_repair_broadcast_pending")
            );
            return Ok(Some(Plan::Status(json!({"state":"broadcast","hash":sent}))));
        }
    }
    ensure!(
        !config.pause_signing && config.mode != "simulate",
        Delay("signing_paused")
    );
    ensure!(
        previous.len() < nonce::MAX_REPLACEMENTS,
        Delay("replacement_limit")
    );
    let (max_fee, priority) = if let Some(tx) = &prior {
        let priority =
            nonce::bumped(tx.max_priority_fee_per_gas().unwrap_or_default())?.max(head.priority);
        (
            nonce::bumped(tx.max_fee_per_gas())?
                .max(add(head.max_fee, priority.saturating_sub(head.priority))?)
                .max(priority),
            priority,
        )
    } else {
        (head.max_fee, head.priority)
    };
    ensure!(
        max_fee <= uint(&config.max_fee_per_gas_wei)?,
        Delay("replacement_fee_cap")
    );
    let priced = Head {
        max_fee,
        priority,
        ..head
    };
    let (execution, l1, operator) = rpc
        .costs(config, &priced, 21000, config.unsigned_bytes)
        .await?;
    let cost = add(add(execution, l1)?, operator)?;
    ensure!(
        cost <= uint(&config.max_transaction_wei)?,
        Delay("replacement_budget")
    );
    let timestamp = now();
    let day = timestamp / 86400;
    let old_cost = reserved(data)?;
    let cost = cost.max(old_cost);
    let reserve = if data
        .nonce_repair
        .as_ref()
        .is_some_and(|s| s["budgetDay"].as_u64() == Some(day))
    {
        cost - old_cost
    } else {
        cost
    };
    let daily = uint(
        data.budgets
            .get(&day.to_string())
            .map(String::as_str)
            .unwrap_or("0"),
    )?;
    ensure!(
        add(daily, reserve)? <= uint(&config.daily_budget_wei)?,
        Delay("daily_budget")
    );
    let balance = quantity(
        &rpc.request("eth_getBalance", json!([config.executor, "pending"]))
            .await?,
    )?;
    ensure!(
        balance >= add(outstanding, cost)?,
        Delay("insufficient_balance")
    );
    rpc.canonical(&priced).await?;
    ensure!(
        number(&rpc.request("eth_blockNumber", json!([])).await?)?.saturating_sub(priced.number)
            <= 2,
        Delay("stale_signing_snapshot")
    );
    ensure!(now() / 86400 == day, Delay("budget_day_changed"));
    let signer = worker.signer.as_ref().ok_or(Delay("signing_paused"))?;
    ensure!(
        signer.address() == config.executor,
        Delay("invalid_saved_nonce")
    );
    let tx = TxEip1559 {
        chain_id: config.chain_id,
        nonce: latest,
        gas_limit: 21000,
        max_fee_per_gas: max_fee.try_into()?,
        max_priority_fee_per_gas: priority.try_into()?,
        to: TxKind::Call(config.executor),
        ..Default::default()
    };
    let signature = signer.sign_hash_sync(&tx.signature_hash())?;
    let raw = tx.into_signed(signature).encoded_2718();
    if let Some(saved) = &data.nonce_repair {
        previous.push(saved["raw"].as_str().unwrap().into());
    }
    // The caller must commit these bytes and their budget before any broadcast.
    Ok(Some(Plan::Save {
        signed: json!({"nonce":latest,"raw":format!("0x{}",hex::encode(&raw)),"hash":keccak256(&raw),"cost":cost.to_string(),"budgetDay":day,"signedAt":timestamp,"previousRaw":previous}),
        reserve,
        event: if prior.is_some() {
            "nonce gap fee replacement prepared"
        } else {
            "nonce gap repair prepared"
        },
    }))
}
