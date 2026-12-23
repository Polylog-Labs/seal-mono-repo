//! Read and project the selected wallet, independent of browser requests.
//! The web server receives only the display document. Never serialize State,
//! entire order terms, note openings, memo links or configuration to the tab.
use std::collections::HashMap;

use anyhow::Result;
use serde_json::{Value, json};

use crate::{
    chain::{Chain, View, position_hex},
    cli::{Cli, Problem, diagnostics, keys, open, sandbox},
    store::Event,
    wallet::{Kind, Owned, Wallet, b256, digest},
};

pub(super) enum Source {
    Sandbox(String),
    Live(Box<Wallet>),
}

impl Source {
    pub async fn select(cli: &Cli) -> Result<Self> {
        if let Some(name) = &cli.profile {
            return Ok(Self::Sandbox(name.clone()));
        }
        let config = diagnostics::deployment(cli)?;
        let chain = Chain::new(config, cli.rpc_url.clone()).map_err(|_| {
            Problem::new(
                "rpc_required",
                "Select a deployment with a working RPC. Check `seal doctor --check-rpc`.",
            )
        })?;
        diagnostics::check_chain(&chain).await?;
        let mut selected = open(cli, chain)?;
        if selected.state.secret.is_none() {
            return Err(Problem::new(
                "account_required",
                "Select an existing wallet with --db, or use --profile NAME for a sandbox.",
            )
            .into());
        }
        let account = keys(cli, &mut selected)?;
        Ok(Self::Live(Box::new(Wallet::new(
            selected.chain,
            selected.store,
            selected.state,
            selected.signer,
            account,
        ))))
    }

    pub async fn read(&mut self) -> Result<Value> {
        let w = match self {
            Self::Live(w) => w,
            Self::Sandbox(name) => return sandbox::snapshot(name),
        };
        diagnostics::check_chain(&w.chain).await?;
        let view = w.snapshot().await?;
        let notes = w.notes(&view)?;
        let balances = w.balances_at(&view, &notes).await?;
        Ok(json!({
            "mode":"live","chainId":w.chain.chain_id(),"pool":w.chain.pool,
            "block":view.head.number.to_string(),"chainTime":view.head_time(),
            "balances":balances["balances"],"orders":orders(w,&view),
            "activity":activity(w,&notes),
        }))
    }
}

fn orders(w: &Wallet, view: &View) -> Vec<Value> {
    let mut rows:Vec<Value>=w.intent_rows(view).into_iter().rev().map(|row|{
        let terms=&row["terms"];
        json!({"kind":"intent","id":row["id"],"status":row["status"],"expiresAt":row["expiresAt"],
            "sell":terms["sellPosition"].as_str(),"buy":terms["buyPosition"].as_str(),
            "shares":terms["sellShares"].as_str(),"startAmount":terms["startAmount"].as_str(),
            "endAmount":terms["endAmount"].as_str(),"startsAt":terms["auctionStart"].as_u64(),
            "endsAt":terms["auctionEnd"].as_u64()})
    }).collect();
    // A locally prepared RFQ leg records the reservation and deadline.
    // Neither the amount offered nor a fill can be inferred from spent inputs.
    for leg in w.state.legs.iter().rev() {
        let spent = leg
            .nullifiers
            .iter()
            .filter_map(|n| digest(*n).ok())
            .any(|nf| view.spent.contains(&nf));
        let status = if spent {
            "closed"
        } else if leg.deadline < view.head_time() {
            "expired"
        } else {
            "open"
        };
        let mut order =
            json!({"kind":"rfq","id":leg.trade_hash,"status":status,"expiresAt":leg.deadline});
        // Hosted quotes keep their terms locally while cached. Never send
        // the offer or its private openings to the browser. Restored and
        // low-level legs may have only the reservation and the trade hash.
        if let Some(quote) = w
            .state
            .open_quotes
            .iter()
            .map(|offer| &offer["quote"])
            .find(|quote| quote["tradeHash"] == order["id"])
        {
            for (key, field) in [
                ("sell", "sellPosition"),
                ("buy", "buyPosition"),
                ("shares", "sellShares"),
                ("receiveShares", "buyShares"),
            ] {
                order[key] = json!(quote[field].as_str());
            }
        }
        rows.push(order);
    }
    rows
}

fn activity(w: &Wallet, notes: &[Owned]) -> Vec<Value> {
    let by_index: HashMap<_, _> = notes.iter().map(|n| (n.index, n)).collect();
    let inputs: HashMap<_, _> = notes.iter().map(|n| (b256(&n.nf), n)).collect();
    let sent: HashMap<_, _> = w
        .state
        .sent
        .iter()
        .filter_map(|s| s.tx.map(|tx| (tx, s)))
        .collect();
    let mut rows = Vec::new();
    for log in w.state.logs.iter().rev() {
        // Keep public pool traffic belonging to other accounts out of the view.
        let (action, position, shares, status) = match &log.event {
            Event::Deposit { index, .. } if by_index.contains_key(index) => {
                let n = by_index[index];
                (
                    "deposit",
                    position_hex(n.id),
                    n.shares.to_string(),
                    "credited",
                )
            }
            Event::Transact {
                nf, first_index, ..
            } => {
                if let Some(s) = sent.get(&log.tx) {
                    (
                        "send",
                        format!("{:#x}", s.position),
                        s.shares.clone(),
                        "confirmed",
                    )
                } else if let Some(n) = (0..3)
                    .filter_map(|i| first_index.checked_add(i))
                    .filter_map(|i| by_index.get(&i))
                    .find(|n| {
                        n.kind == Kind::Claimable
                            || matches!(n.source, "received" | "direct" | "rfq" | "link")
                    })
                {
                    let status = if n.kind == Kind::Claimable && !n.spent {
                        "claimable"
                    } else {
                        "confirmed"
                    };
                    ("receive", position_hex(n.id), n.shares.to_string(), status)
                } else if let Some(n) = nf.iter().find_map(|n| inputs.get(n)) {
                    // Inputs can include change. Do not report the full input as spent.
                    ("spend", position_hex(n.id), String::new(), "confirmed")
                } else {
                    continue;
                }
            }
            Event::Consolidate { index, .. } if by_index.contains_key(index) => {
                let n = by_index[index];
                (
                    "combine",
                    position_hex(n.id),
                    n.shares.to_string(),
                    "confirmed",
                )
            }
            _ => continue,
        };
        rows.push(
            json!({"id":log.tx,"block":log.block,"action":action,"position":position,
            "shares":shares,"status":status}),
        );
        if rows.len() == 100 {
            break;
        }
    }
    rows
}
