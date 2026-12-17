use serde_json::{Value, json};
use std::{
    collections::BTreeMap, env, fs, os::unix::fs::PermissionsExt, path::Path, process::Command,
};

/// The six-decimal token of the fixture runs.
const USDC: &str = "0x0000000000000000000000000000000000000aaa";
/// The fixture runs' WETH, which pays out ETH.
const WETH: &str = "0x0000000000000000000000000000000000000eee";
/// The zero token, ETH.
const ETH: &str = "0x0000000000000000000000000000000000000000";

/// A position's ID: `uint160(token) | mode << 160`, mode 0 idle and 1 Aave.
fn position(token: &str, symbol: &str, decimals: u8, mode: &str) -> Value {
    let number = if mode == "aave" { 1 } else { 0 };
    json!({"id": format!("0x{:0>23}{number}{}", "", &token[2..]), "token": token,
        "symbol": symbol, "decimals": decimals, "mode": mode})
}

/// Writes a Sepolia run of the hash-based pool into `directory`, as `deployLocalSealPool` records
/// it: the pool, its first block, WETH and its positions, and a runtime pin for the pool. Returns
/// the run's `testnet-config.json` and `relayer-pins.json`.
/// `init` reads its RPC from `rpcUrl` when `SEAL_RPC_URL` is unset.
fn seal_run(directory: &Path, pool: &str, positions: Vec<Value>) -> (Value, Value) {
    fs::create_dir_all(directory).unwrap();
    let deployment = json!({
        "version": 1, "chainId": 11155111, "local": false,
        "rpcUrl": "http://127.0.0.1:18547",
        "sealPool": {"chainId": 11155111, "pool": pool, "deploymentBlock": 7, "weth": WETH,
            "positions": positions}
    });
    let pins = json!({"version": 1, "chainId": 11155111, "pool": pool,
        "codeHashes": {pool: format!("0x{}", "ab".repeat(32))}});
    fs::write(
        directory.join("testnet-config.json"),
        deployment.to_string(),
    )
    .unwrap();
    fs::write(directory.join("relayer-pins.json"), pins.to_string()).unwrap();
    (deployment, pins)
}

/// ETH idle and in Aave, and USDC idle.
fn eth_and_usdc() -> Vec<Value> {
    vec![
        position(ETH, "ETH", 18, "idle"),
        position(ETH, "ETH", 18, "aave"),
        position(USDC, "USDC", 6, "idle"),
    ]
}

/// Settings outside the SealPool configuration schema.
const MARKET_FIELDS: [&str; 9] = [
    "depositAdapter",
    "intentAdapter",
    "ethAdapter",
    "depositAddressFactory",
    "depositSweeps",
    "depositScreening",
    "solver",
    "rfq",
    "treasury",
];

/// The pool operations' budgets on Sepolia, raised to its floors, and no market budget.
fn assert_sepolia_pool_gas(config: &Value) {
    let gas = config["actionGas"].as_object().unwrap();
    assert_eq!(
        gas.keys()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>(),
        ["consolidate", "transfer", "withdraw"].into(),
        "{gas:?}"
    );
    assert_eq!(gas["withdraw"], 9_000_000);
    assert_eq!(gas["transfer"], 9_000_000);
    assert_eq!(gas["consolidate"], 18_500_000);
}

#[test]
fn fresh_testnet_initializes_the_pool_without_an_existing_relayer() {
    let root = env::temp_dir().join(format!("seal-native-init-{}", rand::random::<u64>()));
    let run = root.join("deployment");
    let pool = "0x0000000000000000000000000000000000000100";
    // Both positions of one token, and ETH.
    let (deployment, _) = seal_run(
        &run,
        pool,
        vec![
            position(USDC, "USDC", 6, "idle"),
            position(USDC, "USDC", 6, "aave"),
            position(ETH, "ETH", 18, "idle"),
        ],
    );
    let invoke = || {
        Command::new(env!("CARGO_BIN_EXE_seal-intent-service"))
            .arg("init")
            .current_dir(&root)
            .env("SEAL_TESTNET_RUN", &run)
            .env_remove("SEAL_RPC_URL")
            .env_remove("SEAL_DATABASE_URL")
            .env_remove("SEAL_RELAYER_ORIGIN")
            .output()
            .unwrap()
    };
    let result = invoke();
    assert!(
        result.status.success(),
        "Initializer failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    let saved = fs::read(root.join(".env")).unwrap();
    let values: BTreeMap<_, _> = dotenvy::from_path_iter(root.join(".env"))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    // The run's RPC, since none was given.
    assert_eq!(values["SEAL_RPC_URL"], "http://127.0.0.1:18547");
    let config: Value =
        serde_json::from_slice(&fs::read(&values["SEAL_RELAYER_CONFIG"]).unwrap()).unwrap();
    assert_eq!(config["mode"], "simulate");
    assert_eq!(config["pool"], pool);
    assert_eq!(config["deploymentBlock"], 7);
    // The fee spending key consists of eight KoalaBear field elements.
    let spend = values["SEAL_FEE_SPEND_KEY"].split(',').collect::<Vec<_>>();
    assert_eq!(spend.len(), 8);
    assert!(
        spend
            .iter()
            .all(|element| element.parse::<u32>().unwrap() < (1 << 31) - (1 << 24) + 1)
    );
    assert_eq!(values["SEAL_SUBMISSION_SEED"].len(), 64);
    assert!(!values.contains_key("SEAL_FEE_VIEWING_SEED"));
    for field in ["feePrecommitment", "feeViewingPublicKey"] {
        assert!(config.get(field).is_none(), "{field}");
    }
    // The operator dashboard can verify fee openings using this private file alone.
    let exported = Command::new(env!("CARGO_BIN_EXE_seal-intent-service"))
        .args(["--env", ".env", "export-fees", "fees.json"])
        .current_dir(&root)
        .output()
        .unwrap();
    assert!(
        exported.status.success(),
        "Fee export failed: {}",
        String::from_utf8_lossy(&exported.stderr)
    );
    let contents = fs::read_to_string(root.join("fees.json")).unwrap();
    assert_eq!(
        fs::metadata(root.join("fees.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert!(!contents.contains(&values["SEAL_FEE_SPEND_KEY"]));
    let fees: Value = serde_json::from_str(&contents).unwrap();
    assert_eq!(fees["chainId"], config["chainId"]);
    assert_eq!(fees["pool"], pool);
    assert_eq!(fees["executor"], config["executor"]);
    assert_eq!(fees["feePublicKey"].as_str().unwrap().len(), 66);
    assert!(fees["exportedAt"].as_u64().unwrap() > 1_000_000_000_000);
    assert_eq!(fees["notes"], json!([]));
    // Without the seed nothing starts, and none is created.
    let text = String::from_utf8(saved.clone()).unwrap();
    let without: String = text
        .lines()
        .filter(|line| {
            !line.starts_with("SEAL_SUBMISSION_SEED") && !line.starts_with("SEAL_DATABASE_URL")
        })
        .chain(["SEAL_DATABASE_URL=postgresql://u:p@127.0.0.1:1/db?sslmode=require"])
        .map(|line| format!("{line}\n"))
        .collect();
    assert_eq!(without.lines().count(), text.lines().count() - 1);
    fs::write(root.join(".env"), &without).unwrap();
    for command in ["postgres", "run", "setup"] {
        let refused = Command::new(env!("CARGO_BIN_EXE_seal-intent-service"))
            .args(["--env", ".env", command])
            .current_dir(&root)
            .env("SEAL_TESTNET_RUN", &run)
            .output()
            .unwrap();
        assert!(!refused.status.success());
        let error = String::from_utf8_lossy(&refused.stderr);
        assert!(
            error.contains("restore it instead of rotating keys")
                && error.contains("before X-Wing encryption, make reset"),
            "{command}: {error}"
        );
        assert_eq!(fs::read_to_string(root.join(".env")).unwrap(), without);
    }
    fs::write(root.join(".env"), &saved).unwrap();
    // No pricing or limit is saved: each takes the release's default (10%, three minutes).
    for field in [
        "serviceMarkupBps",
        "minimumProfitWei",
        "quoteSeconds",
        "maxFeePerGasWei",
    ] {
        assert!(config.get(field).is_none(), "{field}");
    }
    assert!(config.get("overrides").is_none());
    // The pool's operations only: the market is off until the hash-based market returns.
    assert_sepolia_pool_gas(&config);
    for field in MARKET_FIELDS {
        assert!(config.get(field).is_none(), "{field}");
    }
    // Both positions of the one token are accepted, each under its own ID, and pay out one asset,
    // keyed by the token. ETH, the zero token, is paid out as WETH.
    assert_eq!(config["positions"], deployment["sealPool"]["positions"]);
    let assets = config["assets"].as_object().unwrap();
    assert_eq!(assets.len(), 2);
    assert_eq!(assets[USDC]["symbol"], "USDC");
    assert_eq!(assets[USDC]["underlying"], USDC);
    assert_eq!(assets[USDC]["decimals"], 6);
    assert_eq!(assets[USDC]["nativeWrapped"], false);
    assert_eq!(assets[ETH]["underlying"], WETH);
    assert_eq!(assets[ETH]["decimals"], 18);
    assert_eq!(assets[ETH]["nativeWrapped"], true);
    assert!(
        !invoke().status.success(),
        "Reinitialization must preserve the wallet"
    );
    assert_eq!(fs::read(root.join(".env")).unwrap(), saved);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn selected_sepolia_uses_exact_addresses_and_rejects_missing_pins() {
    let root = env::temp_dir().join(format!("seal-qualified-init-{}", rand::random::<u64>()));
    let run = root.join("deployment");
    // Checksummed, as a deployment records it. Tokens with a reference price, as Sepolia signing
    // requires: ETH is priced as WETH.
    let dai = "0x0000000000000000000000000000000000000dad";
    let (deployment, pins) = seal_run(
        &run,
        "0x5FbDB2315678afecb367f032d93F642f64180aa3",
        vec![
            position(USDC, "USDC", 6, "idle"),
            position(USDC, "USDC", 6, "aave"),
            position(dai, "DAI", 18, "idle"),
            position(ETH, "ETH", 18, "idle"),
        ],
    );
    let invoke = || {
        Command::new(env!("CARGO_BIN_EXE_seal-intent-service"))
            .arg("init")
            .current_dir(&root)
            .env("SEAL_TESTNET_RUN", &run)
            .env("SEAL_RPC_URL", "http://127.0.0.1:18547")
            .env_remove("SEAL_DATABASE_URL")
            .env_remove("SEAL_RELAYER_ORIGIN")
            .output()
            .unwrap()
    };
    let seal = &deployment["sealPool"];
    let pool = seal["pool"].as_str().unwrap();
    // A pool without a runtime pin, or with a zero one, is refused before anything is written.
    let mut unpinned = pins.clone();
    unpinned["codeHashes"].as_object_mut().unwrap().remove(pool);
    let mut zero = pins.clone();
    zero["codeHashes"][pool] = json!(format!("0x{}", "0".repeat(64)));
    for bad in [unpinned, zero] {
        fs::write(run.join("relayer-pins.json"), bad.to_string()).unwrap();
        let refused = invoke();
        assert!(!refused.status.success());
        assert!(
            String::from_utf8_lossy(&refused.stderr).contains("has no runtime pin"),
            "{}",
            String::from_utf8_lossy(&refused.stderr)
        );
        assert!(!root.join(".env").exists());
    }
    fs::write(run.join("relayer-pins.json"), pins.to_string()).unwrap();
    let result = invoke();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let env: BTreeMap<_, _> = dotenvy::from_path_iter(root.join(".env"))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(env["SEAL_RPC_URL"], "http://127.0.0.1:18547");
    let config: Value =
        serde_json::from_slice(&fs::read(&env["SEAL_RELAYER_CONFIG"]).unwrap()).unwrap();
    assert_eq!(config["pool"], seal["pool"]);
    assert_eq!(config["deploymentBlock"], seal["deploymentBlock"]);
    // The run's pool and positions, and none of the market's contracts.
    for field in MARKET_FIELDS {
        assert!(config.get(field).is_none(), "{field}");
    }
    assert_sepolia_pool_gas(&config);
    assert_eq!(config["positions"], seal["positions"]);
    // One asset per token, keyed by the token: USDC's two positions share one.
    let assets = config["assets"].as_object().unwrap();
    assert_eq!(assets.len(), 3);
    for position in seal["positions"].as_array().unwrap() {
        let token = position["token"].as_str().unwrap();
        let asset = &assets[token];
        let native = token == ETH;
        // ETH leaves the pool as WETH and is priced as WETH.
        assert_eq!(asset["underlying"], if native { WETH } else { token });
        let symbol = if native {
            "WETH"
        } else {
            position["symbol"].as_str().unwrap()
        };
        assert_eq!(asset["symbol"], symbol);
        assert_eq!(asset["decimals"], position["decimals"]);
        assert_eq!(asset["nativeWrapped"], native);
    }
    assert_eq!(config["codeHashes"], pins["codeHashes"]);
    assert_eq!(config["mode"], "simulate");
    assert!(config.get("quoteSeconds").is_none());
    // The actual initialized configuration must also pass when signing starts.
    let mut signing = config.clone();
    signing["mode"] = json!("test-subsidy");
    fs::write(&env["SEAL_RELAYER_CONFIG"], signing.to_string()).unwrap();
    let check = || {
        Command::new(env!("CARGO_BIN_EXE_seal-intent-service"))
            .arg("--env")
            .arg(root.join(".env"))
            .arg("check-config")
            .current_dir(&root)
            .env("SEAL_TESTNET_RUN", &run)
            .output()
            .unwrap()
    };
    let checked = check();
    assert!(
        checked.status.success(),
        "{}",
        String::from_utf8_lossy(&checked.stderr)
    );
    // A new relayer charges the release's 10%, and says it is the default.
    let report = String::from_utf8_lossy(&checked.stdout);
    assert!(
        report.contains("serviceMarkupBps=1000 (default)"),
        "{report}"
    );
    signing["feeClaimGas"] = json!(5_000_000);
    fs::write(&env["SEAL_RELAYER_CONFIG"], signing.to_string()).unwrap();
    let invalid = check();
    assert!(
        !invalid.status.success()
            && String::from_utf8_lossy(&invalid.stderr).contains("under overrides"),
        "A top-level policy field must be rejected"
    );
    assert_eq!(
        fs::read(&env["SEAL_RELAYER_CONFIG"]).unwrap(),
        signing.to_string().as_bytes(),
        "Preflight is read-only"
    );
    signing.as_object_mut().unwrap().remove("feeClaimGas");
    signing["overrides"]["feeClaimGas"] = json!(10_000_000);
    signing["pool"] = json!("0x0000000000000000000000000000000000000100");
    fs::write(&env["SEAL_RELAYER_CONFIG"], signing.to_string()).unwrap();
    // An executor saved for another pool is moved to the selected run, read-only here.
    let moved = check();
    assert!(
        moved.status.success(),
        "{}",
        String::from_utf8_lossy(&moved.stderr)
    );
    let report = String::from_utf8_lossy(&moved.stdout);
    assert!(report.contains(&format!("pool={pool}")), "{report}");
    assert!(
        report.contains("move this executor from pool 0x0000000000000000000000000000000000000100")
    );
    assert_eq!(
        fs::read(&env["SEAL_RELAYER_CONFIG"]).unwrap(),
        signing.to_string().as_bytes()
    );
    // An intent adapter the run does not name is refused, never ignored.
    signing["pool"] = seal["pool"].clone();
    signing["intentAdapter"] = json!("0x00000000000000000000000000000000000009c0");
    fs::write(&env["SEAL_RELAYER_CONFIG"], signing.to_string()).unwrap();
    let market = check();
    assert!(!market.status.success());
    assert!(
        String::from_utf8_lossy(&market.stderr).contains("intentAdapter and routeSolver"),
        "{}",
        String::from_utf8_lossy(&market.stderr)
    );
    assert_eq!(
        fs::read(&env["SEAL_RELAYER_CONFIG"]).unwrap(),
        signing.to_string().as_bytes()
    );
    signing.as_object_mut().unwrap().remove("intentAdapter");
    // A setting that no longer exists is refused, never ignored.
    signing["unknownPool"] = json!(true);
    fs::write(&env["SEAL_RELAYER_CONFIG"], signing.to_string()).unwrap();
    let removed = check();
    assert!(!removed.status.success());
    assert!(
        String::from_utf8_lossy(&removed.stderr)
            .contains("configuration JSON has invalid syntax or fields")
    );
    fs::write(
        &env["SEAL_RELAYER_CONFIG"],
        br#"{"executor":"DO_NOT_PRINT_PRIVATE_CONFIG"}"#,
    )
    .unwrap();
    let invalid_json = check();
    assert!(!invalid_json.status.success());
    let message = String::from_utf8_lossy(&invalid_json.stderr);
    assert!(message.contains("configuration JSON has invalid syntax or fields"));
    assert!(!message.contains("DO_NOT_PRINT_PRIVATE_CONFIG"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn fresh_deployment_reuses_only_infrastructure_without_mutating_source_identity() {
    let root = env::temp_dir().join(format!("seal-from-env-{}", rand::random::<u64>()));
    let selected = root.join("config/sepolia");
    // The checkout's default run, a Sepolia deployment of the hash-based pool.
    seal_run(
        &selected,
        "0x5FbDB2315678afecb367f032d93F642f64180aa3",
        eth_and_usdc(),
    );
    let source = root.join("source.env");
    let destination = root.join("current.env");
    let binary = env!("CARGO_BIN_EXE_seal-intent-service");
    assert!(
        Command::new(binary)
            .arg("keys")
            .arg(&source)
            .output()
            .unwrap()
            .status
            .success()
    );
    let mut source_text = fs::read_to_string(&source).unwrap();
    source_text.push_str("SEAL_RPC_URL=http://127.0.0.1:1\nSEAL_DATABASE_URL=postgresql://user:PRIVATE_TEST_PASSWORD@127.0.0.1:1/db?sslmode=require\nSEAL_RELAYER_ORIGIN=https://intent.sealpool.app\nSEAL_BIND=127.0.0.1:8789\n");
    source_text.push_str(&format!(
        "SEAL_RELAYER_CONFIG={}\nSEAL_JOURNAL_PATH={}\nSEAL_TESTNET_RUN={}\n",
        root.join("unrelated-config.json").display(),
        root.join("journal.bin").display(),
        root.join("unrelated-deployment").display()
    ));
    fs::write(&source, &source_text).unwrap();
    fs::write(root.join("journal.bin"), b"do not change").unwrap();
    let invoke = || {
        Command::new(binary)
            .arg("--env")
            .arg(&destination)
            .args(["setup", "--execute", "--from-env"])
            .arg(&source)
            .current_dir(&root)
            .env_remove("SEAL_TESTNET_RUN")
            .output()
            .unwrap()
    };
    let result = invoke();
    assert!(!result.status.success());
    let output = format!(
        "{}{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(output.contains("RPC must serve"), "{output}");
    assert!(!output.contains("PRIVATE_TEST_PASSWORD"));
    let read_env = |path| {
        dotenvy::from_path_iter(path)
            .unwrap()
            .map(Result::unwrap)
            .collect::<BTreeMap<String, String>>()
    };
    let old = read_env(&source);
    let new = read_env(&destination);
    for name in [
        "SEAL_RPC_URL",
        "SEAL_DATABASE_URL",
        "SEAL_RELAYER_ORIGIN",
        "SEAL_BIND",
    ] {
        assert_eq!(new[name], old[name]);
    }
    for name in [
        "SEAL_EXECUTOR_PRIVATE_KEY",
        "SEAL_SUBMISSION_SEED",
        "SEAL_FEE_SPEND_KEY",
        "SEAL_RELAYER_CONFIG",
        "SEAL_JOURNAL_PATH",
    ] {
        assert_ne!(new[name], old[name]);
    }
    assert!(!new.contains_key("SEAL_TESTNET_RUN"));
    assert!(!new.contains_key("SEAL_FEE_VIEWING_SEED"));
    assert_eq!(fs::read_to_string(&source).unwrap(), source_text);
    assert_eq!(
        fs::read(root.join("journal.bin")).unwrap(),
        b"do not change"
    );
    assert_eq!(
        fs::metadata(&destination).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let saved = fs::read(&destination).unwrap();
    let repeat = invoke();
    assert!(!repeat.status.success());
    assert!(String::from_utf8_lossy(&repeat.stderr).contains("requires a new INTENT_ENV_FILE"));
    assert_eq!(fs::read(&destination).unwrap(), saved);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn setup_completes_cli_keys_and_preserves_identity_when_preflight_fails() {
    let root = env::temp_dir().join(format!("seal-setup-{}", rand::random::<u64>()));
    let selected = root.join("config/sepolia");
    // The checkout's default run, a Sepolia deployment of the hash-based pool.
    seal_run(
        &selected,
        "0x5FbDB2315678afecb367f032d93F642f64180aa3",
        eth_and_usdc(),
    );
    let env_path = root.join("private.env");
    let binary = env!("CARGO_BIN_EXE_seal-intent-service");
    let keys = Command::new(binary)
        .arg("keys")
        .arg(&env_path)
        .output()
        .unwrap();
    assert!(keys.status.success());
    let identity: Value = serde_json::from_slice(&keys.stdout).unwrap();
    let original: BTreeMap<_, _> = dotenvy::from_path_iter(&env_path)
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let setup = || {
        Command::new(binary)
            .args(["--env"])
            .arg(&env_path)
            .args(["setup", "--execute"])
            .current_dir(&root)
            .env_remove("SEAL_TESTNET_RUN")
            .env("SEAL_RPC_URL", "http://127.0.0.1:1")
            .env(
                "SEAL_DATABASE_URL",
                "postgresql://user:NEVER_PRINT_THIS@127.0.0.1:1/db?sslmode=require",
            )
            .output()
            .unwrap()
    };
    let result = setup();
    assert!(!result.status.success());
    let stderr = String::from_utf8_lossy(&result.stderr);
    assert!(stderr.contains("RPC must serve"), "{stderr}");
    assert!(!stderr.contains("NEVER_PRINT_THIS"));
    let saved: BTreeMap<_, _> = dotenvy::from_path_iter(&env_path)
        .unwrap()
        .map(Result::unwrap)
        .collect();
    for (key, value) in original {
        assert_eq!(saved[&key], value);
    }
    let config: Value =
        serde_json::from_slice(&fs::read(&saved["SEAL_RELAYER_CONFIG"]).unwrap()).unwrap();
    assert_eq!(config["executor"], identity["executor"]);
    assert_eq!(config["submissionKey"], identity["submissionKey"]);
    // The fee key's public form is never saved: the fee spending key alone, kept above, holds it.
    for field in ["feePrecommitment", "feeViewingPublicKey"] {
        assert!(config.get(field).is_none(), "{field}");
    }
    assert!(identity["feePublicKey"].is_string());
    assert_eq!(
        config["mode"], "simulate",
        "Failed preflight must not activate signing"
    );
    let bytes = fs::read(&env_path).unwrap();
    assert!(!setup().status.success());
    assert_eq!(fs::read(&env_path).unwrap(), bytes);
    let config_path = Path::new(&saved["SEAL_RELAYER_CONFIG"]);
    let mut changed = config;
    changed["pool"] = json!("0x0000000000000000000000000000000000000100");
    fs::write(config_path, serde_json::to_vec(&changed).unwrap()).unwrap();
    assert!(
        !setup().status.success(),
        "An existing executor cannot be repointed to another pool"
    );
    assert_eq!(fs::read(&env_path).unwrap(), bytes);
    let retained: Value = serde_json::from_slice(&fs::read(config_path).unwrap()).unwrap();
    assert_eq!(
        retained["pool"], changed["pool"],
        "Setup must not overwrite an existing config on failure"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn fresh_ethereum_uses_the_selected_wallet_pins_and_preserves_its_chain() {
    let root = env::temp_dir().join(format!("seal-ethereum-init-{}", rand::random::<u64>()));
    let directory = root.join("ethereum");
    let pool = "0x0000000000000000000000000000000000000100";
    let usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    let (mut wallet, mut pins) =
        seal_run(&directory, pool, vec![position(usdc, "USDC", 6, "idle")]);
    wallet["pool"] = json!(pool);
    wallet["chainId"] = json!(1);
    wallet["sealPool"]["chainId"] = json!(1);
    pins["chainId"] = json!(1);
    wallet["codeHashes"] = pins["codeHashes"].clone();
    wallet["sealPool"]["codeHashes"] = pins["codeHashes"].clone();
    let catalog = directory.join("mainnet-config.json");
    fs::write(&catalog, wallet.to_string()).unwrap();
    fs::write(directory.join("relayer-pins.json"), pins.to_string()).unwrap();
    let invoke = || {
        Command::new(env!("CARGO_BIN_EXE_seal-intent-service"))
            .arg("init")
            .current_dir(&root)
            .env("SEAL_DEPLOYMENT_RUN", &directory)
            .env_remove("SEAL_TESTNET_RUN")
            .env_remove("SEAL_DATABASE_URL")
            .output()
            .unwrap()
    };
    assert!(!invoke().status.success(), "ambiguous catalogs must fail");
    fs::remove_file(directory.join("testnet-config.json")).unwrap();
    let result = invoke();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let saved: BTreeMap<_, _> = dotenvy::from_path_iter(root.join(".env"))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let config: Value =
        serde_json::from_slice(&fs::read(&saved["SEAL_RELAYER_CONFIG"]).unwrap()).unwrap();
    assert_eq!(config["chainId"], 1);
    assert_eq!(config["pool"], pool);
    assert_eq!(config["mode"], "simulate");
    assert_eq!(config["positions"], wallet["sealPool"]["positions"]);
    assert_eq!(config["assets"][usdc]["usd"][0]["decimals"], 8);
    assert_eq!(saved["SEAL_DEPLOYMENT_RUN"], directory.to_str().unwrap());
    fs::remove_dir_all(root).unwrap();
}
