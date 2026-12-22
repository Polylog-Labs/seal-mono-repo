//! Only earned tokens may fund automatic conversions. Wallet balances alone are not income.
//! Credits and swap debits commit along with the executor's other durable state.
use super::Data;
use crate::{
    config::{Config, uint},
    domain::{quote, relay::Quote},
};
use alloy::primitives::{Address, B256, U256};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(crate) type Amounts = BTreeMap<Address, U256>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Credit {
    pub token: Address,
    pub amount: U256,
}

impl Credit {
    pub fn from_quote(config: &Config, quote: &Quote) -> Option<Self> {
        if !quote::token_fee(&quote.operation)
            || quote.chain_id != config.chain_id.to_string()
            || quote.relayer != config.executor
            || quote.pool != config.pool
            || quote.fee_note.is_some()
        {
            return None;
        }
        let position = config
            .positions
            .iter()
            .find(|p| p.id == quote.fee_position)?;
        Self::new(config, position.token, uint(&quote.fee).ok()?)
    }

    pub fn new(config: &Config, token: Address, amount: U256) -> Option<Self> {
        let policy = config.treasury.as_ref()?;
        policy.gas_wallet?;
        // Native payouts are ETH already. Never pick up an unrelated ERC-20.
        if amount.is_zero()
            || token.is_zero()
            || (token != policy.weth && !policy.tokens.contains_key(&token))
        {
            return None;
        }
        Some(Self { token, amount })
    }
}

#[derive(Clone, Default, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Earnings {
    pub available: Amounts,
    pub pending: Option<Swap>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Swap {
    pub hash: B256,
    pub nonce: u64,
    pub amounts: Amounts,
}

impl Data {
    /// Direct intents complete atomically with their credit. Batches and claims can replay
    /// after a restart, so their external identifiers must also be recorded.
    pub(crate) fn credit(&mut self, id: Option<B256>, credit: Credit) {
        if let Some(id) = id
            && self.credited.insert(format!("{id:#x}"), true).is_some()
        {
            return;
        }
        let balance = self
            .earnings
            .get_or_insert_default()
            .available
            .entry(credit.token)
            .or_default();
        *balance = balance.saturating_add(credit.amount);
    }

    pub(crate) fn reserve_swap(&mut self, swap: Swap) -> Result<()> {
        let earnings = self
            .earnings
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("No earned tokens"))?;
        ensure!(
            earnings.pending.is_none() && !swap.amounts.is_empty(),
            "Swap unavailable"
        );
        for (token, amount) in &swap.amounts {
            ensure!(
                !amount.is_zero() && earnings.available.get(token).is_some_and(|n| n >= amount),
                "Swap exceeds earned fees"
            );
        }
        for (token, amount) in &swap.amounts {
            *earnings.available.get_mut(token).unwrap() -= *amount;
        }
        earnings.pending = Some(swap);
        Ok(())
    }

    pub(crate) fn resolve_swap(&mut self, hash: B256, reverted: bool) -> Result<()> {
        let Some(earnings) = &mut self.earnings else {
            anyhow::bail!("No swap pending")
        };
        ensure!(
            earnings
                .pending
                .as_ref()
                .is_some_and(|swap| swap.hash == hash),
            "Unknown swap"
        );
        let swap = earnings.pending.take().unwrap();
        if reverted {
            for (token, amount) in swap.amounts {
                self.credit(None, Credit { token, amount });
            }
        }
        Ok(())
    }
}
