//! Loading the configuration says what it did on stderr: commands such as `pin-code` print a
//! result on stdout that callers parse.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, process::Command};

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// A configuration in the wire fixture's identity (its pool and submission key), with an explicit
/// quote lifetime: the hash-based pool's, with one idle position of one token.
fn config(quote_seconds: u64) -> Value {
    let info: Value = serde_json::from_str(include_str!(
        "../../scripts/tests/fixtures/relayer-wire/hash-based/info.json"
    ))
    .unwrap();
    let v = &info["body"];
    let token = "0x0000000000000000000000000000000000000aaa";
    json!({
        "chainId":31337,"pool":v["pool"],"executor":"0x0000000000000000000000000000000000000300",
        "submissionKey":v["submissionKey"],
        "mode":"simulate",
        // `id = uint160(token) | mode << 160`, mode 0 (idle).
        "positions":[{"id":format!("0x{:0>64}", &token[2..]),"token":token,"symbol":"TKN","decimals":18,"mode":"idle"}],
        "assets":{token:{"underlying":token,"decimals":18,"nativeWrapped":false,"usd":[],"testFee":"10"}},"nativeUsd":[],
        "gasPriceOracle":null,"sequencerUptimeFeed":null,
        "overrides":{"maxBlockAgeSeconds":120,"quoteSeconds":quote_seconds,"gasHeadroomBps":12000,
        "maxFeePerGasWei":"1000","maxTransactionWei":"10000000","dailyBudgetWei":"20000000","feeClaimGas":1500000,
        "unsignedBytes":16384,"confirmations":1,"workDifficulty":4},
        "actionGas":{"transfer":1500000,"withdraw":1500000}
    })
}

fn measurements() -> Value {
    let path = "seal-pool/packages/contracts/src/contracts/seal/pool/SealPool.sol";
    let hash = sha256(b"contract SealPool {}\n");
    let mut files = serde_json::Map::new();
    files.insert(path.into(), json!(hash));
    json!({"version": 1, "claimBatch": 8,
    "sources": {"digest": sha256(format!("{hash}  {path}\n").as_bytes()), "files": files},
    "measurements": [
        {"id": "transfer-2-relayed", "action": "transfer", "operation": "transfer", "notes": 2, "relayed": true, "gas": 1_246_559},
        {"id": "consolidate-8", "action": "consolidate", "notes": 8, "relayed": true, "gas": 1_053_741}
    ]})
}

#[test]
fn configuration_notices_leave_stdout_to_the_command() {
    let directory = std::env::temp_dir().join(format!("seal-notices-{}", std::process::id()));
    fs::create_dir_all(directory.join("config")).unwrap();
    let measured = directory.join("config/measured-gas.json");
    fs::write(&measured, serde_json::to_vec(&measurements()).unwrap()).unwrap();
    let settings = directory.join("relayer.json");
    // Forty minutes, an operator's choice when releases before measured pricing allowed up to an
    // hour: lowered to the 600-second maximum. (An hour was a release default, which today's
    // default replaces: `saved default replaced`.)
    fs::write(&settings, serde_json::to_vec(&config(2400)).unwrap()).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_seal-intent-service"))
        .arg("validate")
        .env_clear()
        .env("SEAL_RELAYER_CONFIG", &settings)
        .env("SEAL_MEASURED_GAS", &measured)
        .current_dir(&directory)
        .output()
        .unwrap();
    // No RPC is configured, so `validate` stops after its first line.
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        "Intent service configuration valid (simulate mode).\n"
    );
    let stderr = String::from_utf8(output.stderr).unwrap();
    let events = stderr
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .map(|line| line["event"].as_str().unwrap_or_default().to_owned())
        .collect::<Vec<_>>();
    for event in [
        "quote lifetime lowered",
        "measured gas loaded",
        "measured gas missing, quoting configured gas",
    ] {
        assert!(events.iter().any(|e| e == event), "{event}: {stderr}");
    }
    // A lifetime the operator chose within the limit is kept; one beyond an hour was never valid.
    fs::write(&settings, serde_json::to_vec(&config(3601)).unwrap()).unwrap();
    let refused = Command::new(env!("CARGO_BIN_EXE_seal-intent-service"))
        .arg("validate")
        .env_clear()
        .env("SEAL_RELAYER_CONFIG", &settings)
        .env("SEAL_MEASURED_GAS", &measured)
        .current_dir(&directory)
        .output()
        .unwrap();
    assert!(!refused.status.success() && refused.stdout.is_empty());
    fs::remove_dir_all(&directory).unwrap();
}
