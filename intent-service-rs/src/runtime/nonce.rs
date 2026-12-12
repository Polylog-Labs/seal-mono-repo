//! Recover one reserved nonce at a time. Every replacement is returned to the
//! journal owner for durable persistence BEFORE it can be broadcast.

use super::super::{
    config::{Config, uint},
    crypto,
    domain::quote::{Quote, add, muldiv},
    transport::rpc::{Head, Rpc, now, number, quantity},
};
use super::worker::{self, DirectSigned, Worker};
use alloy::{
    consensus::{
        SignableTransaction, Transaction, TxEip1559, TxEnvelope, transaction::SignerRecoverable,
    },
    eips::{Decodable2718, Encodable2718},
    primitives::{TxKind, U256, keccak256},
    signers::SignerSync,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    error::Error,
    fmt::{Display, Formatter, Result as FmtResult},
    iter,
};

pub(super) const RETRY_SECONDS: u64 = 60;
pub(super) const MAX_REPLACEMENTS: usize = 8;

#[derive(Debug)]
pub enum Plan {
    Status(Value),
    Save {
        signed: Value,
        reserve: U256,
        event: &'static str,
    },
}

#[derive(Debug)]
pub struct Delay(pub &'static str);
impl Display for Delay {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(self.0)
    }
}
impl Error for Delay {}

pub(super) fn decode(raw: &str) -> Result<TxEnvelope> {
    let bytes = crypto::decode(raw)?;
    let mut remaining = bytes.as_slice();
    let tx = TxEnvelope::decode_2718(&mut remaining)?;
    ensure!(
        remaining.is_empty() && matches!(tx, TxEnvelope::Eip1559(_)),
        "Invalid recovery transaction"
    );
    Ok(tx)
}
fn raws(signed: &Value, name: &str) -> Result<Vec<String>> {
    let entries: Vec<String> = signed
        .get(name)
        .cloned()
        .map(serde_json::from_value)
        .transpose()?
        .unwrap_or_default();
    ensure!(
        entries.len() <= MAX_REPLACEMENTS + 1,
        "Too many recovery attempts"
    );
    Ok(entries)
}
pub(crate) fn bumped(fee: u128) -> Result<U256> {
    // Raise both fee caps by at least 12.5%, including at very low gas prices.
    add(
        muldiv(U256::from(fee), U256::from(1125), U256::from(1000), true)?,
        U256::from(1),
    )
}

pub(super) async fn finalized_nonce(
    config: &Config,
    rpc: &Rpc,
    head: &Head,
    nonce: u64,
) -> Result<bool> {
    let finalized = rpc
        .request("eth_getBlockByNumber", json!(["finalized", false]))
        .await?;
    if finalized.is_null()
        || finalized["hash"].as_str().is_none_or(|h| h.len() != 66)
        || number(&finalized["number"])? > head.number
        || number(
            &rpc.request(
                "eth_getTransactionCount",
                json!([config.executor, finalized["number"]]),
            )
            .await?,
        )? <= nonce
    {
        return Ok(false);
    }
    let canonical = rpc
        .request("eth_getBlockByNumber", json!([finalized["number"], false]))
        .await?;
    ensure!(
        canonical["hash"] == finalized["hash"],
        Delay("executor_nonce_consumed")
    );
    rpc.canonical(head).await?;
    Ok(true)
}

pub async fn plan(
    worker: &Worker,
    signed: &Value,
    rejected: bool,
    daily: U256,
    other_outstanding: U256,
) -> Result<Plan> {
    let config = &worker.config;
    let rpc = &worker.rpc;
    let quote: Quote = serde_json::from_value(signed["quote"].clone())?;
    quote.authenticate_retry(config, &worker.quote_key)?;
    // One proof per transaction: a record of a packed `multicall` is not recovered.
    ensure!(
        signed.get("members").is_none(),
        "Recovery transaction mismatch"
    );
    let batch = quote.batch_size();
    // The gas the quote's fee was checked against: a consolidation's follow-up included.
    let priced_gas = signed["pricedGas"].as_u64();
    let raw = signed["raw"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Missing signed bytes"))?;
    let tx = decode(raw)?;
    ensure!(
        tx.chain_id() == Some(config.chain_id)
            && tx.recover_signer()? == config.executor
            && tx.to() == Some(config.transaction_target(&quote.operation)?)
            && tx.value().is_zero(),
        "Recovery transaction mismatch"
    );
    let hash = keccak256(crypto::decode(raw)?);
    ensure!(
        signed["nonce"].as_u64() == Some(tx.nonce()) && signed["hash"] == json!(hash),
        "Saved transaction identity mismatch"
    );
    let head = rpc.head(config).await?;
    rpc.verify_deployment(config, &head).await?;
    let previous = raws(signed, "previousRaw")?;
    // Any previously broadcast candidate may win the race. Never attribute a
    // cancellation receipt to successful execution of the user's intent.
    for candidate in iter::once(raw).chain(previous.iter().map(String::as_str)) {
        let prior = decode(candidate)?;
        ensure!(
            prior.chain_id() == tx.chain_id()
                && prior.nonce() == tx.nonce()
                && prior.recover_signer()? == config.executor
                && prior.to() == tx.to()
                && prior.input() == tx.input()
                && prior.value() == tx.value()
                && prior.gas_limit() == tx.gas_limit()
                && prior.access_list() == tx.access_list(),
            "Replacement changed intent"
        );
        let candidate_hash = keccak256(crypto::decode(candidate)?);
        if let Some(receipt) =
            worker::transaction_receipt(config, rpc, candidate_hash, &head).await?
        {
            return Ok(Plan::Status(receipt));
        }
    }
    let cancellations = raws(signed, "cancelRaw")?;
    for candidate in &cancellations {
        let cancel = decode(candidate)?;
        ensure!(
            cancel.chain_id() == tx.chain_id()
                && cancel.nonce() == tx.nonce()
                && cancel.recover_signer()? == config.executor
                && cancel.to() == Some(config.executor)
                && cancel.value().is_zero()
                && cancel.input().is_empty()
                && cancel.gas_limit() == 21000
                && cancel.access_list().is_none_or(|a| a.0.is_empty()),
            "Invalid nonce cancellation"
        );
        let cancel_hash = keccak256(crypto::decode(candidate)?);
        if let Some(receipt) = worker::transaction_receipt(config, rpc, cancel_hash, &head).await? {
            return Ok(Plan::Status(
                json!({"state":if receipt["state"] == "confirmed" {"cancelled"} else {"receipt_pending"},"hash":hash,"cancellationHash":cancel_hash}),
            ));
        }
    }
    if rejected && signed["nonceConsumed"] == true {
        return Ok(Plan::Status(json!({"state":"receipt_pending","hash":hash})));
    }
    let latest = number(
        &rpc.request(
            "eth_getTransactionCount",
            json!([config.executor, head.at()]),
        )
        .await?,
    )?;
    if tx.nonce() < latest {
        // A missing receipt must not reserve inputs forever after another
        // transaction consumed this nonce. Finalized, canonical chain evidence
        // releases execution; the journal keeps every hash for receipt checks.
        if finalized_nonce(config, rpc, &head, tx.nonce()).await? {
            return Ok(Plan::Status(json!({"state":"nonce_consumed","hash":hash})));
        }
    }
    if tx.nonce() != latest {
        return Err(Delay(if tx.nonce() > latest {
            "executor_nonce_gap"
        } else {
            "executor_nonce_consumed"
        })
        .into());
    }
    let mut next = signed.clone();
    let timestamp = now();
    let last_attempt = signed["replacementAt"]
        .as_u64()
        .or_else(|| signed["signedAt"].as_u64());
    let cancel = rejected || !cancellations.is_empty();
    if !cancel {
        // Preserve the normal simulation, deadline and profitability checks.
        let outcome = Box::pin(worker::recover_direct(
            config,
            rpc,
            DirectSigned {
                raw: raw.into(),
                quote: quote.clone(),
                cost: signed["cost"].as_str().unwrap_or("").into(),
                priced_gas,
            },
            &worker.quote_key,
        ))
        .await;
        if let Ok(ref status) = outcome
            && (status["state"] == "rejected" || status["state"] == "confirmed")
        {
            return Ok(Plan::Status(status.clone()));
        }
        if last_attempt.is_none() {
            next["signedAt"] = json!(timestamp);
            return Ok(Plan::Save {
                signed: next,
                reserve: U256::ZERO,
                event: "transaction recovery resumed",
            });
        }
        if timestamp.saturating_sub(last_attempt.unwrap()) < RETRY_SECONDS {
            return outcome.map(Plan::Status);
        }
    } else if let Some(raw) = cancellations.last() {
        // These exact bytes were persisted by an earlier pass. Re-broadcasting
        // cannot create a second execution or consume a different nonce.
        rpc.canonical(&head).await?;
        let _ = rpc.request("eth_sendRawTransaction", json!([raw])).await;
        if timestamp.saturating_sub(last_attempt.unwrap_or(timestamp)) < RETRY_SECONDS {
            return Ok(Plan::Status(json!({"state":"receipt_pending","hash":hash})));
        }
    }
    ensure!(
        !config.pause_signing && config.mode != "simulate",
        Delay("signing_paused")
    );
    ensure!(
        if cancel {
            cancellations.len()
        } else {
            previous.len()
        } < MAX_REPLACEMENTS,
        Delay("replacement_limit")
    );
    let reference = cancellations
        .last()
        .map(|r| decode(r))
        .transpose()?
        .unwrap_or_else(|| tx.clone());
    let priority =
        bumped(reference.max_priority_fee_per_gas().unwrap_or_default())?.max(head.priority);
    let max_fee = bumped(reference.max_fee_per_gas())?
        .max(add(head.max_fee, priority.saturating_sub(head.priority))?)
        .max(priority);
    ensure!(
        max_fee <= uint(&config.max_fee_per_gas_wei)?,
        Delay("replacement_fee_cap")
    );
    let priced = Head {
        max_fee,
        priority,
        ..head
    };
    let gas = if cancel { 21000 } else { tx.gas_limit() };
    let cost = if cancel {
        // A self-transfer must remain a simple nonce cancellation even if the
        // operator accidentally delegated its executor through EIP-7702.
        ensure!(
            rpc.request("eth_getCode", json!([config.executor, priced.at()]))
                .await?
                == "0x",
            Delay("executor_not_plain_account")
        );
        let (execution, l1, operator) = rpc
            .costs(config, &priced, gas, config.unsigned_bytes)
            .await?;
        add(add(execution, l1)?, operator)?
    } else {
        quote.authenticate(config, &worker.quote_key)?;
        let simulated = rpc
            .simulate(
                config,
                config.transaction_target(&quote.operation)?,
                tx.input(),
                &priced,
                batch,
            )
            .await?;
        ensure!(simulated.estimate <= gas, Delay("replacement_gas_limit"));
        // Priced at the replacement's own, bumped tip.
        let gas_used = priced_gas.unwrap_or(0).max(simulated.gas_used);
        let priced_cost =
            worker::economics(config, rpc, &quote, &priced, gas_used, gas.max(gas_used)).await;
        priced_cost.map_err(|_| Delay("not_profitable_or_pricing_unavailable"))?
    };
    ensure!(
        cost <= uint(&config.max_transaction_wei)?,
        Delay("replacement_budget")
    );
    let reserved = uint(signed["cost"].as_str().unwrap_or(""))?.max(cost);
    let reserve = if signed["budgetDay"].as_u64() == Some(timestamp / 86400) {
        reserved - uint(signed["cost"].as_str().unwrap_or(""))?
    } else {
        reserved
    };
    ensure!(
        add(daily, reserve)? <= uint(&config.daily_budget_wei)?,
        Delay("daily_budget")
    );
    let balance = quantity(
        &rpc.request("eth_getBalance", json!([config.executor, "pending"]))
            .await?,
    )?;
    ensure!(
        balance >= add(other_outstanding, reserved)?,
        Delay("insufficient_balance")
    );
    let ready: Result<()> = async {
        rpc.canonical(&priced).await?;
        ensure!(now() / 86400 == timestamp / 86400, "Budget day changed");
        if !cancel {
            quote.authenticate(config, &worker.quote_key)?;
            ensure!(
                quote.has_direct_window(priced.timestamp)?,
                "Quote too close to expiry"
            );
        }
        Ok(())
    }
    .await;
    let signer = worker
        .signer
        .as_ref()
        .filter(|signer| signer.address() == config.executor);
    let (Ok(()), Some(signer)) = (ready, signer) else {
        anyhow::bail!("Replacement not signed");
    };
    let replacement = TxEip1559 {
        chain_id: config.chain_id,
        nonce: tx.nonce(),
        gas_limit: gas,
        max_fee_per_gas: priced.max_fee.try_into()?,
        max_priority_fee_per_gas: priced.priority.try_into()?,
        to: TxKind::Call(if cancel {
            config.executor
        } else {
            tx.to().unwrap()
        }),
        input: if cancel {
            Default::default()
        } else {
            tx.input().clone()
        },
        access_list: if cancel {
            Default::default()
        } else {
            tx.access_list().cloned().unwrap_or_default()
        },
        ..Default::default()
    };
    let signature = signer.sign_hash_sync(&replacement.signature_hash())?;
    let replacement = replacement.into_signed(signature).encoded_2718();
    let encoded = format!("0x{}", hex::encode(&replacement));
    if cancel {
        let mut candidates = cancellations;
        candidates.push(encoded);
        next["cancelRaw"] = json!(candidates);
    } else {
        let mut candidates = previous;
        candidates.push(raw.into());
        next["previousRaw"] = json!(candidates);
        next["raw"] = json!(encoded);
        next["hash"] = json!(keccak256(&replacement));
    }
    next["cost"] = json!(reserved.to_string());
    next["budgetDay"] = json!(timestamp / 86400);
    next["replacementAt"] = json!(timestamp);
    Ok(Plan::Save {
        signed: next,
        reserve,
        event: if cancel {
            "nonce cancellation prepared"
        } else {
            "transaction fee replacement prepared"
        },
    })
}

#[cfg(test)]
mod tests {
    use super::super::super::{
        crypto,
        storage::{db, journal},
        tests::support::{self, MockChain},
    };
    use super::*;
    use alloy::signers::local::Secp256k1Signer;
    use std::{
        collections::BTreeMap,
        env, fs,
        sync::{Arc, atomic::Ordering},
    };
    use tokio::task::JoinHandle;

    async fn fixture() -> (Worker, Value, Arc<MockChain>, JoinHandle<()>) {
        let (rpc, chain, server) = support::mock().await;
        let mut config = support::config();
        support::enable_test_signing(&mut config);
        let signer = Secp256k1Signer::random();
        config.executor = signer.address();
        chain
            .empty_accounts
            .lock()
            .unwrap()
            .push(config.executor.to_string());
        config.code_hashes = rpc
            .deployment_hashes(&config, &rpc.head(&config).await.unwrap())
            .await
            .unwrap();
        let mut signed = worker::evaluate_direct(
            &config,
            &rpc,
            support::direct_fixture(&config, &rpc).await,
            &[7; 32],
            &crate::tests::support::submission_keys(),
            &crate::tests::support::fee_key(),
            Some(&signer),
        )
        .await
        .unwrap();
        assert_eq!(signed["state"], "signed");
        signed["budgetDay"] = json!(now() / 86400);
        signed["signedAt"] = json!(now() - 120);
        (
            Worker {
                config,
                rpc,
                signer: Some(signer),
                db: db::lazy_pool("postgresql://test:test@127.0.0.1:1/test?sslmode=require")
                    .unwrap(),
                quote_key: [7; 32],
                submission_key: crate::tests::support::submission_keys(),
                fee_key: crate::tests::support::fee_key(),
            },
            signed,
            chain,
            server,
        )
    }
    fn receipt(hash: &str) -> Value {
        json!({"transactionHash":hash,"blockNumber":"0x64","blockHash":format!("0x{}", "aa".repeat(32)),"status":"0x1"})
    }

    #[tokio::test]
    async fn nonce_gap_and_pending_nonce_defer_without_reserving_another_nonce() {
        let (worker, _, chain, server) = fixture().await;
        chain.latest_nonce.store(2, Ordering::SeqCst);
        for (reserved, pending) in [(5, 2), (2, 3)] {
            chain.pending_nonce.store(pending, Ordering::SeqCst);
            let mut input = support::direct_fixture(&worker.config, &worker.rpc).await;
            input.next_nonce = reserved;
            let result = worker::evaluate_direct(
                &worker.config,
                &worker.rpc,
                input,
                &[7; 32],
                &crate::tests::support::submission_keys(),
                &crate::tests::support::fee_key(),
                worker.signer.as_ref(),
            )
            .await
            .unwrap();
            assert_eq!(result["reason"], "executor_nonce_gap");
            assert_eq!(result["blockingNonce"], 2);
            assert!(result.get("raw").is_none());
        }
        chain.pending_nonce.store(2, Ordering::SeqCst);
        let mut input = support::direct_fixture(&worker.config, &worker.rpc).await;
        input.next_nonce = 2;
        let result = worker::evaluate_direct(
            &worker.config,
            &worker.rpc,
            input,
            &[7; 32],
            &crate::tests::support::submission_keys(),
            &crate::tests::support::fee_key(),
            worker.signer.as_ref(),
        )
        .await
        .unwrap();
        assert_eq!(result["nonce"], 2);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        server.abort();
    }

    /// The proof, its fee quote and its signed transaction stay identical.
    /// Only the canonical block moves from two inclusion slots to one.
    #[tokio::test]
    async fn one_slot_left_stops_admission_replay_and_replacement_but_not_receipts() {
        let (worker, _, chain, server) = fixture().await;
        let config = &worker.config;
        let rpc = &worker.rpc;
        let mut quote = support::quote(config, rpc, "transfer").await;
        // Both new block times fit the RPC's 30-second clock-skew allowance.
        // Local time alone still allows execution at either block.
        let end = now() + 42;
        quote.deadline = end.to_string();
        quote.signature =
            crate::domain::quote::sign(&worker.quote_key, &quote.signing_bytes().unwrap()).unwrap();
        let payload = support::payload(config, &quote);
        let evaluate = async || {
            worker::evaluate_direct(
                config,
                rpc,
                support::direct_input(config, &payload),
                &worker.quote_key,
                &worker.submission_key,
                &worker.fee_key,
                worker.signer.as_ref(),
            )
            .await
            .unwrap()
        };
        let mut signed = evaluate().await;
        assert_eq!(signed["state"], "signed");
        signed["budgetDay"] = json!(now() / 86400);
        // Make a fee bump eligible on the next pass through nonce recovery.
        signed["signedAt"] = json!(now() - RETRY_SECONDS - 1);
        let saved = || DirectSigned {
            raw: signed["raw"].as_str().unwrap().into(),
            quote: serde_json::from_value(signed["quote"].clone()).unwrap(),
            cost: signed["cost"].as_str().unwrap().into(),
            priced_gas: signed["pricedGas"].as_u64(),
        };
        let head_at = |number, timestamp| {
            let hash = format!("0x{number:064x}");
            chain
                .headers
                .lock()
                .unwrap()
                .insert(format!("0x{number:x}"), (timestamp, hash));
            chain.block_number.store(number, Ordering::SeqCst);
        };
        head_at(101, end - 24);
        let sent = worker::recover_direct(config, rpc, saved(), &worker.quote_key)
            .await
            .unwrap();
        assert_eq!(sent["state"], "broadcast");
        assert_eq!(sent["hash"], signed["hash"]);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        head_at(102, end - 12);
        assert!(quote.has_direct_window(now()).unwrap());
        let admission = evaluate().await;
        assert_eq!(admission["state"], "rejected");
        assert_eq!(admission["reason"], "expired");
        assert!(admission.get("raw").is_none());
        let recover = async || {
            plan(&worker, &signed, false, U256::ZERO, U256::ZERO)
                .await
                .unwrap()
        };
        let Plan::Status(rejected) = recover().await else {
            panic!("replacement signed")
        };
        assert_eq!(rejected["state"], "rejected");
        assert_eq!(rejected["reason"], "expired");
        assert_eq!(rejected["hash"], signed["hash"]);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        // The first broadcast can have landed even though the RPC did not
        // return its receipt until the rebroadcast window had closed.
        let hash = signed["hash"].as_str().unwrap();
        let mut mined = receipt(hash);
        mined["blockNumber"] = json!("0x65");
        mined["blockHash"] = json!(format!("0x{:064x}", 101));
        chain.receipts.lock().unwrap().insert(hash.into(), mined);
        let Plan::Status(settled) = recover().await else {
            panic!("confirmed transaction retried")
        };
        assert_eq!(settled["state"], "confirmed");
        assert_eq!(settled["hash"], signed["hash"]);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        server.abort();
    }

    #[tokio::test]
    async fn fee_replacement_preserves_call_and_nonce_and_reconciles_either_hash_after_restart() {
        let (worker, saved, chain, server) = fixture().await;
        let original = decode(saved["raw"].as_str().unwrap()).unwrap();
        // Simulate fees rising above the original cap. No old/new transaction
        // can be sent until the new fees are reserved and saved.
        chain.base_fee.store(3, Ordering::SeqCst);
        let Plan::Save {
            signed, reserve, ..
        } = plan(&worker, &saved, false, U256::ZERO, U256::ZERO)
            .await
            .unwrap()
        else {
            panic!("expected replacement")
        };
        let replacement = decode(signed["raw"].as_str().unwrap()).unwrap();
        assert_eq!(original.nonce(), replacement.nonce());
        assert_eq!(original.input(), replacement.input());
        assert_eq!(original.to(), replacement.to());
        assert_eq!(original.gas_limit(), replacement.gas_limit());
        assert!(replacement.max_fee_per_gas() > original.max_fee_per_gas());
        assert!(replacement.max_priority_fee_per_gas() > original.max_priority_fee_per_gas());
        assert!(reserve > U256::ZERO);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        let root =
            env::temp_dir().join(format!("seal-nonce-{}", hex::encode(crypto::random_key())));
        journal::private_dir(&root).unwrap();
        let path = root.join("journal.bin");
        let mut journal = journal::Journal::load(path.clone(), [9; 32], "test".into()).unwrap();
        let mut data = journal.data.clone();
        data.next_nonce = 1;
        data.records = BTreeMap::from([(
            "intent".into(),
            journal::Record {
                progress: None,
                digest: "test".into(),
                state: "broadcast".into(),
                deadline: now() + 900,
                nullifiers: vec![],
                request: None,
                signed: Some(signed.clone()),
                hash: signed["hash"].as_str().map(str::to_owned),
                reason: None,
                remote: false,
                completed_at: None,
                operation: None,
                follow_up: None,
            },
        )]);
        journal.commit(data).unwrap();
        let restarted = journal::Journal::load(path, [9; 32], "test".into()).unwrap();
        let signed = restarted.data.records["intent"].signed.as_ref().unwrap();
        assert!(
            matches!(plan(&worker, signed, false, reserve, U256::ZERO).await.unwrap(), Plan::Status(status) if status["state"] == "broadcast")
        );
        assert_eq!(
            chain.sent_raw.lock().unwrap().last().unwrap(),
            signed["raw"].as_str().unwrap()
        );
        for hash in [
            saved["hash"].as_str().unwrap(),
            signed["hash"].as_str().unwrap(),
        ] {
            *chain.receipts.lock().unwrap() = BTreeMap::from([(hash.into(), receipt(hash))]);
            assert!(
                matches!(plan(&worker, signed, false, reserve, U256::ZERO).await.unwrap(), Plan::Status(status) if status["state"] == "confirmed" && status["hash"] == hash)
            );
        }
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn rejected_nonce_is_cancelled_without_reexecuting_intent_and_original_can_still_win() {
        let (worker, saved, chain, server) = fixture().await;
        let Plan::Save { signed, .. } = plan(&worker, &saved, true, U256::ZERO, U256::ZERO)
            .await
            .unwrap()
        else {
            panic!("expected cancellation")
        };
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        let raw = signed["cancelRaw"][0].as_str().unwrap();
        let cancellation = decode(raw).unwrap();
        assert_eq!(cancellation.nonce(), 0);
        assert_eq!(cancellation.to(), Some(worker.config.executor));
        assert!(cancellation.value().is_zero() && cancellation.input().is_empty());
        assert_eq!(cancellation.gas_limit(), 21000);
        plan(&worker, &signed, true, U256::ZERO, U256::ZERO)
            .await
            .unwrap();
        assert_eq!(chain.sent_raw.lock().unwrap().as_slice(), [raw]);
        let hash = format!("{:#x}", keccak256(crypto::decode(raw).unwrap()));
        chain
            .receipts
            .lock()
            .unwrap()
            .insert(hash.clone(), receipt(&hash));
        assert!(
            matches!(plan(&worker, &signed, true, U256::ZERO, U256::ZERO).await.unwrap(), Plan::Status(status) if status["state"] == "cancelled" && status["hash"] == saved["hash"])
        );
        // If the original won instead, it must be reported as execution, even
        // after expiry/rejection and even after a cancellation was signed.
        *chain.receipts.lock().unwrap() = BTreeMap::from([(
            saved["hash"].as_str().unwrap().into(),
            receipt(saved["hash"].as_str().unwrap()),
        )]);
        assert!(
            matches!(plan(&worker, &signed, true, U256::ZERO, U256::ZERO).await.unwrap(), Plan::Status(status) if status["state"] == "confirmed")
        );
        server.abort();
    }

    #[tokio::test]
    async fn recovery_limits_and_missing_nonce_fail_closed_without_signing_a_new_action() {
        let (mut worker, saved, chain, server) = fixture().await;
        let policy = worker.config.clone();
        for reason in [
            "replacement_fee_cap",
            "daily_budget",
            "signing_paused",
            "executor_not_plain_account",
        ] {
            worker.config = policy.clone();
            match reason {
                "replacement_fee_cap" => worker.config.max_fee_per_gas_wei = "3".into(),
                "daily_budget" => worker.config.daily_budget_wei = "0".into(),
                "signing_paused" => worker.config.pause_signing = true,
                _ => chain.empty_accounts.lock().unwrap().clear(),
            }
            let mut signed = saved.clone();
            if reason == "daily_budget" {
                signed["budgetDay"] = json!(0);
            }
            let error = plan(&worker, &signed, true, U256::ZERO, U256::ZERO)
                .await
                .unwrap_err();
            assert_eq!(error.downcast_ref::<Delay>().unwrap().0, reason);
        }
        worker.config = policy;
        chain.latest_nonce.store(1, Ordering::SeqCst);
        *chain.finalized_nonce.lock().unwrap() = Some(0);
        assert_eq!(
            plan(&worker, &saved, true, U256::ZERO, U256::ZERO)
                .await
                .unwrap_err()
                .downcast_ref::<Delay>()
                .unwrap()
                .0,
            "executor_nonce_consumed"
        );
        *chain.finalized_nonce.lock().unwrap() = Some(1);
        assert!(matches!(
            plan(&worker, &saved, false, U256::ZERO, U256::ZERO).await.unwrap(),
            Plan::Status(status) if status["state"] == "nonce_consumed"
        ));
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        server.abort();
    }
}
