//! Follow a spent idle credit into its own same-token Aave deposit. A balance
//! increase, a second equal deposit or an unrelated spend cannot start a hold.
use alloy::{primitives::U256, sol_types::SolEvent};
use anyhow::Result;
use serde_json::{Value, json};

use super::Problem;
use crate::{
    abi::{ConvertAdapter, SealPool},
    chain::{self, View},
    cli::deposit_address::{Credit, receipt::receipt},
    store::Event,
    wallet::{Kind, NoteRef, Wallet, b256},
};

fn unverified() -> Problem {
    Problem::new(
        "conversion_unverified",
        "Cannot match the conversion to its spend and new Aave note. Review the original transaction before continuing.",
    )
}

// Only resume the full, single-credit conversion offered by outcome check.
// For other spends leave the original credit unavailable.
pub(super) async fn resume(
    w: &Wallet,
    view: &View,
    credit: &Credit,
    required: u32,
    duration: u64,
    out: &mut Value,
) -> Result<()> {
    let Some(adapter) = w
        .chain
        .config
        .pool()
        .convert_adapter
        .filter(|a| !a.is_zero())
    else {
        return Ok(());
    };
    let notes = w.notes(view)?;
    let input = notes
        .iter()
        .find(|n| NoteRef::from(*n) == credit.note)
        .ok_or_else(unverified)?;
    let nullifier = b256(&input.nf);
    let Some(spend) = w
        .state
        .logs
        .iter()
        .find(|l| matches!(&l.event,Event::Transact{nf,..} if nf.contains(&nullifier)))
    else {
        return Ok(());
    };
    let (tx, timestamp) = receipt(&w.chain, view.head.number, spend.tx)
        .await?
        .ok_or_else(unverified)?;
    let target = credit.id | (U256::ONE << 160);
    let mut conversion = None;
    let mut deposits = Vec::new();
    let mut spends = Vec::new();
    for raw in tx.logs {
        if raw.address == w.chain.pool {
            if let Some(log) = chain::decode(raw)? {
                match log.event {
                    Event::Transact { .. } => spends.push(log),
                    Event::Deposit {
                        position,
                        cm,
                        index,
                        amount,
                        shares,
                        ..
                    } if position == target => {
                        deposits.push((cm, index, amount, shares));
                    }
                    _ => {}
                }
            }
        } else if raw.address == adapter
            && let Ok(event) = ConvertAdapter::Converted::decode_log(&raw.log()?)
            && event.data.fromPosition == credit.id
            && event.data.toPosition == target
            && event.data.sharesIn == U256::from(credit.shares)
        {
            if conversion.is_some() {
                return Err(unverified().into());
            }
            conversion = Some(event.data);
        }
    }
    let Some(event) = conversion else {
        return Ok(());
    };
    let [(cm, index, amount, shares)] = deposits.as_slice() else {
        return Err(unverified().into());
    };
    if spends.len() != 1
        || &spends[0] != spend
        || *cm != event.commitment
        || *amount != event.amount
        || *shares != event.sharesOut
        || shares.is_zero()
    {
        return Err(unverified().into());
    }
    let note = notes
        .iter()
        .find(|n| {
            n.index == *index
                && n.kind == Kind::Note
                && n.file.sk == w.keys.sk()
                && n.id == target
                && b256(&n.cm) == *cm
                && U256::from(n.shares) == *shares
        })
        .ok_or_else(unverified)?;
    let confirmations = view.head.number - tx.block_number + U256::ONE;
    let available = !note.spent && !w.reserved(view).contains(&note.nf);
    out["conversion"] = json!({
        "transactionHash":spend.tx, "blockHash":tx.block_hash, "block":spend.block.to_string(),
        "timestamp":timestamp.to_string(), "confirmations":confirmations.to_string(),
        "position":view.listed(target)?.json(&w.chain.config),
        "commitment":cm, "leafIndex":index, "shares":shares.to_string(),
        "depositedBaseUnits":amount.to_string(), "spent":note.spent, "available":available,
    });
    if !available {
        out["reason"] = json!("position_unavailable");
        return Ok(());
    }
    out.as_object_mut()
        .expect("outcome document")
        .remove("reason");
    if confirmations < U256::from(required) {
        out["stage"] = json!("confirming");
        return Ok(());
    }
    let current = w
        .chain
        .rpc
        .call(
            w.chain.pool,
            SealPool::previewRedeemCall {
                id: target,
                shares: *shares,
            },
            &format!("{:#x}", view.head.number),
        )
        .await?;
    let change = if current < *amount {
        format!("-{}", *amount - current)
    } else {
        (current - *amount).to_string()
    };
    out["conversion"]["redeemableBaseUnits"] = json!(current.to_string());
    out["conversion"]["changeBaseUnits"] = json!(change);
    let until = timestamp + U256::from(duration);
    let left = until.saturating_sub(view.head.timestamp);
    out["hold"] = json!({"startsAt":timestamp.to_string(),"endsAt":until.to_string(),
        "remainingSeconds":left.to_string(),"clock":"chain"});
    if left.is_zero() {
        out["stage"] = json!("complete");
    } else {
        out["stage"] = json!("holding");
        out["next"] = json!([{"action":"outcome.check","afterTimestamp":until.to_string()}]);
    }
    Ok(())
}
