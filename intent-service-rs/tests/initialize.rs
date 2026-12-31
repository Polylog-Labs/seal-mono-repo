use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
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
    // Setup saves the resolved run directory. macOS reaches its temporary directory through a link.
    assert_eq!(
        Path::new(&saved["SEAL_DEPLOYMENT_RUN"]),
        directory.canonicalize().unwrap()
    );
    fs::remove_dir_all(root).unwrap();
}

fn service_at(root: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_seal-intent-service"));
    cmd.env_clear().current_dir(root).env("HOME", root);
    cmd
}

fn initialize_networks(root: &Path) -> Vec<(PathBuf, BTreeMap<String, String>)> {
    initialize_networks_with_executor(root, None)
}

fn initialize_networks_with_executor(
    root: &Path,
    executor: Option<&str>,
) -> Vec<(PathBuf, BTreeMap<String, String>)> {
    let networks = [
        ("ethereum", 1, "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
        ("base", 8453, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
        ("sepolia", 11155111, USDC),
    ];
    let mut files = Vec::new();
    for (i, (name, chain, token)) in networks.into_iter().enumerate() {
        let dir = root.join(name);
        let pool = "0x0000000000000000000000000000000000000100";
        let (mut catalog, mut pins) =
            seal_run(&dir, pool, vec![position(token, "USDC", 6, "idle")]);
        if chain != 11155111 {
            catalog["pool"] = json!(pool);
            catalog["chainId"] = json!(chain);
            catalog["sealPool"]["chainId"] = json!(chain);
            pins["chainId"] = json!(chain);
            for (field, id) in [("intentAdapter", 1), ("routeSolver", 2), ("rfqAdapter", 3)] {
                let address = format!("0x{id:040x}");
                catalog["sealPool"][field] = json!(address);
                pins["codeHashes"][address] = json!(format!("0x{}", "ab".repeat(32)));
            }
            catalog["codeHashes"] = pins["codeHashes"].clone();
            catalog["sealPool"]["codeHashes"] = pins["codeHashes"].clone();
            fs::remove_file(dir.join("testnet-config.json")).unwrap();
            fs::write(dir.join("mainnet-config.json"), catalog.to_string()).unwrap();
            fs::write(dir.join("relayer-pins.json"), pins.to_string()).unwrap();
        }
        let path = root.join(format!("{name}.env"));
        let output = service_at(root)
            .arg("--env")
            .arg(&path)
            .arg("init")
            .args(
                executor
                    .filter(|_| chain != 11155111)
                    .map(|addr| ["--executor-address", addr])
                    .into_iter()
                    .flatten(),
            )
            .env("SEAL_DEPLOYMENT_RUN", &dir)
            .env("SEAL_BIND", format!("127.0.0.1:{}", 8790 + i))
            .env("SEAL_RELAYER_ORIGIN", format!("https://{name}.example.com"))
            .env(
                "SEAL_DATABASE_URL",
                format!("postgresql://u:TEST_ONLY@127.0.0.1:5432/{name}?sslmode=verify-full"),
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{name}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let vars: BTreeMap<_, _> = dotenvy::from_path_iter(&path)
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let config: Value =
            serde_json::from_slice(&fs::read(&vars["SEAL_RELAYER_CONFIG"]).unwrap()).unwrap();
        assert_eq!(config["chainId"], chain);
        assert_eq!(config["mode"], "simulate");
        assert!(config["treasury"].is_null());
        if name == "base" {
            assert_eq!(config["assets"][token]["usd"][0]["decimals"], 8);
            assert_eq!(config["nativeUsd"][0]["maxAgeSeconds"], 1320);
            assert_eq!(
                config["gasPriceOracle"]
                    .as_str()
                    .unwrap()
                    .to_ascii_lowercase(),
                "0x420000000000000000000000000000000000000f"
            );
            assert!(config["sequencerUptimeFeed"].is_string());
        }
        files.push((path, vars));
    }
    files
}

#[test]
fn three_network_preflight_is_local_and_rejects_shared_resources() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let files = initialize_networks(&root);
    let check = || {
        // None of the caller's own settings may become worker settings.
        let output = service_at(&root)
            .arg("check-all")
            .arg(&root)
            .arg("--testnet")
            .env("SEAL_SUBSIDIZE_TESTNET_GAS", "1")
            .env("SEAL_DEPLOYMENT_RUN", root.join("wrong-deployment"))
            .env("SEAL_BIND", "0.0.0.0:1")
            .output()
            .unwrap();
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(!text.contains("TEST_ONLY"));
        for (_, vars) in &files {
            assert!(!text.contains(&vars["SEAL_EXECUTOR_PRIVATE_KEY"]));
            assert!(!Path::new(&vars["SEAL_JOURNAL_PATH"]).exists());
        }
        // The networks directory is left as it was: no lock file and no created key.
        assert!(!root.join(".priority").exists());
        (output.status.success(), text)
    };
    let (ok, text) = check();
    assert!(ok && text.contains("No networks started"), "{text}");
    // Switching the two production fixtures to signing mode must require their own
    // solver keys and Ethereum private relay before the supervisor releases any worker.
    for (index, (path, vars)) in files[..2].iter().enumerate() {
        let file = &vars["SEAL_RELAYER_CONFIG"];
        let mut config: Value = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
        config["mode"] = json!("profitable");
        fs::write(file, config.to_string()).unwrap();
        assert!(!check().0, "missing solver key");
        let key = alloy::signers::local::Secp256k1Signer::random();
        let mut private = fs::read_to_string(path).unwrap();
        private.push_str(&format!(
            "\nSEAL_SOLVER_PRIVATE_KEY=0x{}\n",
            hex::encode(key.to_bytes())
        ));
        fs::write(path, &private).unwrap();
        if index == 0 {
            assert!(!check().0, "missing Ethereum private RPC");
            private.push_str("SEAL_SOLVER_PRIVATE_RPC_URL=https://private.example.com\n");
            fs::write(path, &private).unwrap();
        }
        let (ok, text) = check();
        assert!(ok, "{text}");
        assert!(!text.contains(&hex::encode(key.to_bytes())));
        assert_eq!(fs::read_to_string(path).unwrap(), private);
        assert_eq!(fs::read_to_string(file).unwrap(), config.to_string());
    }
    let path = &files[1].0;
    let original = fs::read_to_string(path).unwrap();
    for (name, value) in [
        ("SEAL_BIND", "127.0.0.1:8790"),
        ("SEAL_RELAYER_ORIGIN", "https://ethereum.example.com"),
        ("SEAL_RELAYER_ORIGIN", "https://TEST_ONLY@base.example.com"),
        ("SEAL_RESERVE_PRIVATE_KEY", "invalid"),
        (
            "SEAL_RESERVE_PRIVATE_KEY",
            &files[1].1["SEAL_EXECUTOR_PRIVATE_KEY"],
        ),
        (
            "SEAL_SOLVER_PRIVATE_KEY",
            &files[2].1["SEAL_EXECUTOR_PRIVATE_KEY"],
        ),
        (
            "SEAL_DATABASE_URL",
            "postgresql://owner:TEST_ONLY@localhost/ethereum?sslmode=require",
        ),
        ("SEAL_JOURNAL_PATH", &files[0].1["SEAL_JOURNAL_PATH"]),
        ("SEAL_DEPLOYMENT_RUN", &files[0].1["SEAL_DEPLOYMENT_RUN"]),
        (
            "SEAL_EXECUTOR_PRIVATE_KEY",
            &files[0].1["SEAL_EXECUTOR_PRIVATE_KEY"],
        ),
    ] {
        let new = original
            .lines()
            .filter(|s| !s.starts_with(&format!("{name}=")))
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(path, format!("{new}\n{name}={value}\n")).unwrap();
        assert!(!check().0, "accepted invalid {name}");
    }
    fs::write(path, original).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(!check().0, "accepted world-readable environment");
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    // The same signing-mode requirements apply after moving the keys.
    let simplified = service_at(&root)
        .arg("simplify-env")
        .arg(&root)
        .output()
        .unwrap();
    assert!(simplified.status.success());
    assert!(check().0);
}

#[test]
fn simplify_only_changes_the_layout_and_can_resume_after_the_first_write() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let mut files = initialize_networks(&root);
    let (ethereum, values) = &mut files[0];
    let key = alloy::signers::local::Secp256k1Signer::random();
    let key = format!("0x{}", hex::encode(key.to_bytes()));
    let mut original = fs::read_to_string(&*ethereum).unwrap();
    original.push_str(&format!(
        "# old password TEST_ONLY\nSEAL_SOLVER_PRIVATE_KEY={key}\nexport SEAL_SOLVER_PRIVATE_RPC_URL='https://relay.example.com/'\nSEAL_OTHER='TEST_ONLY'\n"
    ));
    fs::write(&*ethereum, &original).unwrap();
    values.extend([
        ("SEAL_SOLVER_PRIVATE_KEY".into(), key.clone()),
        (
            "SEAL_SOLVER_PRIVATE_RPC_URL".into(),
            "https://relay.example.com/".into(),
        ),
        ("SEAL_OTHER".into(), "TEST_ONLY".into()),
    ]);
    let run = |action: &str| {
        let output = service_at(&root).arg(action).arg(&root).output().unwrap();
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(!text.contains("TEST_ONLY") && !text.contains(&key));
        for (_, vars) in &files {
            assert!(!text.contains(&vars["SEAL_EXECUTOR_PRIVATE_KEY"]));
            assert!(!Path::new(&vars["SEAL_JOURNAL_PATH"]).exists());
        }
        assert!(!root.join(".priority").exists());
        (output.status.success(), text)
    };
    let (ok, text) = run("simplify-env");
    assert!(ok && text.contains("No networks started"), "{text}");
    let read = |file: &Path| {
        dotenvy::from_path_iter(file)
            .unwrap()
            .map(Result::unwrap)
            .collect::<BTreeMap<_, _>>()
    };
    let mut pairs = Vec::new();
    for (path, before) in &files {
        let wallet = path.with_extension("private.env");
        let short = fs::read_to_string(path).unwrap();
        let private = fs::read_to_string(&wallet).unwrap();
        assert!(!short.contains("TEST_ONLY") && !short.contains(&key));
        assert!(private.contains("TEST_ONLY"));
        for file in [path, &wallet] {
            assert_eq!(
                fs::metadata(file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let mut settings = read(path);
        assert_eq!(
            settings.remove("SEAL_PRIVATE_FILE").unwrap(),
            wallet.file_name().unwrap().to_str().unwrap()
        );
        assert!(settings.keys().all(|k| matches!(
            k.as_str(),
            "SEAL_BIND"
                | "SEAL_DEPLOYMENT_RUN"
                | "SEAL_RELAYER_ORIGIN"
                | "SEAL_RPC_URL"
                | "SEAL_SOLVER_PRIVATE_RPC_URL"
        )));
        assert_eq!(
            settings.len(),
            if path.ends_with("ethereum.env") { 5 } else { 4 }
        );
        let hidden = read(&wallet);
        assert!(hidden.keys().all(|k| !settings.contains_key(k)));
        settings.extend(hidden);
        assert!(&settings == before, "a saved value changed");
        pairs.push((short, private));
    }
    let ethereum = &files[0].0;
    // Reproduce a stop after saving the wallet but before replacing the long file.
    fs::write(ethereum, original).unwrap();
    for command in ["simplify-env", "simplify-env", "check-all"] {
        let (ok, text) = run(command);
        assert!(ok, "{text}");
        for ((path, _), (short, private)) in files.iter().zip(&pairs) {
            assert!(fs::read_to_string(path).unwrap() == *short);
            assert!(fs::read_to_string(path.with_extension("private.env")).unwrap() == *private);
        }
    }
}

#[test]
fn simplify_checks_all_networks_and_executor_locks_before_changing_any_file() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let files = initialize_networks(&root);
    let before: Vec<_> = files
        .iter()
        .map(|(path, _)| fs::read(path).unwrap())
        .collect();
    let refused = || {
        let result = service_at(&root)
            .arg("simplify-env")
            .arg(&root)
            .output()
            .unwrap();
        assert!(!result.status.success());
        for ((path, _), contents) in files.iter().zip(&before) {
            assert!(fs::read(path).unwrap() == *contents);
        }
    };
    // Reject a collision in the last worker before changing the first two files.
    let conflict = root.join("sepolia.private.env");
    fs::write(&conflict, "TEST_ONLY").unwrap();
    fs::set_permissions(&conflict, fs::Permissions::from_mode(0o600)).unwrap();
    refused();
    assert_eq!(fs::read_to_string(&conflict).unwrap(), "TEST_ONLY");
    assert!(!root.join("ethereum.private.env").exists());
    fs::remove_file(conflict).unwrap();

    let lock = fs::read_dir(root.join(".config/seal/locks"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let held = fs::OpenOptions::new().write(true).open(lock).unwrap();
    held.try_lock().unwrap();
    refused();
    for (path, _) in files {
        assert!(!path.with_extension("private.env").exists());
    }
}

#[test]
fn short_files_cannot_select_another_wallet_or_override_credentials() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let files = initialize_networks(&root);
    let run = |action: &str| {
        service_at(&root)
            .arg(action)
            .arg(&root)
            .output()
            .unwrap()
            .status
            .success()
    };
    assert!(run("simplify-env"));
    let ethereum = &files[0].0;
    let key = &files[0].1["SEAL_EXECUTOR_PRIVATE_KEY"];
    // The short file is authoritative. No key, wallet redirection or duplicate in the
    // managed file is accepted, even if the value would have been the same.
    let short = &fs::read_to_string(ethereum).unwrap();
    for invalid in [
        short.replace("127.0.0.1:8790", "127.0.0.1:8791"),
        short.replace("ethereum.private.env", "base.private.env"),
        short.replace("ethereum.private.env", "../ethereum.private.env"),
        format!("{short}SEAL_SOLVER_PRIVATE_KEY={key}\n"),
    ] {
        fs::write(ethereum, invalid).unwrap();
        assert!(!run("check-all"));
    }
    fs::write(ethereum, short).unwrap();
    let wallet = ethereum.with_extension("private.env");
    let private = fs::read_to_string(&wallet).unwrap();
    fs::write(&wallet, format!("{private}SEAL_BIND=127.0.0.1:8790\n")).unwrap();
    assert!(!run("check-all"));
    fs::write(&wallet, &private).unwrap();
    fs::set_permissions(&wallet, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(!run("check-all"));
    fs::set_permissions(&wallet, fs::Permissions::from_mode(0o600)).unwrap();
    fs::remove_file(ethereum).unwrap();
    let init = service_at(&root)
        .arg("--env")
        .arg(ethereum)
        .arg("init")
        .env("SEAL_DEPLOYMENT_RUN", &files[0].1["SEAL_DEPLOYMENT_RUN"])
        .output()
        .unwrap();
    assert!(!init.status.success() && !ethereum.exists());
    fs::write(ethereum, short).unwrap();
    fs::set_permissions(ethereum, fs::Permissions::from_mode(0o600)).unwrap();
    fs::rename(&wallet, root.join("saved")).unwrap();
    assert!(!run("check-all"));
    std::os::unix::fs::symlink(root.join("saved"), &wallet).unwrap();
    assert!(!run("check-all"));
}

#[test]
fn repository_signers_follow_their_mainnet_and_never_change_a_saved_wallet() {
    use alloy::signers::local::Secp256k1Signer;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let files = initialize_networks(&root);
    let input = root.join("signers");
    let solver = Secp256k1Signer::random();
    let key = hex::encode(solver.to_bytes());
    let run = |action: &str, settings: &str| {
        fs::write(&input, settings).unwrap();
        let result = service_at(&root)
            .arg(action)
            .arg(&root)
            .arg("--mainnet-keys-stdin")
            .stdin(fs::File::open(&input).unwrap())
            .env("SEAL_MAINNET_SOLVER_PRIVATE_KEY", "ignored")
            .output()
            .unwrap();
        let log = format!(
            "{}{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(!log.contains(&key) && !log.contains("TEST_ONLY"));
        for (_, vars) in &files {
            assert!(!log.contains(&vars["SEAL_EXECUTOR_PRIVATE_KEY"]));
            assert!(!Path::new(&vars["SEAL_JOURNAL_PATH"]).exists());
        }
        assert!(!root.join(".priority").exists());
        (result.status.success(), log)
    };
    let mut settings = format!("export SEAL_MAINNET_SOLVER_PRIVATE_KEY='0x{key}'\n");
    for (index, (path, vars)) in files[..2].iter().enumerate() {
        let config_path = &vars["SEAL_RELAYER_CONFIG"];
        let mut config: Value = serde_json::from_slice(&fs::read(config_path).unwrap()).unwrap();
        config["mode"] = json!("profitable");
        fs::write(config_path, config.to_string()).unwrap();
        let network = ["ETHEREUM", "BASE"][index];
        for role in ["EXECUTOR", "RESERVE"] {
            let value = &vars[&format!("SEAL_{role}_PRIVATE_KEY")];
            settings.push_str(&format!("SEAL_{network}_{role}_PRIVATE_KEY={value}\n"));
        }
        if index == 0 {
            use std::io::Write;
            writeln!(
                fs::OpenOptions::new().append(true).open(path).unwrap(),
                "SEAL_SOLVER_PRIVATE_RPC_URL=https://private.example.com"
            )
            .unwrap();
        }
    }
    // A copy can be checked before removing the old entries. A different key fails.
    let (ok, log) = run("check-all", &settings);
    assert!(ok, "{log}");
    assert_eq!(log.matches(&solver.address().to_string()).count(), 2);
    let conflict = settings.replace(&files[0].1["SEAL_RESERVE_PRIVATE_KEY"], &key);
    let (ok, log) = run("check-all", &conflict);
    assert!(!ok && log.contains("signer keys disagree"));
    for (path, _) in &files[..2] {
        let text = fs::read_to_string(path).unwrap();
        fs::write(
            path,
            text.lines()
                .filter(|line| !line.contains("_PRIVATE_KEY="))
                .map(|line| format!("{line}\n"))
                .collect::<String>(),
        )
        .unwrap();
    }
    let (ok, log) = run("simplify-env", &settings);
    assert!(ok, "{log}");
    for name in ["ethereum", "base", "sepolia"] {
        let private = fs::read_to_string(root.join(format!("{name}.private.env"))).unwrap();
        assert!(!private.contains(&key));
        if name == "sepolia" {
            assert!(private.contains(&files[2].1["SEAL_EXECUTOR_PRIVATE_KEY"]));
        } else {
            assert!(!private.contains("_PRIVATE_KEY="));
        }
    }
    let (ok, log) = run("check-all", &settings);
    assert!(ok, "{log}");
    assert!(
        !service_at(&root)
            .arg("check-all")
            .arg(&root)
            .output()
            .unwrap()
            .status
            .success()
    );
    for wrong in [
        String::new(),
        format!("{settings}SEAL_SEPOLIA_SOLVER_PRIVATE_KEY={key}\n"),
        format!("{settings}SEAL_ETHEREUM_RPC_URL=ignored\n"),
        settings.replace(&key, "${SEAL_MAINNET_SOLVER_PRIVATE_KEY}"),
        format!("{settings}SEAL_BASE_SOLVER_PRIVATE_KEY={key}\n"),
        format!("{settings}SEAL_MAINNET_SOLVER_PRIVATE_KEY={key}\n"),
        settings.replace(&key, "invalid"),
        settings.replace(&key, &files[2].1["SEAL_EXECUTOR_PRIVATE_KEY"]),
        settings.replace(&key, &files[1].1["SEAL_EXECUTOR_PRIVATE_KEY"]),
        settings.replace(
            &files[1].1["SEAL_EXECUTOR_PRIVATE_KEY"],
            &files[0].1["SEAL_EXECUTOR_PRIVATE_KEY"],
        ),
    ] {
        assert!(!run("check-all", &wrong).0);
    }
}

#[test]
fn fresh_mainnet_workers_can_pin_the_same_external_executor_without_copying_its_key() {
    use alloy::signers::local::Secp256k1Signer;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let executor = Secp256k1Signer::random();
    let address = executor.address().to_string();
    let files = initialize_networks_with_executor(&root, Some(&address));
    let input = root.join("signers");
    let check = |command: &str, signer: &Secp256k1Signer| {
        let key = hex::encode(signer.to_bytes());
        fs::write(&input, format!("SEAL_MAINNET_EXECUTOR_PRIVATE_KEY={key}\n")).unwrap();
        let result = service_at(&root)
            .arg(command)
            .arg(&root)
            .arg("--mainnet-keys-stdin")
            .stdin(fs::File::open(&input).unwrap())
            .output()
            .unwrap();
        assert!(!String::from_utf8_lossy(&result.stdout).contains(&key));
        assert!(!String::from_utf8_lossy(&result.stderr).contains(&key));
        result.status.success()
    };
    assert!(check("check-all", &executor));
    assert!(!check("run-all", &Secp256k1Signer::random()));
    assert!(!root.join(".priority").exists());
    for (path, vars) in &files[..2] {
        assert_eq!(vars["SEAL_EXECUTOR_ADDRESS"], address);
        assert!(!vars.contains_key("SEAL_EXECUTOR_PRIVATE_KEY"));
        assert!(
            !fs::read_to_string(path)
                .unwrap()
                .contains(&hex::encode(executor.to_bytes()))
        );
    }
    assert!(files[2].1.contains_key("SEAL_EXECUTOR_PRIVATE_KEY"));
    // The option cannot rebind an initialized wallet, or select a testnet identity.
    for path in [&files[0].0, &root.join("other.env")] {
        let result = service_at(&root)
            .arg("--env")
            .arg(path)
            .args(["init", "--executor-address", &address])
            .env("SEAL_DEPLOYMENT_RUN", &files[2].1["SEAL_DEPLOYMENT_RUN"])
            .output()
            .unwrap();
        assert!(!result.status.success());
    }
    assert!(check("check-all", &executor));
}

fn shared_keys() -> (String, String, String) {
    use alloy::signers::local::Secp256k1Signer;
    let executor = Secp256k1Signer::random();
    let solver = Secp256k1Signer::random();
    (
        format!(
            "SEAL_MAINNET_EXECUTOR_PRIVATE_KEY=0x{}\nSEAL_MAINNET_SOLVER_PRIVATE_KEY=0x{}\n",
            hex::encode(executor.to_bytes()),
            hex::encode(solver.to_bytes())
        ),
        executor.address().to_string(),
        solver.address().to_string(),
    )
}

fn check_operator(root: &Path, networks: &Path, keys: &str) -> (bool, String) {
    use std::{io::Write, process::Stdio};
    let mut child = service_at(root)
        .arg("check-all")
        .arg(networks)
        .arg("--mainnet-keys-stdin")
        .arg("--testnet-if-supported")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(keys.as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    let log = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    for (_, value) in keys.lines().filter_map(|line| line.split_once('=')) {
        assert!(!log.contains(value.trim_start_matches("0x")));
    }
    (out.status.success(), log)
}

#[test]
fn shared_pair_supersedes_unused_generated_wallets_without_touching_them() {
    use alloy::signers::local::Secp256k1Signer;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let files = initialize_networks(&root);
    let mut snapshots = Vec::new();
    for (i, (path, vars)) in files.iter().enumerate() {
        let cfg = Path::new(&vars["SEAL_RELAYER_CONFIG"]);
        if i < 2 {
            let mut value: Value = serde_json::from_slice(&fs::read(cfg).unwrap()).unwrap();
            value["mode"] = json!("profitable");
            fs::write(cfg, value.to_string()).unwrap();
            let solver = Secp256k1Signer::random();
            let mut text = fs::read_to_string(path).unwrap();
            text.push_str(&format!(
                "SEAL_SOLVER_PRIVATE_KEY=0x{}\n",
                hex::encode(solver.to_bytes())
            ));
            if i == 0 {
                text.push_str("SEAL_SOLVER_PRIVATE_RPC_URL=https://private.example.com\n");
            }
            fs::write(path, text).unwrap();
        }
        for f in [path.as_path(), cfg] {
            snapshots.push((f.to_owned(), fs::read(f).unwrap()));
        }
    }
    let (keys, executor, solver) = shared_keys();
    let (ok, log) = check_operator(&root, &root, &keys);
    assert!(ok, "{log}");
    for address in [executor, solver] {
        assert_eq!(log.matches(&address).count(), 2);
    }
    assert!(log.contains("sepolia chain 11155111"));
    assert!(!root.join("operators").exists());
    assert!(!root.join(".priority").exists());
    for (path, bytes) in &snapshots {
        assert_eq!(fs::read(path).unwrap(), *bytes);
    }
    for (_, vars) in &files[..2] {
        let path = Path::new(&vars["SEAL_JOURNAL_PATH"]);
        fs::write(path, "existing state").unwrap();
        let (ok, log) = check_operator(&root, &root, &keys);
        assert!(!ok && log.contains("signer keys disagree"));
        assert_eq!(fs::read_to_string(path).unwrap(), "existing state");
        fs::remove_file(path).unwrap();
    }
    let collision = keys.replace(
        keys.lines().nth(1).unwrap().split_once('=').unwrap().1,
        &files[2].1["SEAL_EXECUTOR_PRIVATE_KEY"],
    );
    assert!(!check_operator(&root, &root, &collision).0);
    // An operator may have lost the pointer to the new wallet. Never silently
    // fall back to the original unused worker in that case.
    fs::create_dir_all(root.join("operators/.wallet-ethereum-existing")).unwrap();
    let (ok, log) = check_operator(&root, &root, &keys);
    assert!(!ok && log.contains("Restore the missing operators environment"));
}

#[test]
fn clean_checkout_previews_all_workers_from_two_keys_without_installing() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let networks = root.join("my networks");
    let (keys, executor, solver) = shared_keys();
    let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let (ok, log) = check_operator(checkout, &networks, &keys);
    assert!(ok, "{log}");
    assert_eq!(log.matches(&executor).count(), 2);
    assert_eq!(log.matches(&solver).count(), 2);
    assert!(log.contains("sepolia chain 11155111"));
    assert!(!networks.exists());
    assert!(!check_operator(checkout, &networks, keys.lines().next().unwrap()).0);
    fs::create_dir(&networks).unwrap();
    fs::write(networks.join("sepolia.env"), "").unwrap();
    assert!(!check_operator(checkout, &networks, &keys).0);
}
