//! Sponsored two-leg settlements can miss every target block even after a builder
//! acknowledged them. Keep one signed call at the executor's nonce until it lands
//! or runs out of time. The maker independently checks the RfqSettled receipt.

use super::{Engine, log};
use crate::{
    config::Config,
    domain::{abi::RfqAdapter, quote},
    runtime::{nonce, submitter},
    transport::{
        admission::AdmissionError,
        rpc::{now, number},
    },
};
use alloy::{
    consensus::{Transaction, transaction::SignerRecoverable},
    primitives::Address,
    sol_types::SolCall,
};
use anyhow::{Context, Result, ensure};
use serde_json::json;

fn deadline(input: &[u8]) -> Result<u64> {
    Ok(RfqAdapter::settleCall::abi_decode(input)?
        .terms
        .deadline
        .try_into()?)
}

pub(super) fn bundle_deadline(
    config: &Config,
    target: Address,
    input: &[u8],
    bytes: usize,
) -> Result<Option<u64>> {
    if config.rfq.as_ref().is_some_and(|rfq| rfq.adapter == target)
        && submitter::route(config, bytes) == submitter::Route::Bundle
    {
        return Ok(Some(deadline(input)?));
    }
    Ok(None)
}

impl Engine {
    /// True while the saved RFQ holds the nonce. Both the block watcher and the
    /// recovery tick may call this, but only a new block starts another attempt.
    pub(super) async fn recover_rfq(&mut self) -> Result<bool> {
        let Some(bundle) = &mut self.journal.data.rfq_bundle else {
            return Ok(false);
        };
        let config = &self.worker.config;
        let rpc = &self.worker.rpc;
        let head = rpc.head(config).await?;
        let tx = nonce::decode(&bundle.raw)?;
        ensure!(
            tx.chain_id() == Some(config.chain_id)
                && tx.recover_signer()? == config.executor
                && tx.nonce() < self.journal.data.next_nonce
                && tx.value().is_zero()
                && tx.to().is_some()
                && self.journal.data.nonce_repair.is_none(),
            nonce::Delay("invalid_saved_nonce")
        );
        let end = deadline(tx.input())?;
        let latest = number(
            &rpc.request(
                "eth_getTransactionCount",
                json!([config.executor, head.at()]),
            )
            .await?,
        )?;
        if latest > tx.nonce() || !quote::has_inclusion_window(end, head.timestamp.max(now())) {
            rpc.canonical(&head).await?;
            let mut next = self.journal.data.clone();
            next.rfq_bundle = None;
            self.journal
                .commit(next)
                .context(AdmissionError::StorageUnavailable)?;
            log(
                "RFQ bundle retired",
                json!({"nonce":tx.nonce(),"nonceConsumed":latest>tx.nonce()}),
            );
            return Ok(false);
        }
        if bundle
            .attempted_block
            .is_some_and(|block| block >= head.number)
            || latest != tx.nonce()
            || config.pause_signing
            || config.mode == "simulate"
            || self
                .worker
                .signer
                .as_ref()
                .is_none_or(|s| s.address() != config.executor)
            || config.rfq.as_ref().map(|rfq| rfq.adapter) != tx.to()
            || submitter::route(config, (bundle.raw.len() - 2) / 2) != submitter::Route::Bundle
        {
            return Ok(true);
        }
        bundle.attempted_block = Some(head.number);
        let request = json!({"from":config.executor,"to":tx.to(),"data":tx.input(),"gas":format!("{:#x}", tx.gas_limit())});
        rpc.request("eth_call", json!([request, head.at()])).await?;
        rpc.canonical(&head).await?;
        let accepted = submitter::send_until(config, rpc, &bundle.raw, Some(end))
            .await
            .is_ok();
        log(
            "RFQ bundle retried",
            json!({"nonce":tx.nonce(),"block":head.number,"accepted":accepted}),
        );
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        runtime::direct::{Load, Sponsored, tests::engine_fixture},
        storage::{db, journal::Journal},
        tests::support,
    };
    use alloy::primitives::{B256, U256, keccak256};
    use axum::{Json, Router, routing::post};
    use serde_json::{Value, json};
    use std::{
        fs,
        sync::{Arc, Mutex, atomic::Ordering},
    };

    fn settlement(to: Address, end: u64) -> Sponsored {
        let leg = |byte| RfqAdapter::Leg {
            proof: vec![byte; 70_000].into(),
            pv: [U256::ZERO; crate::domain::stark::TRANSACT_VALUES],
            relayer: Address::ZERO,
            fee: U256::ZERO,
            memoHash: B256::ZERO,
            hint: B256::ZERO,
        };
        let input = RfqAdapter::settleCall {
            maker: leg(1),
            taker: leg(2),
            terms: RfqAdapter::Terms {
                makerNote: B256::repeat_byte(1),
                takerNote: B256::repeat_byte(2),
                deadline: U256::from(end),
                nonce: B256::repeat_byte(3),
            },
        }
        .abi_encode()
        .into();
        Sponsored {
            to,
            input,
            value: U256::ZERO,
        }
    }

    #[tokio::test]
    async fn a_missed_rfq_retries_identical_bytes_after_restart_without_a_second_charge() {
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let attempts = seen.clone();
        let app = Router::new().route("/", post(move |Json(body): Json<Value>| {
            let attempts = attempts.clone();
            async move {
                let mut log = attempts.lock().unwrap();
                log.push(body.clone());
                if log.len() == 1 {
                    Json(json!({"jsonrpc":"2.0","id":body["id"],"error":{"code":-32000,"message":"busy"}}))
                } else {
                    Json(json!({"jsonrpc":"2.0","id":body["id"],"result":{"bundleHash": B256::repeat_byte(9)}}))
                }
            }
        }));
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", socket.local_addr().unwrap());
        let builder = tokio::spawn(async move { axum::serve(socket, app).await });
        let db = db::lazy_pool("postgresql://test:test@127.0.0.1:1/test?sslmode=require").unwrap();
        let mut config = support::config();
        let adapter = Address::repeat_byte(0x35);
        config.rfq = Some(serde_json::from_value(json!({"adapter":adapter})).unwrap());
        let (mut engine, chain, server, root) = engine_fixture(config, db).await;
        engine.worker.config.submitter.builders = vec![url];
        engine.worker.config.submitter.bundle_blocks = 1;
        assert!(
            engine
                .sponsor(settlement(adapter, now() + 10))
                .await
                .is_err()
        );
        assert_eq!(engine.journal.data.next_nonce, 0);
        assert!(engine.journal.data.budgets.is_empty());
        let end = now() + 120;
        let hash = engine.sponsor(settlement(adapter, end)).await.unwrap();
        assert!(Load::of(&engine.journal.data).busy);
        let budget = engine.journal.data.budgets.clone();
        assert!(!budget.is_empty());
        engine.recover_gap().await.unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
        engine.journal = Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        chain.block_number.store(101, Ordering::SeqCst);
        engine.worker.config.pause_signing = true;
        engine.recover_gap().await.unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
        engine.worker.config.pause_signing = false;
        let builders = std::mem::take(&mut engine.worker.config.submitter.builders);
        engine.recover_gap().await.unwrap();
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        assert!(engine.journal.data.rfq_bundle.is_some());
        engine.worker.config.submitter.builders = builders;
        engine.recover_gap().await.unwrap();
        engine.recover_gap().await.unwrap();
        assert_eq!(seen.lock().unwrap().len(), 2);
        chain.block_number.store(102, Ordering::SeqCst);
        engine.recover_gap().await.unwrap();
        {
            let requests = seen.lock().unwrap();
            assert_eq!(requests.len(), 3);
            for (offset, request) in requests.iter().enumerate() {
                assert_eq!(request["method"], "eth_sendBundle");
                let params = &request["params"][0];
                assert_eq!(params["blockNumber"], format!("{:#x}", 101 + offset));
                assert_eq!(params["maxTimestamp"], end);
                let raw = crate::crypto::decode(params["txs"][0].as_str().unwrap()).unwrap();
                assert!(raw.len() > 131_072);
                assert_eq!(keccak256(raw), hash);
            }
        }
        chain.latest_nonce.store(1, Ordering::SeqCst);
        chain.block_number.store(103, Ordering::SeqCst);
        engine.recover_gap().await.unwrap();
        assert_eq!(seen.lock().unwrap().len(), 3);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        assert_eq!(engine.journal.data.budgets, budget);
        assert_eq!(engine.journal.data.next_nonce, 1);
        assert!(!Load::of(&engine.journal.data).busy);
        assert!(engine.journal.data.rfq_bundle.is_none());
        assert!(engine.journal.data.nonce_repair.is_none());
        fs::remove_dir_all(root).unwrap();
        server.abort();
        builder.abort();
    }

    #[tokio::test]
    async fn a_saved_rfq_that_ran_out_of_time_releases_its_nonce_to_gap_repair() {
        use alloy::{
            consensus::{SignableTransaction, TxEip1559},
            eips::Encodable2718,
            signers::SignerSync,
        };
        let db = db::lazy_pool("postgresql://test:test@127.0.0.1:1/test?sslmode=require").unwrap();
        let mut config = support::config();
        let adapter = Address::repeat_byte(0x35);
        config.rfq = Some(serde_json::from_value(json!({"adapter":adapter})).unwrap());
        let (mut engine, chain, server, root) = engine_fixture(config, db).await;
        chain
            .empty_accounts
            .lock()
            .unwrap()
            .push(engine.worker.config.executor.to_string());
        // Even a previously accepted transaction must not go back to a builder on restart.
        let tx = TxEip1559 {
            chain_id: engine.worker.config.chain_id,
            to: adapter.into(),
            input: settlement(adapter, now() + 10).input,
            gas_limit: 10_000_000,
            max_fee_per_gas: 100,
            max_priority_fee_per_gas: 1,
            ..Default::default()
        };
        let signer = engine.worker.signer.as_ref().unwrap();
        let signature = signer.sign_hash_sync(&tx.signature_hash()).unwrap();
        let raw = tx.into_signed(signature).encoded_2718();
        let mut data = engine.journal.data.clone();
        data.next_nonce = 1;
        data.rfq_bundle = Some(crate::storage::journal::RfqBundle {
            raw: format!("0x{}", hex::encode(raw)),
            attempted_block: None,
        });
        engine.journal.commit(data).unwrap();
        engine.recover_gap().await.unwrap();
        assert!(engine.journal.data.rfq_bundle.is_none());
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        let repair = engine.journal.data.nonce_repair.as_ref().unwrap();
        let tx = nonce::decode(repair["raw"].as_str().unwrap()).unwrap();
        assert_eq!(tx.nonce(), 0);
        assert_eq!(tx.to(), Some(engine.worker.config.executor));
        assert!(tx.value().is_zero() && tx.input().is_empty());
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }
}
