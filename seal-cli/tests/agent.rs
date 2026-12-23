//! Exercise the installed interface from a fresh process at each step. No
//! inherited wallet, network, working directory or implicit standard input.
use std::{
    io::Write,
    process::{Command, Stdio},
};

use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

struct Client(TempDir);

impl Client {
    fn new() -> Self {
        Self(tempdir().unwrap())
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_seal"));
        cmd.env_clear()
            .env("HOME", self.0.path())
            .env("SEAL_HOME", self.0.path().join("state"))
            .current_dir(self.0.path())
            .stdin(Stdio::null());
        cmd
    }

    fn run(&self, args: &[&str], exit: i32) -> Value {
        invoke(self.command().arg("--json").args(args), exit, None)
    }

    fn demo(&self, args: &[&str], exit: i32) -> Value {
        invoke(
            self.command()
                .args(["--profile", "demo", "--json"])
                .args(args),
            exit,
            None,
        )
    }
}

fn invoke(command: &mut Command, exit: i32, input: Option<&str>) -> Value {
    if input.is_some() {
        command.stdin(Stdio::piped());
    }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(input) = input {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
    }
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(exit), "{command:?} {out:?}");
    assert!(out.stderr.is_empty(), "{command:?} {out:?}");
    let envelope: Value =
        serde_json::from_slice(&out.stdout).unwrap_or_else(|_| panic!("{command:?} {out:?}"));
    assert_eq!(envelope["schemaVersion"], 1);
    assert_eq!(envelope["ok"], exit == 0, "{envelope}");
    envelope[if exit == 0 { "data" } else { "error" }].clone()
}

#[test]
fn live_automation_keeps_its_invocations_and_units() {
    let c = Client::new();
    for args in [
        "balance",
        "--profiles legacy --db wallet --key-file key balance",
        "deposit 0x01 10500000 --min-shares 99 --execute",
        "payment send eth 10 SEAL_example --output payment.json --direct --execute",
        "--raw-keys fees claim --recipient 0x0000000000000000000000000000000000000002 --position 0x01",
        "account new --words-out private.txt",
        "intent create 0x01 0x02 5 --start-amount 9 --floor-amount 8 --duration 60 --execute",
    ] {
        let error = c.run(&args.split_whitespace().collect::<Vec<_>>(), 1);
        assert_eq!(error["code"], "profile_required", "{args}");
        assert_eq!(error["next"][0]["action"], "sandbox.init");
    }
    for args in [
        "deposit eth 10.50",
        "payment send eth 10 SEAL_example",
        "payment send eth 10.50 SEAL_example --output payment.json",
    ] {
        let error = c.run(&args.split_whitespace().collect::<Vec<_>>(), 2);
        assert_eq!(error["code"], "invalid_arguments", "{args}");
    }
    assert!(c.0.path().read_dir().unwrap().next().is_none());
}

#[test]
fn discovery_and_parse_errors_are_machine_readable_and_offline() {
    let c = Client::new();
    let root = c.run(&["describe"], 0);
    assert_eq!(c.run(&["--help"], 0), root);
    assert_eq!(
        c.run(&["--version"], 0)["version"],
        env!("CARGO_PKG_VERSION")
    );
    let detail = c.run(&["describe", "payment", "send"], 0);
    assert_eq!(detail["command"], "payment send");
    assert_eq!(
        detail["sandbox"]["inputSchema"]["properties"]["amount"]["type"],
        "string"
    );
    for args in [
        "payment send --help --json",
        "--json help payment send",
        "--json payment send --help",
    ] {
        assert_eq!(
            invoke(c.command().args(args.split_whitespace()), 0, None),
            detail
        );
    }
    let secret = "sensitive-example-value";
    for args in [
        "--json --unknown-sensitive-example-value",
        "--json deposit eth sensitive-example-value",
        "--json describe sensitive-example-value",
        "--json payment send --help",
        "--json --help",
    ] {
        let response = invoke(
            c.command()
                .env("SEAL_RPC_URL", secret)
                .env("SEAL_KEY_FILE", secret)
                .args(args.split_whitespace()),
            if args.ends_with("--help") { 0 } else { 2 },
            None,
        );
        assert!(!response.to_string().contains(secret));
    }
    assert!(c.0.path().read_dir().unwrap().next().is_none());
}

#[test]
fn recovery_requires_explicit_private_io_in_machine_mode() {
    let c = Client::new();
    let err = c.run(&["account", "new"], 2);
    assert_eq!(err["code"], "private_output_required");
    assert_eq!(err["field"], "wordsOut");
    let err = c.run(&["account", "import", "--words"], 2);
    assert_eq!(err["code"], "private_input_required");
    assert_eq!(err["field"], "wordsFile");
    assert!(c.0.path().read_dir().unwrap().next().is_none());
}

const SEND: &[&str] = &[
    "payment",
    "send",
    "--from",
    "USDC:aave",
    "--amount",
    "10.50",
    "--to",
    "@alex",
    "--via",
    "relayer",
    "--request-id",
    "lunch-42",
];

fn usdc(c: &Client) -> Value {
    let report = c.demo(&["balance", "--asset", "USDC"], 0);
    assert!(report.get("notes").is_none());
    let rows = report["balances"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    rows.iter()
        .find(|r| r["position"]["id"] == "USDC:aave")
        .unwrap()
        .clone()
}

#[test]
fn four_calls_to_a_review_then_recover_after_losing_the_response() {
    let c = Client::new();
    let discovery = c.run(&["describe"], 0);
    // These are the actual examples exposed to the agent. No shell or eval.
    let examples = discovery["examples"].as_array().unwrap();
    assert_eq!(examples.len(), 4);
    let run_example = |i: usize| {
        let args: Vec<_> = examples[i].as_str().unwrap().split_whitespace().collect();
        assert_eq!(args[0], "seal");
        invoke(c.command().args(&args[1..]), 0, None)
    };
    let init = run_example(1);
    assert_eq!(init["profile"], "demo");
    assert_eq!(
        init["contacts"][0],
        json!({"name":"Alex (demo)","handle":"alex"})
    );
    let start = run_example(2);
    assert_eq!(start["balances"][1]["available"], "23829.126535");
    assert_eq!(start["balances"][1]["maxSingleSpend"], "23329.126535");
    assert_eq!(start["balances"][1]["claimable"], "125.00");
    let p = run_example(3);
    assert_eq!(p["mode"], "sandbox");
    assert_eq!(p["simulated"], true);
    assert_eq!(p["stage"], "review");
    assert_eq!(p["recipient"], init["contacts"][0]);
    assert_eq!(p["recipientTarget"], "10.50");
    assert_eq!(p["relayFee"], "0.02");
    assert_eq!(p["claimAllowance"], "0.03");
    assert_eq!(p["totalDebit"], "10.55");
    assert_eq!(p["totalDebitBaseUnits"], "10550000");
    assert_eq!(p["next"][0]["action"], "operation.execute");
    assert_eq!(p["next"][0]["requiresApproval"], true);
    let id = p["operationId"].as_str().unwrap();
    assert_eq!(p["next"][0]["operationId"], id);
    assert_eq!(c.demo(SEND, 0), p);
    assert_eq!(usdc(&c), start["balances"][1]);
    assert_eq!(
        c.demo(&["operation", "wait", id], 1)["code"],
        "approval_required"
    );
    let human = c
        .command()
        .args(["--profile", "demo", "operation", "show", id])
        .output()
        .unwrap();
    let text = String::from_utf8(human.stdout).unwrap();
    assert!(
        text.contains("Alex (demo)")
            && text.contains("10.55 USDC")
            && text.contains("Nothing sent.")
    );
    // Simulate a response disappearing after the debit. The client has only
    // the request ID left and a different current directory.
    let tmp = tempdir().unwrap();
    let status = c
        .command()
        .current_dir(tmp.path())
        .args(["--profile", "demo", "--json", "operation", "execute", id])
        .stdout(Stdio::null())
        .status()
        .unwrap();
    assert!(status.success());
    let result = c.demo(&["operation", "show", "--request-id", "lunch-42"], 0);
    assert_eq!(result["operationId"], id);
    assert_eq!(result["stage"], "confirmed");
    assert_eq!(result["confirmation"], "confirmed");
    assert_eq!(result["delivery"], "simulated");
    assert_eq!(result["claim"], "awaiting_claim");
    assert_eq!(result["next"], json!([]));
    assert_eq!(
        c.demo(&["operation", "wait", id, "--timeout", "90s"], 0),
        result
    );
    assert_eq!(c.demo(&["operation", "execute", id], 0), result);
    assert_eq!(c.demo(SEND, 0), result);
    assert_eq!(usdc(&c)["available"], "23818.576535");
    assert_eq!(
        c.demo(&["operation", "list"], 0)["operations"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        c.demo(&["operation", "cancel", id], 1)["code"],
        "already_confirmed"
    );
    let payments = c.demo(&["payment", "list"], 0);
    assert_eq!(payments["payments"][0]["id"], id);
    let advanced = c.demo(&["sandbox", "advance", "7d"], 0);
    assert_eq!(advanced["payments"][0]["status"], "reclaimable");
}

#[test]
fn simultaneous_reviews_and_executions_debit_once_and_stale_reviews_stop() {
    let c = Client::new();
    c.run(&["sandbox", "init", "demo"], 0);
    let race = |args: &[&str]| {
        std::thread::scope(|scope| {
            let a = scope.spawn(|| c.demo(args, 0));
            let b = scope.spawn(|| c.demo(args, 0));
            let left = a.join().unwrap();
            assert_eq!(left, b.join().unwrap());
            left
        })
    };
    let review = race(SEND);
    let id = review["operationId"].as_str().unwrap();
    let mut changed = SEND.to_vec();
    changed[5] = "10.51";
    let conflict = c.demo(&changed, 1);
    assert_eq!(conflict["code"], "request_conflict");
    assert_eq!(conflict["operationId"], id);
    assert_eq!(conflict["next"][0]["action"], "operation.show");
    changed[11] = "another";
    let other = c.demo(&changed, 0);
    let stale_id = other["operationId"].as_str().unwrap();
    assert_eq!(race(&["operation", "execute", id])["stage"], "confirmed");
    assert_eq!(
        c.demo(&["operation", "execute", stale_id], 1)["code"],
        "review_stale"
    );
    assert_eq!(
        c.demo(&["operation", "cancel", stale_id], 0)["stage"],
        "cancelled"
    );
    assert_eq!(
        c.demo(&["operation", "execute", stale_id], 1)["code"],
        "operation_cancelled"
    );
    let first = c.demo(&["operation", "list", "--limit", "1"], 0);
    assert_eq!(first["nextCursor"], stale_id);
    let last = c.demo(&["operation", "list", "--cursor", stale_id], 0);
    assert_eq!(last["operations"][0]["operationId"], id);
    assert!(last["nextCursor"].is_null());
    assert_eq!(usdc(&c)["available"], "23818.576535");
}

#[test]
fn exact_max_includes_fees_and_preserves_the_explicit_position() {
    let c = Client::new();
    c.run(&["sandbox", "init", "demo"], 0);
    let mut args = SEND.to_vec();
    args[5] = "23818.556535";
    args[11] = "reduce-balance";
    let initial = c.demo(&args, 0);
    assert_eq!(initial["steps"], json!(["combine", "send"]));
    c.demo(
        &[
            "operation",
            "execute",
            initial["operationId"].as_str().unwrap(),
        ],
        0,
    );
    assert_eq!(usdc(&c)["available"], "10.52");
    let problem = c.demo(SEND, 1);
    assert_eq!(problem["code"], "insufficient_spendable");
    assert_eq!(problem["max"], "10.47");
    assert_eq!(problem["field"], "amount");
    assert_eq!(problem["retryable"], false);
    assert_eq!(usdc(&c)["available"], "10.52");
    args[3] = "USDC:idle";
    args[5] = "0.01";
    args[11] = "no-switch";
    assert_eq!(c.demo(&args, 1)["max"], "0.00");
    let max = [
        "payment",
        "send",
        "--from",
        "USDC:aave",
        "--max",
        "--to",
        "@sam",
        "--request-id",
        "all",
    ];
    let q = c.demo(&max, 0);
    assert_eq!(q["recipientTarget"], "10.47");
    assert_eq!(q["totalDebit"], "10.52");
    let paid = c.demo(
        &["operation", "execute", q["operationId"].as_str().unwrap()],
        0,
    );
    assert_eq!(usdc(&c)["available"], "0.00");
    assert_eq!(c.demo(&max, 0), paid);
}

#[test]
fn json_input_and_flags_produce_the_same_review_and_reject_ambiguous_values() {
    let c = Client::new();
    c.run(&["sandbox", "init", "demo"], 0);
    let stdin = |text: &str, exit| {
        invoke(
            c.command().args([
                "--json",
                "--profile",
                "demo",
                "payment",
                "send",
                "--input",
                "-",
            ]),
            exit,
            Some(text),
        )
    };
    let info = c.run(&["describe", "payment", "send"], 0);
    let input = &info["sandbox"]["example"];
    let review = stdin(&input.to_string(), 0);
    assert_eq!(review, c.demo(SEND, 0));
    for bad in [
        r#"{"to":"@alex","amount":"1","from":"USDC:aave","sensitive-example-value":true}"#,
        r#"{"to":"@alex","amount":1,"from":"USDC:aave"}"#,
        r#"{"from":"USDC:aave","to":"@alex","amount":null,"max":true}"#,
        r#"{"from":"USDC:aave","to":"@alex","to":"@sam","amount":"10.50"}"#,
        r#"{"from":"USDC:aave","to":"@alex","amount":"1","via":"sensitive-example-value"}"#,
        r#"sensitive-example-value"#,
    ] {
        let err = stdin(bad, 2);
        assert_eq!(err["code"], "invalid_input");
        assert!(!err.to_string().contains("sensitive-example-value"));
    }
    let too_large = format!("{:>18000}", input.to_string());
    assert_eq!(stdin(&too_large, 2)["code"], "invalid_input");
    for (key, val, exit, code) in [
        ("from", json!("USDC"), 1, "unknown_position"),
        ("to", json!("@al"), 1, "unknown_recipient"),
        ("amount", json!("1.0000001"), 2, "invalid_amount"),
        ("amount", json!("1e6"), 2, "invalid_amount"),
        ("max", json!(true), 2, "invalid_arguments"),
        ("direct", json!(true), 1, "request_conflict"),
    ] {
        let mut req = input.clone();
        req[key] = val;
        assert_eq!(stdin(&req.to_string(), exit)["code"], code);
    }
    std::fs::write(c.0.path().join("req.json"), input.to_string()).unwrap();
    assert_eq!(
        c.demo(&["payment", "send", "--input", "req.json"], 0),
        review
    );
    let direct = stdin(
        r#"{"from":"ETH:aave","to":"@sam","amount":"0.000000000000000001","direct":true}"#,
        0,
    );
    assert_eq!(direct["kind"], "direct");
    assert_eq!(direct["recipientTarget"], "0.000000000000000001");
    assert_eq!(direct["claimAllowance"], "0.00");
    let receipt = c.demo(
        &[
            "operation",
            "execute",
            direct["operationId"].as_str().unwrap(),
        ],
        0,
    );
    assert_eq!(receipt["claim"], "not_required");
    assert!(receipt["reclaimableAt"].is_null());
}

#[test]
fn named_sandboxes_never_fall_back_to_live_access() {
    let c = Client::new();
    let live = c.0.path().join("untouched-wallet");
    std::fs::write(&live, b"sentinel").unwrap();
    let inherited_live = |args: &[&str], exit| {
        invoke(
            c.command()
                .env("SEAL_CONFIG", "missing-deployment")
                .env("SEAL_RPC_URL", "sensitive-example-value")
                .env("SEAL_WORDS_FILE", "missing-words")
                .env("SEAL_KEY_FILE", "missing-key")
                .env("SEAL_DB", &live)
                .arg("--json")
                .args(args),
            exit,
            None,
        )
    };
    assert_eq!(
        inherited_live(&["sandbox", "init", "demo"], 0)["mode"],
        "sandbox"
    );
    assert_eq!(
        inherited_live(&["--profile", "demo", "balance"], 0)["mode"],
        "sandbox"
    );
    assert_eq!(
        inherited_live(&["--profile", "missing", "balance"], 1)["code"],
        "profile_not_found"
    );
    assert_eq!(inherited_live(SEND, 1)["code"], "profile_required");
    assert_eq!(
        c.demo(
            &["exit", "--to", "0x0000000000000000000000000000000000000002"],
            1
        )["code"],
        "unsupported_in_sandbox"
    );
    assert_eq!(
        c.demo(
            &[
                "payment",
                "send",
                "eth",
                "1",
                "SEAL_example",
                "--output",
                "payment.json"
            ],
            2
        )["code"],
        "profile_conflict"
    );
    for args in [
        "balance --config hidden",
        "--db wallet balance",
        "balance --key-file k",
        "--raw-keys balance",
        "--rpc-url url balance",
    ] {
        assert_eq!(
            c.demo(&args.split_whitespace().collect::<Vec<_>>(), 2)["code"],
            "profile_conflict"
        );
    }
    for extra in [
        "--output out",
        "--execute",
        "--input -",
        "--max",
        "eth 10 SEAL_example",
    ] {
        let mut args = SEND.to_vec();
        args.extend(extra.split_whitespace());
        assert_eq!(c.demo(&args, 2)["code"], "invalid_arguments");
    }
    assert_eq!(std::fs::read(&live).unwrap(), b"sentinel");
    assert!(!live.with_extension("lock").exists());
    assert!(!c.0.path().join("payment.json").exists());
    assert!(c.0.path().read_dir().unwrap().count() == 2);
}

#[test]
fn profile_boundaries_reset_and_corrupt_state() {
    let c = Client::new();
    for invalid in ["../outside", "/tmp/path", "a/b", "..", "bad name"] {
        assert_eq!(
            c.run(&["sandbox", "init", invalid], 2)["code"],
            "invalid_profile"
        );
    }
    c.run(&["sandbox", "init", "demo"], 0);
    let path = c.0.path().join("state/sandboxes/demo.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }
    let review = c.demo(SEND, 0);
    let id = review["operationId"].as_str().unwrap();
    assert_eq!(
        c.run(&["sandbox", "init", "demo"], 1)["code"],
        "profile_exists"
    );
    assert_eq!(
        c.run(&["sandbox", "init", "second", "--empty"], 0)["funded"],
        false
    );
    assert_eq!(
        c.run(&["--profile", "second", "operation", "show", id], 1)["code"],
        "operation_not_found"
    );
    assert_eq!(
        c.demo(&["sandbox", "reset"], 1)["code"],
        "confirmation_required"
    );
    assert_eq!(c.demo(&["operation", "show", id], 0), review);
    c.demo(&["sandbox", "reset", "--empty", "--yes"], 0);
    assert_eq!(usdc(&c)["available"], "0.00");
    assert_eq!(c.demo(SEND, 1)["code"], "insufficient_spendable");
    c.demo(&["sandbox", "reset", "--yes"], 0);
    assert_ne!(c.demo(SEND, 0)["operationId"], id);
    assert_eq!(
        c.demo(&["operation", "execute", id], 1)["code"],
        "operation_not_found"
    );
    let bytes = br#"{"format":"future-or-corrupt"}"#;
    std::fs::write(&path, bytes).unwrap();
    assert_eq!(c.demo(&["balance"], 1)["code"], "invalid_sandbox");
    assert_eq!(
        c.demo(&["sandbox", "reset", "--yes"], 1)["code"],
        "invalid_sandbox"
    );
    assert_eq!(std::fs::read(path).unwrap(), bytes);
}

#[test]
fn writer_contention_is_bounded_and_retryable() {
    let c = Client::new();
    c.run(&["sandbox", "init", "demo"], 0);
    let writer = std::fs::File::open(c.0.path().join("state/sandboxes/demo.lock")).unwrap();
    fs2::FileExt::lock_exclusive(&writer).unwrap();
    let start = std::time::Instant::now();
    let error = c.demo(SEND, 1);
    assert_eq!(error["code"], "wallet_busy");
    assert_eq!(error["retryable"], true);
    assert!(start.elapsed().as_secs() < 5);
    drop(writer);
    assert_eq!(c.demo(SEND, 0)["stage"], "review");
}

#[test]
fn every_discovered_command_has_help_and_explicit_modes() {
    let c = Client::new();
    let root = c.run(&[], 0);
    let sandbox = root["sandboxCommands"].as_array().unwrap();
    let list = root["commands"].as_array().unwrap();
    for entry in list {
        let mut args = vec!["describe"];
        let name = entry.as_str().unwrap();
        args.extend(name.split_whitespace());
        let info = c.run(&args, 0);
        assert_eq!(info["command"], name);
        assert!(
            !info["description"].as_str().unwrap_or_default().is_empty(),
            "{name}"
        );
        assert!(info["effects"].is_string());
        let modes = info["modes"].as_array().unwrap();
        assert_eq!(modes.contains(&json!("sandbox")), sandbox.contains(entry));
        assert!(info["errorSchema"]["properties"]["code"].is_object());
        assert!(
            info["arguments"]
                .as_array()
                .unwrap()
                .iter()
                .all(|flag| flag["flag"] != "--salt")
        );
    }
    assert!(
        c.run(&["describe", "fees", "claim"], 0)["effects"]
            .as_str()
            .unwrap()
            .contains("--dry-run")
    );
    assert_eq!(c.run(&["deposit", "eth", "10.50"], 2)["field"], "assets");
    assert_eq!(
        c.run(&["--profile", "help", "payment", "send", "--help"], 0)["command"],
        "payment send"
    );
    let plain = c.command().output().unwrap();
    assert!(plain.status.success());
    let text = String::from_utf8(plain.stdout).unwrap();
    assert!(text.contains("sandbox init demo") && text.contains("--json describe"));
    assert!(text.lines().all(|s| s.len() <= 80), "{text}");
}

#[test]
fn setup_diagnostics_do_not_unlock_the_wallet() {
    let c = Client::new();
    let missing = c.run(&["doctor"], 0);
    assert_eq!(missing["deployment"], "missing");
    assert_eq!(missing["rpc"], "unchecked");
    assert_eq!(missing["signer"], "missing");
    let config = c.0.path().join("deployment.json");
    std::fs::write(&config, "sensitive-example-value").unwrap();
    let invalid = c.run(&["--config", "deployment.json", "doctor"], 0);
    assert_eq!(invalid["deployment"], "invalid");
    let error = c.run(&["--config", "deployment.json", "balance"], 1);
    assert_eq!(error["code"], "invalid_config");
    let mut data =
        json!({"chainId":31337,"sealPool":{"pool":"0x0000000000000000000000000000000000000001"}});
    std::fs::write(&config, data.to_string()).unwrap();
    assert_eq!(
        c.run(&["--config", "deployment.json", "doctor"], 0)["rpc"],
        "missing"
    );
    data["rpcUrl"] = json!("http://127.0.0.1:1/sensitive-example-value");
    std::fs::write(&config, data.to_string()).unwrap();
    let offline = c.run(
        &[
            "--config",
            "deployment.json",
            "--key-file",
            "missing",
            "doctor",
        ],
        0,
    );
    assert_eq!(offline["deployment"], "configured");
    assert_eq!(offline["rpc"], "unchecked");
    assert_eq!(offline["wallet"], "unchecked");
    assert_eq!(offline["signer"], "configured");
    assert_eq!(
        c.run(&["--config", "deployment.json", "balance"], 1)["code"],
        "signer_required"
    );
    assert!(!offline.to_string().contains("sensitive-example-value"));
    assert_eq!(c.0.path().read_dir().unwrap().count(), 1);
}

#[test]
fn live_wallet_lock_cannot_hang_an_agent_or_suggest_duplicate_execution() {
    let c = Client::new();
    std::fs::write(
        c.0.path().join("config.json"),
        json!({
            "chainId":31337,"rpcUrl":"http://127.0.0.1:1",
            "sealPool":{"pool":"0x0000000000000000000000000000000000000001"}
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(c.0.path().join("fixture.key"), format!("{:064x}", 2)).unwrap();
    let lock = std::fs::File::create(c.0.path().join("wallet.lock")).unwrap();
    fs2::FileExt::lock_exclusive(&lock).unwrap();
    let run = |args: &[&str]| {
        invoke(
            c.command()
                .args([
                    "--json",
                    "--config",
                    "config.json",
                    "--key-file",
                    "fixture.key",
                    "--db",
                    "wallet",
                ])
                .args(args),
            1,
            None,
        )
    };
    let start = std::time::Instant::now();
    std::thread::scope(|scope| {
        let read = scope.spawn(|| run(&["balance"]));
        let spend = run(&["deposit", "eth", "1", "--execute", "--min-shares", "1"]);
        let read = read.join().unwrap();
        assert_eq!(read["code"], "wallet_busy");
        assert_eq!(read["retryable"], true);
        assert_eq!(spend["code"], "wallet_busy");
        assert_eq!(spend["retryable"], false);
    });
    assert!(start.elapsed().as_secs() < 10);
    assert!(!c.0.path().join("wallet").exists());
}

#[test]
fn published_outcome_examples_are_offline_and_never_fund_or_fallback() {
    let c = Client::new();
    let guide: Value = serde_json::from_str(include_str!("../../docs/public/agents.json")).unwrap();
    let list = c.run(&["outcome", "list"], 0);
    assert_eq!(list["guide"], guide["url"]);
    assert_eq!(list["networks"], guide["networks"]);
    assert_eq!(list["outcomes"].as_array().unwrap().len(), 3);
    assert_eq!(c.run(&["describe"], 0)["guide"], guide["url"]);
    let details = c.run(&["describe", "outcome", "plan"], 0);
    for (index, item) in list["outcomes"].as_array().unwrap().iter().enumerate() {
        let goal = item["goal"].as_str().unwrap();
        let example = guide["outcomes"][goal]["example"].as_str().unwrap();
        assert_eq!(details["examples"][index], example);
        assert_eq!(item["example"], example);
        let args = example.strip_prefix("seal ").unwrap().split_whitespace();
        let plan = invoke(
            c.command()
                .env("SEAL_CONFIG", "does-not-exist")
                .env("SEAL_KEY_FILE", "does-not-exist")
                .args(args),
            0,
            None,
        );
        assert_eq!(plan["goal"], goal);
        assert_eq!(plan["stage"], "blocked");
        assert_eq!(plan["reason"], "mainnet_unavailable");
        assert_eq!(plan["fundingEnabled"], false);
        assert_eq!(plan["grossBaseUnits"], "100000000");
        assert_eq!(plan["creditMode"], "idle");
        assert!(plan.get("address").is_none());
        assert!(plan.get("fundingRequest").is_none());
        let steps = plan["steps"].as_array().unwrap();
        let actions: Vec<_> = steps
            .iter()
            .map(|s| s["action"].as_str().unwrap())
            .collect();
        assert_eq!(
            actions[..6],
            [
                "network.check",
                "deposit-address.review",
                "deposit-address.register",
                "wallet.transfer",
                "deposit-address.status",
                "balance"
            ]
        );
        for step in &steps[1..=3] {
            assert_eq!(step["requiresApproval"], true);
        }
        assert!(steps.iter().all(|step| step.get("testCommand").is_none()));
        match goal {
            "privacy" => {
                assert_eq!(actions[6..], ["hold", "withdraw", "verify.payout"]);
                assert_eq!(steps[6]["seconds"], "604800");
            }
            "earn" => {
                assert_eq!(actions[6..], ["convert", "hold", "verify.position"]);
                assert_eq!(steps[6]["requiresApproval"], true);
                assert_eq!(steps[7]["seconds"], "2592000");
                assert_eq!(plan["chainId"], 1);
            }
            "trade" => {
                assert_eq!(
                    actions[6..],
                    [
                        "quote.private",
                        "trade.private",
                        "rfq.status",
                        "withdraw",
                        "verify.payout"
                    ]
                );
                for i in [6, 7, 9] {
                    assert_eq!(steps[i]["requiresApproval"], true);
                }
                assert_eq!(steps[6]["surface"], "cli");
                assert_eq!(plan["buy"], "WETH");
                assert_eq!(plan["chainId"], 8453);
            }
            _ => panic!("unknown goal"),
        }
    }
    assert!(c.0.path().read_dir().unwrap().next().is_none());
}

#[test]
fn outcome_plans_require_precise_units_supported_assets_and_an_explicit_goal() {
    let c = Client::new();
    for (args, code) in [
        (
            "earn --asset USDC --amount 1.0000001 --wait 1h",
            "invalid_amount",
        ),
        ("earn --asset USDC --amount 0 --wait 30d", "invalid_amount"),
        (
            "earn --asset USDC --amount 1.00 --wait 0s",
            "invalid_arguments",
        ),
        (
            "privacy --asset USDT --amount 2 --wait 30d",
            "unsupported_asset",
        ),
        (
            "trade --asset USDC --amount 10 --buy USDC",
            "unsupported_asset",
        ),
        (
            "trade --asset USDC --amount 10 --buy USDT",
            "unsupported_asset",
        ),
        (
            "trade --asset USDC --amount 10 --wait 5h",
            "invalid_arguments",
        ),
        (
            "privacy --asset USDC --amount 10 --buy WETH",
            "invalid_arguments",
        ),
        (
            "privacy --asset USDC --amount 10 --wait 5h --execute",
            "invalid_arguments",
        ),
    ] {
        let cmd = format!("outcome plan {args} --network base");
        assert_eq!(
            c.run(&cmd.split_whitespace().collect::<Vec<_>>(), 2)["code"],
            code,
            "{cmd}"
        );
    }
    let plan=c.run(&"outcome plan privacy --network ethereum --asset eth --amount 25.000000000000000001 --wait 1s".split_whitespace().collect::<Vec<_>>(),0);
    assert_eq!(plan["grossBaseUnits"], "25000000000000000001");
    assert_eq!(plan["gross"], "25.000000000000000001");
}

#[test]
fn deposit_address_examples_and_preflight_fail_before_secrets_or_network() {
    let c = Client::new();
    let fixture: Value =
        serde_json::from_str(include_str!("../../config/sepolia/testnet-config.json")).unwrap();
    let guide: Value = serde_json::from_str(include_str!("../../docs/public/agents.json")).unwrap();
    let config = c.0.path().join("deployment.json");
    let write = |doc: &Value| std::fs::write(&config, doc.to_string()).unwrap();
    let review = [
        "deposit-address",
        "review",
        "--asset",
        "USDC",
        "--amount",
        "100",
        "--recovery-verified",
    ];
    let run = |args: &[&str]| {
        invoke(
            c.command()
                .args([
                    "--config",
                    "deployment.json",
                    "--json",
                    "--key-file",
                    "absent",
                ])
                .args(args),
            1,
            None,
        )
    };
    for step in [
        &guide["funding"]["steps"],
        &guide["funding"]["walletSweep"]["steps"],
    ]
    .into_iter()
    .flat_map(|steps| steps.as_array().unwrap())
    {
        if let Some(command) = step["testCommand"].as_str() {
            if let Some(verb) = step["action"]
                .as_str()
                .unwrap()
                .strip_prefix("deposit-address.")
            {
                let describe = c.run(&["describe", "deposit-address", verb], 0);
                assert!(
                    describe["examples"]
                        .as_array()
                        .unwrap()
                        .contains(&json!(command))
                );
                assert_eq!(describe["creditMode"], "idle");
                assert_eq!(describe["testOnly"], true);
            }
            let cmd = command
                .strip_prefix("seal --json ")
                .unwrap()
                .replace("ADDRESS", &format!("0x{:040x}", 13))
                .replace("INDEX", "0")
                .replace("TX_HASH", &format!("0x{:064x}", 17))
                .replace("REVIEW_ID", &format!("0x{:064x}", 19));
            let error = c.run(&cmd.split_whitespace().collect::<Vec<_>>(), 1);
            assert_eq!(error["code"], "profile_required", "{cmd}");
        }
    }
    for network in [1, 8453, 10] {
        let mut wrong = fixture.clone();
        wrong["chainId"] = json!(network);
        write(&wrong);
        assert_eq!(run(&review)["code"], "unsupported_network");
        let report = c.run(&["--config", "deployment.json", "doctor"], 0);
        assert_eq!(report["depositAddress"]["configured"], false);
        assert_eq!(report["depositAddress"]["reason"], "unsupported_network");
    }
    write(&fixture);
    let report = c.run(&["--config", "deployment.json", "doctor"], 0);
    assert_eq!(report["depositAddress"]["configured"], true);
    assert_eq!(report["depositAddress"]["watch"], "unchecked");
    assert_eq!(run(&review[..6])["code"], "recovery_required");
    let mut wrong = fixture.clone();
    wrong["sealPool"]["depositAddressImplementation"] = json!(format!("0x{:040x}", 5));
    write(&wrong);
    assert_eq!(run(&review)["code"], "deposit_address_unavailable");
    for url in [
        "https://credential:example@host.test",
        "https://host.test/credential",
        "http://public.example",
        "https://host.test/?key=credential",
    ] {
        let mut wrong = fixture.clone();
        wrong["relayerUrl"] = json!(url);
        write(&wrong);
        let error = run(&review);
        assert_eq!(error["code"], "relayer_required");
        assert!(!error.to_string().contains("credential"));
        let report = c.run(&["--config", "deployment.json", "doctor"], 0);
        assert_eq!(report["relayer"], "invalid");
        assert!(!report.to_string().contains("credential"));
    }
    assert_eq!(c.0.path().read_dir().unwrap().count(), 1);
}

#[test]
fn invoice_checks_require_trusted_terms_and_an_explicit_confirmation_policy() {
    let c = Client::new();
    let schema = c.run(&["describe", "invoice", "verify"], 0);
    assert_eq!(schema["testOnly"], true);
    assert_eq!(schema["inputSchema"]["additionalProperties"], false);
    let mut fixture: Value =
        serde_json::from_str(include_str!("../../config/sepolia/testnet-config.json")).unwrap();
    fixture["rpcUrl"] = json!("http://127.0.0.1:1");
    let path = c.0.path().join("deployment.json");
    std::fs::write(&path, fixture.to_string()).unwrap();
    let positions = fixture["sealPool"]["positions"].as_array().unwrap();
    let token = &positions
        .iter()
        .find(|p| p["symbol"] == "USDC" && p["mode"] == "idle")
        .unwrap()["token"];
    let original = json!({"version":1,"chainId":fixture["chainId"],"pool":fixture["sealPool"]["pool"],
        "token":token,"destination":format!("0x{:040x}",99),"amountBaseUnits":"100000000","afterBlock":"15","expiresAt":123456});
    let verify = |input: &str, n: &str, exit| {
        invoke(
            c.command().args([
                "--config",
                "deployment.json",
                "--key-file",
                "missing",
                "--json",
                "invoice",
                "verify",
                "--terms",
                "-",
                "--transfer",
                &format!("0x{:064x}", 91),
                "--confirmations",
                n,
            ]),
            exit,
            Some(input),
        )
    };
    for (field, changed) in [
        ("version", json!(2)),
        ("chainId", json!(1)),
        ("amountBaseUnits", json!("+1")),
        ("amountBaseUnits", json!("0")),
        ("amountBaseUnits", json!(1.2)),
        ("afterBlock", json!("0x10")),
        ("token", json!(format!("0x{:040x}", 42))),
        ("destination", token.clone()),
        ("expiresAt", json!(0)),
        ("untrusted-secret", json!("untrusted-secret")),
    ] {
        let mut terms = original.clone();
        terms[field] = changed;
        let error = verify(&terms.to_string(), "2", 2);
        assert_eq!(error["code"], "invalid_invoice", "{field}");
        assert!(!error.to_string().contains("untrusted-secret"));
    }
    assert_eq!(verify("", "0", 2)["code"], "invalid_arguments");
    assert_eq!(
        verify(&original.to_string(), "2", 1)["code"],
        "rpc_unavailable"
    );
    fixture["chainId"] = json!(8453);
    std::fs::write(&path, fixture.to_string()).unwrap();
    assert_eq!(verify("", "1", 1)["code"], "unsupported_network");
    assert!(!c.0.path().join("seal-wallet.json").exists());
}

#[test]
fn account_transport_is_offline_authenticated_and_byte_exact() {
    use std::fs;

    let c = Client::new();
    let root = c.0.path();
    // Exercise multiple age chunks. The offline wrapper validates only the
    // container. The Anvil case below covers actual account authentication.
    let account = json!({
        "format":"seal-account", "stack":"hash-based", "nonce":"AAAAAAAAAAAAAAAA",
        "ciphertext":"ABCD".repeat(40_000)
    })
    .to_string();
    fs::write(root.join("account.json"), &account).unwrap();
    let protect = |arguments: &[&str], pass: &str, exit| {
        let result = invoke(
            c.command()
                .args(["--json", "account"])
                .args(arguments)
                .args(["--password-file", "-"]),
            exit,
            Some(pass),
        );
        assert!(!result.to_string().contains("canary"));
        result
    };
    let password = "  húsh canary  ";
    let wrap = ["encrypt", "account.json", "--output", "send.age"];
    let open = ["decrypt", "send.age", "--output", "restore.json"];
    let protected = protect(&wrap, &format!("{password}\r\n"), 0);
    assert_eq!(protected["format"], "age");
    assert_eq!(protected["passwordProtected"], true);
    assert_eq!(protected["requiresRecoveryWords"], true);
    let encrypted = fs::read(root.join("send.age")).unwrap();
    assert!(encrypted.starts_with(b"age-encryption.org/v1\n-> scrypt "));
    assert!(!encrypted.windows(12).any(|w| w == b"seal-account"));
    assert_eq!(
        c.run(&["account", "import", "send.age"], 2)["code"],
        "password_required"
    );
    assert_eq!(
        protect(&["import", "send.age"], "wrong-canary", 1)["code"],
        "decryption_failed"
    );
    assert_eq!(
        protect(&open, "wrong-canary", 1)["code"],
        "decryption_failed"
    );
    assert!(!root.join("restore.json").exists());
    assert!(!root.join("state").exists());
    let mut damaged = encrypted.clone();
    let last = damaged.len() - 1;
    damaged[last] ^= 1;
    for partial in [&damaged[..], &encrypted[..last], &encrypted[..20]] {
        fs::write(root.join("send.age"), partial).unwrap();
        assert_eq!(protect(&open, password, 1)["code"], "decryption_failed");
        assert!(!root.join("restore.json").exists());
    }
    fs::write(root.join("send.age"), encrypted).unwrap();
    let recovered = protect(&open, password, 0);
    assert_eq!(recovered["format"], "seal-account");
    assert_eq!(recovered["passwordProtected"], false);
    assert_eq!(recovered["requiresRecoveryWords"], true);
    assert_eq!(
        fs::read_to_string(root.join("restore.json")).unwrap(),
        account
    );
    #[cfg(unix)]
    for path in ["send.age", "restore.json"] {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(root.join(path)).unwrap().permissions().mode() & 0o077,
            0
        );
    }
    fs::write(root.join("restore.json"), "keep").unwrap();
    assert_eq!(protect(&open, password, 1)["code"], "output_unavailable");
    assert_eq!(
        fs::read_to_string(root.join("restore.json")).unwrap(),
        "keep"
    );
}

#[test]
fn account_passwords_are_explicit_and_never_printed() {
    let c = Client::new();
    for arguments in [
        "account encrypt account.json --output send.age",
        "account decrypt send.age --output out.json",
        "account export send.age --password",
        "account import send.age --password",
    ] {
        assert_eq!(
            c.run(&arguments.split_whitespace().collect::<Vec<_>>(), 2)["code"],
            "password_required"
        );
    }
    for password in ["", "  \t\n", "\0", "a\nb", "x\ry", &"x".repeat(4097)] {
        let error = invoke(
            c.command().args([
                "--json",
                "account",
                "export",
                "send.age",
                "--password-file",
                "-",
            ]),
            2,
            Some(password),
        );
        assert_eq!(error["code"], "invalid_password");
    }
    for flag in ["--password=canary", "--password"] {
        let mut cmd = c.command();
        cmd.args(["account", "export", "send.age", flag]);
        if flag == "--password" {
            cmd.arg("canary");
        }
        let bad = cmd.output().unwrap();
        assert_eq!(bad.status.code(), Some(2));
        assert!(!String::from_utf8_lossy(&bad.stderr).contains("canary"));
        assert!(!String::from_utf8_lossy(&bad.stdout).contains("canary"));
    }
    assert_eq!(
        c.run(&["account", "import", "--words", "--password-file", "-"], 2)["code"],
        "invalid_arguments"
    );
    #[cfg(unix)]
    {
        use std::{fs, os::unix::fs::PermissionsExt};
        let file = c.0.path().join("readable");
        fs::write(&file, "canary").unwrap();
        fs::set_permissions(file, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            c.run(
                &[
                    "account",
                    "export",
                    "send.age",
                    "--password-file",
                    "readable"
                ],
                2
            )["code"],
            "invalid_password"
        );
    }
    std::fs::write(c.0.path().join("wallet"), "not a SEAL account").unwrap();
    let err = invoke(
        c.command().args([
            "--json",
            "account",
            "encrypt",
            "wallet",
            "--output",
            "send.age",
            "--password-file",
            "-",
        ]),
        1,
        Some("canary"),
    );
    assert_eq!(err["code"], "invalid_account_file");
    assert!(!c.0.path().join("send.age").exists());
}

#[path = "support/viewer.rs"]
mod viewer;

#[tokio::test]
async fn local_browser_is_read_only_private_and_updates_with_the_cli() -> anyhow::Result<()> {
    let c = Client::new();
    c.run(&["sandbox", "init", "demo"], 0);
    let info = c.run(&["describe", "wallet", "open"], 0);
    assert_eq!(info["session"]["readOnly"], true);
    assert_eq!(info["modes"], json!(["sandbox", "live"]));
    let url = c.0.path().join("view.url");
    let mut view = viewer::Viewer::start(c.command().args(["--profile", "demo"]), &url, "5s")?;
    let page = view.http.get(&view.origin).send().await?;
    assert_eq!(page.status(), 200);
    assert_eq!(page.headers()["referrer-policy"], "no-referrer");
    assert_eq!(page.headers()["x-frame-options"], "DENY");
    assert!(
        page.headers()["content-security-policy"]
            .to_str()?
            .contains("script-src 'none'")
    );
    let html = page.text().await?;
    assert!(!html.contains(&view.token));
    assert!(!html.contains("<script"));
    for req in [
        view.http.get(&view.api),
        view.http.get(&view.api).bearer_auth("invalid"),
        view.http
            .get(&view.api)
            .bearer_auth(&view.token)
            .header("Origin", "https://example.invalid"),
        view.http
            .get(&view.api)
            .bearer_auth(&view.token)
            .header("Host", "example.invalid"),
        view.http
            .get(&view.api)
            .bearer_auth(&view.token)
            .header("Sec-Fetch-Site", "cross-site"),
        view.http
            .get(format!("{}?write=1", view.api))
            .bearer_auth(&view.token),
    ] {
        assert_eq!(req.send().await?.status(), 403);
    }
    assert_eq!(
        view.http
            .post(&view.api)
            .bearer_auth(&view.token)
            .send()
            .await?
            .status(),
        405
    );
    assert_eq!(
        view.http
            .get(format!("{}/api/sign", view.origin))
            .bearer_auth(&view.token)
            .send()
            .await?
            .status(),
        404
    );
    assert_eq!(view.snapshot().await?["profile"], "demo");
    let review = c.demo(SEND, 0);
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    let display = view.snapshot().await?;
    assert_eq!(display["activity"][0]["status"], "review");
    assert_eq!(display["activity"][0]["id"], review["operationId"]);
    assert!(!display.to_string().contains("lunch-42"));
    let terminal = c.demo(&["wallet", "show", "--limit", "1"], 0);
    assert_eq!(terminal["readOnly"], true);
    assert_eq!(terminal["balances"], display["balances"]);
    assert_eq!(terminal["activity"], json!([display["activity"][0]]));
    assert_eq!(terminal["orders"], json!([]));
    assert!(terminal.get("urlFile").is_none());
    assert_eq!(
        c.demo(&["wallet", "show", "--limit", "101"], 2)["code"],
        "invalid_arguments"
    );
    c.demo(
        &[
            "operation",
            "execute",
            review["operationId"].as_str().unwrap(),
        ],
        0,
    );
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    assert_eq!(view.snapshot().await?["activity"][0]["status"], "confirmed");
    let entry = std::fs::read_to_string(&url)?;
    let launch = view
        .http
        .get(&entry)
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    assert_eq!(launch.status(), 303);
    let cookie = launch.headers()["set-cookie"].to_str()?;
    assert!(
        cookie.contains("HttpOnly")
            && cookie.contains("SameSite=Strict")
            && cookie.contains("Path=/view/")
    );
    let token = cookie.split(';').next().unwrap();
    let path = launch.headers()["location"].to_str()?;
    assert!(!path.contains(&view.token));
    let page = format!("{}{}", view.origin, path);
    assert_eq!(
        view.http
            .get(&entry)
            .send()
            .await
            .map_err(reqwest::Error::without_url)?
            .status(),
        403
    );
    assert_eq!(view.http.get(&page).send().await?.status(), 403);
    assert_eq!(
        view.http
            .get(&view.api)
            .bearer_auth(&view.token)
            .send()
            .await?
            .status(),
        403
    );
    let open = || view.http.get(&page).header("cookie", token);
    let body = open().send().await?.text().await?;
    assert!(body.contains("Confirmed") && !body.contains("<script") && !body.contains("lunch-42"));
    assert_eq!(
        open()
            .header("sec-fetch-site", "cross-site")
            .send()
            .await?
            .status(),
        403
    );
    let close = view
        .http
        .get(page.replace("0-0-0", "close"))
        .header("cookie", token)
        .send()
        .await?;
    assert!(
        close.headers()["set-cookie"]
            .to_str()?
            .contains("Max-Age=0")
    );
    assert_eq!(open().send().await?.status(), 403);
    assert!(view.child.wait()?.success());
    assert!(!url.exists());
    Ok(())
}

#[test]
fn private_quotes_require_explicit_disclosure_minimum_and_confirmation_policy() {
    let c = Client::new();
    let disclosure = c.run(&["describe", "rfq", "quote"], 0);
    assert_eq!(
        disclosure["requiredTogether"],
        json!([["--request", "--review-id"]])
    );
    let accept = c.run(&["describe", "rfq", "accept"], 0);
    assert_eq!(accept["requiredFor"]["--execute"], json!(["--min-receive"]));
    assert_eq!(accept["recovery"]["resubmit"], false);
    assert_eq!(accept["allowPublicFallback"], false);
    let hash = format!("0x{}", "ab".repeat(32));
    let quote = "rfq quote --from USDC --buy WETH --amount 100";
    for args in [
        format!("{quote} --request"),
        format!("{quote} --review-id {hash}"),
        format!("rfq accept {hash} --execute"),
        format!("rfq status {hash}"),
        format!("rfq status {hash} --confirmations 0"),
    ] {
        assert_eq!(
            c.run(&args.split_whitespace().collect::<Vec<_>>(), 2)["code"],
            "invalid_arguments",
            "{args}"
        );
    }
    assert!(c.0.path().read_dir().unwrap().next().is_none());
}

#[test]
fn skill_is_standalone_optional_and_never_overwrites_changes() {
    let c = Client::new();
    let markdown = include_str!("../../docs/public/skills/seal-wallet/SKILL.md");
    let path = c.0.path().join(".agents/skills/seal-wallet/SKILL.md");
    let metadata = c.run(&["describe"], 0);
    assert_eq!(metadata["skill"]["name"], "seal-wallet");
    let readable = c.command().args(["skill", "show"]).output().unwrap();
    assert!(readable.status.success());
    assert_eq!(readable.stdout, markdown.as_bytes());
    assert_eq!(c.run(&["skill", "show"], 0)["markdown"], markdown);
    assert!(!path.exists());
    let install = ["skill", "install"];
    let first = invoke(
        c.command()
            .env("SEAL_CONFIG", "missing")
            .env("SEAL_KEY_FILE", "missing")
            .args(["--json", "skill", "install"]),
        0,
        None,
    );
    assert_eq!(first["stage"], "installed");
    assert_eq!(first["walletAccess"], false);
    assert_eq!(first["file"], json!(path));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), markdown);
    assert_eq!(c.run(&install, 0)["stage"], "already_installed");
    std::fs::write(&path, b"owner edits").unwrap();
    assert_eq!(c.run(&install, 1)["code"], "skill_conflict");
    assert_eq!(std::fs::read(&path).unwrap(), b"owner edits");
    let other = c.run(&["skill", "install", "--dir", "project skills"], 0);
    assert_eq!(other["stage"], "installed");
    assert_eq!(
        std::fs::read_to_string(c.0.path().join("project skills/seal-wallet/SKILL.md")).unwrap(),
        markdown
    );
    assert!(!c.0.path().join("seal-wallet.json").exists());
    assert!(!c.0.path().join("state").exists());
}

#[test]
fn skill_privacy_example_stops_before_funding_or_switching_the_asset() {
    let c = Client::new();
    let mut args = [
        "outcome",
        "plan",
        "privacy",
        "--network",
        "ethereum",
        "--asset",
        "ETH",
        "--amount",
        "0.5",
        "--wait",
        "7d",
    ];
    let plan = c.run(&args, 0);
    assert_eq!(plan["asset"], "ETH");
    assert_eq!(plan["grossBaseUnits"], "500000000000000000");
    assert_eq!(plan["steps"][6]["seconds"], "604800");
    assert_eq!(plan["creditMode"], "idle");
    assert_eq!(plan["stage"], "blocked");
    assert_eq!(plan["fundingEnabled"], false);
    args[4] = "base";
    assert_eq!(c.run(&args, 2)["code"], "unsupported_asset");
    assert!(c.0.path().read_dir().unwrap().next().is_none());
}
