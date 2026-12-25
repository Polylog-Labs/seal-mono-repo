//! The CLI against a local Anvil with the hash-based contracts (src/contracts/seal and their test
//! mocks in test/seal/mocks, built by `just build-contracts` into `seal-pool/packages/contracts/out`,
//! or SEAL_TEST_FOUNDRY_OUT):
//! deposit, a pending payment claimed by its receiver and withdrawn, a payment reclaimed after
//! seven days, a consolidation, and an account rebuilt from its words alone. Every proof is made
//! natively by the CLI and checked by the contracts' verifiers. The last tests put a misbehaving
//! RPC (support/proxy.rs) between the CLI and Anvil, and pause an Aave market under an exit.

use std::{
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Arc,
    time::Duration,
};

use alloy::{
    consensus::{SignableTransaction, TxEip1559, TxEnvelope},
    eips::eip2718::{Decodable2718, Encodable2718},
    primitives::{Address, B256, Bytes, TxKind, U256, keccak256},
    signers::local::Secp256k1Signer,
    sol,
    sol_types::{SolCall, SolValue},
};
use alloy_network::TxSignerSync;
use anyhow::{Context, Result, ensure};
use seal_cli::rpc::Rpc;
use serde_json::{Value, json};
use tempfile::TempDir;

#[path = "support/proxy.rs"]
mod proxy;
#[path = "support/viewer.rs"]
mod viewer;

use proxy::{Proxy, Script, Theft};

const CHAIN: u64 = 31337;
const ETH: &str = "eth";
const E18: u128 = 1_000_000_000_000_000_000;
/// The fee account's raw spending key (eight canonical KoalaBear elements).
const SPEND_KEY: &str = "11,22,33,44,55,66,77,88";

sol! {
    function registerPosition(address token, uint256 mode);
    function listReserve(address asset);
    function mint(address to, uint256 amount);
    function balanceOf(address owner) returns (uint256);
    function noteCommitment(uint256 id, uint256 shares, bytes32 pre) returns (bytes32);
    function deposit(address token, uint256 amount, bytes32 pre, uint256 mode, bytes32 hint);
    struct Leg {
        bytes proof;
        uint256[76] pv;
        address relayer;
        uint256 fee;
        bytes32 memoHash;
        bytes32 hint;
    }
    struct Terms {
        bytes32 makerNote;
        bytes32 takerNote;
        uint256 deadline;
        bytes32 nonce;
    }
    function tradeHash(bytes32 makerNote, bytes32 takerNote, uint256 deadline, bytes32 nonce)
        returns (bytes32);
    function settle(Leg maker, Leg taker, Terms terms) returns (bytes32);
    function commitRoot() returns (bytes32);
    function aavePool() returns (address);
    function setPaused(bool p);
}

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned()
}

struct Anvil(Child);
impl Drop for Anvil {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Owner `index`'s 24 recovery words.
fn words_of(index: u8) -> String {
    seal_core::keys::phrase_from_entropy(&[index * 17; 32])
}

fn dev_signer(index: u32) -> Result<Secp256k1Signer> {
    Ok(Secp256k1Signer::from_bytes(&B256::from(
        U256::from(index + 1).to_be_bytes::<32>(),
    ))?)
}

struct Fixture {
    _anvil: Anvil,
    directory: TempDir,
    rpc: Rpc,
    deployer: Secp256k1Signer,
    config: PathBuf,
    token: Address,
    pool: Address,
    rfq: Address,
}

/// Select the deployment artifact by source path, via-IR and optimizer settings.
fn artifact(out: &Path, file: &str, contract: &str) -> Result<Value> {
    fn walk(directory: &Path, found: &mut Vec<PathBuf>) -> std::io::Result<()> {
        for entry in fs::read_dir(directory)? {
            let path = entry?.path();
            if path.is_dir() {
                walk(&path, found)?;
            } else if path.extension().is_some_and(|e| e == "json") {
                found.push(path);
            }
        }
        Ok(())
    }
    let mut paths = Vec::new();
    walk(out, &mut paths)
        .with_context(|| format!("read {}: run `just build-contracts`", out.display()))?;
    let directory = format!("{file}.sol");
    let mut best: Option<(u64, Value)> = None;
    for path in paths {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        if path
            .parent()
            .and_then(|p| p.file_name())
            .is_none_or(|d| d != directory.as_str())
            || name.split('.').next() != Some(contract)
        {
            continue;
        }
        let value: Value = serde_json::from_slice(&fs::read(&path)?)?;
        let source = value["ast"]["absolutePath"].as_str().unwrap_or_default();
        if !(source.starts_with("src/contracts/seal/") || source.starts_with("test/seal/")) {
            continue;
        }
        let settings = &value["metadata"]["settings"];
        let rank = u64::from(settings["viaIR"].as_bool() == Some(true)) * 1_000_000_000
            + settings["optimizer"]["runs"].as_u64().unwrap_or(0);
        if best.as_ref().is_none_or(|(r, _)| rank > *r) {
            best = Some((rank, value));
        }
    }
    best.map(|(_, value)| value).with_context(|| {
        format!(
            "missing {file}.sol:{contract} in {}: run `just build-contracts`",
            out.display()
        )
    })
}

async fn deploy(
    rpc: &Rpc,
    signer: &Secp256k1Signer,
    out: &Path,
    name: &str,
    arguments: Vec<u8>,
) -> Result<Address> {
    let (file, contract) = name.split_once(':').unwrap_or((name, name));
    let artifact = artifact(out, file, contract)?;
    let code = artifact["bytecode"]["object"]
        .as_str()
        .context("bytecode")?
        .trim_start_matches("0x");
    let mut input = hex::decode(code)?;
    input.extend(arguments);
    let tx = rpc
        .send_data(signer, CHAIN, TxKind::Create, input.into(), U256::ZERO)
        .await
        .with_context(|| format!("deploying {name}"))?;
    let receipt = rpc.receipt(tx).await?;
    Ok(serde_json::from_value(receipt["contractAddress"].clone())?)
}

impl Fixture {
    async fn start() -> Result<Self> {
        let directory = tempfile::tempdir()?;
        let log = directory.path().join("anvil.log");
        let process =
            Command::new(std::env::var_os("SEAL_TEST_ANVIL").unwrap_or_else(|| "anvil".into()))
                .args([
                    "--host",
                    "127.0.0.1",
                    "--port",
                    "0",
                    "--accounts",
                    "0",
                    "--code-size-limit",
                    "24576",
                    "--gas-limit",
                    "30000000",
                    "--color",
                    "never",
                ])
                .stdout(fs::File::create(&log)?)
                .stderr(Stdio::inherit())
                .spawn()
                .context("start Anvil")?;
        let mut anvil = Anvil(process);
        let address = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(status) = anvil.0.try_wait()? {
                    anyhow::bail!("Anvil exited during startup: {status}");
                }
                let output = fs::read_to_string(&log)?;
                if let Some(address) = output
                    .lines()
                    .filter_map(|line| line.strip_prefix("Listening on "))
                    .find_map(|address| address.parse::<SocketAddr>().ok())
                {
                    return Ok(address);
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .context("Anvil did not report its listening address")??;
        let url = format!("http://{address}");
        let rpc = Rpc::new(&url)?;
        for index in 0..=3 {
            let _: Value = rpc
                .request(
                    "anvil_setBalance",
                    json!([dev_signer(index)?.address(), "0x56bc75e2d63100000"]),
                )
                .await?;
        }
        let out = std::env::var_os("SEAL_TEST_FOUNDRY_OUT")
            .map(PathBuf::from)
            .unwrap_or_else(|| repo().join("seal-pool/packages/contracts/out"));
        let deployer = dev_signer(0)?;
        let d = |name: &'static str, args: Vec<u8>| {
            let (rpc, deployer, out) = (&rpc, &deployer, &out);
            async move { deploy(rpc, deployer, out, name, args).await }
        };
        let data = d("TransactP100TData", vec![]).await?;
        let verifier = d("TransactVerifierP100T", data.abi_encode()).await?;
        let cdata = d("ConsolidateP100TData", vec![]).await?;
        let cverifier = d("ConsolidateVerifierP100T", cdata.abi_encode()).await?;
        let hasher = d("Poseidon1KB16", vec![]).await?;
        let aave = d("MockAave:MockAavePool", vec![]).await?;
        let weth = d("MockERC20:MockWETH", vec![]).await?;
        let token = d("MockERC20:MockERC20", vec![]).await?;
        for reserve in [token, weth] {
            rpc.send(&deployer, CHAIN, aave, listReserveCall { asset: reserve })
                .await?;
        }
        // The deployer is the pool manager.
        let pool = d(
            "SealPool",
            (
                verifier,
                hasher,
                aave,
                weth,
                Address::ZERO,
                cverifier,
                deployer.address(),
            )
                .abi_encode_params(),
        )
        .await?;
        let intents = d("IntentAdapter", pool.abi_encode()).await?;
        let rfq = d("RfqAdapter", pool.abi_encode()).await?;
        let convert = d("ConvertAdapter", pool.abi_encode()).await?;
        let factory = d("SealDepositAddressFactory", pool.abi_encode()).await?;
        for (token, mode) in [(Address::ZERO, 0u8), (token, 0), (token, 1)] {
            rpc.send(
                &deployer,
                CHAIN,
                pool,
                registerPositionCall {
                    token,
                    mode: U256::from(mode),
                },
            )
            .await?;
        }
        let config = directory.path().join("deployment.json");
        fs::write(
            &config,
            json!({"chainId": CHAIN, "rpcUrl": url, "sealPool": {"pool": pool, "fromBlock": 0,
                "intentAdapter": intents, "rfqAdapter": rfq, "convertAdapter": convert,
                "depositAddressFactory": factory, "depositAddressImplementation":factory.create(1),
                "positions": [{"id": B256::ZERO, "token": Address::ZERO, "mode": "idle",
                    "symbol": "ETH", "decimals": 18}]},
                "tokens": [{"address": token, "symbol": "TOKA", "decimals": 18}]})
            .to_string(),
        )?;
        for index in 1..=3u8 {
            let key = directory.path().join(format!("{index}.key"));
            fs::write(key, format!("{:#x}", dev_signer(index.into())?.to_bytes()))?;
            fs::write(
                directory.path().join(format!("{index}.words")),
                words_of(index),
            )?;
            rpc.send(
                &deployer,
                CHAIN,
                token,
                mintCall {
                    to: dev_signer(index.into())?.address(),
                    amount: U256::from(1_000_000 * E18),
                },
            )
            .await?;
        }
        Ok(Self {
            _anvil: anvil,
            directory,
            rpc,
            deployer,
            config,
            token,
            pool,
            rfq,
        })
    }

    fn path(&self, file: &str) -> PathBuf {
        self.directory.path().join(file)
    }

    /// Anvil's URL, for a proxy in front of it.
    fn upstream(&self) -> Result<String> {
        let config: Value = serde_json::from_slice(&fs::read(&self.config)?)?;
        Ok(config["rpcUrl"].as_str().context("rpcUrl")?.to_owned())
    }

    /// `owner`'s account in wallet file `db`, from its words.
    fn import_words(&self, owner: u32, db: &str) -> Result<Value> {
        let words = self.path(&format!("{owner}.words"));
        self.run(owner, db, Some(&words), &["account", "import", "--words"])
    }

    /// The row of `payment list` for commitment `cm` (decimal).
    fn payment_row(&self, owner: u32, db: &str, cm: &str) -> Result<Value> {
        let rows = self.cli(owner, db, &["payment", "list"])?;
        rows.as_array()
            .context("payments")?
            .iter()
            .find(|row| row["commitment"] == cm)
            .cloned()
            .with_context(|| format!("no payment {cm} in {rows}"))
    }

    /// `seal --json` for `owner`'s signing key and wallet file `db`, with the words saved there.
    fn cli(&self, owner: u32, db: &str, args: &[&str]) -> Result<Value> {
        self.run(owner, db, None, args)
    }

    /// Public reads must work without keys, even with an unusable wallet path.
    fn public(&self, args: &[&str]) -> Result<Value> {
        let output = Command::new(env!("CARGO_BIN_EXE_seal"))
            .env_clear()
            .args(["--json", "--config"])
            .arg(&self.config)
            .arg("--db")
            .arg(self.path("absent/wallet"))
            .args(args)
            .stdin(Stdio::null())
            .output()?;
        let response: Value = serde_json::from_slice(&output.stdout)?;
        ensure!(
            output.status.success() && response["ok"] == true,
            "{args:?} failed: {}",
            response["error"]
        );
        Ok(response["data"].clone())
    }

    fn run(&self, owner: u32, db: &str, words: Option<&Path>, args: &[&str]) -> Result<Value> {
        self.run_with(owner, db, words, &[], args)
    }

    /// `seal --json --raw-keys` for the fee account of spending key `SPEND_KEY`.
    fn fees(&self, args: &[&str]) -> Result<Value> {
        let mut all = vec!["--raw-keys"];
        all.extend_from_slice(args);
        self.run_with(3, "fees", None, &[("SEAL_FEE_SPEND_KEY", SPEND_KEY)], &all)
    }

    fn run_with(
        &self,
        owner: u32,
        db: &str,
        words: Option<&Path>,
        env: &[(&str, &str)],
        args: &[&str],
    ) -> Result<Value> {
        let mut command = Command::new(env!("CARGO_BIN_EXE_seal"));
        command.env_clear();
        command.envs(env.iter().copied());
        command
            .arg("--json")
            .arg("--config")
            .arg(&self.config)
            .arg("--key-file")
            .arg(self.path(&format!("{owner}.key")))
            .arg("--db")
            .arg(self.path(&format!("{db}.json")));
        if let Some(path) = words {
            command.arg("--words-file").arg(path);
        }
        let output = command
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .output()?;
        let response: Value = serde_json::from_slice(&output.stdout).with_context(|| {
            format!(
                "invalid output for {args:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            )
        })?;
        assert_eq!(response["schemaVersion"], 1);
        ensure!(
            output.status.success() && response["ok"] == true,
            "{args:?} failed: {}",
            response["error"]["message"]
        );
        Ok(response["data"].clone())
    }

    fn shares(&self, owner: u32, db: &str, position: &str) -> Result<u128> {
        let data = self.cli(owner, db, &["balance"])?;
        let row = data["balances"]
            .as_array()
            .context("balances")?
            .iter()
            .find(|r| r["position"]["id"] == position)
            .context("position")?;
        Ok(row["shares"].as_str().context("shares")?.parse()?)
    }

    fn deposit(&self, owner: u32, db: &str, position: &str, amount: &str) -> Result<Value> {
        let review = self.cli(owner, db, &["deposit", position, amount])?;
        assert_eq!(review["execute"], false);
        let min = review["review"]["minShares"]
            .as_str()
            .context("minShares")?
            .to_owned();
        self.cli(
            owner,
            db,
            &[
                "deposit",
                position,
                amount,
                "--min-shares",
                &min,
                "--execute",
            ],
        )
    }

    async fn eth_balance(&self, who: Address) -> Result<U256> {
        self.rpc
            .request("eth_getBalance", json!([who, "latest"]))
            .await
    }

    async fn token_balance(&self, who: Address) -> Result<U256> {
        self.rpc
            .call(self.token, balanceOfCall { owner: who }, "latest")
            .await
    }

    /// The state in wallet file `db`, opened as the CLI opens it with `owner`'s signing key
    /// (src/store.rs).
    fn wallet_state(&self, owner: u32, db: &str) -> Result<Value> {
        use aes_gcm::{
            Aes256Gcm, KeyInit, Nonce,
            aead::{Aead, Payload},
        };
        use base64::{Engine, engine::general_purpose::STANDARD};
        let file: Value = serde_json::from_slice(&fs::read(self.path(&format!("{db}.json")))?)?;
        let place = format!("{CHAIN}|{}", self.pool.to_string().to_lowercase());
        let mut key = [0u8; 32];
        hkdf::Hkdf::<sha2::Sha256>::new(
            Some("seal.cli.wallet".as_bytes()),
            dev_signer(owner)?.to_bytes().as_slice(),
        )
        .expand(format!("wallet|{place}").as_bytes(), &mut key)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
        let field = |name: &str| -> Result<Vec<u8>> {
            Ok(STANDARD.decode(file[name].as_str().context("a wallet file field")?)?)
        };
        let aad = format!("seal-cli-wallet|hash-based|{place}");
        let plain = Aes256Gcm::new((&key).into())
            .decrypt(
                Nonce::from_slice(&field("nonce")?),
                Payload {
                    msg: &field("ciphertext")?,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| anyhow::anyhow!("the signing key does not open {db}"))?;
        Ok(serde_json::from_slice(&plain)?)
    }
}

fn id(position: &str) -> String {
    position.to_owned()
}

fn seconds(v: &Value) -> f64 {
    v["proveSeconds"].as_f64().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn an_account_lives_on_the_hash_based_pool() -> Result<()> {
    let f = Fixture::start().await?;
    let eth = id(&format!("{:#066x}", 0));
    let toka = format!("{:#066x}", U256::from_be_slice(f.token.as_slice()));
    let toka_arg = format!("{:#x}", f.token);
    let mut times: Vec<(&str, f64)> = Vec::new();

    // An unrelated file must be preserved.
    fs::write(f.path("old.json"), b"SQLite format 3\0...")?;
    let refused = f.cli(1, "old", &["balance"]).unwrap_err().to_string();
    assert!(refused.contains("wallet file"), "{refused}");

    // Alice opens her account from her words; Bob creates one.
    let alice_words = f.path("1.words");
    f.run(
        1,
        "alice",
        Some(&alice_words),
        &["account", "import", "--words"],
    )?;
    let bob = f.cli(
        2,
        "bob",
        &[
            "account",
            "new",
            "--words-out",
            &f.path("bob.words").to_string_lossy(),
        ],
    )?;
    let bob_address = bob["paymentAddress"]
        .as_str()
        .context("payment address")?
        .to_owned();
    assert!(bob.get("words").is_none());
    assert!(bob["wordsFile"].is_string());
    assert!(
        f.cli(3, "nobody", &["account", "address"])
            .unwrap_err()
            .to_string()
            .contains("no account")
    );

    assert_eq!(f.public(&["doctor"])?["rpc"], "unchecked");
    assert_eq!(f.public(&["doctor", "--check-rpc"])?["rpc"], "ok");
    let capabilities = f.public(&["capabilities"])?;
    assert_eq!(capabilities["pool"], json!(f.pool));
    assert_eq!(capabilities["positions"].as_array().unwrap().len(), 3);
    assert_eq!(capabilities["payments"]["relayer"]["available"], false);
    let positions = f.public(&["positions"])?;
    let rows = positions["positions"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    for row in rows {
        let symbol = if row["id"] == eth { "ETH" } else { "TOKA" };
        assert_eq!(row["symbol"], symbol);
        assert_eq!(row["decimals"], 18);
    }

    // Deposits: ETH and the token's idle position.
    f.deposit(1, "alice", ETH, &(2 * E18).to_string())?;
    f.deposit(1, "alice", &toka_arg, &(500 * E18).to_string())?;
    assert_eq!(f.shares(1, "alice", &eth)?, 2 * E18);
    assert_eq!(f.shares(1, "alice", &toka)?, 500 * E18);
    let compact = f.cli(1, "alice", &["balance", "--asset", "eth"])?;
    assert!(compact.get("notes").is_none() && compact.get("payments").is_none());
    assert_eq!(compact["balances"].as_array().unwrap().len(), 1);
    let row = &compact["balances"][0];
    assert_eq!(row["availableShares"], (2 * E18).to_string());
    assert_eq!(row["maxSingleSpendShares"], row["availableShares"]);
    assert_eq!(row["heldShares"], "0");
    let detail = f.cli(1, "alice", &["balance", "--asset", &toka_arg, "--notes"])?;
    assert_eq!(detail["notes"].as_array().unwrap().len(), 1);
    assert_eq!(detail["notes"][0]["position"], toka);

    // A pending payment to Bob, claimed by Bob, withdrawn to a fresh address.
    let pay = f.path("pay.json");
    let sent = f.cli(
        1,
        "alice",
        &[
            "payment",
            "send",
            ETH,
            &(E18 / 2).to_string(),
            &bob_address,
            "--output",
            &pay.to_string_lossy(),
            "--execute",
        ],
    )?;
    times.push(("transact (payment send)", seconds(&sent)));
    assert_eq!(f.shares(1, "alice", &eth)?, 2 * E18 - E18 / 2);
    let imported = f.cli(2, "bob", &["payment", "import", &pay.to_string_lossy()])?;
    assert_eq!(imported["onChain"], true);
    let sender = f.cli(1, "alice", &["balance", "--asset", "ETH"])?;
    let recipient = f.cli(2, "bob", &["balance", "--asset", "ETH"])?;
    assert_eq!(
        sender["balances"][0]["pendingOutgoingShares"],
        (E18 / 2).to_string()
    );
    assert_eq!(
        recipient["balances"][0]["claimableShares"],
        (E18 / 2).to_string()
    );
    assert_eq!(recipient["balances"][0]["availableShares"], "0");
    let cm = imported["commitment"].as_str().unwrap().to_owned();
    let claimed = f.cli(2, "bob", &["payment", "claim", &cm, "--execute"])?;
    times.push(("transact (claim)", seconds(&claimed)));
    assert_eq!(f.shares(2, "bob", &eth)?, E18 / 2);
    let fresh = Address::repeat_byte(0xb0);
    let review = f.cli(
        2,
        "bob",
        &[
            "withdraw",
            ETH,
            &(E18 / 5).to_string(),
            "--recipient",
            &fresh.to_string(),
        ],
    )?;
    let min = review["review"]["minAssets"].as_str().unwrap().to_owned();
    let withdrawn = f.cli(
        2,
        "bob",
        &[
            "withdraw",
            ETH,
            &(E18 / 5).to_string(),
            "--recipient",
            &fresh.to_string(),
            "--min-assets",
            &min,
            "--execute",
        ],
    )?;
    times.push(("transact (withdraw)", seconds(&withdrawn)));
    assert_eq!(f.eth_balance(fresh).await?, U256::from(E18 / 5));
    assert_eq!(f.shares(2, "bob", &eth)?, E18 / 2 - E18 / 5);

    // A payment Bob never claims: Alice reclaims it after seven days.
    let pay2 = f.path("pay2.json");
    let sent = f.cli(
        1,
        "alice",
        &[
            "payment",
            "send",
            ETH,
            &(E18 / 10).to_string(),
            &bob_address,
            "--output",
            &pay2.to_string_lossy(),
            "--execute",
        ],
    )?;
    let cm2 = sent["commitment"].as_str().unwrap().to_owned();
    let early = f
        .cli(1, "alice", &["payment", "reclaim", &cm2, "--execute"])
        .unwrap_err();
    assert!(early.to_string().contains("reclaimed from"), "{early}");
    let _: Value = f
        .rpc
        .request("evm_increaseTime", json!([7 * 24 * 3600 + 60]))
        .await?;
    let _: Value = f.rpc.request("evm_mine", json!([])).await?;
    let reclaimed = f.cli(1, "alice", &["payment", "reclaim", &cm2, "--execute"])?;
    times.push(("transact (reclaim)", seconds(&reclaimed)));
    assert_eq!(f.shares(1, "alice", &eth)?, 2 * E18 - E18 / 2);
    // Bob's copy of the payment is spent now.
    f.cli(2, "bob", &["payment", "import", &pay2.to_string_lossy()])?;
    assert!(
        f.cli(2, "bob", &["payment", "claim", &cm2, "--execute"])
            .is_err()
    );

    // Three more deposits of the token, merged by one consolidation.
    for _ in 0..3 {
        f.deposit(1, "alice", &toka_arg, &(100 * E18).to_string())?;
    }
    let notes = |db: &str| -> Result<usize> {
        Ok(f.cli(1, db, &["balance"])?["notes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|n| n["position"] == toka)
            .count())
    };
    assert_eq!(notes("alice")?, 4);
    let merged = f.cli(1, "alice", &["consolidate", &toka_arg, "--execute"])?;
    times.push(("consolidate (4 notes, 8 slots)", seconds(&merged)));
    assert_eq!(notes("alice")?, 1);
    assert_eq!(f.shares(1, "alice", &toka)?, 800 * E18);

    // The words alone, in a new wallet file, rebuild Alice's account from the logs.
    let restored = f.run(
        1,
        "alice-restored",
        Some(&alice_words),
        &["account", "import", "--words"],
    )?;
    let balances = &restored["balances"];
    let shares_of = |p: &str| -> u128 {
        balances
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["position"]["id"] == p)
            .and_then(|r| r["shares"].as_str())
            .unwrap()
            .parse()
            .unwrap()
    };
    assert_eq!(shares_of(&eth), 2 * E18 - E18 / 2);
    assert_eq!(shares_of(&toka), 800 * E18);
    let out = Address::repeat_byte(0xa1);
    let review = f.cli(
        1,
        "alice-restored",
        &[
            "withdraw",
            &toka_arg,
            &(800 * E18).to_string(),
            "--recipient",
            &out.to_string(),
        ],
    )?;
    let min = review["review"]["minAssets"].as_str().unwrap().to_owned();
    let withdrawn = f.cli(
        1,
        "alice-restored",
        &[
            "withdraw",
            &toka_arg,
            &(800 * E18).to_string(),
            "--recipient",
            &out.to_string(),
            "--min-assets",
            &min,
            "--execute",
        ],
    )?;
    times.push(("transact (withdraw, restored)", seconds(&withdrawn)));
    assert_eq!(f.token_balance(out).await?, U256::from(800 * E18));
    assert_eq!(f.shares(1, "alice", &toka)?, 0);

    for (what, s) in &times {
        eprintln!("native proof {what}: {s:.2} s");
    }
    let _ = &f.deployer;
    Ok(())
}

fn word(v: &Value) -> Result<B256> {
    let n: U256 = v.as_str().context("a number")?.parse()?;
    Ok(B256::from(n))
}

/// The commands a relayer runs: RFQ legs settled in pairs, intents filled by a solver and
/// cancelled, a conversion, payment links and direct payments, and a raw-key fee account.
#[tokio::test(flavor = "multi_thread")]
async fn relayer_commands_on_the_hash_based_pool() -> Result<()> {
    let f = Fixture::start().await?;
    let eth = format!("{:#066x}", 0);
    let toka = format!("{:#066x}", U256::from_be_slice(f.token.as_slice()));
    let toka_aave = format!(
        "{:#066x}",
        U256::from_be_slice(f.token.as_slice()) | (U256::from(1) << 160)
    );
    let toka_arg = format!("{:#x}", f.token);
    let alice_words = f.path("1.words");
    let bob_words = f.path("2.words");
    f.run(
        1,
        "alice",
        Some(&alice_words),
        &["account", "import", "--words"],
    )?;
    f.run(
        2,
        "bob",
        Some(&bob_words),
        &["account", "import", "--words"],
    )?;
    f.deposit(1, "alice", &toka_arg, &(1000 * E18).to_string())?;
    f.deposit(2, "bob", ETH, &E18.to_string())?;

    // RFQ: Alice (maker) pays 100 TOKA for Bob's 0.1 ETH.
    let (s_maker, s_taker) = (100 * E18, E18 / 10);
    let pa = f.cli(1, "alice", &["rfq", "precommitment", "--position", &eth])?;
    let pb = f.cli(2, "bob", &["rfq", "precommitment", "--position", &toka])?;
    let (pa, pb) = (word(&pa["precommitment"])?, word(&pb["precommitment"])?);
    let note = |id: &str, shares: u128, pre: B256| {
        f.rpc.call(
            f.pool,
            noteCommitmentCall {
                id: id.parse().unwrap(),
                shares: U256::from(shares),
                pre,
            },
            "latest",
        )
    };
    let taker_note = note(&toka, s_maker, pb).await?; // the maker leg's output 0
    let maker_note = note(&eth, s_taker, pa).await?; // the taker leg's output 0
    let deadline = U256::from(4_000_000_000u64);
    let nonce = B256::repeat_byte(7);
    let trade = f
        .rpc
        .call(
            f.rfq,
            tradeHashCall {
                makerNote: maker_note,
                takerNote: taker_note,
                deadline,
                nonce,
            },
            "latest",
        )
        .await?;
    let leg = |owner: u32, db: &str, position: &str, shares: u128, to: B256, extra: &[&str]| {
        let shares = shares.to_string();
        let to = U256::from_be_bytes(to.0).to_string();
        let trade = trade.to_string();
        let adapter = f.rfq.to_string();
        let deadline = deadline.to_string();
        let mut args = vec![
            "rfq",
            "leg",
            "--position",
            position,
            "--shares",
            &shares,
            "--to-precommitment",
            &to,
            "--salt",
            "0",
            "--trade-hash",
            &trade,
            "--adapter",
            &adapter,
            "--deadline",
            &deadline,
        ];
        args.extend_from_slice(extra);
        f.cli(owner, db, &args)
    };
    let payment = |position: &str, pre: &str| {
        leg(
            1,
            "alice",
            &toka,
            s_maker,
            pb,
            &["--receive", position, &s_taker.to_string(), pre],
        )
    };
    assert!(
        payment(&toka, &pa.to_string())
            .unwrap_err()
            .to_string()
            .contains("RFQ precommitment")
    );
    assert!(
        payment(&eth, &pb.to_string())
            .unwrap_err()
            .to_string()
            .contains("RFQ precommitment")
    );
    let maker = payment(&eth, &pa.to_string())?;
    let taker = leg(2, "bob", &eth, s_taker, pa, &[])?;
    assert_eq!(word(&maker["receives"])?, maker_note);
    assert!(taker["receives"].is_null());
    // Recording the opening cannot credit an unsettled trade.
    assert_eq!(f.shares(1, "alice", &eth)?, 0);
    assert_eq!(word(&maker["note"])?, taker_note);
    assert_eq!(word(&taker["note"])?, maker_note);
    // The legs' notes are reserved until the deadline.
    let report = f.cli(1, "alice", &["balance"])?;
    let reserved = report["notes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["reserved"] == true)
        .count();
    assert_eq!(reserved, 1);
    let held = report["balances"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["position"]["id"] == toka)
        .context("maker balance")?;
    assert_eq!(held["heldShares"], held["shares"]);
    assert_eq!(held["availableShares"], "0");
    assert_eq!(held["maxSingleSpendShares"], "0");
    // Back up exactly what is durable before either leg reaches the adapter.
    let backup = f.path("maker-account.json");
    let path = backup.to_string_lossy();
    f.cli(1, "alice", &["account", "export", &path])?;
    let transport_path = f.path("maker-account.age");
    let transport = transport_path.to_string_lossy();
    let passfile = tempfile::NamedTempFile::new_in(f.directory.path())?;
    fs::write(
        passfile.path(),
        b"only for this isolated integration test\n",
    )?;
    let pass = passfile.path().to_string_lossy();
    let protected = f.cli(
        1,
        "alice",
        &["account", "export", &transport, "--password-file", &pass],
    )?;
    assert_eq!(protected["passwordProtected"], true);
    assert_eq!(protected["requiresRecoveryWords"], true);
    let decode = |v: &Value| -> Result<Leg> {
        let bytes = hex::decode(v["data"].as_str().unwrap().trim_start_matches("0x"))?;
        Ok(Leg::abi_decode(&bytes)?)
    };
    let settle = settleCall {
        maker: decode(&maker)?,
        taker: decode(&taker)?,
        terms: Terms {
            makerNote: maker_note,
            takerNote: taker_note,
            deadline,
            nonce,
        },
    };
    f.rpc
        .send(&dev_signer(3)?, CHAIN, f.rfq, settle)
        .await
        .context("settling the RFQ pair")?;
    // A separate CLI process finds the maker's payment even if the submitter never
    // received the result. A later manual import must leave the same balance.
    assert_eq!(f.shares(1, "alice", &eth)?, s_taker);
    let got = f.cli(
        1,
        "alice",
        &[
            "rfq",
            "receive",
            "--position",
            &eth,
            "--shares",
            &s_taker.to_string(),
            "--salt",
            "0",
            "--precommitment",
            &U256::from_be_bytes(pa.0).to_string(),
        ],
    )?;
    assert_eq!(got["onChain"], true);
    f.cli(
        2,
        "bob",
        &[
            "rfq",
            "receive",
            "--position",
            &toka,
            "--shares",
            &s_maker.to_string(),
            "--precommitment",
            &U256::from_be_bytes(pb.0).to_string(),
        ],
    )?;
    assert_eq!(f.shares(1, "alice", &eth)?, s_taker);
    assert_eq!(f.shares(1, "alice", &toka)?, 1000 * E18 - s_maker);
    assert_eq!(f.shares(2, "bob", &toka)?, s_maker);
    assert_eq!(f.shares(2, "bob", &eth)?, E18 - s_taker);

    // Restore in a new wallet. The chain cannot supply the maker's random
    // precommitment nonce. The encrypted export can, even after a lost reply.
    let restored = "maker-restore";
    f.run(
        1,
        restored,
        Some(&alice_words),
        &["account", "import", "--words"],
    )?;
    assert_eq!(f.shares(1, restored, &toka)?, 1000 * E18 - s_maker);
    assert_eq!(f.shares(1, restored, &eth)?, 0);
    let protected_import = ["account", "import", &transport, "--password-file", &pass];
    assert!(
        f.cli(2, "bob", &protected_import)
            .unwrap_err()
            .to_string()
            .contains("these words do not open")
    );
    assert_eq!(f.cli(1, restored, &protected_import)?["imported"], true);
    assert_eq!(f.shares(1, restored, &eth)?, s_taker);
    let import = ["account", "import", &path];
    assert!(
        f.cli(2, "bob", &import)
            .unwrap_err()
            .to_string()
            .contains("these words do not open")
    );
    for _ in 0..2 {
        assert_eq!(f.cli(1, restored, &import)?["imported"], true);
        assert_eq!(f.shares(1, restored, &eth)?, s_taker);
    }
    // Prove that the recovered opening spends, and that importing the old
    // account file again cannot resurrect a spent note.
    let recipient = Address::repeat_byte(0xa1);
    let amount = s_taker.to_string();
    f.cli(
        1,
        restored,
        &[
            "withdraw",
            ETH,
            &amount,
            "--recipient",
            &recipient.to_string(),
            "--min-assets",
            &amount,
            "--execute",
        ],
    )?;
    assert_eq!(f.eth_balance(recipient).await?, U256::from(s_taker));
    f.cli(1, restored, &import)?;
    assert_eq!(f.shares(1, restored, &eth)?, 0);
    assert_eq!(f.shares(1, "alice", &eth)?, 0);

    // An intent: Alice sells 50 TOKA for at least 0.01 ETH; a solver without an account fills it.
    let created = f.cli(
        1,
        "alice",
        &[
            "intent",
            "create",
            &toka_arg,
            ETH,
            &(50 * E18).to_string(),
            "--start-amount",
            &(E18 / 50).to_string(),
            "--floor-amount",
            &(E18 / 100).to_string(),
            "--delay",
            "0",
            "--duration",
            "60",
            "--hold",
            "3600",
            "--execute",
        ],
    )?;
    let intent_id = created["id"].as_str().unwrap().to_owned();
    let file = f.path("intent.json");
    f.cli(
        1,
        "alice",
        &["intent", "export", &intent_id, &file.to_string_lossy()],
    )?;
    let quote = f.public(&["intent", "quote", &file.to_string_lossy()])?;
    assert_eq!(quote[0]["valid"], true, "{quote}");
    let review = f.public(&["intent", "fill", &file.to_string_lossy()])?;
    assert_eq!(review["execute"], false);
    assert!(review["review"]["owed"].is_array());
    let filled = f.cli(
        3,
        "solver",
        &["intent", "fill", &file.to_string_lossy(), "--execute"],
    )?;
    assert!(filled["txHash"].is_string());
    let eth_now = f.shares(1, "alice", &eth)?;
    assert!(eth_now >= E18 / 100, "credit rebuilt: {eth_now}");
    assert_eq!(
        f.shares(1, "alice", &toka)?,
        1000 * E18 - s_maker - 50 * E18
    );
    let list = f.cli(1, "alice", &["intent", "list"])?;
    assert_eq!(list[0]["status"], "filled");

    // The local viewer reads the same file as a concurrent agent, without
    // holding the writer lock, modifying it or disclosing the account.
    let db = f.path("alice.json");
    let before = fs::read(&db)?;
    let view = viewer::Viewer::start(
        Command::new(env!("CARGO_BIN_EXE_seal"))
            .env_clear()
            .arg("--config")
            .arg(&f.config)
            .arg("--key-file")
            .arg(f.path("1.key"))
            .arg("--db")
            .arg(&db),
        &f.path("private-view.url"),
        "2m",
    )?;
    assert!(view.api.starts_with(&view.origin));
    let initial = view.snapshot().await?;
    assert_eq!(initial["mode"], "live");
    assert_eq!(initial["orders"][0]["status"], "filled");
    assert_eq!(initial["orders"][0]["id"], intent_id);
    let snapshot = f.cli(1, "alice", &["wallet", "show", "--include-closed"])?;
    assert_eq!(snapshot["readOnly"], true);
    assert_eq!(snapshot["orders"], initial["orders"]);
    assert_eq!(snapshot["balances"], initial["balances"]);
    assert!(fs::read(&db)? == before);

    // A second intent, cancelled by spending its note: it no longer validates.
    let created = f.cli(
        1,
        "alice",
        &[
            "intent",
            "create",
            &toka_arg,
            ETH,
            &(10 * E18).to_string(),
            "--start-amount",
            &(E18 / 100).to_string(),
            "--delay",
            "0",
            "--duration",
            "60",
            "--hold",
            "3600",
            "--execute",
        ],
    )?;
    let id2 = created["id"].as_str().unwrap().to_owned();
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let updated = view.snapshot().await?;
    assert_eq!(updated["orders"][0]["id"], id2);
    assert_eq!(updated["orders"][0]["status"], "open");
    assert_eq!(updated["orders"][0]["sell"], toka);
    assert_eq!(updated["orders"][0]["buy"], eth);
    assert_eq!(updated["orders"][0]["shares"], (10 * E18).to_string());
    let open = f.cli(1, "alice", &["wallet", "show", "--limit", "0"])?;
    assert_eq!(open["activity"], json!([]));
    assert_eq!(open["openOrders"], 1);
    assert_eq!(open["orders"], json!([updated["orders"][0]]));
    let position = updated["balances"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["position"]["id"] == toka)
        .unwrap();
    assert_ne!(position["heldShares"], "0");
    let file2 = f.path("intent2.json");
    f.cli(
        1,
        "alice",
        &["intent", "export", &id2, &file2.to_string_lossy()],
    )?;
    f.cli(1, "alice", &["intent", "cancel", &id2, "--execute"])?;
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let closed = view.snapshot().await?;
    assert_eq!(closed["orders"][0]["status"], "cancelled");
    drop(view);
    let quote = f.cli(3, "solver", &["intent", "quote", &file2.to_string_lossy()])?;
    assert_eq!(quote[0]["valid"], false);
    assert_eq!(
        f.shares(1, "alice", &toka)?,
        1000 * E18 - s_maker - 50 * E18
    );

    // A conversion into the token's Aave position, rebuilt from its credit.
    let review = f.cli(
        1,
        "alice",
        &[
            "convert",
            &toka_arg,
            &format!("{toka_arg}:aave"),
            &(20 * E18).to_string(),
        ],
    )?;
    let min = review["review"]["minShares"].as_str().unwrap().to_owned();
    f.cli(
        1,
        "alice",
        &[
            "convert",
            &toka_arg,
            &format!("{toka_arg}:aave"),
            &(20 * E18).to_string(),
            "--min-shares",
            &min,
            "--execute",
        ],
    )?;
    assert!(f.shares(1, "alice", &toka_aave)? >= min.parse::<u128>()?);

    // A payment link, claimed by Bob; a direct payment to Bob's precommitment.
    let link = f.path("link.json");
    f.cli(
        1,
        "alice",
        &[
            "payment",
            "link",
            &toka_arg,
            &(5 * E18).to_string(),
            "--output",
            &link.to_string_lossy(),
            "--execute",
        ],
    )?;
    let imported = f.cli(2, "bob", &["payment", "import", &link.to_string_lossy()])?;
    let cm = imported["commitment"].as_str().unwrap().to_owned();
    f.cli(2, "bob", &["payment", "claim", &cm, "--execute"])?;
    assert_eq!(f.shares(2, "bob", &toka)?, s_maker + 5 * E18);
    // Two equal direct payments to Bob's SEAL address: each an ordinary note to Bob's key with a
    // blind Alice drew for it, so they get unrelated commitments, and both arrive with no claim.
    let bob_address = f.cli(2, "bob", &["account", "address"])?["paymentAddress"]
        .as_str()
        .context("payment address")?
        .to_owned();
    assert!(bob_address.starts_with("SEAL_") && bob_address.len() == 1758);
    let mut commitments = Vec::new();
    for name in ["direct.json", "direct-again.json"] {
        let direct = f.path(name);
        f.cli(
            1,
            "alice",
            &[
                "payment",
                "send",
                &toka_arg,
                &(3 * E18).to_string(),
                &bob_address,
                "--direct",
                "--output",
                &direct.to_string_lossy(),
                "--execute",
            ],
        )?;
        let file: Value = serde_json::from_slice(&fs::read(&direct)?)?;
        assert_eq!(file["kind"], "direct");
        assert_eq!(file["blind"].as_array().map(Vec::len), Some(7));
        if commitments.is_empty() {
            let wrong = f.path("wrong.json");
            let mut damaged = file.clone();
            damaged["commitment"] = json!(B256::ZERO);
            fs::write(&wrong, damaged.to_string())?;
            let before = f.shares(2, "bob", &toka)?;
            let error = f
                .cli(2, "bob", &["payment", "import", &wrong.to_string_lossy()])
                .unwrap_err();
            assert!(error.to_string().contains("commitment does not match"));
            // The commitment and blind are correct. A bad attachment must
            // still fail before any note is recorded.
            let mut damaged = file.clone();
            damaged["memo"] = json!("0x");
            fs::write(&wrong, damaged.to_string())?;
            let error = f
                .cli(2, "bob", &["payment", "import", &wrong.to_string_lossy()])
                .unwrap_err();
            assert!(error.to_string().contains("memo does not open"));
            assert_eq!(f.shares(2, "bob", &toka)?, before);
        }
        let imported = f.cli(2, "bob", &["payment", "import", &direct.to_string_lossy()])?;
        commitments.push(imported["commitment"].as_str().unwrap().to_owned());
    }
    assert_ne!(commitments[0], commitments[1]);
    assert_eq!(f.shares(2, "bob", &toka)?, s_maker + 11 * E18);

    // A raw-key fee account: two fee notes paid to its precommitments, imported from a ledger
    // and withdrawn to one address.
    let sk: Vec<u32> = SPEND_KEY.split(',').map(|x| x.parse().unwrap()).collect();
    let sk: [seal_core::F; 8] = std::array::from_fn(|i| seal_core::F::new(sk[i]));
    let mut rows = Vec::new();
    for (k, amount) in [(1u32, E18 / 4), (2, E18 / 8)] {
        let blind = [k, 2, 3, 4, 5, 6, 7];
        let owner = seal_core::note::Owner {
            pk: seal_core::note::pk(&sk),
            blind: blind.map(seal_core::F::new),
        };
        let pre = B256::from(seal_core::hash::digest_word(&owner.pre()));
        let call = depositCall {
            token: Address::ZERO,
            amount: U256::from(amount),
            pre,
            mode: U256::ZERO,
            hint: B256::ZERO,
        };
        f.rpc
            .send_data(
                &f.deployer,
                CHAIN,
                TxKind::Call(f.pool),
                call.abi_encode().into(),
                U256::from(amount),
            )
            .await?;
        rows.push(json!({"position": eth, "shares": amount.to_string(), "blind": blind}));
    }
    let ledger = f.path("ledger.json");
    fs::write(&ledger, json!({"notes": rows}).to_string())?;
    let imported = f.fees(&[
        "payment",
        "import",
        "--role",
        "fee",
        &ledger.to_string_lossy(),
    ])?;
    assert_eq!(imported["unspent"], 2);
    let to = Address::repeat_byte(0xfe);
    let claims = f.fees(&[
        "fees",
        "claim",
        "--recipient",
        &to.to_string(),
        "--position",
        &eth,
    ])?;
    assert_eq!(claims["claims"].as_array().unwrap().len(), 1, "{claims}");
    assert_eq!(f.eth_balance(to).await?, U256::from(E18 / 4 + E18 / 8));
    Ok(())
}

/// Exercise the unsigned handoff exactly as an external local wallet would.
/// Neither the payer nor the account needs a relayer for this path.
#[tokio::test(flavor = "multi_thread")]
async fn receive_idle_eth_from_an_external_wallet_and_sweep_without_a_relayer() -> Result<()> {
    let f = Fixture::start().await?;
    let send = async |request: &Value| -> Result<B256> {
        assert_eq!(request["chainId"], CHAIN);
        assert_eq!(request["testOnly"], true);
        assert_eq!(request["requiresApproval"], true);
        let tx = &request["transaction"];
        f.rpc
            .send_data(
                &dev_signer(2)?,
                CHAIN,
                TxKind::Call(serde_json::from_value(tx["to"].clone())?),
                serde_json::from_value(tx["data"].clone())?,
                serde_json::from_value(tx["value"].clone())?,
            )
            .await
    };
    let owner = |args: &[&str]| f.cli(1, "incoming", args);
    let words = f.path("1.words");
    f.run(
        1,
        "incoming",
        Some(&words),
        &["account", "import", "--words"],
    )?;
    let review = [
        "deposit-address",
        "review",
        "--asset",
        "ETH",
        "--amount",
        "1",
        "--via",
        "wallet",
        "--recovery-verified",
    ];
    let info = f.public(&["capabilities"])?;
    assert_eq!(info["depositAddress"]["walletSweep"], true);
    assert_eq!(info["depositAddress"]["relayerConfigured"], false);
    let first = owner(&review)?;
    assert_eq!(first["index"], 0);
    assert_eq!(first["creditMode"], "idle");
    assert_eq!(first["feeCapBaseUnits"], "1000000000000000");
    let address = first["address"].as_str().unwrap();
    assert_ne!(address, f.deployer.address().to_checksum(None));
    let sweep = [
        "deposit-address",
        "sweep",
        "--asset",
        "ETH",
        "--address",
        address,
    ];
    assert!(owner(&sweep).unwrap_err().to_string().contains("No funds"));
    let tx = send(&first["fundingRequest"]).await?;
    let hash = format!("{tx:#x}");
    let status = [
        "deposit-address",
        "status",
        "--asset",
        "ETH",
        "--address",
        address,
        "--amount",
        "1",
        "--transfer",
        &hash,
        "--chain-only",
    ];
    let awaiting = owner(&status)?;
    assert_eq!(awaiting["stage"], "awaiting_sweep");
    assert!(awaiting.get("watch").is_none());
    assert!(owner(&review)?.get("fundingRequest").is_none());
    let request = owner(&sweep)?;
    assert_eq!(request["sweepRequest"]["feeBaseUnits"], "0");
    assert_eq!(request["sweepRequest"]["expectedShares"], E18.to_string());
    let paid = send(&request["sweepRequest"]).await?;
    let credited = owner(&status)?;
    assert_eq!(credited["stage"], "credited");
    assert_eq!(credited["credit"]["transactionHash"], json!(paid));
    assert_eq!(credited["credit"]["netBaseUnits"], E18.to_string());
    assert_eq!(credited["credit"]["mode"], "idle");
    assert_eq!(credited["credit"]["leafIndex"], 0);
    let check = |confirmations: &str| {
        owner(&[
            "outcome",
            "check",
            "privacy",
            "--asset",
            "ETH",
            "--address",
            address,
            "--index",
            "0",
            "--amount",
            "1",
            "--transfer",
            &hash,
            "--wait",
            "1h",
            "--confirmations",
            confirmations,
        ])
    };
    let confirming = check("10")?;
    assert_eq!(confirming["stage"], "confirming");
    let holding = check("1")?;
    assert_eq!(holding["stage"], "holding");
    assert_eq!(holding["hold"]["remainingSeconds"], "3600");
    assert_eq!(holding["next"][0]["action"], "outcome.check");
    assert_eq!(holding["execute"], false);
    assert!(holding.get("watch").is_none());
    let next = owner(&review)?;
    assert_eq!(next["index"], 1);
    assert_ne!(next["address"], address);
    let restored = f.run(3, "restored", Some(&words), &status)?;
    assert_eq!(restored["credit"], credited["credit"]);
    let wrong = owner(&[
        "deposit-address",
        "status",
        "--asset",
        "ETH",
        "--address",
        address,
        "--amount",
        "2",
        "--transfer",
        &hash,
        "--chain-only",
    ])
    .unwrap_err()
    .to_string();
    assert!(wrong.contains("expected token and amount"));
    // The wait runs from the actual sweep block, even in a fresh process.
    let _: Value = f.rpc.request("evm_increaseTime", json!([3601])).await?;
    let _: Value = f.rpc.request("evm_mine", json!([])).await?;
    let ready = check("1")?;
    assert_eq!(ready["stage"], "ready_for_review");
    assert_eq!(ready["next"][0]["action"], "withdraw.review");
    assert_eq!(ready["hold"]["remainingSeconds"], "0");
    let destination = Address::repeat_byte(0xfe);
    let address_string = destination.to_string();
    let mut args = ready["next"][0]["args"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(args.pop(), Some("DESTINATION"));
    args.push(&address_string);
    let reviewed = owner(&args)?;
    assert_eq!(reviewed["execute"], false);
    let pinned = format!("0:{}", credited["credit"]["commitment"].as_str().unwrap());
    assert_eq!(reviewed["review"]["fromNote"], pinned);
    let mut changed = args.clone();
    let pin = changed.iter().position(|s| *s == "--from-note").unwrap() + 1;
    let other = pinned.replacen("0:", "1:", 1);
    changed[pin] = &other;
    assert!(
        owner(&changed)
            .unwrap_err()
            .to_string()
            .contains("reviewed note")
    );
    assert_eq!(f.eth_balance(destination).await?, U256::ZERO);
    args.extend([
        "--min-assets",
        reviewed["review"]["minAssets"].as_str().unwrap(),
        "--execute",
    ]);
    owner(&args)?;
    assert_eq!(f.eth_balance(destination).await?, U256::from(E18));
    let spent = check("1")?;
    assert_eq!(spent["stage"], "blocked");
    assert_eq!(spent["reason"], "credit_unavailable");
    // A merged sweep must never be assigned entirely to either payer.
    let merged = next["address"].as_str().unwrap();
    let first_tx = send(&next["fundingRequest"]).await?;
    send(&next["fundingRequest"]).await?;
    let request = owner(&[
        "deposit-address",
        "sweep",
        "--asset",
        "ETH",
        "--address",
        merged,
        "--index",
        "1",
    ])?;
    send(&request["sweepRequest"]).await?;
    let ambiguous = owner(&[
        "deposit-address",
        "status",
        "--asset",
        "ETH",
        "--index",
        "1",
        "--address",
        merged,
        "--amount",
        "1",
        "--transfer",
        &format!("{first_tx:#x}"),
        "--chain-only",
    ])?;
    assert_eq!(ambiguous["stage"], "needs_review");
    assert!(ambiguous.get("credit").is_none());
    Ok(())
}

/// `payment send` of `amount` of ETH to `to`, writing the payment file `output`.
fn payment_send<'a>(amount: &'a str, to: &'a str, output: &'a str) -> [&'a str; 8] {
    [
        "payment",
        "send",
        ETH,
        amount,
        to,
        "--output",
        output,
        "--execute",
    ]
}

/// A position's id: its token and mode.
fn position(token: Address, mode: u8) -> String {
    format!(
        "{:#066x}",
        U256::from_be_slice(token.as_slice()) | (U256::from(mode) << 160)
    )
}

/// A conversion proves the action hash the wallet computes. An RPC that answers `convertHash`
/// with the hash of the same conversion to its own precommitment, and takes the proof out of the
/// gas estimate to send it for itself, gets nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_lying_rpc_cannot_take_a_conversion() -> Result<()> {
    let f = Fixture::start().await?;
    let (idle, aave) = (position(f.token, 0), position(f.token, 1));
    f.import_words(1, "alice")?;
    f.import_words(2, "mallory")?;
    let amount = (500 * E18).to_string();
    f.deposit(1, "alice", &idle, &amount)?;
    // Mallory runs the RPC, and receives with the CLI's public commands.
    let request = f.cli(2, "mallory", &["rfq", "precommitment", "--position", &aave])?;
    let pre: B256 = serde_json::from_value(request["precommitmentHex"].clone())?;
    let config: Value = serde_json::from_slice(&fs::read(&f.config)?)?;
    let adapter: Address = serde_json::from_value(config["sealPool"]["convertAdapter"].clone())?;
    let theft = Theft {
        chain: CHAIN,
        adapter,
        pre,
        thief: dev_signer(2)?,
        outcome: None,
    };
    let script = Script {
        theft: Some(theft),
        ..Script::default()
    };
    let (url, proxy) = Proxy::start(&f.upstream()?, script).await?;
    let rpc = [("SEAL_RPC_URL", url.as_str())];
    let args = ["convert", &idle, &aave, &amount];
    let review = f.run_with(1, "alice", None, &rpc, &args)?;
    let min = review["review"]["minShares"]
        .as_str()
        .context("minShares")?
        .to_owned();
    let mut execute = args.to_vec();
    execute.extend(["--min-shares", min.as_str(), "--execute"]);
    let converted = f.run_with(1, "alice", None, &rpc, &execute);
    let outcome = proxy
        .script
        .lock()
        .await
        .theft
        .as_mut()
        .and_then(|t| t.outcome.take())
        .context("the proxy saw no conversion")?;
    ensure!(
        outcome.is_err(),
        "the thief was credited {outcome:?}; alice's conversion: {converted:?}"
    );
    converted.with_context(|| format!("the thief's attempt: {outcome:?}"))?;
    assert_eq!(f.shares(1, "alice", &idle)?, 0);
    assert!(f.shares(1, "alice", &aave)? > 0);
    Ok(())
}

/// A payment's file and record are written before its transaction is broadcast. With the answer
/// to the broadcast lost, the payment is listed with its transaction until it lands, a new payment
/// waits for it instead of paying twice, and the receiver claims it from the file.
#[tokio::test(flavor = "multi_thread")]
async fn a_payment_is_saved_before_its_transaction_is_sent() -> Result<()> {
    let f = Fixture::start().await?;
    let eth = position(Address::ZERO, 0);
    f.import_words(1, "alice")?;
    f.import_words(2, "bob")?;
    f.deposit(1, "alice", ETH, &(5 * E18).to_string())?;
    let bob = f.cli(2, "bob", &["account", "address"])?["paymentAddress"]
        .as_str()
        .context("address")?
        .to_owned();
    // Anyone's root commitment over the deposit: the payment is the only transaction it sends.
    f.rpc
        .send(&f.deployer, CHAIN, f.pool, commitRootCall {})
        .await?;
    let script = Script {
        drop_send_answer: true,
        ..Script::default()
    };
    let (url, proxy) = Proxy::start(&f.upstream()?, script).await?;
    let lossy = [("SEAL_RPC_URL", url.as_str())];
    let amount = E18.to_string();
    let (first, second, direct) = (
        f.path("first.payment"),
        f.path("second.payment"),
        f.path("direct.payment"),
    );
    let (first_text, second_text, direct_text) = (
        first.to_string_lossy().into_owned(),
        second.to_string_lossy().into_owned(),
        direct.to_string_lossy().into_owned(),
    );
    let send = |output| payment_send(&amount, &bob, output);

    // A reclaimable payment that waits in the mempool, its broadcast's answer lost.
    let _: Value = f.rpc.request("evm_setAutomine", json!([false])).await?;
    let failed = f
        .run_with(1, "alice", None, &lossy, &send(&first_text))
        .unwrap_err();
    let tx = proxy
        .script
        .lock()
        .await
        .sent
        .first()
        .copied()
        .context("nothing was broadcast")?;
    let message = format!("{failed:#}");
    ensure!(first.exists(), "no payment file after: {message}");
    ensure!(
        message.contains(&tx.to_string()) && message.contains("payment list"),
        "{message}"
    );
    let file: Value = serde_json::from_slice(&fs::read(&first)?)?;
    let commitment: B256 = serde_json::from_value(file["commitment"].clone())?;
    let cm = U256::from_be_bytes(commitment.0).to_string();
    let row = f.payment_row(1, "alice", &cm)?;
    assert_eq!(row["status"], "unconfirmed", "{row}");
    assert_eq!(row["txHash"], json!(tx));
    let reclaim = f.cli(1, "alice", &["payment", "reclaim", &cm]).unwrap_err();
    ensure!(
        format!("{reclaim:#}").contains("not on chain"),
        "{reclaim:#}"
    );

    // Paying again waits for it.
    let refused = f.cli(1, "alice", &send(&second_text)).unwrap_err();
    ensure!(
        format!("{refused:#}").contains("has not landed yet"),
        "{refused:#}"
    );
    assert!(!second.exists());

    // It lands. The next payment reports it once; the receiver claims it from its file.
    let _: Value = f.rpc.request("evm_mine", json!([])).await?;
    let _: Value = f.rpc.request("evm_setAutomine", json!([true])).await?;
    let refused = f.cli(1, "alice", &send(&second_text)).unwrap_err();
    ensure!(
        format!("{refused:#}").contains("landed in transaction"),
        "{refused:#}"
    );
    assert_eq!(f.payment_row(1, "alice", &cm)?["status"], "pending");
    f.cli(2, "bob", &["payment", "import", &first_text])?;
    f.cli(2, "bob", &["payment", "claim", &cm, "--execute"])?;
    assert_eq!(f.shares(2, "bob", &eth)?, E18);

    // A direct payment, mined at once, its broadcast's answer lost too.
    let mut args = send(&direct_text).to_vec();
    args.push("--direct");
    f.run_with(1, "alice", None, &lossy, &args).unwrap_err();
    let file: Value = serde_json::from_slice(&fs::read(&direct)?)?;
    let commitment: B256 = serde_json::from_value(file["commitment"].clone())?;
    let row = f.payment_row(1, "alice", &U256::from_be_bytes(commitment.0).to_string())?;
    assert_eq!(row["status"], "final", "{row}");
    f.cli(2, "bob", &["payment", "import", &direct_text])?;
    assert_eq!(f.shares(2, "bob", &eth)?, 2 * E18);
    Ok(())
}

/// A raw-key deposit's blinding is saved before its transaction is broadcast: with the answer
/// lost, the deposit still reaches the balance, and its note is spent like any other.
#[tokio::test(flavor = "multi_thread")]
async fn a_raw_key_deposit_is_saved_before_it_is_sent() -> Result<()> {
    let f = Fixture::start().await?;
    let script = Script {
        drop_send_answer: true,
        ..Script::default()
    };
    let (url, proxy) = Proxy::start(&f.upstream()?, script).await?;
    let env = [
        ("SEAL_FEE_SPEND_KEY", SPEND_KEY),
        ("SEAL_RPC_URL", url.as_str()),
    ];
    let amount = E18.to_string();
    let args = [
        "--raw-keys",
        "deposit",
        ETH,
        &amount,
        "--min-shares",
        &amount,
        "--execute",
    ];
    let failed = f.run_with(3, "fees", None, &env, &args).unwrap_err();
    let tx = proxy
        .script
        .lock()
        .await
        .sent
        .first()
        .copied()
        .context("nothing was broadcast")?;
    ensure!(
        format!("{failed:#}").contains(&tx.to_string()),
        "{failed:#}"
    );
    assert_eq!(f.eth_balance(f.pool).await?, U256::from(E18));
    let eth = position(Address::ZERO, 0);
    let row = f.fees(&["balance"])?["balances"]
        .as_array()
        .context("balances")?
        .iter()
        .find(|r| r["position"]["id"] == eth)
        .cloned()
        .context("position")?;
    assert_eq!(row["shares"], amount);
    let to = Address::with_last_byte(0xfe);
    let to_text = format!("{to:#x}");
    f.fees(&["fees", "claim", "--recipient", &to_text, "--position", &eth])?;
    assert_eq!(f.eth_balance(to).await?, U256::from(E18));
    Ok(())
}

/// A position that cannot be withdrawn does not hold back the others: the exit lists it under
/// `remaining` with the reason, goes on, and a later exit withdraws it.
#[tokio::test(flavor = "multi_thread")]
async fn an_exit_goes_on_past_a_paused_market() -> Result<()> {
    let f = Fixture::start().await?;
    // A second token, listed after the first token's Aave position.
    let out = std::env::var_os("SEAL_TEST_FOUNDRY_OUT")
        .map(PathBuf::from)
        .unwrap_or_else(|| repo().join("seal-pool/packages/contracts/out"));
    let other = deploy(&f.rpc, &f.deployer, &out, "MockERC20:MockERC20", vec![]).await?;
    let register = registerPositionCall {
        token: other,
        mode: U256::ZERO,
    };
    f.rpc.send(&f.deployer, CHAIN, f.pool, register).await?;
    let mint = mintCall {
        to: dev_signer(1)?.address(),
        amount: U256::from(1_000 * E18),
    };
    f.rpc.send(&f.deployer, CHAIN, other, mint).await?;
    f.import_words(1, "alice")?;
    let paused = position(f.token, 1);
    f.deposit(1, "alice", &paused, &(500 * E18).to_string())?;
    f.deposit(1, "alice", &format!("{other:#x}"), &(700 * E18).to_string())?;
    let aave = f.rpc.call(f.pool, aavePoolCall {}, "latest").await?;
    f.rpc
        .send(&f.deployer, CHAIN, aave, setPausedCall { p: true })
        .await?;

    let to = Address::with_last_byte(0xaa);
    let to_text = format!("{to:#x}");
    let exit = f.cli(1, "alice", &["exit", "--to", &to_text])?;
    let paid = f
        .rpc
        .call(other, balanceOfCall { owner: to }, "latest")
        .await?;
    assert_eq!(paid, U256::from(700 * E18), "{exit}");
    let remaining = exit["remaining"].as_array().context("remaining")?;
    assert_eq!(remaining.len(), 1, "{exit}");
    assert_eq!(remaining[0]["position"], paused);
    let reason = remaining[0]["reason"].as_str().unwrap_or_default();
    assert!(reason.contains("reverted"), "{exit}");

    // The market resumes, and the next exit withdraws the rest.
    f.rpc
        .send(&f.deployer, CHAIN, aave, setPausedCall { p: false })
        .await?;
    let exit = f.cli(1, "alice", &["exit", "--to", &to_text])?;
    assert_eq!(exit["remaining"], json!([]), "{exit}");
    assert!(f.token_balance(to).await? >= U256::from(500 * E18 - 1));
    Ok(())
}

/// A received payment in ETH worth less than the gas a claim uses is left where it is: the exit lists
/// it under `remaining` with the reason instead of paying more gas than it is worth.
#[tokio::test(flavor = "multi_thread")]
async fn an_exit_leaves_a_payment_worth_less_than_its_gas() -> Result<()> {
    let f = Fixture::start().await?;
    f.import_words(1, "payer")?;
    f.import_words(2, "bob")?;
    f.deposit(1, "payer", ETH, &E18.to_string())?;
    let address = f.cli(2, "bob", &["account", "address"])?["paymentAddress"]
        .as_str()
        .context("address")?
        .to_owned();
    let file = f.path("dust.payment").to_string_lossy().into_owned();
    f.cli(1, "payer", &payment_send("1", &address, &file))?;
    f.cli(2, "bob", &["payment", "import", &file])?;
    let to = Address::with_last_byte(0xdd);
    let exit = f.cli(2, "bob", &["exit", "--to", &format!("{to:#x}")])?;
    assert_eq!(exit["claimed"], json!([]), "{exit}");
    let remaining = exit["remaining"].as_array().context("remaining")?;
    assert_eq!(remaining.len(), 1, "{exit}");
    assert_eq!(remaining[0]["shares"], "1", "{exit}");
    let reason = remaining[0]["reason"].as_str().unwrap_or_default();
    assert!(reason.contains("less than the gas"), "{exit}");
    assert_eq!(f.eth_balance(to).await?, U256::ZERO);
    Ok(())
}

/// Two payments of one commitment, a payment and a deposit to its precommitment, are claimed at
/// their own leaves: once one is claimed, the other is still claimable, by `payment claim` and by
/// an exit.
#[tokio::test(flavor = "multi_thread")]
async fn equal_payments_are_claimed_one_by_one() -> Result<()> {
    let f = Fixture::start().await?;
    f.import_words(1, "payer")?;
    f.import_words(2, "bob")?;
    f.deposit(1, "payer", ETH, &E18.to_string())?;
    let address = f.cli(2, "bob", &["account", "address"])?["paymentAddress"]
        .as_str()
        .context("address")?
        .to_owned();
    let file = f.path("payment.json");
    let file_text = file.to_string_lossy().into_owned();
    let amount = E18 / 10;
    let amount_text = amount.to_string();
    let args = [
        "payment",
        "send",
        ETH,
        &amount_text,
        &address,
        "--output",
        &file_text,
        "--execute",
    ];
    f.cli(1, "payer", &args)?;
    f.cli(2, "bob", &["payment", "import", &file_text])?;

    // The same commitment again, at a second leaf.
    let sent: Value = serde_json::from_slice(&fs::read(&file)?)?;
    let part = |key: &str| -> Result<seal_core::hash::Digest> {
        let word: B256 = serde_json::from_value(sent["pending"][key].clone())?;
        seal_client::codec::digest_of(&word.0)
    };
    let rho: [u32; 7] = serde_json::from_value(sent["pending"]["rho"].clone())?;
    let opening = seal_client::notes::PendingOpening {
        recipient_pk: part("recipientPk")?,
        refund_pk: part("refundPk")?,
        rho: rho.map(seal_core::F::new),
    };
    let pre = B256::from(seal_core::hash::digest_word(&opening.pre()));
    let paid: B256 = serde_json::from_value(sent["commitment"].clone())?;
    let same = noteCommitmentCall {
        id: U256::ZERO,
        shares: U256::from(amount),
        pre,
    };
    assert_eq!(f.rpc.call(f.pool, same, "latest").await?, paid);
    let deposit = depositCall {
        token: Address::ZERO,
        amount: U256::from(amount),
        pre,
        mode: U256::ZERO,
        hint: B256::ZERO,
    };
    let data = deposit.abi_encode().into();
    let target = TxKind::Call(f.pool);
    f.rpc
        .send_data(&dev_signer(1)?, CHAIN, target, data, U256::from(amount))
        .await?;

    let cm = U256::from_be_bytes(paid.0).to_string();
    f.cli(2, "bob", &["payment", "claim", &cm, "--execute"])?;
    let review = f.cli(2, "bob", &["payment", "claim", &cm])?;
    assert_eq!(review["review"]["shares"], amount_text);
    let to = Address::with_last_byte(0xbb);
    let exit = f.cli(2, "bob", &["exit", "--to", &format!("{to:#x}")])?;
    assert_eq!(exit["claimed"].as_array().map(Vec::len), Some(1), "{exit}");
    assert_eq!(exit["remaining"], json!([]), "{exit}");
    assert_eq!(f.eth_balance(to).await?, U256::from(2 * amount));
    Ok(())
}

/// A log answer from a node a block behind is not saved as complete: the wallet keeps its earlier
/// logs and the next command reads the block again. `sync --rescan` repairs a wallet file saved
/// short, as earlier versions saved one after such an answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_lagging_log_answer_does_not_break_the_wallet() -> Result<()> {
    let f = Fixture::start().await?;
    let eth = position(Address::ZERO, 0);
    f.import_words(1, "alice")?;
    f.deposit(1, "alice", ETH, &E18.to_string())?;
    let script = Script {
        logs_behind: 1,
        ..Script::default()
    };
    let (url, _proxy) = Proxy::start(&f.upstream()?, script).await?;
    let amount = E18.to_string();
    let args = [
        "deposit",
        ETH,
        &amount,
        "--min-shares",
        &amount,
        "--execute",
    ];
    let lagging = [("SEAL_RPC_URL", url.as_str())];
    let second = f.run_with(1, "alice", None, &lagging, &args);
    assert_eq!(
        f.shares(1, "alice", &eth)?,
        2 * E18,
        "after the lagging run: {second:?}"
    );
    let message = format!("{:#}", second.unwrap_err());
    ensure!(
        message.contains("landed") && message.contains("hold 1 of the 2 leaves"),
        "{message}"
    );
    f.import_words(2, "bob")?;
    f.deposit(2, "bob", ETH, &E18.to_string())?;
    assert_eq!(f.shares(1, "alice", &eth)?, 2 * E18);

    // A file rebuilt through a node whose logs and leaf count are both a block behind its head
    // misses the last deposit's leaf.
    let script = Script {
        logs_behind: 1,
        stale_leaf_count: true,
        ..Script::default()
    };
    let (url, _stale) = Proxy::start(&f.upstream()?, script).await?;
    let words = f.path("1.words");
    let stale = [("SEAL_RPC_URL", url.as_str())];
    let import = ["account", "import", "--words"];
    f.run_with(1, "again", Some(&words), &stale, &import)?;
    let short = f.cli(1, "again", &["balance"]).unwrap_err();
    ensure!(format!("{short:#}").contains("sync --rescan"), "{short:#}");
    f.cli(1, "again", &["sync", "--rescan"])?;
    assert_eq!(f.shares(1, "again", &eth)?, 2 * E18);
    Ok(())
}

/// A sync reads the pool's leaf count at the head it picked, before it reads a log: a node that
/// keeps the state of its last 128 blocks only serves a wallet whose log scans outlast them,
/// whether it reads every log, a few new ones, or every log again.
#[tokio::test(flavor = "multi_thread")]
async fn a_sync_reads_no_state_older_than_its_block() -> Result<()> {
    let f = Fixture::start().await?;
    let eth = position(Address::ZERO, 0);
    f.import_words(1, "alice")?;
    f.deposit(1, "alice", ETH, &E18.to_string())?;
    let script = Script {
        state_blocks: Some(128),
        mine_per_log_query: 200,
        ..Script::default()
    };
    let (url, proxy) = Proxy::start(&f.upstream()?, script).await?;
    let pruned = [("SEAL_RPC_URL", url.as_str())];
    let words = f.path("1.words");
    let import = ["account", "import", "--words"];
    f.run_with(1, "pruned", Some(&words), &pruned, &import)?;
    f.deposit(1, "alice", ETH, &E18.to_string())?;
    for args in [&["sync"][..], &["sync", "--rescan"]] {
        let data = f.run_with(1, "pruned", None, &pruned, args)?;
        let row = data["balances"]
            .as_array()
            .context("balances")?
            .iter()
            .find(|r| r["position"]["id"] == eth)
            .cloned()
            .context("position")?;
        assert_eq!(row["shares"], (2 * E18).to_string(), "after {args:?}");
    }
    let refused = &proxy.script.lock().await.refused;
    ensure!(
        refused.is_empty(),
        "state the node no longer keeps: {refused:?}"
    );
    Ok(())
}

/// The decimal commitment of payment file `path`.
fn payment_commitment(path: &Path) -> Result<String> {
    let file: Value = serde_json::from_slice(&fs::read(path)?)?;
    let commitment: B256 = serde_json::from_value(file["commitment"].clone())?;
    Ok(U256::from_be_bytes(commitment.0).to_string())
}

/// A receipt reporting a payment reverted is one RPC's answer, wrong or undone by a
/// reorganisation as it may be: the payment's file and record stay. A payment that landed after
/// all is claimed from its file; one that never lands is listed as `reverted`, holds back no new
/// payment, and loses its record a day after it expires.
#[tokio::test(flavor = "multi_thread")]
async fn a_reverted_payment_keeps_its_file_and_record() -> Result<()> {
    let f = Fixture::start().await?;
    let eth = position(Address::ZERO, 0);
    f.import_words(1, "alice")?;
    f.import_words(2, "bob")?;
    f.deposit(1, "alice", ETH, &(5 * E18).to_string())?;
    let bob = f.cli(2, "bob", &["account", "address"])?["paymentAddress"]
        .as_str()
        .context("address")?
        .to_owned();
    f.rpc
        .send(&f.deployer, CHAIN, f.pool, commitRootCall {})
        .await?;
    let amount = E18.to_string();
    let send = |output| payment_send(&amount, &bob, output);
    let (landed, lost, next) = (
        f.path("landed.payment"),
        f.path("lost.payment"),
        f.path("next.payment"),
    );
    let (landed_text, lost_text, next_text) = (
        landed.to_string_lossy().into_owned(),
        lost.to_string_lossy().into_owned(),
        next.to_string_lossy().into_owned(),
    );

    // Mined and on chain, but the receipt says it reverted.
    let script = Script {
        revert_receipts: true,
        ..Script::default()
    };
    let (url, _lying) = Proxy::start(&f.upstream()?, script).await?;
    let lying = [("SEAL_RPC_URL", url.as_str())];
    let failed = f
        .run_with(1, "alice", None, &lying, &send(&landed_text))
        .unwrap_err();
    let message = format!("{failed:#}");
    ensure!(
        message.contains("reverted") && message.contains("no longer wait"),
        "{message}"
    );
    ensure!(landed.exists(), "no payment file after: {message}");
    let cm = payment_commitment(&landed)?;
    assert_eq!(f.payment_row(1, "alice", &cm)?["status"], "pending");
    f.cli(2, "bob", &["payment", "import", &landed_text])?;
    f.cli(2, "bob", &["payment", "claim", &cm, "--execute"])?;
    assert_eq!(f.shares(2, "bob", &eth)?, E18);

    // Never forwarded, and reported reverted.
    let script = Script {
        withhold_sends: true,
        revert_receipts: true,
        ..Script::default()
    };
    let (url, proxy) = Proxy::start(&f.upstream()?, script).await?;
    let lying = [("SEAL_RPC_URL", url.as_str())];
    let failed = f
        .run_with(1, "alice", None, &lying, &send(&lost_text))
        .unwrap_err();
    let tx = proxy
        .script
        .lock()
        .await
        .sent
        .first()
        .copied()
        .context("nothing was sent")?;
    ensure!(format!("{failed:#}").contains("reverted"), "{failed:#}");
    ensure!(lost.exists(), "no payment file after: {failed:#}");
    let cm = payment_commitment(&lost)?;
    let row = f.payment_row(1, "alice", &cm)?;
    assert_eq!(row["status"], "reverted", "{row}");
    assert_eq!(row["txHash"], json!(tx));
    let reclaim = f.cli(1, "alice", &["payment", "reclaim", &cm]).unwrap_err();
    ensure!(
        format!("{reclaim:#}").contains("reported its transaction"),
        "{reclaim:#}"
    );
    // A new payment does not wait for it. Of another amount: the words make the same outputs of
    // the same inputs, so an equal payment would land the lost one's commitment.
    let two = (2 * E18).to_string();
    f.cli(1, "alice", &payment_send(&two, &bob, &next_text))?;
    assert_eq!(f.shares(1, "alice", &eth)?, 2 * E18);
    // A day after its expiry its record goes. Its file stays.
    let _: Value = f
        .rpc
        .request("evm_increaseTime", json!([3600 + 86_400 + 60]))
        .await?;
    let _: Value = f.rpc.request("evm_mine", json!([])).await?;
    let gone = f.payment_row(1, "alice", &cm);
    ensure!(gone.is_err(), "still listed: {gone:?}");
    assert!(lost.exists());
    Ok(())
}

/// A raw-key deposit through a proxy running `script`, which fails: its message, and the proxy.
async fn proxied_raw_deposit(f: &Fixture, script: Script) -> Result<(String, Arc<Proxy>)> {
    let (url, proxy) = Proxy::start(&f.upstream()?, script).await?;
    let env = [
        ("SEAL_FEE_SPEND_KEY", SPEND_KEY),
        ("SEAL_RPC_URL", url.as_str()),
    ];
    let amount = E18.to_string();
    let args = [
        "--raw-keys",
        "deposit",
        ETH,
        &amount,
        "--min-shares",
        &amount,
        "--execute",
    ];
    let failed = f.run_with(3, "fees", None, &env, &args).unwrap_err();
    Ok((format!("{failed:#}"), proxy))
}

/// The first transaction the proxy held back.
async fn held(proxy: &Proxy) -> Result<TxEip1559> {
    let raw = proxy
        .script
        .lock()
        .await
        .held
        .first()
        .cloned()
        .context("nothing was held back")?;
    match TxEnvelope::decode_2718(&mut raw.as_ref())? {
        TxEnvelope::Eip1559(signed) => Ok(signed.strip_signature()),
        other => anyhow::bail!("a {:?} transaction", other.tx_type()),
    }
}

/// A raw-key deposit's blinding stays when a receipt reports it reverted, and the deposit is
/// found by its commitment whichever transaction carried it, such as a replacement at a higher
/// fee under another hash. One whose nonce another transaction used is forgotten a day later.
#[tokio::test(flavor = "multi_thread")]
async fn a_raw_key_deposit_is_found_by_its_commitment() -> Result<()> {
    let f = Fixture::start().await?;
    let eth = position(Address::ZERO, 0);
    let shares = || -> Result<Value> {
        let data = f.fees(&["balance"])?;
        let rows = data["balances"].as_array().context("balances")?;
        let row = rows
            .iter()
            .find(|r| r["position"]["id"] == eth)
            .context("position")?;
        Ok(row["shares"].clone())
    };
    let depositing = || -> Result<Value> { Ok(f.wallet_state(3, "fees")?["depositing"].clone()) };

    // Mined and on chain, but the receipt says it reverted.
    let script = Script {
        revert_receipts: true,
        ..Script::default()
    };
    let (failed, _) = proxied_raw_deposit(&f, script).await?;
    ensure!(failed.contains("stays saved"), "{failed}");
    assert_eq!(depositing()?[0]["nonce"], 0);
    assert_eq!(shares()?, E18.to_string());
    assert_eq!(depositing()?, Value::Null);

    // Held back, and replaced by the same deposit at a higher fee.
    let script = Script {
        withhold_sends: true,
        drop_send_answer: true,
        ..Script::default()
    };
    let (_, proxy) = proxied_raw_deposit(&f, script).await?;
    let mut replacement = held(&proxy).await?;
    replacement.max_priority_fee_per_gas += 1_000_000_000;
    replacement.max_fee_per_gas += 1_000_000_000;
    let signature = dev_signer(3)?.sign_transaction_sync(&mut replacement)?;
    let raw = Bytes::from(replacement.into_signed(signature).encoded_2718());
    let hash: B256 = f
        .rpc
        .request("eth_sendRawTransaction", json!([raw]))
        .await?;
    f.rpc.receipt(hash).await?;
    let saved = depositing()?[0]["tx"].clone();
    assert_ne!(saved, json!(hash));
    assert_eq!(saved, json!(keccak256(&proxy.script.lock().await.held[0])));
    assert_eq!(shares()?, (2 * E18).to_string());
    assert_eq!(depositing()?, Value::Null);

    // Held back, and its nonce taken by another transaction: kept a day, then forgotten.
    let script = Script {
        withhold_sends: true,
        drop_send_answer: true,
        ..Script::default()
    };
    let (_, proxy) = proxied_raw_deposit(&f, script).await?;
    let nonce = held(&proxy).await?.nonce;
    let sender = dev_signer(3)?;
    f.rpc
        .send_data(
            &sender,
            CHAIN,
            TxKind::Call(sender.address()),
            Bytes::new(),
            U256::ZERO,
        )
        .await?;
    assert_eq!(shares()?, (2 * E18).to_string());
    let kept = depositing()?;
    assert_eq!(kept[0]["nonce"], nonce, "{kept}");
    assert_eq!(kept[0]["sender"], json!(sender.address()), "{kept}");
    ensure!(kept[0]["used"].is_u64(), "{kept}");
    let _: Value = f
        .rpc
        .request("evm_increaseTime", json!([86_400 + 60]))
        .await?;
    let _: Value = f.rpc.request("evm_mine", json!([])).await?;
    assert_eq!(shares()?, (2 * E18).to_string());
    assert_eq!(depositing()?, Value::Null);
    assert_eq!(f.eth_balance(f.pool).await?, U256::from(2 * E18));
    Ok(())
}
