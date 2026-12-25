//! Offline rehearsal. This module accepts only a profile name and simulation
//! inputs. It cannot open a live wallet, construct a chain or submit a payment.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use clap::{Args, Subcommand};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Cli, Command, PaymentCommand, Problem, units::duration};
use amount::{Asset, Position};
use payment::{CLAIM_DELAY, Operation, Request, Stage};
use store::Store;

mod amount;
mod payment;
mod render;
mod store;

pub(super) use render::print;

pub(super) fn send_contract() -> Value {
    payment::contract()
}

#[derive(Subcommand)]
pub(super) enum SandboxCommand {
    /// Create a local profile with demo contacts and simulated balances
    Init {
        name: String,
        /// Start with zero balances and no payments
        #[arg(long)]
        empty: bool,
    },
    /// Reset the selected sandbox, erasing its reviews and receipts
    Reset {
        /// Start with zero balances and no payments
        #[arg(long)]
        empty: bool,
        /// Explicitly discard the selected sandbox's history
        #[arg(long)]
        yes: bool,
    },
    /// Move the simulation clock forward, e.g. 7d
    Advance {
        #[arg(value_parser = duration)]
        by: Duration,
    },
}

#[derive(Subcommand)]
pub(super) enum OperationCommand {
    /// List saved reviews and receipts, newest first
    List {
        #[arg(long,default_value_t = 20,value_parser=clap::value_parser!(u16).range(1..=100))]
        limit: u16,
        /// Resume after this operation ID
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Inspect a review or receipt without changing it
    Show(Lookup),
    /// Approve the reviewed simulation and execute it once
    Execute { id: String },
    /// Check confirmation. Sandbox execution settles immediately
    Wait {
        id: String,
        /// Bound the wait for the saved result, e.g. 90s
        #[arg(long, value_parser = duration, default_value = "30s")]
        timeout: Duration,
    },
    /// Discard an unexecuted review. Confirmed payments cannot be cancelled
    Cancel { id: String },
}

#[derive(Args)]
pub(super) struct Lookup {
    #[arg(required_unless_present = "request_id")]
    id: Option<String>,
    /// Look up the original payment using its request ID
    #[arg(long, conflicts_with = "id", required_unless_present = "id")]
    request_id: Option<String>,
}

fn valid_name(name: &str, max: usize) -> bool {
    !name.is_empty()
        && name.len() <= max
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Serialize, JsonSchema)]
struct Response<T> {
    mode: &'static str,
    profile: String,
    simulated: bool,
    #[serde(flatten)]
    data: T,
}

const FORMAT: &str = "seal-sandbox-v1";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct State {
    format: String,
    profile: String,
    started_at: u64,
    now: u64,
    seeded: bool,
    positions: Vec<Position>,
    operations: Vec<Operation>,
}

impl State {
    fn initial(profile: &str, empty: bool) -> Self {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let mut positions = Vec::new();
        // preview/demo.ts: $31,415.926535 minus 2,500 USDT and 3.14 ETH at $1,620.
        for asset in Asset::ALL {
            positions.push(Position {
                asset,
                aave: false,
                notes: vec![],
            });
            let notes = if empty {
                vec![]
            } else {
                match asset {
                    Asset::Usdc => vec![20_000_000_000, 3_329_126_535, 500_000_000],
                    Asset::Usdt => vec![2_500_000_000],
                    Asset::Eth => vec![3_140_000_000_000_000_000],
                }
            };
            positions.push(Position {
                asset,
                aave: true,
                notes,
            });
        }
        Self {
            format: FORMAT.into(),
            profile: profile.into(),
            started_at: now,
            now,
            seeded: !empty,
            positions,
            operations: vec![],
        }
    }

    fn valid(&self, name: &str) -> bool {
        self.format == FORMAT
            && self.profile == name
            && self.started_at <= self.now
            && self.now.checked_add(CLAIM_DELAY).is_some()
            && self.positions.len() == Asset::ALL.len() * 2
            && self.positions.iter().enumerate().all(|(i, p)| {
                p.asset == Asset::ALL[i / 2]
                    && p.aave == (i % 2 == 1)
                    && p.notes.is_sorted_by(|a, b| a >= b)
                    && p.notes
                        .iter()
                        .try_fold(0u64, |total, n| total.checked_add(*n))
                        .is_some()
            })
            && self.operations.iter().all(Operation::valid)
    }

    fn welcome(&self) -> Value {
        json!({"funded":self.seeded,"contacts":payment::contact_list(),"assets":Asset::ALL,
            "next":[{"action":"balance","profile":self.profile,"asset":"USDC"}]})
    }

    fn positions(&self) -> Vec<Value> {
        self.positions.iter().map(Position::metadata).collect()
    }

    fn balance(&self, asset: Option<&str>, notes: bool) -> Result<Value> {
        let mut rows = vec![];
        let mut detail = vec![];
        for p in &self.positions {
            let unit = p.asset;
            if asset.is_some_and(|s| !s.eq_ignore_ascii_case(unit.symbol())) {
                continue;
            }
            let amount = p.balance();
            let pending = if self.seeded && p.aave && unit == Asset::Usdc {
                125_000_000
            } else {
                0
            };
            rows.push(json!({
                "position":p.metadata(), "unit":unit, "available":unit.format(amount),
                "availableBaseUnits":amount.to_string(), "held":unit.format(0),
                "claimable":unit.format(pending),
                "maxSingleSpend":unit.format(p.single()), "maxAfterCombine":unit.format(amount),
                "noteCount":p.notes.len(),
            }));
            if notes {
                detail.extend(p.notes.iter().map(|n| {
                    json!({"position":p.key(),"amount":unit.format(*n),
                    "baseUnits":n.to_string(),"reserved":false})
                }));
            }
        }
        if rows.is_empty() {
            return Err(
                Problem::new("unknown_asset", "Choose USDC, USDT or ETH in this sandbox.")
                    .field("asset")
                    .next(json!({"action":"positions"}))
                    .into(),
            );
        }
        let mut out = json!({"balances":rows});
        if notes {
            out["notes"] = json!(detail);
        }
        Ok(out)
    }

    fn transfers(&self) -> Value {
        let mut rows = vec![];
        for op in self
            .operations
            .iter()
            .rev()
            .filter(|o| o.stage == Stage::Confirmed)
        {
            let r = op.receipt();
            rows.push(json!({"id":op.id,"direction":"outgoing","kind":r["kind"],
                "contact":r["recipient"]["handle"],"unit":r["unit"],"amount":r["recipientTarget"],
                "status":r["claim"],"reclaimableAt":r["reclaimableAt"]}));
        }
        if self.seeded {
            rows.push(
                json!({"id":"welcome","direction":"incoming","kind":"reclaimable","contact":"sam",
                "amount":"125.00","unit":"USDC","status":"claimable"}),
            );
            rows.push(json!({"id":"sent","direction":"outgoing","kind":"reclaimable","contact":"alex",
                "amount":"250.00","unit":"USDT","status":"awaiting_claim","reclaimableAt":self.started_at+CLAIM_DELAY}));
        }
        for row in &mut rows {
            if row["reclaimableAt"].as_u64().is_some_and(|t| self.now >= t) {
                row["status"] = json!("reclaimable");
            }
        }
        json!({"payments":rows,"time":self.now})
    }
}

impl State {
    fn operation(&mut self, action: &OperationCommand) -> Result<(Value, bool)> {
        let missing = || {
            Problem::new(
                "operation_not_found",
                "No matching operation in this profile.",
            )
            .next(json!({"action":"operation.list"}))
        };
        let id = match action {
            OperationCommand::List { limit, cursor } => {
                let end = match cursor {
                    None => self.operations.len(),
                    Some(id) => self
                        .operations
                        .iter()
                        .position(|op| op.id == *id)
                        .ok_or_else(|| missing().field("cursor"))?,
                };
                let start = end.saturating_sub(*limit as usize);
                let rows:Vec<_> = self.operations[start..end].iter().rev()
                    .map(|op|json!({"operationId":op.id,"requestId":op.request_id,"stage":op.stage})).collect();
                let next = (start > 0).then(|| &self.operations[start].id);
                return Ok((json!({"operations":rows,"nextCursor":next}), false));
            }
            OperationCommand::Show(lookup) => {
                let op = self
                    .operations
                    .iter()
                    .find(|op| {
                        lookup.id.as_ref() == Some(&op.id)
                            || (lookup.request_id.is_some() && lookup.request_id == op.request_id)
                    })
                    .ok_or_else(missing)?;
                return Ok((op.receipt(), false));
            }
            OperationCommand::Execute { id }
            | OperationCommand::Cancel { id }
            | OperationCommand::Wait { id, .. } => id,
        };
        let op = self
            .operations
            .iter_mut()
            .find(|op| op.id == *id)
            .ok_or_else(missing)?;
        let changed = match action {
            OperationCommand::Execute { .. } => op.execute(&mut self.positions, self.now)?,
            OperationCommand::Cancel { .. } => op.cancel()?,
            OperationCommand::Wait { .. } if op.stage == Stage::Review => {
                return Err(op
                    .problem(
                        "approval_required",
                        "Nothing sent. Inspect the review before approving execution.",
                    )
                    .into());
            }
            OperationCommand::Wait { .. } => false,
            _ => unreachable!(),
        };
        Ok((op.receipt(), changed))
    }
}

/// Match the live wallet's display units. Demo positions have exactly one
/// share per token base unit. No request IDs or private files go to the tab.
pub(super) fn snapshot(name: &str) -> Result<Value> {
    let state = Store::open(name, false, Duration::from_millis(250))?.read(name)?;
    let balances: Vec<_> = state
        .positions
        .iter()
        .map(|p| {
            let shares = p.balance().to_string();
            json!({"position":p.metadata(),"assets":shares,"shares":shares,"availableShares":shares,
            "heldShares":"0","maxSingleSpendShares":p.single().to_string()})
        })
        .collect();
    let mut activity:Vec<_>=state.operations.iter().rev().take(100).map(|op|{
        let r=op.receipt();
        json!({"action":"send","id":op.id,"status":op.stage,"contact":r["recipient"]["handle"],
            "amount":r["recipientTarget"],"symbol":r["unit"],"debit":r["totalDebit"],"time":r["confirmedAt"]})
    }).collect();
    if state.seeded {
        for row in state.transfers()["payments"].as_array().expect("payments") {
            if matches!(row["id"].as_str(), Some("welcome" | "sent")) {
                activity.push(
                    json!({"action":if row["direction"]=="incoming" {"receive"}else{"send"},
                    "id":row["id"],"status":row["status"],"contact":row["contact"],
                    "amount":row["amount"],"symbol":row["unit"]}),
                );
            }
        }
    }
    Ok(json!({"mode":"sandbox","profile":name,"balances":balances,"orders":[],"activity":activity}))
}

pub(super) fn execute(cli: &Cli) -> Result<Value> {
    let mut create = false;
    let name = match &cli.command {
        Command::Sandbox {
            action: SandboxCommand::Init { name, .. },
        } => {
            if cli.profile.is_some() {
                return Err(Problem::new(
                    "profile_conflict",
                    "Use `sandbox init NAME` without --profile.",
                )
                .usage()
                .into());
            }
            create = true;
            name
        }
        _ => cli.profile.as_ref().ok_or_else(Problem::sandbox_required)?,
    };
    let request = match &cli.command {
        Command::Payment {
            action: PaymentCommand::Send(send),
        } => Some(Request::read(send)?),
        _ => None,
    };
    // Confirmation is atomic with the debit. A concurrent writer is the
    // only thing a sandbox wait can be waiting for.
    let timeout = match &cli.command {
        Command::Operation {
            action: OperationCommand::Wait { timeout, .. },
        } => *timeout,
        _ => Duration::from_secs(1),
    };
    let store = Store::open(name, create, timeout)?;
    let mut state = match &cli.command {
        Command::Sandbox {
            action: SandboxCommand::Init { empty, .. },
        } => State::initial(name, *empty),
        _ => store.read(name)?,
    };
    let (data, write) = match &cli.command {
        Command::Sandbox {
            action: SandboxCommand::Init { .. },
        } => (state.welcome(), true),
        Command::Sandbox {
            action: SandboxCommand::Reset { empty, yes },
        } => {
            if !yes {
                return Err(Problem::new(
                    "confirmation_required",
                    "Reset deletes all sandbox reviews and receipts. Add --yes to confirm.",
                )
                .field("yes")
                .into());
            }
            state = State::initial(name, *empty);
            (state.welcome(), true)
        }
        Command::Sandbox {
            action: SandboxCommand::Advance { by },
        } => {
            state.now = state
                .now
                .checked_add(by.as_secs())
                .filter(|n| *n <= 9_007_199_254_740_991 - CLAIM_DELAY)
                .ok_or_else(|| {
                    Problem::new(
                        "invalid_duration",
                        "Advance would exceed the simulation clock.",
                    )
                    .usage()
                })?;
            (state.transfers(), true)
        }
        Command::Capabilities => (
            json!({"contacts":payment::contact_list(),"positions":state.positions(),
            "payments":{"route":"relayer","kinds":["reclaimable","direct"],"units":"tokens","fees":"simulated"},
            "network":"offline","liveWallet":false}),
            false,
        ),
        Command::Doctor { .. } => (
            json!({"storage":"ok","rpc":"not_applicable","wallet":"not_applicable",
            "network":"offline","time":state.now}),
            false,
        ),
        Command::Positions => (json!({"positions":state.positions()}), false),
        Command::Balance { asset, notes } => (state.balance(asset.as_deref(), *notes)?, false),
        Command::Sync { .. } => (state.balance(None, false)?, false),
        Command::Payment {
            action: PaymentCommand::Send(_),
        } => state.review(request.expect("parsed send"))?,
        Command::Payment {
            action: PaymentCommand::List,
        } => (state.transfers(), false),
        Command::Operation { action } => state.operation(action)?,
        _ => {
            return Err(Problem::new(
                "unsupported_in_sandbox",
                "This command is unavailable in a sandbox. See `seal --profile NAME capabilities`.",
            )
            .next(json!({"action":"capabilities"}))
            .into());
        }
    };
    if write {
        store.save(&state)?;
    }
    Ok(json!(Response {
        mode: "sandbox",
        profile: name.clone(),
        simulated: true,
        data
    }))
}
