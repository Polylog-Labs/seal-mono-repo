//! What the batch engine reads from the chain and asks of the executor, behind one trait so its
//! rules run in tests without either. `Live` is the service's: its RPC, the direct engine's
//! signer and journal, and `seal-stark`.

use super::{Slot, settlement};
use crate::{
    config::Config,
    domain::{abi::SealPool, quote},
    runtime::{
        direct::{BatchCall, BatchCommand, BatchSent, Direct},
        worker,
    },
    transport::rpc::{self, Head, Rpc, SimulationRevert},
};
use alloy::primitives::{Address, B256, Bytes, U256};
use alloy_sol_types::SolCall;
use anyhow::{Context, Result, ensure};

alloy::sol! {
    function transfer(address to, uint256 amount) returns (bool);
}
use serde_json::json;
use std::{path::Path, sync::Arc};

/// Sepolia's Amsterdam rules let a transaction reserve gas above the EIP-7825
/// execution cap for state creation (EIP-8037). A settlement paying new token
/// balances needs that reserve even when its receipt costs much less. Keep the
/// exception on the configured contract's final call, including replacements.
pub(crate) fn gas_ceiling(config: &Config, to: Address, input: &[u8]) -> u64 {
    if config.chain_id == 11155111
        && config.batch_settlement == Some(to)
        && input.starts_with(&settlement::settleCall::SELECTOR)
    {
        24_000_000
    } else {
        worker::MAX_TRANSACTION_GAS
    }
}

/// The gas a batch forwards with each ETH payout (`SealPool.BATCH_PAY_GAS`). A payout the
/// recipient refuses within it waits in the pool's `pending` until the recipient calls `claim`.
pub const BATCH_PAY_GAS: u64 = 50_000;

/// Simulate the net ETH payment to a contract or delegated account. A one-wei probe
/// cannot tell whether the recipient accepts the actual payment.
pub(crate) async fn eth_payout_arrives(
    config: &Config,
    rpc: &Rpc,
    head: &Head,
    slot: &Slot,
) -> Result<bool> {
    let recipient = slot.side.recipient;
    let code = rpc
        .request("eth_getCode", json!([recipient, head.at()]))
        .await?;
    if code.as_str().context("Invalid code")? == "0x" {
        return Ok(true);
    }
    let Some(shares) = slot.eth_payout_shares else {
        return Ok(false);
    };
    // Idle shares are denominated in wei. Refresh an Aave payout at the same head
    // as the recipient check, since the redemption rate can change while queued.
    let assets = if slot.aave {
        rpc.call(
            config.pool,
            SealPool::previewRedeemCall {
                id: slot.quote.fee_position(),
                shares,
            },
            head,
        )
        .await?
    } else {
        shares
    };
    let Some(amount) = assets.checked_sub(crate::config::uint(&slot.side.fee)?) else {
        return Ok(false);
    };
    if amount.is_zero() {
        return Ok(true);
    }
    // Use the contract's explicit gas budget, plus the transaction's intrinsic cost.
    let transfer = json!({
        "from":config.pool,"to":recipient,"value":format!("{amount:#x}"),"data":"0x",
        "gas":format!("0x{:x}", 21_000 + BATCH_PAY_GAS),
    });
    match rpc.request("eth_call", json!([transfer, head.at()])).await {
        Ok(_) => Ok(true),
        // A revert, or a node that reports running out of gas as an error of its own.
        Err(error)
            if error.is::<SimulationRevert>()
                || error
                    .downcast_ref::<rpc::RpcError>()
                    .is_some_and(|error| error.kind == "rejected") =>
        {
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

pub(super) fn gas_limit(config: &Config, to: Address, input: &[u8], estimate: u64) -> Result<u64> {
    let ceiling = gas_ceiling(config, to, input);
    ensure!(
        (1..=ceiling).contains(&estimate),
        "Batch gas estimate outside transaction budget"
    );
    Ok((estimate.saturating_mul(config.gas_headroom_bps) / 10_000).clamp(estimate, ceiling))
}

/// The price a transaction pays now and the caps it may be signed with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Price {
    /// The next block's base fee plus the tip: what a transaction pays if mined next.
    pub price: U256,
    /// What a batch must pay for itself at to start (`pricing::start_price`), at the gas price
    /// fees are quoted at (Ethereum mainnet's on a Sepolia test-subsidy relayer).
    pub start: U256,
    /// Twice the next base fee plus the tip, within the policy's cap.
    pub max_fee: U256,
    pub priority: U256,
    /// One fee note's share of the claim that later spends it, at the quoted price.
    pub claim: U256,
    /// The block fees are priced at (Ethereum mainnet's on a Sepolia test-subsidy relayer), and
    /// its next base fee: what the 30-day median (`gas`) samples.
    pub block: u64,
    pub base_fee: U256,
    /// `ethereum-mainnet` or `chain`.
    pub source: &'static str,
}

/// A simulated call's outcome.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Simulated {
    /// It would succeed, using this much gas.
    Gas(u64),
    /// It would revert, with this reason.
    Reverts(String),
}

#[allow(async_fn_in_trait)]
pub trait Host {
    fn config(&self) -> &Config;
    fn now(&self) -> u64;
    async fn price(&self) -> Result<Price>;
    async fn spent(&self, nullifier: B256) -> Result<bool>;
    /// What a slot's fee is worth now, in wei.
    async fn value(&self, slot: &Slot) -> Result<U256>;
    async fn simulate(&self, to: Address, data: &Bytes) -> Result<Simulated>;
    /// Whether the token a slot pays out in would take the transfer to its recipient: a refused
    /// ERC-20 transfer reverts the whole batch, and an ETH payout the recipient's code refuses
    /// within `BATCH_PAY_GAS` waits in `pending` for a claim it may never make
    /// (`eth_payout_arrives`).
    async fn pays(&self, slot: &Slot) -> Result<bool>;
    /// Whether the batch signer may send a transaction now: signing on, its key loaded.
    fn ready(&self) -> bool;
    async fn transaction(&self, command: BatchCommand) -> Result<BatchSent>;
    /// Aggregates `proofs` into `out`; with `low_memory` the prover keeps every large layer
    /// lazily (after an aggregation the kernel killed).
    async fn aggregate(&self, proofs: &[Vec<u8>], out: &Path, low_memory: bool) -> Result<()>;
    /// `count` base fees ending at block `newest` of the network fees are priced at, and the
    /// block of the first: a page of `eth_feeHistory`.
    async fn fee_history(&self, newest: u64, count: u64) -> Result<(u64, Vec<U256>)>;
    /// Whether `seal-stark batch-check` still accepts a slot's proof under its terms.
    async fn check(&self, slot: &Slot, proof: &[u8]) -> Result<bool>;
    async fn known_root(&self, root: B256) -> Result<bool>;
    async fn current_root(&self) -> Result<B256>;
    /// Sends `SealPool.commitRoot` through the executor; its transaction hash.
    async fn commit_root(&self) -> Result<B256>;
    /// A transaction's receipt with the confirmations policy asks: whether it succeeded, the gas
    /// it used and what that cost, in wei.
    async fn receipt(&self, hash: B256) -> Result<Option<(bool, u64, U256)>>;
    /// The transaction that spent a slot's notes with its own outputs (`SealPool.Transact` with
    /// its nullifiers and commitments), whoever sent it.
    async fn landed(&self, slot: &Slot) -> Result<Option<B256>>;
}

/// Whether `log` is `SealPool.Transact` spending `slot`'s notes into its own outputs: what a
/// settlement of it leaves, from any sender.
pub fn settles(log: &serde_json::Value, pool: Address, slot: &Slot) -> bool {
    use alloy_sol_types::SolEvent;
    let topic = |i: usize| serde_json::from_value::<B256>(log["topics"][i].clone()).ok();
    let Some(data) = log["data"]
        .as_str()
        .and_then(|data| crate::crypto::decode(data).ok())
    else {
        return false;
    };
    serde_json::from_value::<Address>(log["address"].clone()).ok() == Some(pool)
        && topic(0) == Some(SealPool::Transact::SIGNATURE_HASH)
        && topic(1) == Some(slot.nullifiers[0])
        && topic(2) == Some(slot.nullifiers[1])
        && data.len() >= 96
        && (0..3).all(|j| data[32 * j..32 * j + 32] == slot.commitments[j].0)
}

pub struct Live {
    pub config: Config,
    pub rpc: Rpc,
    pub direct: Arc<Direct>,
}

/// Probe transfer restrictions before aggregation. Aave holds the underlying until
/// SealPool redeems the shares in the settlement itself. Even one unit can exceed
/// the pool's idle balance. The full settlement is simulated with the real amount.
pub(super) fn payout_probe(slot: &Slot) -> Bytes {
    transferCall {
        to: slot.side.recipient,
        amount: if slot.aave { U256::ZERO } else { U256::from(1) },
    }
    .abi_encode()
    .into()
}

impl Live {
    async fn head(&self) -> Result<Head> {
        self.rpc.head(&self.config).await
    }
}

pub(super) async fn simulate_at(
    config: &Config,
    rpc: &Rpc,
    head: &Head,
    from: Address,
    to: Address,
    data: &Bytes,
) -> Result<Simulated> {
    let ceiling = gas_ceiling(config, to, data);
    let tx = json!({"from":from,"to":to,"data":data,"value":"0x0",
        "gas":format!("0x{ceiling:x}")});
    // On Geth 1.17.11 eth_call can revert on a payout that succeeds with a
    // state gas reserve. For that route use the transaction simulation in
    // eth_estimateGas itself, pinned to the same block hash.
    let state_gas = ceiling > worker::MAX_TRANSACTION_GAS;
    let method = if state_gas {
        "eth_estimateGas"
    } else {
        "eth_call"
    };
    let result = match rpc.request(method, json!([tx, head.at()])).await {
        Ok(result) => result,
        Err(error) => {
            if let Some(revert) = error.downcast_ref::<SimulationRevert>() {
                return Ok(Simulated::Reverts(revert.0.to_owned()));
            }
            return Err(error);
        }
    };
    let estimate = if state_gas {
        result
    } else {
        rpc.request("eth_estimateGas", json!([tx, head.tag()]))
            .await?
    };
    Ok(Simulated::Gas(rpc::number(&estimate)?))
}

impl Host for Live {
    fn config(&self) -> &Config {
        &self.config
    }
    fn now(&self) -> u64 {
        rpc::now()
    }
    async fn price(&self) -> Result<Price> {
        let head = self.head().await?;
        let price = quote::add(head.next_base_fee, head.priority)?;
        // Fees are judged at the price they were quoted at: Ethereum mainnet's on Sepolia in
        // test-subsidy mode (`quote::fee_price`), so its batches form as they would on mainnet.
        let mainnet = if self.config.quotes_mainnet_gas() {
            self.rpc.mainnet_gas().await
        } else {
            None
        };
        let (gas, block, source) = match mainnet {
            Some(reading) => (reading.price, reading.block, "ethereum-mainnet"),
            None => (quote::gas_price(&head), head.number, "chain"),
        };
        let start = super::pricing::start_price(gas.next_base_fee, gas.priority);
        let cap = crate::config::uint(&self.config.max_fee_per_gas_wei)?;
        let claim = quote::network_cost(
            &self.config,
            &self.rpc,
            &head,
            gas.price()?,
            "transfer",
            1,
            0,
        )
        .await?
        .claim_wei;
        Ok(Price {
            price,
            start,
            max_fee: head.max_fee.min(cap),
            priority: head.priority,
            claim,
            block,
            base_fee: gas.next_base_fee,
            source,
        })
    }
    async fn spent(&self, nullifier: B256) -> Result<bool> {
        let head = self.head().await?;
        self.rpc
            .call(
                self.config.pool,
                SealPool::nullifierSpentCall(nullifier),
                &head,
            )
            .await
    }
    async fn value(&self, slot: &Slot) -> Result<U256> {
        let head = self.head().await?;
        worker::revenue(&self.config, &self.rpc, &slot.quote, &head).await
    }
    async fn simulate(&self, to: Address, data: &Bytes) -> Result<Simulated> {
        let head = self.head().await?;
        // From the batch signer, which sends it.
        let from = self.direct.batch_address().unwrap_or(self.config.executor);
        simulate_at(&self.config, &self.rpc, &head, from, to, data).await
    }
    async fn pays(&self, slot: &Slot) -> Result<bool> {
        if slot.quote.operation != "withdraw" {
            return Ok(true);
        }
        let Some(position) = self
            .config
            .positions
            .iter()
            .find(|position| position.id == slot.quote.fee_position)
        else {
            return Ok(false);
        };
        let head = self.head().await?;
        // Checked again here: an account may have delegated to heavier code since admission.
        if position.token.is_zero() {
            return eth_payout_arrives(&self.config, &self.rpc, &head, slot).await;
        }
        let tx = json!({"from":self.config.pool,"to":position.token,"data":payout_probe(slot)});
        match self.rpc.request("eth_call", json!([tx, head.at()])).await {
            Ok(answer) => {
                let bytes = crate::crypto::decode(answer.as_str().unwrap_or("0x"))?;
                Ok(bytes.is_empty()
                    || bytes.len() == 32 && bytes[31] == 1 && bytes[..31] == [0; 31])
            }
            Err(error) if error.is::<SimulationRevert>() => Ok(false),
            Err(error) => Err(error),
        }
    }
    /// The batch signer sends on its own nonce: the executor's other transactions never hold it
    /// up, nor it them.
    fn ready(&self) -> bool {
        !self.config.pause_signing
            && self.config.mode != "simulate"
            && self.direct.batch_address().is_some()
    }
    async fn transaction(&self, command: BatchCommand) -> Result<BatchSent> {
        self.direct.batch(command).await
    }
    async fn aggregate(&self, proofs: &[Vec<u8>], out: &Path, low_memory: bool) -> Result<()> {
        let inputs = tempfile::tempdir()?;
        let mut files = Vec::with_capacity(proofs.len());
        for (i, proof) in proofs.iter().enumerate() {
            let file = inputs.path().join(format!("slot{i:02}.proof"));
            std::fs::write(&file, proof)?;
            files.push(file);
        }
        super::prover::aggregate(&self.config, &files, out, low_memory).await
    }
    async fn fee_history(&self, newest: u64, count: u64) -> Result<(u64, Vec<U256>)> {
        let params = json!([format!("0x{count:x}"), format!("0x{newest:x}"), []]);
        let history = if self.config.quotes_mainnet_gas() {
            self.rpc
                .mainnet_request("eth_feeHistory", params)
                .await
                .context("No mainnet endpoint served the fee history")?
        } else {
            self.rpc
                .background()
                .request("eth_feeHistory", params)
                .await?
        };
        let oldest = rpc::number(&history["oldestBlock"])?;
        let fees = history["baseFeePerGas"]
            .as_array()
            .context("Fee history without base fees")?
            .iter()
            .take(count as usize)
            .map(rpc::quantity)
            .collect::<Result<Vec<_>>>()?;
        anyhow::ensure!(
            fees.len() as u64 == count && oldest + count == newest + 1,
            "Fee history of another range"
        );
        Ok((oldest, fees))
    }
    async fn check(&self, slot: &Slot, proof: &[u8]) -> Result<bool> {
        let Some(values) = super::admission::proof_values(proof)
            .and_then(|values| crate::domain::stark::TransactValues::new(values).ok())
        else {
            return Ok(false);
        };
        let terms = super::prover::Terms::of(&self.config, slot, values.public_out());
        let file = tempfile::NamedTempFile::new()?;
        std::fs::write(file.path(), proof)?;
        Ok(super::prover::check(&self.config, file.path(), &terms)
            .await
            .is_ok_and(|nullifiers| nullifiers == slot.nullifiers))
    }
    async fn known_root(&self, root: B256) -> Result<bool> {
        let head = self.head().await?;
        self.rpc
            .call(self.config.pool, SealPool::knownRootCall { root }, &head)
            .await
    }
    async fn current_root(&self) -> Result<B256> {
        let head = self.head().await?;
        self.rpc
            .call(self.config.pool, SealPool::currentRootCall {}, &head)
            .await
    }
    async fn commit_root(&self) -> Result<B256> {
        self.direct
            .sponsor(crate::runtime::direct::Sponsored {
                to: self.config.pool,
                value: U256::ZERO,
                input: SealPool::commitRootCall {}.abi_encode().into(),
            })
            .await
    }
    async fn receipt(&self, hash: B256) -> Result<Option<(bool, u64, U256)>> {
        let receipt = self
            .rpc
            .request("eth_getTransactionReceipt", json!([hash]))
            .await?;
        if receipt.is_null() {
            return Ok(None);
        }
        let head = rpc::number(&self.rpc.request("eth_blockNumber", json!([])).await?)?;
        let block = rpc::number(&receipt["blockNumber"])?;
        if block.saturating_add(self.config.confirmations.max(1)) > head.saturating_add(1) {
            return Ok(None);
        }
        let gas = rpc::number(&receipt["gasUsed"])?;
        let price = rpc::quantity(&receipt["effectiveGasPrice"]).unwrap_or(U256::ZERO);
        Ok(Some((
            rpc::number(&receipt["status"])? == 1,
            gas,
            U256::from(gas).saturating_mul(price),
        )))
    }
    async fn landed(&self, slot: &Slot) -> Result<Option<B256>> {
        use alloy_sol_types::SolEvent;
        let head = rpc::number(&self.rpc.request("eth_blockNumber", json!([])).await?)?;
        let from = slot
            .admitted_block
            .max(self.config.deployment_block.unwrap_or(0));
        let filter = json!({"address":self.config.pool,"topics":[
            SealPool::Transact::SIGNATURE_HASH, slot.nullifiers[0], slot.nullifiers[1]]});
        let logs = self.rpc.logs(&filter, from, head).await?;
        Ok(logs
            .iter()
            .find(|log| settles(log, self.config.pool, slot))
            .and_then(|log| serde_json::from_value(log["transactionHash"].clone()).ok()))
    }
}

/// The batch transaction for `input` on `to` under the caps the engine chose.
pub fn call(to: Address, input: Bytes, gas: u64, max_fee: U256, priority: U256) -> BatchCall {
    BatchCall {
        to,
        input,
        gas,
        max_fee,
        priority: priority.min(max_fee),
    }
}
