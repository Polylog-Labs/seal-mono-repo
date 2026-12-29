//! The `reset` command itself, on a disposable instance with no database.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{Read, Write},
    net::TcpListener,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::atomic::{AtomicU64, Ordering},
};

const POOL: &str = "0x0000000000000000000000000000000000000100";

struct Instance {
    root: PathBuf,
    run: PathBuf,
    bind: String,
}

impl Instance {
    fn create() -> Self {
        Self::on_chain(11155111)
    }

    fn on_chain(chain_id: u64) -> Self {
        let root = env::temp_dir().join(format!("seal-reset-cli-{}", rand::random::<u64>()));
        let run = root.join("deployment");
        fs::create_dir_all(&run).unwrap();
        let (catalog, usdc) = match chain_id {
            1 => (
                "mainnet-config.json",
                "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
            ),
            11155111 => (
                "testnet-config.json",
                "0x0000000000000000000000000000000000000aaa",
            ),
            _ => panic!("Unsupported fixture chain {chain_id}"),
        };
        let hashes = json!({POOL:format!("0x{}", "ab".repeat(32))});
        let mut deployment = json!({
            "version":1,"chainId":chain_id,"local":false,
            "rpcUrl":"http://127.0.0.1:1",
            "sealPool":{"chainId":chain_id,"pool":POOL,"deploymentBlock":7,
                "weth":"0x0000000000000000000000000000000000000eee",
                "positions":[{"id":format!("0x{:0>64}", &usdc[2..]),"token":usdc,"symbol":"USDC","decimals":6,"mode":"idle"}]}
        });
        if chain_id == 1 {
            deployment["pool"] = json!(POOL);
            deployment["codeHashes"] = hashes.clone();
            deployment["sealPool"]["codeHashes"] = hashes.clone();
        }
        fs::write(run.join(catalog), deployment.to_string()).unwrap();
        fs::write(
            run.join("relayer-pins.json"),
            json!({"version":1,"chainId":chain_id,"pool":POOL,"codeHashes":hashes}).to_string(),
        )
        .unwrap();
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let instance = Self {
            root,
            run,
            bind: format!("127.0.0.1:{port}"),
        };
        let created = instance.command(&["init"]).output().unwrap();
        assert!(created.status.success(), "{}", text(&created));
        instance
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_seal-intent-service"));
        command
            .args(args)
            .current_dir(&self.root)
            .env("SEAL_DEPLOYMENT_RUN", &self.run)
            .env_remove("SEAL_TESTNET_RUN")
            .env("HOME", &self.root)
            .env("SEAL_BIND", &self.bind)
            .stdin(Stdio::null());
        for name in [
            "SEAL_DATABASE_URL",
            "SEAL_TRANSFER_DATABASE_URL",
            "SEAL_RELAYER_ORIGIN",
            "SEAL_MAKER_CONFIG",
        ] {
            command.env_remove(name);
        }
        command
    }

    fn reset(&self, args: &[&str]) -> Output {
        self.command(&[&["--env", ".env", "reset"], args].concat())
            .output()
            .unwrap()
    }

    fn values(&self) -> BTreeMap<String, String> {
        dotenvy::from_path_iter(self.root.join(".env"))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn config(&self) -> Value {
        serde_json::from_slice(&fs::read(&self.values()["SEAL_RELAYER_CONFIG"]).unwrap()).unwrap()
    }

    /// A journal holding `records` and `repair`, with the RPC that gives `answers` by method.
    fn journal(
        &self,
        records: Value,
        repair: Value,
        answers: impl Fn(&str) -> Value + Send + 'static,
    ) {
        let values = self.values();
        let config = self.config();
        let identity = format!(
            "{}:{}:{}",
            config["chainId"],
            POOL,
            config["executor"].as_str().unwrap().to_lowercase()
        );
        let data =
            json!({"version":1,"identity":identity,"nextNonce":1,"nonceRepair":repair,"budgets":{},
            "records":records,"feeNotes":{}})
            .to_string();
        let key: [u8; 32] = hex::decode(values["SEAL_JOURNAL_KEY"].trim_start_matches("0x"))
            .unwrap()
            .try_into()
            .unwrap();
        let mut tag = [0; 16];
        let sealed = openssl::symm::encrypt_aead(
            openssl::symm::Cipher::aes_256_gcm(),
            &key,
            Some(&[7; 12]),
            identity.as_bytes(),
            data.as_bytes(),
            &mut tag,
        )
        .unwrap();
        let journal = &values["SEAL_JOURNAL_PATH"];
        fs::write(journal, [&[7; 12][..], &tag, &sealed].concat()).unwrap();
        fs::set_permissions(journal, fs::Permissions::from_mode(0o600)).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut request = Vec::new();
                let mut chunk = [0; 4096];
                while !String::from_utf8_lossy(&request).contains("\r\n\r\n{")
                    || !request.ends_with(b"}")
                {
                    match stream.read(&mut chunk) {
                        Ok(read) if read > 0 => request.extend(&chunk[..read]),
                        _ => break,
                    }
                }
                let request = String::from_utf8_lossy(&request);
                let query: Value =
                    serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap_or("null"))
                        .unwrap_or_default();
                let body = json!({"jsonrpc":"2.0","id":query["id"],
                    "result":answers(query["method"].as_str().unwrap_or_default())})
                .to_string();
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        let env_file = self.root.join(".env");
        let kept: String = fs::read_to_string(&env_file)
            .unwrap()
            .lines()
            .filter(|line| !line.starts_with("SEAL_RPC_URL"))
            .map(|line| format!("{line}\n"))
            .collect();
        fs::write(&env_file, format!("{kept}SEAL_RPC_URL='{url}'\n")).unwrap();
    }

    /// Where a running service holds this executor's lock.
    fn lock(&self) -> PathBuf {
        let config = self.config();
        let id = format!(
            "{}:{}",
            config["chainId"],
            config["executor"].as_str().unwrap().to_lowercase()
        );
        self.root
            .join(".config/seal/locks")
            .join(format!("{}.lock", hex::encode(Sha256::digest(id))))
    }

    fn edit_config(&self, edit: impl Fn(&mut Value)) {
        let mut config = self.config();
        edit(&mut config);
        fs::write(&self.values()["SEAL_RELAYER_CONFIG"], config.to_string()).unwrap();
    }
}

impl Drop for Instance {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn text(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

/// Every file but the executor's lock, which every command creates and holds.
fn snapshot(directory: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = BTreeMap::new();
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if path.ends_with(".config") {
            continue;
        }
        if path.is_dir() {
            found.extend(snapshot(&path));
        } else {
            found.insert(path.clone(), fs::read(&path).unwrap());
        }
    }
    found
}

/// The pool an earlier release's configuration was saved for: `run` moves it to `POOL`.
const EARLIER_POOL: &str = "0x0000000000000000000000000000000000000200";
/// A fee spending key of the BN254 pool's release: one decimal element of its scalar field.
const BN254_SPEND_KEY: &str = "4242424242424242424242424242424242424242424242424242424242424242";

impl Instance {
    fn prepare(&self) -> Output {
        self.command(&["--env", ".env", "prepare-run"])
            .output()
            .unwrap()
    }

    /// The environment with `edit` applied to its `KEY=value` lines.
    fn edit_env(&self, edit: impl Fn(&mut BTreeMap<String, String>)) {
        let mut values = self.values();
        edit(&mut values);
        let text: String = values
            .iter()
            .map(|(key, value)| format!("{key}='{value}'\n"))
            .collect();
        fs::write(self.root.join(".env"), text).unwrap();
    }

    /// The private environment and configuration the X-Wing release of the BN254 pool (`main` at
    /// 0f6eb269) wrote: one BN254 element as the fee spending key, a fee viewing seed, and a
    /// configuration saved for that release's pool with its fee precommitment and scope.
    fn as_bn254_release(&self) {
        self.edit_env(|values| {
            values.insert("SEAL_FEE_SPEND_KEY".into(), BN254_SPEND_KEY.into());
            values.insert("SEAL_FEE_VIEWING_SEED".into(), "cd".repeat(32));
        });
        self.edit_config(|config| {
            config["pool"] = json!(EARLIER_POOL);
            config["feePrecommitment"] = json!("123456789");
            config["scope"] = json!("987654321");
        });
    }

    fn backup(&self) -> Option<PathBuf> {
        let journal = PathBuf::from(&self.values()["SEAL_JOURNAL_PATH"]);
        fs::read_dir(journal.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path.to_string_lossy().contains("reset-backup-"))
    }

    /// `run` gets past its keys and the configuration's move to `POOL`, up to the RPC this test
    /// does not have.
    fn assert_starts(&self) {
        self.edit_env(|values| {
            values.insert(
                "SEAL_DATABASE_URL".into(),
                "postgresql://u:p@127.0.0.1:1/db?sslmode=require".into(),
            );
        });
        let run = self.command(&["--env", ".env", "run"]).output().unwrap();
        assert!(
            text(&run).contains("Cannot read the blockchain head"),
            "{}",
            text(&run)
        );
    }
}

#[test]
fn prepare_run_upgrades_legacy_sepolia_without_input() {
    let instance = Instance::create();
    let env = instance.root.join(".env");
    let legacy: String = fs::read_to_string(&env)
        .unwrap()
        .lines()
        .filter(|line| {
            !line.starts_with("SEAL_SUBMISSION_SEED=") && !line.starts_with("SEAL_FEE_SPEND_KEY=")
        })
        .map(|line| format!("{line}\n"))
        .collect();
    let old_secret = "ab".repeat(32);
    fs::write(
        &env,
        format!("{legacy}SEAL_SUBMISSION_PRIVATE_KEY='{old_secret}'\nSEAL_FEE_VIEWING_PRIVATE_KEY='{old_secret}'\n"),
    )
    .unwrap();

    // A current configuration with missing seeds still needs its original seeds.
    let before = snapshot(&instance.root);
    let ignored = instance.prepare();
    assert!(ignored.status.success(), "{}", text(&ignored));
    assert_eq!(snapshot(&instance.root), before);

    instance.edit_config(|config| config["submissionKey"] = json!(format!("0x{old_secret}")));
    // The standard input is closed: nothing is asked.
    let finished = instance.prepare();
    assert!(finished.status.success(), "{}", text(&finished));
    assert!(!text(&finished).contains("Type the pool address"));
    assert!(text(&finished).contains("a release before X-Wing encryption"));
    let backup = instance.backup().unwrap();
    assert!(text(&finished).to_lowercase().contains(&format!(
        "upgraded this sepolia relayer: its account and note data were dropped, its submission and fee keys replaced, and executor {}",
        instance.config()["executor"].as_str().unwrap().to_lowercase()
    )));
    assert!(text(&finished).contains(&backup.display().to_string()));
    let values = instance.values();
    assert_eq!(values["SEAL_SUBMISSION_SEED"].len(), 64);
    assert_eq!(values["SEAL_FEE_SPEND_KEY"].split(',').count(), 8);
    // The X25519 secrets are left only in the backup, and no fee viewing seed is created.
    for superseded in [
        "SEAL_SUBMISSION_PRIVATE_KEY",
        "SEAL_FEE_VIEWING_PRIVATE_KEY",
        "SEAL_FEE_VIEWING_SEED",
    ] {
        assert!(!values.contains_key(superseded), "{superseded}");
    }
    assert!(instance.config()["submissionKey"].as_str().unwrap().len() > 2000);

    let after = snapshot(&instance.root);
    let again = instance.prepare();
    assert!(again.status.success(), "{}", text(&again));
    assert!(text(&again).is_empty(), "{}", text(&again));
    assert_eq!(snapshot(&instance.root), after);
}

#[test]
fn prepare_run_upgrades_the_bn254_release_on_sepolia_without_input() {
    let instance = Instance::create();
    instance.as_bn254_release();
    let previous = instance.values();
    let previous_text = fs::read_to_string(instance.root.join(".env")).unwrap();
    let journal = PathBuf::from(&previous["SEAL_JOURNAL_PATH"]);
    let maker = journal.with_file_name("maker");
    fs::create_dir_all(maker.join("proof-profiles")).unwrap();
    fs::write(maker.join("account.key"), "earlier maker key").unwrap();
    fs::write(maker.join("proof-profiles/profile"), "public").unwrap();
    let executor = instance.config()["executor"].clone();

    let done = instance.prepare();
    assert!(done.status.success(), "{}", text(&done));
    let output = text(&done);
    assert!(!output.contains("Type the pool address"), "{output}");
    assert!(
        output.contains("one BN254 element in SEAL_FEE_SPEND_KEY"),
        "{output}"
    );
    assert!(output.contains(&format!("pool {EARLIER_POOL}")), "{output}");
    let backup = instance.backup().unwrap();
    assert!(
        output.to_lowercase().contains(&format!(
            "executor {} kept with its nonce and daily spending",
            executor.as_str().unwrap().to_lowercase()
        )),
        "{output}"
    );
    assert!(output.contains(&backup.display().to_string()), "{output}");
    for (name, value) in &previous {
        let secret = ["_KEY", "_SEED"].iter().any(|kind| name.ends_with(kind));
        assert!(!secret || !output.contains(value.as_str()), "{name}");
    }
    assert!(!journal.with_file_name("reset.pending").exists());

    // New keys in this release's form; the executor, its journal key and every other entry stay.
    let values = instance.values();
    assert_eq!(values["SEAL_FEE_SPEND_KEY"].split(',').count(), 8);
    assert_ne!(
        values["SEAL_SUBMISSION_SEED"],
        previous["SEAL_SUBMISSION_SEED"]
    );
    assert!(!values.contains_key("SEAL_FEE_VIEWING_SEED"));
    for (name, value) in &previous {
        if ![
            "SEAL_FEE_SPEND_KEY",
            "SEAL_SUBMISSION_SEED",
            "SEAL_FEE_VIEWING_SEED",
        ]
        .contains(&name.as_str())
        {
            assert_eq!(values.get(name), Some(value), "{name}");
        }
    }
    assert_eq!(
        fs::read_to_string(backup.join("private.env")).unwrap(),
        previous_text
    );
    // The earlier maker's files are in the backup; its public proof profiles stay.
    assert_eq!(
        fs::read_to_string(backup.join("maker/account.key")).unwrap(),
        "earlier maker key"
    );
    assert!(!maker.join("account.key").exists());
    assert!(maker.join("proof-profiles/profile").exists());
    let config = instance.config();
    assert_eq!(config["executor"], executor);
    assert!(config["submissionKey"].as_str().unwrap().len() > 2000);

    // A second `make run` changes nothing.
    let after = snapshot(&instance.root);
    let again = instance.prepare();
    assert!(again.status.success(), "{}", text(&again));
    assert!(text(&again).is_empty(), "{}", text(&again));
    assert_eq!(snapshot(&instance.root), after);

    instance.assert_starts();
}

/// Only an environment with exactly the earlier release's keys, beside that release's
/// configuration, is reset; anything else is left for `run` to refuse.
#[test]
fn prepare_run_leaves_current_damaged_and_other_chain_environments_alone() {
    let instance = Instance::create();
    // This release's own environment.
    let before = snapshot(&instance.root);
    let current = instance.prepare();
    assert!(current.status.success(), "{}", text(&current));
    assert!(text(&current).is_empty(), "{}", text(&current));
    assert_eq!(snapshot(&instance.root), before);

    instance.as_bn254_release();
    let seed = instance.values()["SEAL_SUBMISSION_SEED"].clone();
    let order = "21888242871839275222246405745257275088548364400416034343698204186575808495617";
    type Edit = Box<dyn Fn(&Instance)>;
    let env_edit = |key: &'static str, value: Option<String>| -> Edit {
        Box::new(move |instance: &Instance| {
            instance.edit_env(|values| match &value {
                Some(value) => {
                    values.insert(key.into(), value.clone());
                }
                None => {
                    values.remove(key);
                }
            })
        })
    };
    let cases: Vec<(&str, Edit)> = vec![
        (
            "a zero fee key",
            env_edit("SEAL_FEE_SPEND_KEY", Some("0".into())),
        ),
        (
            "a fee key at the BN254 order",
            env_edit("SEAL_FEE_SPEND_KEY", Some(order.into())),
        ),
        (
            "a fee key of three elements",
            env_edit("SEAL_FEE_SPEND_KEY", Some("1,2,3".into())),
        ),
        (
            "a hex fee key",
            env_edit("SEAL_FEE_SPEND_KEY", Some("0x2a".into())),
        ),
        ("no fee key", env_edit("SEAL_FEE_SPEND_KEY", None)),
        (
            "no fee viewing seed",
            env_edit("SEAL_FEE_VIEWING_SEED", None),
        ),
        (
            "a short fee viewing seed",
            env_edit("SEAL_FEE_VIEWING_SEED", Some("cd".repeat(31))),
        ),
        ("no submission seed", env_edit("SEAL_SUBMISSION_SEED", None)),
        (
            "another submission seed",
            env_edit("SEAL_SUBMISSION_SEED", Some("ef".repeat(32))),
        ),
        (
            "a configuration without the fee precommitment",
            Box::new(|instance: &Instance| {
                instance.edit_config(|config| {
                    config.as_object_mut().unwrap().remove("feePrecommitment");
                })
            }),
        ),
        (
            "another submission key in the configuration",
            Box::new(|instance: &Instance| {
                instance.edit_config(|config| config["submissionKey"] = json!("0x01"))
            }),
        ),
        (
            "Ethereum mainnet",
            Box::new(|instance: &Instance| {
                instance.edit_config(|config| {
                    config["chainId"] = json!(1);
                    config["subsidizeTestnetGas"] = json!(false);
                })
            }),
        ),
    ];
    let env_file = instance.root.join(".env");
    let config_file = PathBuf::from(&instance.values()["SEAL_RELAYER_CONFIG"]);
    let (env_text, config_text) = (
        fs::read(&env_file).unwrap(),
        fs::read(&config_file).unwrap(),
    );
    for (case, edit) in cases {
        fs::write(&env_file, &env_text).unwrap();
        fs::write(&config_file, &config_text).unwrap();
        assert_eq!(instance.values()["SEAL_SUBMISSION_SEED"], seed);
        edit(&instance);
        let before = snapshot(&instance.root);
        let left = instance.prepare();
        assert!(left.status.success(), "{case}: {}", text(&left));
        assert!(text(&left).is_empty(), "{case}: {}", text(&left));
        assert_eq!(snapshot(&instance.root), before, "{case}");
        assert!(instance.backup().is_none(), "{case}");
    }
}

/// An upgrade killed after it wrote its marker is finished by the next `make run` on Sepolia, into
/// the backup the marker names, and nowhere else.
#[test]
fn prepare_run_finishes_an_interrupted_sepolia_reset() {
    let instance = Instance::create();
    instance.as_bn254_release();
    let journal = PathBuf::from(&instance.values()["SEAL_JOURNAL_PATH"]);
    let marker = journal.with_file_name("reset.pending");
    let name = "reset-backup-00112233445566aa";
    fs::write(&marker, name).unwrap();
    fs::set_permissions(&marker, fs::Permissions::from_mode(0o600)).unwrap();

    // Not on another chain: `run` keeps refusing until `make reset` finishes it there.
    let config_file = PathBuf::from(&instance.values()["SEAL_RELAYER_CONFIG"]);
    let sepolia = fs::read(&config_file).unwrap();
    instance.edit_config(|config| {
        config["chainId"] = json!(1);
        config["subsidizeTestnetGas"] = json!(false);
    });
    let before = snapshot(&instance.root);
    let left = instance.prepare();
    assert!(left.status.success(), "{}", text(&left));
    assert_eq!(snapshot(&instance.root), before);
    fs::write(&config_file, sepolia).unwrap();

    let done = instance.prepare();
    assert!(done.status.success(), "{}", text(&done));
    assert!(
        text(&done).contains("An earlier reset of this Sepolia relayer did not finish."),
        "{}",
        text(&done)
    );
    let backup = journal.with_file_name(name);
    assert_eq!(instance.backup(), Some(backup.clone()));
    assert!(text(&done).contains(&backup.display().to_string()));
    assert!(!marker.exists());
    assert_eq!(
        instance.values()["SEAL_FEE_SPEND_KEY"].split(',').count(),
        8
    );
    let after = snapshot(&instance.root);
    let again = instance.prepare();
    assert!(
        again.status.success() && text(&again).is_empty(),
        "{}",
        text(&again)
    );
    assert_eq!(snapshot(&instance.root), after);
    instance.assert_starts();
}

#[test]
fn reset_refuses_then_replaces_the_keys_of_an_environment_without_seeds() {
    let instance = Instance::create();
    // An environment that lacks the seed, and a configuration that lacks its public key.
    let env_file = instance.root.join(".env");
    let spend = instance.values()["SEAL_FEE_SPEND_KEY"].clone();
    let without: String = fs::read_to_string(&env_file)
        .unwrap()
        .lines()
        .filter(|line| !line.starts_with("SEAL_SUBMISSION_SEED"))
        .map(|line| format!("{line}\n"))
        .collect();
    fs::write(&env_file, &without).unwrap();
    instance.edit_config(|config| config["submissionKey"] = json!("0x01"));
    let journal = PathBuf::from(&instance.values()["SEAL_JOURNAL_PATH"]);
    let maker = journal.with_file_name("maker");
    fs::create_dir(&maker).unwrap();
    fs::write(maker.join("recovery-words.txt"), "private words").unwrap();
    let before = snapshot(&instance.root);

    let dry = instance.reset(&[]);
    assert!(dry.status.success(), "{}", text(&dry));
    assert!(text(&dry).contains("Dry run: nothing was dropped or replaced."));
    assert!(text(&dry).contains(&format!("pool {POOL}")));
    assert!(!text(&dry).contains("private words"));
    for (name, value) in instance.values() {
        let secret = ["_KEY", "_SEED"].iter().any(|kind| name.ends_with(kind));
        assert!(!secret || !text(&dry).contains(&value), "{name}");
    }
    assert_eq!(snapshot(&instance.root), before);

    for args in [
        &["--execute"][..],
        &["--execute", "--pool", &POOL.replace("100", "101")],
    ] {
        let refused = instance.reset(args);
        assert!(!refused.status.success());
        assert!(
            text(&refused).contains("not this service's pool address"),
            "{}",
            text(&refused)
        );
    }
    let lock = fs::File::options()
        .write(true)
        .open(instance.lock())
        .unwrap();
    lock.try_lock().unwrap();
    let before = snapshot(&instance.root);
    for args in [&[][..], &["--execute", "--pool", POOL]] {
        let refused = instance.reset(args);
        assert_eq!(refused.status.success(), args.is_empty());
        assert!(text(&refused).contains("The service or its hosted maker is running."));
    }
    drop(lock);
    let listener = TcpListener::bind(&instance.bind).unwrap();
    let refused = instance.reset(&["--execute", "--pool", POOL]);
    assert!(!refused.status.success() && text(&refused).contains("SEAL_BIND"));
    drop(listener);
    let wallet = maker.join("wallet.sqlite3.lock");
    let held = fs::File::create(&wallet).unwrap();
    held.try_lock().unwrap();
    let refused = instance.reset(&["--execute", "--pool", POOL]);
    assert!(!refused.status.success() && text(&refused).contains("maker wallet"));
    drop(held);
    fs::remove_file(wallet).unwrap();
    assert_eq!(snapshot(&instance.root), before);

    // The address typed on the standard input.
    let mut child = instance
        .command(&["--env", ".env", "reset", "--execute"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(child.stdin.take().unwrap(), "{POOL}").unwrap();
    let done = child.wait_with_output().unwrap();
    assert!(done.status.success(), "{}", text(&done));
    let backup = fs::read_dir(journal.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.to_string_lossy().contains("reset-backup-"))
        .unwrap();
    assert!(text(&done).contains(&backup.display().to_string()));
    assert_eq!(
        fs::read_to_string(backup.join("private.env")).unwrap(),
        without
    );
    assert_eq!(
        fs::read_to_string(backup.join("maker/recovery-words.txt")).unwrap(),
        "private words"
    );
    assert!(!maker.join("recovery-words.txt").exists());
    for (path, mode) in [
        ("", 0o700),
        ("private.env", 0o600),
        ("config.json", 0o600),
        ("maker", 0o700),
        ("maker/recovery-words.txt", 0o600),
    ] {
        let found = fs::metadata(backup.join(path))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(found, mode, "{path}");
    }
    // A new seed and fee spending key, neither printed, and the seed's X-Wing public key.
    let values = instance.values();
    assert_eq!(values["SEAL_SUBMISSION_SEED"].len(), 64);
    assert_eq!(values["SEAL_FEE_SPEND_KEY"].split(',').count(), 8);
    assert_ne!(values["SEAL_FEE_SPEND_KEY"], spend);
    for key in ["SEAL_SUBMISSION_SEED", "SEAL_FEE_SPEND_KEY"] {
        assert!(!text(&done).contains(&values[key]), "{key}");
    }
    assert!(!values.contains_key("SEAL_FEE_VIEWING_SEED"));
    let config = instance.config();
    assert!(config["submissionKey"].as_str().unwrap().len() > 2000);
    for field in ["feePrecommitment", "feeViewingPublicKey"] {
        assert!(config.get(field).is_none(), "{field}");
    }

    // It starts: past its keys and configuration, up to the RPC this test does not have.
    let database = ["SEAL_DATABASE_URL='postgresql://u:p@127.0.0.1:1/db?sslmode=require'\n"];
    let started = fs::read_to_string(&env_file)
        .unwrap()
        .lines()
        .filter(|line| !line.starts_with("SEAL_DATABASE_URL"))
        .map(|line| format!("{line}\n"))
        .chain(database.map(str::to_owned))
        .collect::<String>();
    fs::write(&env_file, started).unwrap();
    let run = instance
        .command(&["--env", ".env", "run"])
        .output()
        .unwrap();
    assert!(
        text(&run).contains("Cannot read the blockchain head"),
        "{}",
        text(&run)
    );

    // Nothing starts on a reset that did not finish.
    fs::write(journal.with_file_name("reset.pending"), "reset-backup-0").unwrap();
    for command in [
        &["run"][..],
        &["postgres"],
        &["setup"],
        &["set", "quoteSeconds=60"],
    ] {
        let refused = instance
            .command(&[&["--env", ".env"], command].concat())
            .output()
            .unwrap();
        assert!(!refused.status.success());
        assert!(
            text(&refused).contains("A reset did not finish."),
            "{command:?}: {}",
            text(&refused)
        );
    }
}

#[test]
fn a_sepolia_deployment_cannot_reset_a_mainnet_configuration() {
    let instance = Instance::create();
    instance.edit_config(|config| {
        config["chainId"] = json!(1);
        config["subsidizeTestnetGas"] = json!(false);
    });
    let before = snapshot(&instance.root);
    let refused = instance.reset(&["--execute", "--pool", POOL, "--mainnet"]);
    assert!(!refused.status.success());
    assert!(
        text(&refused).contains("Selected deployment must use the configured chain"),
        "{}",
        text(&refused)
    );
    assert_eq!(snapshot(&instance.root), before);
}

#[test]
fn mainnet_needs_its_own_flag() {
    let instance = Instance::on_chain(1);
    let before = snapshot(&instance.root);
    let executor = instance.config()["executor"].clone();
    let original = instance.values();
    let refused = instance.reset(&["--execute", "--pool", POOL]);
    assert!(!refused.status.success());
    assert!(
        text(&refused).contains("also needs --mainnet"),
        "{}",
        text(&refused)
    );
    assert_eq!(snapshot(&instance.root), before);
    let done = instance.reset(&["--execute", "--pool", POOL, "--mainnet"]);
    assert!(done.status.success(), "{}", text(&done));
    let after = instance.values();
    assert_eq!(instance.config()["chainId"], 1);
    assert_eq!(instance.config()["executor"], executor);
    for key in ["SEAL_SUBMISSION_SEED", "SEAL_FEE_SPEND_KEY"] {
        assert_ne!(original[key], after[key], "{key}");
    }
    assert!(instance.backup().is_some());
}

#[test]
fn a_signed_transaction_must_be_final_on_this_chain() {
    let instance = Instance::create();
    for (chain, reason) in [
        (
            "0xaa36a7",
            "Signed transaction 0xsigned of request one is not shown to be final.",
        ),
        ("0x1", "The RPC does not answer for this chain"),
    ] {
        let record = json!({"digest":"d","state":"signed","deadline":9999999999u64,"nullifiers":[],
            "signed":{"raw":"0x02"},"hash":"0xsigned","remote":true});
        instance.journal(json!({"one":record}), Value::Null, move |method| {
            json!((method == "eth_chainId").then_some(chain))
        });
        let before = snapshot(&instance.root);
        let refused = instance.reset(&["--execute", "--pool", POOL]);
        assert!(!refused.status.success());
        assert!(text(&refused).contains(reason), "{}", text(&refused));
        assert_eq!(snapshot(&instance.root), before);
    }
}

/// Final at the first look and not at the second, as after a reorganization.
#[test]
fn the_chain_is_asked_again_after_the_address_is_typed() {
    let instance = Instance::create();
    let looks = AtomicU64::new(0);
    instance.journal(
        json!({}),
        json!({"nonce":3,"hash":"0xrepair"}),
        move |method| match method {
            "eth_chainId" => json!("0xaa36a7"),
            "eth_getBlockByNumber" => json!({"number":"0x1"}),
            "eth_getTransactionCount" if looks.fetch_add(1, Ordering::Relaxed) == 0 => json!("0x4"),
            _ => json!("0x3"),
        },
    );
    let before = snapshot(&instance.root);
    let refused = instance.reset(&["--execute", "--pool", POOL]);
    assert!(!refused.status.success());
    assert!(
        text(&refused).contains("Nonce replacement 0xrepair is not final."),
        "{}",
        text(&refused)
    );
    assert!(text(&refused).contains("This run dropped and replaced nothing."));
    assert_eq!(snapshot(&instance.root), before);
}

#[test]
fn a_linked_configuration_is_not_replaced() {
    let instance = Instance::create();
    let config = PathBuf::from(&instance.values()["SEAL_RELAYER_CONFIG"]);
    let real = instance.root.join("real.json");
    fs::rename(&config, &real).unwrap();
    std::os::unix::fs::symlink(&real, &config).unwrap();
    let before = snapshot(&instance.root);
    let refused = instance.reset(&["--execute", "--pool", POOL]);
    assert!(!refused.status.success());
    assert!(
        text(&refused).contains("Refused: SEAL_RELAYER_CONFIG cannot be replaced"),
        "{}",
        text(&refused)
    );
    // Nothing changed, and no reset.pending.
    assert_eq!(snapshot(&instance.root), before);
    assert!(fs::symlink_metadata(&config).unwrap().is_symlink());
}

#[test]
#[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
fn postgres_with_another_session_is_not_reset() {
    let bin = PathBuf::from(
        env::var("SEAL_TEST_PG_BIN").unwrap_or("/opt/homebrew/opt/postgresql@17/bin".into()),
    );
    let instance = Instance::create();
    let created = instance
        .command(&["--env", ".env", "postgres"])
        .env("SEAL_PG_BIN", &bin)
        .output()
        .unwrap();
    assert!(created.status.success(), "{}", text(&created));
    let values = instance.values();
    let cluster = PathBuf::from(&values["SEAL_OWNED_POSTGRES"]);
    let port = fs::read_to_string(cluster.join("port")).unwrap();
    let control = |action: &[&str]| {
        let done = Command::new(bin.join("pg_ctl"))
            .arg("-D")
            .arg(cluster.join("data"))
            .args(["-w", "-m", "fast"])
            .args(action)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(done.success());
    };
    let options = format!(
        "-c listen_addresses=127.0.0.1 -c port={} -c unix_socket_directories= -c ssl=on -c ssl_cert_file={} -c ssl_key_file={}",
        port.trim(),
        cluster.join("server.crt").display(),
        cluster.join("server.key").display()
    );
    let log = cluster.join("test.log");
    control(&["-o", &options, "-l", &log.to_string_lossy(), "start"]);
    let mut session = Command::new(bin.join("psql"))
        .args([&values["SEAL_DATABASE_URL"], "-Atq"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = session.stdin.take().unwrap();
    writeln!(input, "SELECT 1;").unwrap();
    session
        .stdout
        .as_mut()
        .unwrap()
        .read_exact(&mut [0; 2])
        .unwrap();

    let reset = || {
        instance
            .command(&["--env", ".env", "reset", "--execute", "--pool", POOL])
            .env("SEAL_PG_BIN", &bin)
            .output()
            .unwrap()
    };
    let before = fs::read(instance.root.join(".env")).unwrap();
    let refused = reset();
    drop(input);
    session.wait().unwrap();
    let done = reset();
    control(&["stop"]);
    // Nor is a stopped one started under a service that is about to use it.
    let lock = fs::File::options()
        .write(true)
        .open(instance.lock())
        .unwrap();
    lock.try_lock().unwrap();
    let starting = instance
        .command(&["--env", ".env", "reset"])
        .env("SEAL_PG_BIN", &bin)
        .output()
        .unwrap();
    assert!(
        text(&starting).contains("The service is starting or stopping."),
        "{}",
        text(&starting)
    );
    assert!(!refused.status.success());
    assert!(
        text(&refused).contains("Refused: SEAL_DATABASE_URL: a session of role"),
        "{}",
        text(&refused)
    );
    assert!(done.status.success(), "{}", text(&done));
    assert_ne!(fs::read(instance.root.join(".env")).unwrap(), before);
}

/// `make run` calls `prepare-run` before `postgres` starts anything: the upgrade starts the
/// service's own stopped PostgreSQL to drop the data, and stops it again.
#[test]
#[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
fn prepare_run_upgrades_with_its_stopped_owned_postgres() {
    let bin = PathBuf::from(
        env::var("SEAL_TEST_PG_BIN").unwrap_or("/opt/homebrew/opt/postgresql@17/bin".into()),
    );
    let instance = Instance::create();
    let created = instance
        .command(&["--env", ".env", "postgres"])
        .env("SEAL_PG_BIN", &bin)
        .output()
        .unwrap();
    assert!(created.status.success(), "{}", text(&created));
    instance.as_bn254_release();
    let values = instance.values();
    let cluster = PathBuf::from(&values["SEAL_OWNED_POSTGRES"]);
    let data = cluster.join("data");
    let port = fs::read_to_string(cluster.join("port")).unwrap();
    let options = format!(
        "-c listen_addresses=127.0.0.1 -c port={} -c unix_socket_directories= -c ssl=on -c ssl_cert_file={} -c ssl_key_file={}",
        port.trim(),
        cluster.join("server.crt").display(),
        cluster.join("server.key").display()
    );
    let log = cluster.join("test.log");
    let control = |action: &[&str]| {
        Command::new(bin.join("pg_ctl"))
            .arg("-D")
            .arg(&data)
            .args([
                "-w",
                "-m",
                "fast",
                "-o",
                &options,
                "-l",
                &log.to_string_lossy(),
            ])
            .args(action)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
    };
    let sql = |query: &str| {
        let done = Command::new(bin.join("psql"))
            .args([&values["SEAL_DATABASE_URL"], "-Atqc", query])
            .output()
            .unwrap();
        assert!(done.status.success(), "{}", text(&done));
        String::from_utf8(done.stdout).unwrap().trim().to_owned()
    };
    assert!(control(&["start"]).success());
    sql("CREATE SCHEMA IF NOT EXISTS seal_book; CREATE TABLE seal_book.of_an_earlier_release(v int);
         INSERT INTO seal_book.of_an_earlier_release VALUES(1);
         CREATE SCHEMA other; CREATE TABLE other.kept(v int); INSERT INTO other.kept VALUES(1);");
    assert!(control(&["stop"]).success());

    let done = instance
        .command(&["--env", ".env", "prepare-run"])
        .env("SEAL_PG_BIN", &bin)
        .output()
        .unwrap();
    assert!(done.status.success(), "{}", text(&done));
    assert!(
        text(&done).contains("SEAL_DATABASE_URL: seal_book.of_an_earlier_release, 1 rows."),
        "{}",
        text(&done)
    );
    assert!(text(&done).contains("Upgraded this Sepolia relayer"));
    // Stopped again, as it was.
    assert_eq!(control(&["status"]).code(), Some(3));
    assert!(control(&["start"]).success());
    let left = sql(
        "SELECT to_regclass('seal_book.of_an_earlier_release') IS NULL, (SELECT count(*) FROM other.kept)",
    );
    assert!(control(&["stop"]).success());
    assert_eq!(left, "t|1");
}

#[test]
fn handover_requires_the_old_private_environment_stopped_writer_and_recoverable_journal() {
    let service = Instance::create();
    let command = |args: &[&str]| service.command(args).output().unwrap();
    let check = || command(&["--env", ".env", "check-handover"]);
    let message = |out: Output| {
        assert!(!out.status.success() && out.stdout.is_empty());
        let message = text(&out);
        for k in ["SEAL_JOURNAL_KEY", "SEAL_EXECUTOR_PRIVATE_KEY"] {
            assert!(!message.contains(&service.values()[k]));
        }
        assert!(!message.contains("fixture_password"));
        message
    };
    assert!(message(command(&["check-handover"])).contains("--env"));
    assert!(message(command(&["--env", ".env", "check-handover", "--execute"])).contains("--env"));
    service.edit_env(|values| {
        values.insert(
            "SEAL_DATABASE_URL".into(),
            "postgresql://test:fixture_password@127.0.0.1:1/db?sslmode=require".into(),
        );
    });
    let lock = service.lock();
    fs::create_dir_all(lock.parent().unwrap()).unwrap();
    fs::set_permissions(lock.parent().unwrap(), fs::Permissions::from_mode(0o700)).unwrap();
    let held = fs::File::create(&lock).unwrap();
    held.try_lock().unwrap();
    assert!(message(check()).contains("Stop the original executor"));
    drop(held);
    let before = snapshot(&service.root);
    assert!(message(check()).contains("Restore the original recovery journal"));
    assert_eq!(snapshot(&service.root), before);
    let journal = PathBuf::from(&service.values()["SEAL_JOURNAL_PATH"]);
    fs::write(&journal, "invalid").unwrap();
    assert!(message(check()).contains("authenticate"));
    for record in [
        json!({"state":"deferred"}),
        json!({"state":"rejected","signed":{"raw":"private_raw"},"completedAt":1}),
        json!({"state":"confirmed","followUp":{"state":"waiting"},"completedAt":1}),
    ] {
        let mut data = json!({"deadline":999,"remote":false,"digest":"fixture","nullifiers":[]});
        data.as_object_mut()
            .unwrap()
            .extend(record.as_object().unwrap().clone());
        service.journal(json!({"intent":data}), Value::Null, |_| {
            panic!("unexpected RPC call")
        });
        let before = snapshot(&service.root);
        let report = message(check());
        assert!(
            report.contains("original") && !report.contains("private_raw"),
            "{report}"
        );
        assert_eq!(snapshot(&service.root), before);
    }
    service.journal(json!({}), json!({"nonce":1}), |_| {
        panic!("unexpected RPC call")
    });
    assert!(message(check()).contains("nonce repair"));
    service.edit_env(|values| {
        values.remove("SEAL_JOURNAL_PATH");
    });
    let missing = service
        .command(&["--env", ".env", "check-handover"])
        .env("SEAL_JOURNAL_PATH", &journal)
        .output()
        .unwrap();
    assert!(message(missing).contains("complete original"));
}

#[test]
fn a_split_worker_preserves_its_settings_and_backs_up_a_complete_environment() {
    let instance = Instance::create();
    let original = instance.values();
    let read = |path: PathBuf| {
        dotenvy::from_path_iter(path)
            .unwrap()
            .map(Result::unwrap)
            .collect::<BTreeMap<_, _>>()
    };
    let mut short = String::from("SEAL_PRIVATE_FILE=sepolia.private.env\n");
    let mut private = String::new();
    for (name, value) in &original {
        let text = if matches!(
            name.as_str(),
            "SEAL_BIND" | "SEAL_RPC_URL" | "SEAL_DEPLOYMENT_RUN" | "SEAL_RELAYER_ORIGIN"
        ) {
            &mut short
        } else {
            &mut private
        };
        text.push_str(&format!("{name}='{value}'\n"));
    }
    for (name, text) in [("sepolia.env", &short), ("sepolia.private.env", &private)] {
        let path = instance.root.join(name);
        fs::write(&path, text).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let result = instance
        .command(&["--env", "sepolia.env", "reset", "--execute", "--pool", POOL])
        .output()
        .unwrap();
    assert!(result.status.success(), "{}", text(&result));
    assert!(fs::read_to_string(instance.root.join("sepolia.env")).unwrap() == short);
    let after = read(instance.root.join("sepolia.private.env"));
    assert!(after["SEAL_EXECUTOR_PRIVATE_KEY"] == original["SEAL_EXECUTOR_PRIVATE_KEY"]);
    assert!(after["SEAL_SUBMISSION_SEED"] != original["SEAL_SUBMISSION_SEED"]);
    assert!(read(instance.backup().unwrap().join("private.env")) == original);
}
