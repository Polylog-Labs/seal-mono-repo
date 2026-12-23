//! Human views use exactly the amounts returned to a machine.
use serde_json::Value;

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("–")
}

pub(in crate::cli) fn print(data: &Value) {
    let name = text(&data["profile"]);
    println!("Sandbox · {name} · simulated funds");
    if let Some(id) = data["operationId"].as_str() {
        let unit = text(&data["unit"]);
        let stage = text(&data["stage"]);
        let contact = text(&data["recipient"]["name"]);
        println!(
            "\n{stage} · {id}\nSend from {} to {contact}",
            text(&data["from"])
        );
        for (label, field) in [
            ("Recipient target", "recipientTarget"),
            ("Relay fee", "relayFee"),
            ("Claim allowance", "claimAllowance"),
            ("Total debit", "totalDebit"),
        ] {
            println!("{label:<19} {:>14} {unit}", text(&data[field]));
        }
        if data["steps"][0] == "combine" {
            println!("The simulation combines notes before sending.");
        }
        if data["kind"] == "direct" {
            println!("Direct payment. Delivery is final and cannot be reclaimed.");
        } else {
            println!("The recipient must claim. The actual fee can change the amount received.");
        }
        match stage {
            "review" => {
                println!(
                    "\nNothing sent. Inspect with\n  seal --profile {name} operation show {id}"
                );
                println!("After approval, run\n  seal --profile {name} operation execute {id}");
            }
            "confirmed" => {
                println!(
                    "\nSimulated delivery complete. Balance after this payment: {} {unit}",
                    text(&data["balanceAfter"])
                );
                if data["claim"] == "awaiting_claim" {
                    println!(
                        "Awaiting claim. Unclaimed funds become reclaimable after seven days."
                    );
                }
            }
            "cancelled" => println!("Review cancelled. Nothing sent."),
            _ => {}
        }
    } else if let Some(rows) = data["balances"].as_array() {
        println!(
            "\n{:<12} {:>15} {:>15} {:>12}",
            "Position", "Available", "One spend", "Claimable"
        );
        for row in rows {
            println!(
                "{:<12} {:>15} {:>15} {:>12}",
                text(&row["position"]["id"]),
                text(&row["available"]),
                text(&row["maxSingleSpend"]),
                text(&row["claimable"])
            );
        }
        if let Some(notes) = data["notes"].as_array() {
            println!("\nIndividual notes");
            for note in notes {
                println!("  {}  {}", text(&note["position"]), text(&note["amount"]));
            }
        }
        println!("\nOne spend uses up to two notes. Larger sends include a combine step.");
    } else if data["funded"].is_boolean() {
        let status = if data["funded"] == true {
            "Funded"
        } else {
            "Empty"
        };
        println!(
            "{status} profile ready. Contacts are @alex and @sam.\n\n  seal --profile {name} balance"
        );
        if data["funded"] == true {
            println!(
                "  seal --profile {name} payment send --from USDC:aave --amount 10.50 --to @alex"
            );
        }
    } else if let Some(ops) = data["operations"].as_array() {
        for op in ops {
            println!(
                "{}  {:<10} {}",
                text(&op["operationId"]),
                text(&op["stage"]),
                text(&op["requestId"])
            );
        }
        if ops.is_empty() {
            println!("No saved operations.");
        }
        if let Some(cursor) = data["nextCursor"].as_str() {
            println!("More with `seal --profile {name} operation list --cursor {cursor}`.");
        }
    } else if let Some(rows) = data["payments"].as_array() {
        for row in rows {
            println!(
                "{}  {} @{}  {} {}  {}",
                text(&row["id"]),
                text(&row["direction"]),
                text(&row["contact"]),
                text(&row["amount"]),
                text(&row["unit"]),
                text(&row["status"])
            );
        }
        if rows.is_empty() {
            println!("No payments.");
        }
    } else {
        println!("{data:#}");
    }
}
