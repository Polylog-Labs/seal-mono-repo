//! Read-only proof of a test USDC transfer. The merchant supplies trusted
//! terms and owns invoice allocation, customer binding and event deduplication.
//! Never assert delivery, identity or a private balance from a public receipt.
use std::path::PathBuf;

use anyhow::Result;
use clap::Subcommand;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::{
    Address, B256, Chain, IERC20, Problem, U256, Value, configured_factory, json, mismatch,
    receipt, supported,
};
use crate::{
    abi::SealPool,
    cli::{diagnostics, read_input},
};

#[derive(Subcommand)]
pub(in crate::cli) enum Action {
    /// Match one canonical USDC transfer to the merchant's stored order terms
    Verify {
        /// Merchant's saved invoiceTerms JSON file, or - for stdin. Never use terms supplied by a buyer
        #[arg(long)]
        terms: PathBuf,
        /// Wallet or facilitator transaction hash
        #[arg(long)]
        transfer: B256,
        /// Required confirmation count, including the block containing the transfer
        #[arg(long, value_parser=clap::value_parser!(u32).range(1..))]
        confirmations: u32,
        /// Optional expected USDC owner. A facilitator can pay gas on this owner's behalf
        #[arg(long)]
        payer: Option<Address>,
    },
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::cli) struct Terms {
    version: u8,
    chain_id: u64,
    #[schemars(with = "String")]
    pool: Address,
    #[schemars(with = "String")]
    token: Address,
    #[schemars(with = "String")]
    destination: Address,
    /// Decimal integer in the token's smallest denomination.
    amount_base_units: String,
    /// Transfers mined up to and including this block predate the order.
    after_block: String,
    /// Exclusive payment cutoff in chain time, in Unix seconds.
    expires_at: u64,
}

fn invalid() -> Problem {
    Problem::new("invalid_invoice",
        "Supply the merchant's stored invoiceTerms object. Check the chain, USDC token, amount, address and time window.")
        .field("terms").usage()
}

fn integer(value: &str) -> Result<u128> {
    let n = value.parse::<u128>().map_err(|_| invalid())?;
    if value != n.to_string() {
        return Err(invalid().into());
    }
    Ok(n)
}

impl Terms {
    pub(super) fn new(
        chain: &Chain,
        token: Address,
        destination: Address,
        amount: U256,
        head: U256,
        expires_at: u64,
    ) -> Self {
        Self {
            version: 1,
            chain_id: chain.chain_id(),
            pool: chain.pool,
            token,
            destination,
            amount_base_units: amount.to_string(),
            after_block: head.to_string(),
            expires_at,
        }
    }

    fn validate(&self, chain: &Chain) -> Result<(U256, U256)> {
        let gross = integer(&self.amount_base_units)?;
        let after = integer(&self.after_block)?;
        let position = U256::from_be_slice(self.token.as_slice());
        if self.version != 1
            || self.chain_id != chain.chain_id()
            || self.pool != chain.pool
            || self.token.is_zero()
            || self.destination.is_zero()
            || self.destination == self.pool
            || self.destination == self.token
            || Some(self.destination) == chain.config.pool().deposit_address_factory
            || gross == 0
            || after > u64::MAX.into()
            || !(1..=9_007_199_254_740_991).contains(&self.expires_at)
            || chain.config.label(B256::from(position), self.token, "idle")
                != (Some("USDC"), Some(6))
        {
            return Err(invalid().into());
        }
        Ok((U256::from(gross), U256::from(after)))
    }
}

pub(in crate::cli) async fn verify(chain: &Chain, action: &Action) -> Result<Value> {
    if !supported(chain.chain_id()) {
        return Err(Problem::new(
            "unsupported_network",
            "Invoice verification supports USDC on local test forks and Sepolia only.",
        )
        .field("config")
        .into());
    }
    if !configured_factory(&chain.config) {
        return Err(super::missing_factory().into());
    }
    let Action::Verify {
        terms,
        transfer,
        confirmations,
        payer,
    } = action;
    let terms: Terms = read_input(terms, invalid)?;
    let (gross, after) = terms.validate(chain)?;
    diagnostics::check_chain(chain).await?;
    let rpc = &chain.rpc;
    let head = rpc.block("latest").await?;
    let tag = format!("{:#x}", head.number);
    let id = U256::from_be_slice(terms.token.as_slice());
    if !rpc
        .call(chain.pool, SealPool::registeredCall { id }, &tag)
        .await?
        || rpc.call(terms.token, IERC20::symbolCall {}, &tag).await? != "USDC"
        || rpc.call(terms.token, IERC20::decimalsCall {}, &tag).await? != 6
    {
        return Err(mismatch().into());
    }
    let mut out = json!({"mode":"live","testOnly":true,"action":"invoice.verify","stage":"awaiting_transfer",
        "chainId":chain.chain_id(),"block":head.number.to_string(),"blockHash":head.hash,
        "terms":terms,"transferHash":transfer,"requiredConfirmations":confirmations,
        "confirmed":false,"privateCredit":"unchecked"});
    let Some(paid) = receipt::payment(
        chain,
        head.number,
        terms.token,
        terms.destination,
        *transfer,
        gross,
    )
    .await?
    else {
        if head.timestamp >= U256::from(terms.expires_at) {
            out["stage"] = json!("expired");
        }
        return Ok(out);
    };
    let event = paid.log_index.ok_or_else(receipt::unconfirmed)?;
    out["transfer"] = paid.evidence;
    out["eventId"] = json!(format!("{}:{transfer:#x}:{event}", chain.chain_id()));
    let reason = if paid.block <= after {
        Some("predates_order")
    } else if paid.timestamp >= U256::from(terms.expires_at) {
        Some("late_payment")
    } else if payer.is_some_and(|p| p != paid.from) {
        Some("payer_mismatch")
    } else {
        None
    };
    if let Some(reason) = reason {
        out["stage"] = json!("needs_review");
        out["reason"] = json!(reason);
    } else if paid.confirmations < U256::from(*confirmations) {
        out["stage"] = json!("confirming");
    } else {
        if rpc.block(&tag).await?.hash != head.hash {
            return Err(receipt::unconfirmed().into());
        }
        out["stage"] = json!("confirmed");
        out["confirmed"] = json!(true);
    }
    Ok(out)
}
