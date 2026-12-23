//! The public guide is bundled at build time. Planning never fetches content,
//! loads a wallet, resolves a destination or invokes a shell.
use std::time::Duration;

use anyhow::Result;
use clap::{Args, Subcommand};
use serde_json::{Value, json};

use super::{Problem, units};

mod check;
mod earn;
pub(super) use check::Check;

#[derive(Subcommand)]
pub(super) enum OutcomeCommand {
    /// Show the goals, supported planning inputs and agent guide
    List,
    /// Describe the steps, disclosures and approvals. This cannot send funds
    Plan(Plan),
    /// Reconcile a test deposit on chain and show the next review. No spending
    Check(Check),
}

#[derive(Args)]
struct Goal {
    /// Desired outcome. Use --wait for privacy and earn, --buy for trade
    #[arg(value_parser = ["privacy", "earn", "trade"])]
    goal: String,
    /// Requested hold, e.g. 7d. Planning does not start a timer
    #[arg(long, value_parser = units::duration,
        required_if_eq_any = [("goal","privacy"),("goal","earn")],
        conflicts_with = "buy")]
    wait: Option<Duration>,
    /// Desired proceeds from a private quote, e.g. WETH
    #[arg(long, required_if_eq("goal", "trade"))]
    buy: Option<String>,
}

#[derive(Args)]
pub(super) struct Plan {
    #[command(flatten)]
    intent: Goal,
    /// Network of the source wallet. Never bridges
    #[arg(long, value_parser = ["base", "ethereum"])]
    network: String,
    /// Token held in the source wallet, e.g. USDC
    #[arg(long)]
    asset: String,
    /// Gross amount in decimal tokens before sweep fees
    #[arg(long, allow_negative_numbers = true)]
    amount: String,
}

pub(super) fn guide() -> Result<Value> {
    Ok(serde_json::from_str(include_str!(
        "../../../docs/public/agents.json"
    ))?)
}

pub(super) fn examples() -> Result<Vec<Value>> {
    let guide = guide()?;
    Ok(["privacy", "earn", "trade"]
        .map(|id| guide["outcomes"][id]["example"].clone())
        .into())
}

pub(super) fn plan(plan: Option<&Plan>) -> Result<Value> {
    let guide = guide()?;
    let goals = &guide["outcomes"];
    let Some(plan) = plan else {
        let rows = ["privacy", "earn", "trade"].map(|id| {
            json!({
                "goal":id,"title":goals[id]["title"],"example":goals[id]["example"]
            })
        });
        return Ok(json!({
            "mode":"offline","guide":guide["url"], "availability":guide["availability"],
            "outcomes":rows,"networks":guide["networks"],
        }));
    };
    let network = &guide["networks"][&plan.network];
    let planning = &network["planning"];
    let symbol = plan.asset.to_ascii_uppercase();
    let invalid = |field| {
        Problem::new(
            "unsupported_asset",
            "Unsupported planning input for this goal and network. See `seal outcome list`.",
        )
        .field(field)
        .usage()
        .next(json!({"action":"outcome.list"}))
    };
    let decimals = planning["depositDecimals"][&symbol]
        .as_u64()
        .ok_or_else(|| invalid("asset"))? as u32;
    if plan.intent.goal == "earn"
        && !planning["earn"]
            .as_array()
            .is_some_and(|a| a.contains(&json!(symbol)))
    {
        return Err(invalid("asset").into());
    }
    let value = units::parse(&plan.amount, decimals).ok_or_else(|| {
        Problem::new(
            "invalid_amount",
            format!(
                "Use a positive decimal {symbol} amount with up to {decimals} fractional digits."
            ),
        )
        .field("amount")
        .usage()
    })?;
    // Do not suggest a command with sample parameters for a different chain or
    // amount. Keep examples on the guide and present only relevant steps here.
    let goal = &goals[&plan.intent.goal];
    let mut steps = Vec::new();
    for group in [&guide["funding"], goal] {
        for mut step in group["steps"].as_array().expect("bundled steps").clone() {
            let obj = step.as_object_mut().expect("bundled step");
            obj.remove("testCommand");
            if step["action"] == "hold" {
                step["seconds"] = json!(
                    plan.intent
                        .wait
                        .expect("required hold")
                        .as_secs()
                        .to_string()
                );
            }
            steps.push(step);
        }
    }
    let mut result = json!({
        "mode":"offline", "stage":"blocked", "reason":"mainnet_unavailable",
        "fundingEnabled":false, "availability":guide["availability"],"guide":guide["url"],
        "goal":plan.intent.goal, "title":goal["title"],"network":plan.network, "chainId":network["chainId"],
        "asset":symbol, "decimals":decimals, "gross":units::format(value,decimals),
        "grossBaseUnits":value.to_string(), "creditMode":"idle",
        "steps":steps, "next":[{"action":"sandbox.open","url":network["sandbox"],"simulated":true}]
    });
    if let Some(buy) = &plan.intent.buy {
        let target = planning["buy"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .find(|s| s.eq_ignore_ascii_case(buy) && !s.eq_ignore_ascii_case(&symbol))
            .ok_or_else(|| invalid("buy"))?;
        result["buy"] = json!(target);
    }
    Ok(result)
}

pub(super) fn print(data: &Value) {
    let string = |field: &str| data[field].as_str().unwrap_or_default();
    println!("SEAL · offline planning\n\n{}", string("availability"));
    if let Some(rows) = data["outcomes"].as_array() {
        for row in rows {
            println!(
                "\n{}\n  {}",
                row["title"].as_str().unwrap(),
                row["example"].as_str().unwrap().replace(" --json", "")
            );
        }
        for (network, info) in data["networks"].as_object().unwrap() {
            let symbols = info["planning"]["depositDecimals"]
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>()
                .join(", ");
            println!("\n{network} · plan with {symbols}");
        }
    } else {
        println!(
            "\n{} · {} {} on {} · idle credit",
            string("title"),
            string("gross"),
            string("asset"),
            string("network")
        );
        if let Some(buy) = data["buy"].as_str() {
            println!("Requested proceeds in {buy}");
        }
        for (index, step) in data["steps"].as_array().unwrap().iter().enumerate() {
            let approval = if step["requiresApproval"] == true {
                " [approval]"
            } else {
                ""
            };
            let surface = if step["surface"] == "app" {
                " [app]"
            } else {
                ""
            };
            let hold = step["seconds"]
                .as_str()
                .map(|s| format!(" · {s}s"))
                .unwrap_or_default();
            println!(
                "\n{}. {}{approval}{surface}{hold}\n   {}",
                index + 1,
                step["action"].as_str().unwrap(),
                step["instruction"].as_str().unwrap()
            );
        }
    }
    println!("\nAgent guide · {}", string("guide"));
}
