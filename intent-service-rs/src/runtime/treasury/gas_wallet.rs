//! Costs, recovery and receipt checks for converting the executor's earned fees.
use super::*;
use crate::transport::rpc::number;
use alloy::sol_types::SolEvent;

alloy::sol! {
    event Payout(uint256 indexed positionId, uint256 shares, uint256 assets, address recipient, address relayer, uint256 fee);
}

type Check<T> = std::result::Result<T, &'static str>;

/// Keep at least 80% of a swap's minimum proceeds after estimated transaction costs.
fn worthwhile(minimum: U256, cost: U256) -> bool {
    !minimum.is_zero() && cost <= minimum / U256::from(5)
}

impl Treasury {
    /// The L1 data component on Base has a fixed term per transaction. Charge
    /// approvals separately even when several are needed for a single swap.
    async fn cost(&self, head: &Head, gas: u64, bytes: u64) -> Check<U256> {
        let (execution, l1, operator) = self
            .rpc
            .costs(&self.context.config, head, gas, bytes)
            .await
            .map_err(|_| "gas_unavailable")?;
        Ok(execution.saturating_add(l1).saturating_add(operator))
    }

    pub(super) async fn check_swap_budget(
        &self,
        head: &Head,
        snapshot: &Snapshot,
        batch: &treasury::Batch,
        bytes: usize,
    ) -> Check<()> {
        let gas = batch.swap_gas(&self.context.policy);
        let mut cost = self.cost(head, gas, bytes as u64 + 256).await?;
        if !batch.approvals.is_empty() {
            let approval = self.cost(head, treasury::APPROVE_GAS, 324).await?;
            cost = cost.saturating_add(approval.saturating_mul(U256::from(batch.approvals.len())));
        }
        if !worthwhile(batch.min_total, cost) {
            return Err("swap_cost");
        }
        let cap = uint(&self.context.config.daily_budget_wei)
            .map_err(|_| "daily_budget")?
            .saturating_mul(U256::from(self.context.policy.max_budget_share_bps))
            / U256::from(10_000);
        // The executor reserves up to three times the current fee cap for a sponsored call.
        let reserve = cost.saturating_mul(U256::from(3));
        if reserve > snapshot.executor {
            return Err("insufficient_balance");
        }
        if self.context.direct.load().spent_wei.saturating_add(reserve) > cap {
            return Err("daily_budget");
        }
        Ok(())
    }

    /// A timeout never releases a token reservation. On restart, resolve it from the
    /// original hash. Missing receipts with a finalized later nonce retire the debit
    /// conservatively. Only a confirmed revert restores a credit.
    pub(super) async fn reconcile(&self, swap: &Swap) -> Result<()> {
        let receipt = self
            .rpc
            .request("eth_getTransactionReceipt", json!([swap.hash]))
            .await?;
        let executor = self.context.config.executor;
        if receipt.is_null() {
            let nonce = self
                .rpc
                .request("eth_getTransactionCount", json!([executor, "finalized"]))
                .await?;
            if number(&nonce)? <= swap.nonce {
                return Err(Delay("swap_pending").into());
            }
            self.context.direct.resolve_swap(swap.hash, false).await?;
            return Ok(());
        }
        let hash = serde_json::from_value::<B256>(receipt["transactionHash"].clone())?;
        let sender = serde_json::from_value::<Address>(receipt["from"].clone())?;
        let target = serde_json::from_value::<Address>(receipt["to"].clone())?;
        anyhow::ensure!(
            hash == swap.hash && sender == executor && target == self.context.policy.router,
            "Wrong fee swap receipt"
        );
        let status = number(&receipt["status"])?;
        anyhow::ensure!(status <= 1, "Invalid fee swap receipt");
        if status == 0 {
            let confirmed = self
                .rpc
                .request("eth_getBlockByNumber", json!(["finalized", false]))
                .await?;
            if number(&confirmed["number"])? < number(&receipt["blockNumber"])? {
                return Err(Delay("swap_pending").into());
            }
        }
        self.context.direct.resolve_swap(hash, status == 0).await
    }

    /// A fee account combines at most eight notes into one until two or fewer remain.
    /// Include the final withdrawal and all L1 data and operator charges.
    pub(super) async fn claim_cost(&self, notes: u64, head: &Head) -> Check<U256> {
        let config = &self.context.config;
        let consolidations = notes.saturating_sub(2).div_ceil(7);
        let gas = config.claim_gas().0;
        let withdrawal = config
            .action_gas
            .get("withdraw")
            .copied()
            .unwrap_or(config.fee_claim_gas);
        let mut cost = self.cost(head, withdrawal, config.unsigned_bytes).await?;
        if consolidations > 0 {
            cost = cost.saturating_add(
                self.cost(head, gas, config.unsigned_bytes)
                    .await?
                    .saturating_mul(U256::from(consolidations)),
            );
        }
        Ok(cost)
    }

    /// Only the dedicated reserve can submit fee-account withdrawals. Top it up
    /// only for an economic claim, up to its small chain-specific funding ceiling.
    pub(super) async fn prepare_claim(
        &self,
        head: &Head,
        value_usd: U256,
        notes: u64,
    ) -> Check<bool> {
        let Some(wallet) = self.context.policy.gas_wallet else {
            return Ok(true);
        };
        let config = &self.context.config;
        self.gate()?;
        let reserve = self.context.reserve.as_ref().ok_or("no_reserve")?.address();
        let eth_usd = self
            .rpc
            .price(&config.native_usd, head)
            .await
            .map_err(|_| "eth_price_unavailable")?;
        let cost = self.claim_cost(notes, head).await?;
        let available = self.balance(reserve).await.map_err(|_| "unavailable")?;
        let required = cost.saturating_mul(U256::from(2));
        let top_up = required.saturating_sub(available);
        let transfer_cost = if top_up.is_zero() {
            U256::ZERO
        } else {
            self.cost(head, treasury::TRANSFER_GAS, 256).await?
        };
        let total = cost.saturating_add(transfer_cost);
        let cost_usd = treasury::usd(total, 18, eth_usd).map_err(|_| "invalid")?;
        if !worthwhile(value_usd, cost_usd) {
            return Ok(false);
        }
        if !top_up.is_zero() {
            let balance = self
                .balance(config.executor)
                .await
                .map_err(|_| "unavailable")?;
            let floor = wallet
                .wei(wallet.floor_usd, eth_usd)
                .map_err(|_| "invalid")?
                / U256::from(4);
            if required
                > wallet
                    .wei(wallet.reserve_usd, eth_usd)
                    .map_err(|_| "invalid")?
                || balance
                    < floor
                        .saturating_add(top_up)
                        .saturating_add(transfer_cost.saturating_mul(U256::from(3)))
            {
                return Err("reserve_empty");
            }
            let hash = self
                .context
                .direct
                .sponsor(Sponsored {
                    to: reserve,
                    value: top_up,
                    input: Bytes::new(),
                })
                .await
                .map_err(|_| "reserve_funding")?;
            self.receipt(hash).await?;
        }
        Ok(true)
    }

    pub(super) async fn record_claims(&self, result: &Value, positions: &[U256]) -> Check<()> {
        if self.context.policy.gas_wallet.is_none() {
            return Ok(());
        }
        let reserve = self.context.reserve.as_ref().ok_or("no_reserve")?.address();
        let config = &self.context.config;
        for item in result["claims"].as_array().ok_or("claim_receipt")? {
            let id = item["position"]
                .as_str()
                .and_then(|v| v.parse().ok())
                .ok_or("claim_receipt")?;
            if !positions.contains(&id) {
                return Err("claim_receipt");
            }
            let token = config
                .positions
                .iter()
                .find(|p| p.id() == id)
                .ok_or("claim_receipt")?
                .token;
            if token.is_zero() {
                continue;
            }
            let hash: B256 =
                serde_json::from_value(item["txHash"].clone()).map_err(|_| "claim_receipt")?;
            let receipt = self.receipt(hash).await?;
            let amount = claimed_amount(&receipt, hash, config.pool, reserve, config.executor, id)
                .ok_or("claim_receipt")?;
            if let Some(credit) = Credit::new(config, token, amount) {
                self.context
                    .direct
                    .credit(hash, credit)
                    .await
                    .map_err(|_| "journal_unavailable")?;
            }
        }
        Ok(())
    }
}

/// Value the pool actually paid on this fee-account withdrawal, including Aave's
/// share conversion. An estimate or an unrelated wallet transfer cannot be credited.
fn claimed_amount(
    receipt: &Value,
    hash: B256,
    pool: Address,
    reserve: Address,
    executor: Address,
    id: U256,
) -> Option<U256> {
    if serde_json::from_value::<B256>(receipt["transactionHash"].clone()).ok()? != hash
        || serde_json::from_value::<Address>(receipt["from"].clone()).ok()? != reserve
        || serde_json::from_value::<Address>(receipt["to"].clone()).ok()? != pool
        || number(&receipt["status"]).ok()? != 1
    {
        return None;
    }
    receipt["logs"].as_array()?.iter().find_map(|log| {
        if serde_json::from_value::<Address>(log["address"].clone()).ok()? != pool
            || log["removed"] == true
        {
            return None;
        }
        let topics = serde_json::from_value::<Vec<B256>>(log["topics"].clone()).ok()?;
        let data = crate::crypto::decode(log["data"].as_str()?).ok()?;
        let event = Payout::decode_raw_log(topics, &data).ok()?;
        if event.positionId != id || event.recipient != executor {
            return None;
        }
        event.assets.checked_sub(event.fee)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy::sol_types::SolValue;

    #[test]
    fn fee_claim_credits_the_paid_assets_after_conversion_and_fees() {
        let hash = B256::repeat_byte(7);
        let (pool, reserve, executor) = (
            Address::with_last_byte(1),
            Address::with_last_byte(2),
            Address::with_last_byte(3),
        );
        let id = U256::from(8);
        let payout = |recipient: Address, fee: u64| {
            let fields = (
                U256::from(500),
                U256::from(550),
                recipient,
                Address::ZERO,
                U256::from(fee),
            );
            json!({"address":pool,"topics":[Payout::SIGNATURE_HASH,B256::from(id)],
                   "data":Bytes::from(fields.abi_encode())})
        };
        let mut receipt = json!({
            "transactionHash":hash, "from":reserve, "to":pool, "status":"0x1",
            "logs":[payout(reserve,0),payout(executor,5)]
        });
        let paid = |value: &Value| claimed_amount(value, hash, pool, reserve, executor, id);
        assert_eq!(paid(&receipt), Some(U256::from(545)));
        for (field, value) in [
            ("from", json!(executor)),
            ("to", json!(reserve)),
            ("status", json!("0x0")),
            ("transactionHash", json!(B256::ZERO)),
        ] {
            let mut changed = receipt.clone();
            changed[field] = value;
            assert_eq!(paid(&changed), None);
        }
        receipt["logs"][1]["removed"] = json!(true);
        assert_eq!(paid(&receipt), None);
        receipt["logs"][1] = payout(executor, 551);
        assert_eq!(paid(&receipt), None);
    }

    #[test]
    fn gas_costs_must_leave_at_least_four_fifths_of_the_minimum_return() {
        assert!(worthwhile(U256::from(100), U256::from(20)));
        assert!(!worthwhile(U256::from(99), U256::from(20)));
        assert!(!worthwhile(U256::ZERO, U256::ZERO));
    }
}
