//! Terminal views for setup, balances and receipts. Keep JSON output intact
//! for automation, including the unsigned calls intended for wallet clients.
use serde_json::Value;

use super::units;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("–")
}

fn amount(value: &Value, decimals: &Value) -> String {
    match (text(value).parse::<u128>(), decimals.as_u64()) {
        (Ok(n), Some(d @ 0..=38)) => units::format(n, d as u32),
        _ => format!("{} base units", text(value)),
    }
}

fn setup(data: &Value) {
    println!("SEAL · wallet setup");
    for (label, field) in [
        ("Deployment", "deployment"),
        ("RPC", "rpc"),
        ("Signer", "signer"),
        ("Relayer", "relayer"),
        ("Wallet", "wallet"),
    ] {
        println!("{label:<13} {}", text(&data[field]));
    }
    if data["chainId"].is_number() {
        println!(
            "Chain         {}\nPool          {}",
            data["chainId"],
            text(&data["pool"])
        );
    }
    println!();
    match (text(&data["deployment"]), text(&data["rpc"])) {
        ("missing", _) => println!(
            "Try simulated funds with `seal sandbox init demo` or choose a trusted deployment with --config FILE."
        ),
        ("invalid", _) => {
            println!("Check the selected deployment JSON, chain ID and pool address.")
        }
        (_, "ok") => println!("Check available positions and routes with `seal capabilities`."),
        (_, "unchecked") => println!("Check the network with `seal doctor --check-rpc`."),
        (_, "wrong_chain") => println!(
            "Stop. The RPC serves chain {}. Check the deployment and RPC.",
            text(&data["observedChainId"])
        ),
        _ => println!("Check the RPC URL and retry `seal doctor --check-rpc`."),
    }
}

fn label(position: &Value) -> String {
    // Deployment labels can contain arbitrary text. Keep terminal output safe.
    let symbol = position["symbol"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 24
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
        })
        .unwrap_or_else(|| text(&position["token"]));
    format!("{symbol} · {}", text(&position["mode"]))
}

fn balances(data: &Value, rows: &[Value]) {
    println!(
        "SEAL · block {} · amounts redeemable before fees",
        text(&data["block"])
    );
    for row in rows {
        let pos = &row["position"];
        println!(
            "\n{}    {}",
            label(pos),
            amount(&row["assets"], &pos["decimals"])
        );
        println!("  Position      {}", text(&pos["id"]));
        println!(
            "  Shares        {} available · {} held · {} in one spend",
            text(&row["availableShares"]),
            text(&row["heldShares"]),
            text(&row["maxSingleSpendShares"])
        );
        for (name, field) in [
            ("In flight", "inFlightShares"),
            ("Claimable", "claimableShares"),
            ("Sent, pending", "pendingOutgoingShares"),
        ] {
            if row[field] != "0" {
                println!("  {name:<13} {} shares", text(&row[field]));
            }
        }
        if let Some(notes) = data["notes"].as_array() {
            for note in notes.iter().filter(|n| n["position"] == pos["id"]) {
                let state = if note["reserved"] == true {
                    "held"
                } else {
                    "free"
                };
                println!(
                    "  Leaf {:<9} {} shares · {state}",
                    note["leafIndex"],
                    text(&note["shares"])
                );
            }
        }
    }
}

fn transfer(data: &Value) {
    if let Some(hash) = data["transferHash"].as_str() {
        println!("Transfer      {hash}");
        let tx = &data["transfer"];
        if tx.is_object() {
            println!(
                "Payer         {}\nConfirmations {}",
                text(&tx["from"]),
                text(&tx["confirmations"])
            );
        }
    }
}

fn invoice(data: &Value) {
    let terms = &data["terms"];
    println!(
        "Test invoice · chain {} · {}",
        data["chainId"],
        text(&data["stage"])
    );
    println!(
        "Expected      {} USDC\nToken         {}\nDestination   {}",
        amount(&terms["amountBaseUnits"], &Value::from(6)),
        text(&terms["token"]),
        text(&terms["destination"])
    );
    transfer(data);
    if let Some(reason) = data["reason"].as_str() {
        println!("Check payment · {reason}");
    }
    if data["confirmed"] == true {
        println!(
            "Public transfer confirmed. Record this event once.\n  {}",
            text(&data["eventId"])
        );
    } else {
        println!("Payment unconfirmed. Keep the order on hold.");
    }
    println!("Private credit and delivery are unchecked.");
}

fn deposit(data: &Value) {
    let asset = text(&data["asset"]);
    let stage = text(&data["stage"]);
    let tokens = |field: &str| amount(&data[field], &data["decimals"]);
    println!(
        "Test deposit · chain {} · {asset} idle · {stage}",
        data["chainId"]
    );
    println!(
        "Address       {}  (index {})",
        text(&data["address"]),
        data["index"]
    );
    if data["native"] != true {
        println!("Token         {}", text(&data["token"]));
    }
    println!("Waiting       {} {asset}", tokens("balanceBaseUnits"));
    if data["feeCapBaseUnits"].is_string() {
        println!(
            "Gross         {} {asset}\nSweep fee     up to {} {asset}\nNet if alone  at least {} {asset}",
            tokens("grossBaseUnits"),
            tokens("feeCapBaseUnits"),
            tokens("minimumNetIfSweptAlone")
        );
    }
    if let Some(host) = data["relayer"].as_str() {
        println!("Relayer       {host}");
    }
    if let Some(state) = data["watch"]["state"].as_str() {
        println!("Watch         {state}");
    }
    transfer(data);
    println!();
    if let Some(request) = data["fundingRequest"].as_object() {
        println!(
            "Nothing sent. Check the full address, network and token before authorizing one wallet transfer."
        );
        if let Some(expiry) = request.get("watchExpiresAt") {
            println!("Watch expires at Unix time {expiry}. Check it again before sending.");
        } else {
            println!("Wallet sweep requires a separate gas payment.");
        }
        println!("Save the funding transaction hash. Never resend on timeout.");
    } else {
        match stage {
            "review" if data["via"] == "relayer" => println!(
                "Registration shares these terms with the relayer. Wait for an active watch before funding."
            ),
            "review" | "watch_registered" => {
                println!("Do not send more funds. Check the existing balance and watch.")
            }
            "sweep_review" => println!(
                "Simulation only · {} expected idle shares · wallet pays gas\nFactory       {}\nUse --json to inspect the unsigned sweep transaction before approval.",
                text(&data["sweepRequest"]["expectedShares"]),
                text(&data["factory"])
            ),
            "awaiting_transfer" | "awaiting_sweep" => {
                println!("Recheck the original transfer. Do not send again.")
            }
            "credited" | "holding" | "complete" | "confirming" | "blocked" | "ready_for_review"
            | "handoff" => {
                let credit = &data["credit"];
                println!(
                    "Received      {} {asset} idle · {} shares\nSweep fee     {} {asset}",
                    amount(&credit["netBaseUnits"], &data["decimals"]),
                    text(&credit["shares"]),
                    amount(&credit["feeBaseUnits"], &data["decimals"])
                );
                println!(
                    "Sweep         {}\nLeaf          {} · {} confirmations · {}",
                    text(&credit["transactionHash"]),
                    credit["leafIndex"],
                    text(&credit["confirmations"]),
                    if credit["available"] == true {
                        "available"
                    } else if credit["spent"] == true {
                        "spent"
                    } else {
                        "held"
                    }
                );
                if let Some(conversion) = data["conversion"].as_object() {
                    println!(
                        "Conversion    {}\nAave shares   {} · {} confirmations",
                        text(&conversion["transactionHash"]),
                        text(&conversion["shares"]),
                        text(&conversion["confirmations"])
                    );
                    if let Some(current) = conversion.get("redeemableBaseUnits") {
                        println!(
                            "Deposited     {} {asset}\nRedeemable    {} {asset} before fees",
                            amount(&conversion["depositedBaseUnits"], &data["decimals"]),
                            amount(current, &data["decimals"])
                        );
                    }
                }
                match stage {
                    "complete" => {
                        println!("The earning period has ended. The position remains open.")
                    }
                    "holding" => println!(
                        "Hold          {} seconds left · check again at chain time {}",
                        text(&data["hold"]["remainingSeconds"]),
                        text(&data["hold"]["endsAt"])
                    ),
                    "confirming" => println!(
                        "Wait for {} confirmations before continuing.",
                        data["requiredConfirmations"]
                    ),
                    "blocked" if data["reason"] == "aave_unavailable" => {
                        println!("Aave conversion is unavailable. Keep this credit idle.")
                    }
                    "blocked" => println!(
                        "This credit is held or spent. Check the wallet before proceeding."
                    ),
                    "ready_for_review" if data["goal"] == "earn" => println!(
                        "Review the conversion and minimum output first. Start the {} second hold after it confirms.",
                        text(&data["hold"]["seconds"])
                    ),
                    "ready_for_review" if data["goal"] == "trade" => println!(
                        "Review a private sale. Check the rounded amount and maker before requesting a quote."
                    ),
                    "ready_for_review" => println!(
                        "Replace DESTINATION with an address the owner verified. Check the minimum payout and gas before approval."
                    ),
                    "handoff" => println!(
                        "Review a private quote in the app after approval · {}. Stop if unavailable.",
                        text(&data["next"][0]["guide"])
                    ),
                    _ => {}
                }
            }
            "needs_review" => {
                println!("Review the sweep manually. It could include other payments.")
            }
            "address_status" => {
                println!("Add --transfer TX_HASH and --amount TOKENS to check a specific payment.")
            }
            _ => {}
        }
    }
    next_steps(data);
}

fn next_steps(data: &Value) {
    if let Some(actions) = data["next"].as_array() {
        for step in actions {
            let Some(args) = step["args"].as_array() else {
                continue;
            };
            if step["requiresApproval"] == true {
                println!("\nOnly with approval");
            }
            println!(
                "\n  seal {}",
                args.iter().map(text).collect::<Vec<_>>().join(" ")
            );
        }
    }
}

fn private_trade(data: &Value) {
    let stage = text(&data["stage"]);
    println!(
        "Private quotes · test deployment · chain {}",
        data["chainId"]
    );
    if let Some(relayer) = data["relayer"].as_str() {
        println!("Relayer       {relayer}");
    }
    if let Some(makers) = data["makers"].as_array() {
        if makers.len() != 1 {
            println!("This route needs exactly one configured maker. Do not send an order.");
        }
        for desk in makers {
            println!(
                "\n{} · {}s quote · {}s deadline",
                text(&desk["id"]),
                desk["quoteSeconds"],
                desk["deadlineSeconds"]
            );
            if let Some(pairs) = desk["pairs"].as_array() {
                for pair in pairs {
                    let limit = pair.get("maxShares").unwrap_or(&desk["maxShares"]);
                    println!(
                        "  {} → {}\n  {} to {} shares",
                        text(&pair["sellPosition"]),
                        text(&pair["buyPosition"]),
                        text(&desk["minShares"]),
                        text(limit)
                    );
                }
            }
        }
        println!(
            "\nUse `seal positions` to match the idle position IDs. Review a sale with `seal rfq quote --help`."
        );
        return;
    }
    println!("State         {stage}");
    if let Some(hash) = data["tradeHash"].as_str() {
        println!("Trade hash    {hash}");
    }
    if data["action"] == "rfq.status" {
        if let Some(tx) = data["transactionHash"].as_str() {
            let credit = &data["credit"];
            println!(
                "Settlement    {tx}\nConfirmations {} of {}\nReceived      {} shares · {}",
                text(&data["confirmations"]),
                data["requiredConfirmations"],
                text(&credit["shares"]),
                label(&credit["position"])
            );
        }
        match stage {
            "settled" => {
                println!("\nVerify the fresh destination before reviewing this withdrawal.")
            }
            "awaiting_settlement" | "confirming" => {
                println!("\nCheck this hash again later. Never repeat the submission.")
            }
            "expired" => println!(
                "\nThe deadline has passed. Recheck available balances before reviewing a new trade."
            ),
            "credit_unavailable" => {
                println!("\nSettled. The proceeds were spent or are held by another action.")
            }
            _ => {
                println!("\nCheck the original trade and wallet before taking any further action.")
            }
        }
    } else {
        let sell = text(&data["sell"]["symbol"]);
        let buy = text(&data["buy"]["symbol"]);
        println!(
            "Maker         {}\nSell          {} {sell} → {buy}",
            text(&data["maker"]),
            text(&data["sellAmount"])
        );
        println!(
            "Sell token    {}\nBuy token     {}",
            text(&data["sell"]["token"]),
            text(&data["buy"]["token"])
        );
        if let Some(rest) = data["remainingAmount"].as_str() {
            println!("Unsold        {rest} {sell} after rounding");
        }
        if let Some(net) = data["receiveAmount"].as_str() {
            println!(
                "Net proceeds  {net} {buy}\nValid until   {} (Unix time)",
                data["validUntil"]
            );
            let costs = &data["deductedCosts"];
            if costs.is_object() {
                println!(
                    "Included      {} network + {} spread in {buy} shares",
                    text(&costs["networkShares"]),
                    text(&costs["spreadShares"])
                );
            } else {
                println!("Costs         No breakdown provided");
            }
        }
        if data["mayCommitRoot"] == true && matches!(stage, "review" | "quoted") {
            println!("Gas           The signer may need to commit a root on chain.");
        }
        match stage {
            "review" => println!(
                "\nRequesting a quote shares the pair, rounded amount and fresh receive precommitment with this maker."
            ),
            "quoted" => println!(
                "\nCheck the net price independently. Executing this trade reserves the inputs and submits a proof."
            ),
            _ => println!(
                "\nCheck settlement using the original hash. Set COUNT to the required confirmations. Do not submit again."
            ),
        }
    }
    next_steps(data);
}

fn wallet(data: &Value) {
    if data["mode"] == "sandbox" {
        println!("SEAL · {} · simulated funds", text(&data["profile"]));
    } else {
        println!(
            "SEAL · chain {} · block {}",
            data["chainId"],
            text(&data["block"])
        );
    }
    let balances = data["balances"].as_array().expect("wallet positions");
    let position = |id: &Value| {
        balances
            .iter()
            .find(|r| r["position"]["id"] == *id)
            .map(|r| label(&r["position"]))
            .unwrap_or_else(|| "Unknown position".into())
    };
    println!("\nPositions · redeemable before fees");
    let mut funded = false;
    for row in balances.iter().filter(|r| r["shares"] != "0") {
        let pos = &row["position"];
        funded = true;
        println!(
            "  {:<18} {}",
            label(pos),
            amount(&row["assets"], &pos["decimals"])
        );
        if row["heldShares"] != "0" {
            println!(
                "    {} shares available · {} held",
                text(&row["availableShares"]),
                text(&row["heldShares"])
            );
        }
    }
    if !funded {
        println!("  No funded positions");
    }
    println!("\nOrders · {} open", data["openOrders"]);
    if let Some(orders) = data["orders"].as_array() {
        for row in orders {
            let pair = if row["sell"].is_string() {
                format!("{} → {}", position(&row["sell"]), position(&row["buy"]))
            } else {
                "Private quote".into()
            };
            println!(
                "  {:<12} {pair}\n    {}",
                text(&row["status"]),
                text(&row["id"])
            );
        }
    }
    if let Some(rows) = data["activity"].as_array().filter(|rows| !rows.is_empty()) {
        println!("\nRecent activity");
        for row in rows {
            let detail = if row["amount"].is_string() {
                format!("{} {}", text(&row["amount"]), text(&row["symbol"]))
            } else {
                position(&row["position"])
            };
            println!(
                "  {:<10} {:<13} {detail}\n    {}",
                text(&row["action"]),
                text(&row["status"]),
                text(&row["id"])
            );
        }
    }
    println!(
        "\nRead-only snapshot. Run `seal wallet open` with the same wallet options for live updates."
    );
}

pub(super) fn print(data: &Value) {
    if data["action"] == "skill.show" {
        print!("{}", text(&data["markdown"]));
    } else if data["action"] == "skill.install" {
        let status = if data["stage"] == "installed" {
            "Installed"
        } else {
            "Already installed"
        };
        println!("{status} · {}", text(&data["file"]));
        println!(
            "Try asking your agent “Use $seal-wallet to plan shielding ETH.” No wallet access was granted."
        );
    } else if data["requiresRecoveryWords"] == true && data["file"].is_string() {
        if data["passwordProtected"] == true {
            println!(
                "Saved a password-protected account file to {}",
                text(&data["file"])
            );
            println!(
                "Keep the password separate. To restore, use the same 24 words and `seal account import FILE --password`."
            );
        } else {
            println!("Saved a SEAL account file to {}", text(&data["file"]));
            println!(
                "You still need the original 24 words. For transport, use `seal account encrypt FILE --output FILE.age`."
            );
        }
    } else if data["action"] == "wallet.show" {
        wallet(data);
    } else if data["mode"] == "sandbox" {
        super::sandbox::print(data);
    } else if data["mode"] == "offline" {
        super::outcome::print(data);
    } else if matches!(
        data["action"].as_str(),
        Some("rfq.makers" | "rfq.quote" | "rfq.accept" | "rfq.status")
    ) {
        private_trade(data);
    } else if data["action"] == "invoice.verify" {
        invoice(data);
    } else if data["creditMode"] == "idle" && data["address"].is_string() {
        deposit(data);
    } else if data["deployment"].is_string() && data["rpc"].is_string() {
        setup(data);
    } else if let Some(rows) = data["balances"].as_array() {
        balances(data, rows);
    } else {
        println!("{data:#}");
    }
}
