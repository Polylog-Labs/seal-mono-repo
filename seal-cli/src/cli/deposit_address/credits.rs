//! A relayer may have swept an earlier payment. Attribute a new one only
//! after checking its own canonical receipt, the next factory sweep and
//! the exact pool leaf recovered by this account.
use super::receipt::{payment, receipt, unconfirmed};
use alloy::sol_types::SolEvent;
use anyhow::Result;

use super::{Asset, B256, Destination, Factory, Problem, U256, Value, View, Wallet, json};
use crate::{
    chain,
    store::{Event, Log},
    wallet::{NoteRef, b256},
};

fn deposits<'a>(w: &'a Wallet, d: &'a Destination) -> impl DoubleEndedIterator<Item = &'a Log> {
    w.state.logs.iter().filter(|log| {
        matches!(&log.event,Event::Deposit{position,hint,..}
            if *position==d.terms.position && *hint==d.terms.hint)
    })
}

pub(super) fn last_deposit(w: &Wallet, d: &Destination) -> Value {
    deposits(w, d).next_back().map_or(Value::Null, |log| {
        let Event::Deposit { index, .. } = log.event else {
            unreachable!()
        };
        json!({"block":log.block.to_string(),"transactionHash":log.tx,"leafIndex":index})
    })
}

pub(in crate::cli) struct Credit {
    pub note: NoteRef,
    pub id: U256,
    pub shares: u128,
    pub timestamp: U256,
    pub confirmations: U256,
    pub available: bool,
}
pub(super) async fn check(
    w: &Wallet,
    view: &View,
    asset: &Asset,
    d: &Destination,
    transfer: Option<(B256, U256)>,
    out: &mut Value,
) -> Result<Option<Credit>> {
    out["previousDeposit"] = last_deposit(w, d);
    out["stage"] = json!("address_status");
    let Some((hash, amount)) = transfer else {
        return Ok(None);
    };
    out["stage"] = json!("awaiting_transfer");
    out["transferHash"] = json!(hash);
    out["grossBaseUnits"] = json!(amount.to_string());
    let Some(paid) = payment(
        &w.chain,
        view.head.number,
        asset.token,
        d.address,
        hash,
        amount,
    )
    .await?
    else {
        return Ok(None);
    };
    out["transfer"] = paid.evidence;
    out["stage"] = json!("awaiting_sweep");
    for log in deposits(w, d).filter(|l| U256::from(l.block) >= paid.block) {
        let Event::Deposit {
            cm,
            index,
            amount: net,
            shares,
            ..
        } = log.event
        else {
            unreachable!()
        };
        let Some((swept, swept_at)) = receipt(&w.chain, view.head.number, log.tx).await? else {
            return Err(unconfirmed().into());
        };
        if swept.block_number != U256::from(log.block) {
            return Err(unconfirmed().into());
        }
        if swept.block_number == paid.block && swept.transaction_index < paid.tx_index {
            continue;
        }
        let mut result = None;
        let mut matching_leaf = false;
        for raw in swept.logs {
            if raw.address == w.chain.pool {
                matching_leaf |= chain::decode(raw)?.as_ref() == Some(log);
            } else if raw.address == d.factory
                && let Ok(event) = Factory::Swept::decode_log(&raw.log()?)
                && event.data.account == d.address
                && event.data.cm == cm
            {
                if result.is_some() {
                    return Err(unconfirmed().into());
                }
                result = Some(event.data);
            }
        }
        if !matching_leaf {
            return Err(unconfirmed().into());
        }
        let Some(event) = result else {
            continue;
        };
        // A sweep collects the whole balance. Never assign the proceeds
        // of an aggregate sweep, or a later equal amount, to this transfer.
        if event.amount != amount
            || event.fee > d.cap(amount)
            || event.amount.checked_sub(event.fee) != Some(net)
            || hash == log.tx
        {
            out["stage"] = json!("needs_review");
            out["reason"] = json!("unmatched_sweep");
            return Ok(None);
        }
        let owned = w.notes(view)?.into_iter().find(|n| {
            n.index == index && n.id == asset.position && b256(&n.cm) == cm && U256::from(n.shares) == shares
        }).ok_or_else(|| Problem::new(
            "credit_unverified",
            "A sweep was observed but the wallet did not recover the matching leaf. Check sync before using this balance.",
        ))?;
        let confirmations = view.head.number - swept.block_number + U256::from(1);
        out["stage"] = json!("credited");
        let available =
            !owned.spent && !w.reserved(view).contains(&owned.nf) && owned.file.sk == w.keys.sk();
        out["credit"] = json!({
            "position":B256::from(owned.id),"mode":"idle","transactionHash":log.tx,
            "block":log.block.to_string(),"blockHash":swept.block_hash,"timestamp":swept_at.to_string(),
            "confirmations":confirmations.to_string(),
            "leafIndex":index,"commitment":cm,"shares":shares.to_string(),"spent":owned.spent,"available":available,
            "feeBaseUnits":event.fee.to_string(),"netBaseUnits":net.to_string(),
        });
        out["next"] = json!([{"action":"balance","asset":asset.symbol,"notes":true,
             "args":["balance","--asset",asset.token.to_checksum(None),"--notes"]}]);
        return Ok(Some(Credit {
            note: NoteRef {
                index,
                commitment: cm,
            },
            id: owned.id,
            shares: owned.shares,
            timestamp: swept_at,
            confirmations,
            available,
        }));
    }
    Ok(None)
}
