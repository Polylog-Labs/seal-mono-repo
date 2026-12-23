//! Recover settlement from the selected account and canonical chain alone.
//! A successful relay response is never evidence of a fill.
use alloy::{
    primitives::{B256, U256},
    sol_types::SolEvent,
};
use anyhow::Result;
use serde_json::{Value, json};

use super::{Problem, check_adapter, deposit_address::receipt::receipt};
use crate::{
    abi::RfqAdapter,
    chain::{self, position_hex},
    store::Event,
    wallet::{Kind, NoteRef, Wallet, b256, digest},
};

fn unverified() -> Problem {
    Problem::new(
        "trade_unverified",
        "Cannot match the adapter settlement and the recovered note. Review the original trade before taking any further action.",
    )
}

pub(in crate::cli) async fn status(
    w: &mut Wallet,
    hash: B256,
    confirmations: u32,
) -> Result<Value> {
    let adapter = check_adapter(&w.chain).await?;
    let view = w.sync().await?;
    let leg=w.state.legs.iter().find(|leg|leg.trade_hash==hash)
        .ok_or_else(||Problem::new("trade_not_found","No saved leg for this hash. Check the wallet and restore its account file if necessary."))?;
    let receives=leg.receives.ok_or_else(||Problem::new("missing_opening","The saved trade has no receive record. Restore the account file with the expected payment."))?;
    let mut out = json!({"action":"rfq.status","testOnly":true,"tradeHash":hash,"chainId":w.chain.chain_id(),
        "block":view.head.number.to_string(),"adapter":adapter,"deadline":leg.deadline,"settled":false,
        "requiredConfirmations":confirmations,"allowPublicFallback":false,"next":[]});
    let spent = leg
        .nullifiers
        .iter()
        .filter_map(|n| digest(*n).ok())
        .any(|nf| view.spent.contains(&nf));
    let mut matches = w.state.logs.iter().filter_map(|log| {
        let Event::Transact {
            cm, first_index, ..
        } = &log.event
        else {
            return None;
        };
        (cm[0] == receives).then_some((log, *first_index))
    });
    let Some((log, index)) = matches.next() else {
        out["stage"] = json!(if spent {
            "needs_review"
        } else if view.head_time() > leg.deadline {
            "expired"
        } else {
            "awaiting_settlement"
        });
        return Ok(out);
    };
    if matches.next().is_some() || !spent {
        return Err(unverified().into());
    }
    let (tx, _) = receipt(&w.chain, view.head.number, log.tx)
        .await?
        .ok_or_else(unverified)?;
    // A taker must see both sides in the same settlement. A spend in a
    // different transaction (for example after expiry) is never sufficient.
    let mut paid = false;
    let mut maker_notes = Vec::new();
    let mut sold = Vec::new();
    for raw in tx.logs {
        if raw.address == w.chain.pool {
            let Some(entry) = chain::decode(raw)? else {
                continue;
            };
            paid |= &entry == log;
            if let Event::Transact { nf, cm, .. } = entry.event
                && !leg.nullifiers.is_empty()
                && leg.nullifiers.iter().all(|n| nf.contains(n))
            {
                sold.push(cm[0]);
            }
        } else if raw.address == adapter
            && let Ok(event) = RfqAdapter::RfqSettled::decode_log(&raw.log()?)
            && event.data.tradeHash == hash
            && event.data.takerNote == receives
        {
            maker_notes.push(event.data.makerNote);
        }
    }
    if !paid || maker_notes.len() != 1 || sold != maker_notes {
        return Err(unverified().into());
    }
    let note = w
        .notes(&view)?
        .into_iter()
        .find(|n| n.kind == Kind::Note && n.index == index && b256(&n.cm) == receives)
        .ok_or_else(unverified)?;
    let available =
        !note.spent && !w.reserved(&view).contains(&note.nf) && note.file.sk == w.keys.sk();
    let seen = view.head.number - tx.block_number + U256::ONE;
    let confirmed = seen >= U256::from(confirmations);
    let position = position_hex(note.id);
    let shares = note.shares.to_string();
    out["settled"] = json!(confirmed);
    out["stage"] = json!(if !confirmed {
        "confirming"
    } else if available {
        "settled"
    } else {
        "credit_unavailable"
    });
    out["transactionHash"] = json!(log.tx);
    out["blockHash"] = json!(tx.block_hash);
    out["confirmations"] = json!(seen.to_string());
    out["credit"] = json!({"commitment":receives,"leafIndex":index,"shares":shares,
        "position":view.listed(note.id)?.json(&w.chain.config),"spent":note.spent,"available":available});
    if confirmed && available {
        out["next"] = json!([{"action":"withdraw.review","requiresInput":{"DESTINATION":"owner_verified_address"},
            "args":["withdraw",position,shares,"--from-note",NoteRef::from(&note).to_string(),"--recipient","DESTINATION"]}]);
    }
    Ok(out)
}
