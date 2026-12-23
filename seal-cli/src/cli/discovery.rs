//! Offline help. Traverse the parser itself so new commands and flags are
//! discoverable even before they have a dedicated example.
use std::{ffi::OsString, process::ExitCode};

use anyhow::Result;
use clap::{
    Command, CommandFactory,
    error::{ContextKind, ErrorKind},
};
use schemars::{JsonSchema, Schema, generate::SchemaSettings, transform::RestrictFormats};
use serde_json::{Value, json};

use super::{Cli, Problem, outcome, output, sandbox};

/// Serialization can omit optional fields. Advertise exactly that contract
/// and stick to standard formats understood by strict JSON Schema clients.
pub(super) fn output_schema<T: JsonSchema>() -> Schema {
    SchemaSettings::draft2020_12()
        .for_serialize()
        .with_transform(RestrictFormats::default())
        .into_generator()
        .into_root_schema_for::<T>()
}

const START: [&str; 4] = [
    "seal --json describe",
    "seal --json sandbox init demo",
    "seal --profile demo --json balance --asset USDC",
    "seal --profile demo --json payment send --from USDC:aave --amount 10.50 --to @alex --via relayer --request-id lunch-42",
];

pub(super) fn quick_start() -> String {
    format!(
        "Try a payment offline with simulated funds\n  {}\n\n\
        Stop at the review. After approval use the returned operation ID.\n  \
        seal --profile demo operation execute ID\n  \
        seal --profile demo operation show --request-id lunch-42\n\n\
        Watch the demo in a browser with `seal --profile demo wallet open`.\n\
        Inspect the optional agent skill with `seal skill show`.\n\
        For privacy, earning or private trading, run `seal outcome list`.\n\
        For a live wallet, start with `seal doctor`.\n\
        For automation, run `seal --json describe` or `seal --json describe COMMAND`.",
        human_example(&START[1..].join("\n  "))
    )
}

fn human_example(example: &str) -> String {
    example
        .replace(" --json", "")
        .replace(" --amount", " \\\n    --amount")
}

pub(super) fn send_help() -> String {
    format!(
        "Sandbox · decimal tokens · review only\n  {}\n  \
        seal --profile demo operation show --request-id lunch-42\n\n\
        Live · integer shares · add --execute to send\n  \
        seal payment send POSITION SHARES SEAL_ADDRESS --output FILE\n\n\
        Reclaimable payments need a claim. You can reclaim an unclaimed payment\n\
        seven days after its root. Direct payments are final.",
        human_example(START[3])
    )
}

fn visible(cmd: &Command) -> bool {
    !cmd.is_hide_set() && cmd.get_name() != "help"
}

fn commands(cmd: &Command, prefix: &str, out: &mut Vec<String>) {
    for child in cmd.get_subcommands().filter(|c| visible(c)) {
        let path = format!("{prefix}{}", child.get_name());
        if child.get_subcommands().any(visible) {
            commands(child, &format!("{path} "), out);
        } else {
            out.push(path);
        }
    }
}

fn lookup(path: &[String]) -> Result<Command> {
    let mut root = Cli::command();
    root.build();
    let mut cmd = &root;
    for name in path {
        cmd = cmd
            .find_subcommand(name)
            .filter(|c| visible(c))
            .ok_or_else(|| {
                Problem::new(
                    "invalid_arguments",
                    "Unknown command path. Use `seal describe` to list commands.",
                )
                .field("command")
                .next(json!({"action":"describe"}))
                .usage()
            })?;
    }
    Ok(cmd.clone())
}

fn effects(command: &str) -> &'static str {
    match command {
        "describe" | "outcome list" | "outcome plan" | "skill show" => "offline",
        "skill install" => {
            "writes the bundled SKILL.md to a local skills directory. No download or wallet access"
        }
        "doctor" => "local checks, optional RPC read with --check-rpc",
        "positions" | "intent quote" | "capabilities" => "public RPC reads, no wallet",
        "sandbox init" | "sandbox reset" | "sandbox advance" | "operation execute"
        | "operation cancel" => "writes local sandbox only",
        "operation list" | "operation show" | "operation wait" => "reads local sandbox only",
        "fees claim" | "exit" => "submits live transactions by default, review with --dry-run",
        "rfq leg" => "reserves notes, returns proof data and may pay for a root commit",
        "rfq makers" => "reads the configured private maker and adapter. No wallet, pair or size",
        "rfq quote" => {
            "reads the market listing and wallet. Only --request shares a pair, rounded size and fresh receiving precommitment with a maker"
        }
        "rfq accept" => {
            "reviews a stored quote. --execute may pay for a root commit, reserves inputs, proves and submits one private trade"
        }
        "rfq status" => {
            "syncs the wallet and verifies adapter settlement and credit without contacting a maker"
        }
        "invoice verify" => {
            "public RPC reads, no wallet. Checks a gross USDC transfer, not private credit or order delivery"
        }
        "outcome check" => {
            "syncs a test wallet and checks one funding transaction on chain. No registration, quote request or spending"
        }
        "intent create" => "review, --execute reserves notes and may pay for a root commit",
        "intent fill" => "public quote, --execute signs approvals and a fill",
        "deposit-address review" => {
            "syncs the wallet and checks idle terms with the RPC, no registration or transfer"
        }
        "deposit-address register" => {
            "discloses reviewed terms to the configured relayer and registers a test watch, no transfer"
        }
        "deposit-address status" => {
            "syncs the wallet, checks the RPC and reads the watch unless --chain-only"
        }
        "deposit-address sweep" => {
            "simulates a zero-fee sweep and prepares unsigned wallet calldata, no submission"
        }
        "payment send" => "sandbox saves a review, live --execute spends and writes a payment file",
        "deposit" | "withdraw" | "convert" | "consolidate" | "payment claim"
        | "payment reclaim" | "payment link" | "intent cancel" => {
            "review, --execute can submit transactions"
        }
        "wallet show" => {
            "reads the same snapshot as the browser, without writing to the wallet or starting a server"
        }
        "wallet open" => {
            "starts a read-only loopback wallet and opens the browser unless --no-open. Keep the viewing link private"
        }
        "account encrypt" | "account decrypt" => {
            "offline. Writes a new private file. No wallet, recovery words or RPC required"
        }
        "payment export" | "intent export" | "account export" => "writes a private file",
        "account new" => "creates recovery material and writes the local wallet",
        "account import" | "payment import" | "rfq precommitment" | "rfq receive" => {
            "updates the local wallet"
        }
        _ => "reads account data, may sync the local wallet",
    }
}

fn modes(name: &str) -> &'static [&'static str] {
    match name {
        "describe" | "outcome list" | "outcome plan" | "account encrypt" | "account decrypt"
        | "skill show" | "skill install" => &["offline"],
        "balance" | "sync" | "doctor" | "capabilities" | "positions" | "payment send"
        | "payment list" | "wallet open" | "wallet show" => &["sandbox", "live"],
        _ if name.starts_with("sandbox ") || name.starts_with("operation ") => &["sandbox"],
        _ => &["live"],
    }
}

fn arguments(cmd: &Command, global: bool) -> Vec<Value> {
    cmd.get_arguments()
        .filter(|a| a.is_global_set() == global && !a.is_hide_set())
        .filter(|a| !matches!(a.get_long(), Some("help" | "version")))
        .map(|a| {
            let mut row = json!({
                "name": a.get_id().as_str(),
                "required": a.is_required_set(),
                "takesValue": a.get_action().takes_values(),
            });
            if let Some(long) = a.get_long() {
                row["flag"] = json!(format!("--{long}"));
            }
            if let Some(help) = a.get_help() {
                row["description"] = json!(help.to_string());
            }
            if let Some(default) = a.get_default_values().first() {
                row["default"] = json!(default.to_string_lossy());
            }
            let values = a.get_possible_values();
            if !values.is_empty() {
                row["choices"] = json!(values.iter().map(|v| v.get_name()).collect::<Vec<_>>());
            }
            if let Some(range) = a.get_num_args()
                && range.max_values() > 1
            {
                row["multiple"] = json!(true);
            }
            row
        })
        .collect()
}

fn describe(path: &[String]) -> Result<Value> {
    let cmd = lookup(path)?;
    let name = path.join(" ");
    let mut list = Vec::new();
    let prefix = if name.is_empty() {
        String::new()
    } else {
        format!("{name} ")
    };
    commands(&cmd, &prefix, &mut list);
    if path.is_empty() {
        let sandbox_commands: Vec<_> = list
            .iter()
            .filter(|s| modes(s).contains(&"sandbox"))
            .collect();
        return Ok(json!({
            "command":"seal", "version":env!("CARGO_PKG_VERSION"),
            "commands":list, "sandboxCommands":sandbox_commands,"examples":START,
            "guide":outcome::guide()?["url"], "outcomes":"seal --json outcome list",
            "skill":outcome::guide()?["skill"],
            "details":"seal --json describe COMMAND [SUBCOMMAND]",
            "sandbox":"Use --profile NAME for simulated funds. Stop at review until approved.",
            "live":"Use --config FILE for live deployments. Check effects before running a command.",
            "executesByDefault":["exit","fees claim"],
            "mayCommitRootWithoutExecute":["rfq leg"],
        }));
    }
    let mut out = json!({
        "command":name, "description":cmd.get_about().map(ToString::to_string),
        "arguments":arguments(&cmd, false), "globalOptions":arguments(&cmd, true),
    });
    if !list.is_empty() {
        out["commands"] = json!(list);
        return Ok(out);
    }
    out["effects"] = json!(effects(&name));
    out["modes"] = json!(modes(&name));
    out["errorSchema"] = json!(output_schema::<Problem>());
    if matches!(name.as_str(), "skill show" | "skill install") {
        out["examples"] = json!([format!("seal --json {name}")]);
        out["skill"] = outcome::guide()?["skill"].clone();
    }
    if name == "wallet show" {
        out["examples"] = json!([
            "seal --profile demo --json wallet show",
            "seal --json wallet show --include-closed --limit 20"
        ]);
        out["readOnly"] = json!(true);
        out["orders"] = json!({"default":["open","cancelling"],"all":"--include-closed"});
        out["activityLimit"] = json!({"min":0,"max":100,"default":10});
    }
    if name == "wallet open" {
        out["examples"] = json!([
            "seal --profile demo wallet open",
            "seal --json wallet open --no-open --timeout 30m"
        ]);
        out["session"] = json!({"readOnly":true,"foreground":true,"bind":"127.0.0.1",
            "privateLink":"Read urlFile locally. Never log or transmit its contents. Stop with Ctrl+C."});
    }
    if matches!(
        name.as_str(),
        "account export" | "account import" | "account encrypt" | "account decrypt"
    ) {
        out["transport"] = json!({"format":"age","payload":"seal-account","requiresRecoveryWordsForRestore":true,
            "passwordRequired":matches!(name.as_str(),"account encrypt"|"account decrypt"),
            "machineInput":["--password-file FILE","--password-file -"],"interactive":"--password",
            "promptInJson":false,"overwritesFiles":false});
    }
    if name == "outcome check" {
        out["testOnly"] = json!(true);
        let guide = outcome::guide()?;
        out["examples"] =
            json!(["privacy", "earn", "trade"].map(|id| &guide["outcomes"][id]["check"]));
        out["resume"] = guide["resume"].clone();
        out["requiredFor"] = json!({"privacy":["--wait"],"earn":["--wait"],"trade":["--buy"]});
    }
    if name == "outcome plan" {
        out["examples"] = json!(outcome::examples()?);
        out["requiredFor"] = json!({"privacy":["--wait"],"earn":["--wait"],"trade":["--buy"]});
    }
    if matches!(
        name.as_str(),
        "rfq makers" | "rfq quote" | "rfq accept" | "rfq status"
    ) {
        out["testOnly"] = json!(true);
        out["allowPublicFallback"] = json!(false);
        out["route"] = json!("one configured maker, idle to idle");
        match name.as_str() {
            "rfq quote" => {
                out["stages"] = json!(["review", "quoted"]);
                out["requiredTogether"] = json!([["--request", "--review-id"]]);
                out["approval"] = json!({"flag":"--request","effect":"share pair, rounded sale and fresh receive precommitment with the maker"});
                out["units"] =
                    json!("maximum decimal sell tokens, rounded down to two significant digits");
            }
            "rfq accept" => {
                out["stages"] = json!([
                    "quoted",
                    "submitted",
                    "submission_unknown",
                    "expired_before_submission"
                ]);
                out["requiredFor"] = json!({"--execute":["--min-receive"]});
                out["approval"] = json!({"flag":"--execute","effect":"reserve inputs and submit the exact trade, possibly paying gas for a root commit"});
                out["units"] = json!("minimum net proceeds in decimal buy tokens");
                out["recovery"] = json!({"action":"rfq.status","key":"tradeHash","resubmit":false});
            }
            "rfq status" => {
                out["stages"] = json!([
                    "awaiting_settlement",
                    "confirming",
                    "settled",
                    "credit_unavailable",
                    "expired",
                    "needs_review"
                ]);
                out["withdrawalReview"] = json!({"stage":"settled","requiresAvailableCredit":true});
            }
            _ => {}
        }
        out["examples"] = json!(match name.as_str() {
            "rfq makers" => vec!["seal --json rfq makers"],
            "rfq quote" => vec![
                "seal --json rfq quote --from USDC --buy WETH --amount 100",
                "seal --json rfq quote --from USDC --buy WETH --amount 100 --request --review-id REVIEW_ID"
            ],
            "rfq accept" => vec![
                "seal --json rfq accept TRADE_HASH",
                "seal --json rfq accept TRADE_HASH --min-receive AMOUNT --execute"
            ],
            _ => vec!["seal --json rfq status TRADE_HASH --confirmations COUNT"],
        });
    }
    if name == "invoice verify" {
        out["testOnly"] = json!(true);
        out["inputSchema"] = json!(output_schema::<super::deposit_address::invoice::Terms>());
        out["scope"] = json!(
            "Use the merchant's stored terms. One customer order per address. Persist each eventId once."
        );
        out["examples"] = json!([
            "seal --json invoice verify --terms ORDER_FILE --transfer TX_HASH --confirmations COUNT"
        ]);
        out["stages"] = json!([
            "awaiting_transfer",
            "expired",
            "confirming",
            "confirmed",
            "needs_review"
        ]);
    }
    if name.starts_with("deposit-address ") {
        let guide = outcome::guide()?;
        let funding = &guide["funding"];
        let action = name.replace(' ', ".");
        let examples: Vec<_> = [&funding["steps"], &funding["walletSweep"]["steps"]]
            .into_iter()
            .flat_map(|steps| steps.as_array().expect("guide steps"))
            .filter(|step| step["action"] == action)
            .filter_map(|step| step["testCommand"].as_str())
            .collect();
        out["examples"] = json!(examples);
        out["testOnly"] = json!(true);
        out["creditMode"] = json!("idle");
        out["units"] = json!("decimal tokens before sweep fees");
        if matches!(
            name.as_str(),
            "deposit-address review" | "deposit-address register"
        ) {
            out["requiredConsent"] = json!(["--recovery-verified"]);
        }
        if name == "deposit-address status" {
            out["requiredTogether"] = json!([["--transfer", "--amount"]]);
            out["stages"] = json!([
                "address_status",
                "awaiting_transfer",
                "awaiting_sweep",
                "needs_review",
                "credited"
            ]);
        }
    }
    if name == "payment send" {
        out["examples"] = json!([
            START[3],
            "seal --profile demo --json payment send --input -"
        ]);
        out["sandbox"] = sandbox::send_contract();
        out["live"] = json!({
            "required":["position","shares","recipient","--output"],
            "units":"integer shares", "requires":["deployment","signer","account"],
            "execute":"--execute"
        });
    }
    Ok(out)
}

pub(super) fn show(path: &[String], machine: bool) -> ExitCode {
    if machine {
        output::finish(true, describe(path))
    } else {
        match lookup(path) {
            Ok(mut cmd) => {
                println!("{}", cmd.render_long_help());
                ExitCode::SUCCESS
            }
            Err(error) => output::finish(false, Err(error)),
        }
    }
}

/// On --help or malformed input Clap exits before producing matches. Retain
/// just the recognized path, never a value, a user-supplied flag or a URL.
fn recognized_path(args: &[OsString]) -> Vec<String> {
    let before_help = args.iter().take_while(|a| *a != "-h" && *a != "--help");
    let mut path = Vec::new();
    let parsed = Cli::command()
        .ignore_errors(true)
        .try_get_matches_from(before_help.clone())
        .or_else(|_| {
            // The built-in `help COMMAND` form requests help as a subcommand.
            Cli::command()
                .ignore_errors(true)
                .try_get_matches_from(before_help.filter(|a| *a != "help"))
        });
    if let Ok(matches) = parsed {
        let mut current = &matches;
        while let Some((name, child)) = current.subcommand() {
            path.push(name.to_owned());
            current = child;
        }
    }
    path
}

/// Clap can put raw, untrusted user input in its error context. Only use
/// argument identifiers that belong to the recognized command.
fn invalid_field(path: &[String], error: &clap::Error) -> Option<String> {
    let arg = error.get(ContextKind::InvalidArg)?.to_string();
    let cmd = lookup(path).ok()?;
    cmd.get_arguments()
        .find(|a| !a.is_hide_set() && a.to_string() == arg)
        .map(|a| a.get_id().as_str().to_owned())
}

pub(super) fn parse_error(args: &[OsString], error: clap::Error) -> ExitCode {
    let machine = args.iter().any(|a| a == "--json");
    if !machine {
        // Clap normally includes the invalid argument in its diagnostic.
        // A user may have mistakenly typed a passphrase after the flag.
        if !matches!(
            error.kind(),
            ErrorKind::DisplayVersion | ErrorKind::DisplayHelp
        ) && args
            .iter()
            .any(|a| a == "--password" || a.to_string_lossy().starts_with("--password="))
        {
            eprintln!(
                "seal: Check `seal account --help`. --password takes no value. Enter the password only at the private prompt."
            );
            return ExitCode::from(2);
        }
        error.exit();
    }
    let path = recognized_path(args);
    match error.kind() {
        ErrorKind::DisplayVersion => output::finish(
            true,
            Ok(json!({"name":"seal","version":env!("CARGO_PKG_VERSION")})),
        ),
        ErrorKind::DisplayHelp => show(&path, true),
        _ => {
            let message = match error.kind() {
                ErrorKind::MissingRequiredArgument => "Missing required argument",
                ErrorKind::ArgumentConflict => "Conflicting arguments",
                ErrorKind::InvalidValue | ErrorKind::ValueValidation => "Invalid argument value",
                ErrorKind::InvalidSubcommand | ErrorKind::UnknownArgument => {
                    "Unknown command or option"
                }
                _ => "Invalid arguments",
            };
            let command = path.join(" ");
            let hint = format!("seal --json describe {command}");
            let mut problem = Problem::new(
                "invalid_arguments",
                format!("{message}. See `{}`.", hint.trim()),
            )
            .usage()
            .next(json!({"action":"describe","command":command}));
            if let Some(field) = invalid_field(&path, &error) {
                problem = problem.field(field);
            }
            output::finish(true, Err(problem.into()))
        }
    }
}
