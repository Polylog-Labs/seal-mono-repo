//! Canonical public transfer evidence shared by the merchant and the wallet.
//! Only the wallet can establish the corresponding private credit.
use super::{Address, B256, Chain, IERC20, Problem, U256, Value, json};
use crate::rpc::RpcLog;
use alloy::sol_types::SolEvent;
use anyhow::Result;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::cli) struct Receipt {
    status: U256,
    transaction_hash: B256,
    pub transaction_index: U256,
    pub block_hash: B256,
    pub block_number: U256,
    pub logs: Vec<RpcLog>,
}

pub(super) fn unconfirmed() -> Problem {
    Problem::new(
        "receipt_unconfirmed",
        "The receipt could not be confirmed on this chain. Recheck the original transaction. Never send again on timeout.",
    )
}

pub(in crate::cli) async fn receipt(
    chain: &Chain,
    head: U256,
    hash: B256,
) -> Result<Option<(Receipt, U256)>> {
    let rpc = &chain.rpc;
    let Some(r) = rpc
        .request::<Option<Receipt>>("eth_getTransactionReceipt", json!([hash]))
        .await?
    else {
        return Ok(None);
    };
    if r.block_number > head {
        return Ok(None);
    }
    let block = rpc.block(&format!("{:#x}", r.block_number)).await?;
    if r.transaction_hash != hash
        || r.block_number != block.number
        || r.block_hash != block.hash
        || r.logs.iter().any(|log| {
            log.removed
                || log.transaction_hash != Some(hash)
                || log.block_number != block.number
                || log.block_hash != block.hash
        })
    {
        return Err(unconfirmed().into());
    }
    if r.status != U256::from(1) {
        return Err(Problem::new(
            "transfer_failed",
            "The transaction did not succeed. Review its receipt.",
        )
        .into());
    }
    Ok(Some((r, block.timestamp)))
}

fn wrong_transfer() -> Problem {
    Problem::new("transfer_mismatch",
      "The transaction does not show a single transfer of the expected token and amount to this address. Check its receipt.")
      .field("transfer")
}

/// Native support is deliberately limited to plain wallet transfers. Internal
/// value movements would require trusting provider-specific trace data.
async fn sender(
    chain: &Chain,
    token: Address,
    destination: Address,
    r: &mut Receipt,
    amount: U256,
) -> Result<(Address, Option<U256>)> {
    if token.is_zero() {
        let tx: Value = chain
            .rpc
            .request("eth_getTransactionByHash", json!([r.transaction_hash]))
            .await?;
        if tx["hash"] != json!(r.transaction_hash)
            || tx["blockHash"] != json!(r.block_hash)
            || serde_json::from_value::<Address>(tx["to"].clone()).ok() != Some(destination)
            || serde_json::from_value::<U256>(tx["value"].clone()).ok() != Some(amount)
        {
            return Err(wrong_transfer().into());
        }
        let from = serde_json::from_value(tx["from"].clone()).map_err(|_| wrong_transfer())?;
        return Ok((from, None));
    }
    let mut found = None;
    for log in r.logs.drain(..).filter(|l| l.address == token) {
        let index = log.log_index;
        if let Ok(event) = IERC20::Transfer::decode_log(&log.log()?)
            && event.data.to == destination
        {
            if event.data.value != amount || found.is_some() {
                return Err(wrong_transfer().into());
            }
            found = Some((event.data.from, Some(index)));
        }
    }
    Ok(found.ok_or_else(wrong_transfer)?)
}

pub(super) struct Payment {
    pub from: Address,
    pub block: U256,
    pub timestamp: U256,
    pub tx_index: U256,
    pub confirmations: U256,
    pub log_index: Option<U256>,
    pub evidence: Value,
}

pub(super) async fn payment(
    chain: &Chain,
    head: U256,
    token: Address,
    destination: Address,
    hash: B256,
    amount: U256,
) -> Result<Option<Payment>> {
    let Some((mut paid, timestamp)) = receipt(chain, head, hash).await? else {
        return Ok(None);
    };
    let (from, log_index) = sender(chain, token, destination, &mut paid, amount).await?;
    let confirmations = head - paid.block_number + U256::from(1);
    let evidence = json!({"from":from,"to":destination,"token":token,"block":paid.block_number.to_string(),
        "timestamp":timestamp.to_string(),"logIndex":log_index.map(|n|n.to_string()),
        "confirmations":confirmations.to_string(), "blockHash":paid.block_hash,
        "transactionHash":hash,"amountBaseUnits":amount.to_string()});
    Ok(Some(Payment {
        from,
        block: paid.block_number,
        timestamp,
        tx_index: paid.transaction_index,
        confirmations,
        log_index,
        evidence,
    }))
}
