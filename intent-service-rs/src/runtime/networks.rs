//! One foreground command, three independent service processes. Each child loads exactly one
//! environment. A private Unix socket carries the preflight result and stays open for shutdown.
use super::{priority, standalone::StartupFailure};
use crate::{config::Config, storage::db, transport::rpc::Rpc};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    net::SocketAddr,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    process::{Child, Command},
    task::JoinSet,
    time,
};
use zeroize::Zeroizing;

mod bootstrap;
mod signers;

const NETWORKS: [(&str, u64); 3] = [("ethereum", 1), ("base", 8453), ("sepolia", 11155111)];
const START: [u8; 1] = [1];
const SAVE_ENV: [u8; 1] = [2];
const USAGE: StartupFailure = StartupFailure(
    "Use check-all DIRECTORY, simplify-env DIRECTORY or run-all DIRECTORY [--testnet|--testnet-if-supported] [--subsidize]. Supply ethereum.env, base.env and sepolia.env in DIRECTORY.",
);

/// Only the stock public RPC may use these backups for refused history reads.
/// A custom operator endpoint or an explicit empty list opts out.
pub(super) fn history_fallbacks(catalog: &serde_json::Value, selected: &str) -> Vec<&'static str> {
    let (default, candidates): (&str, &[&str]) = match catalog["chainId"].as_u64() {
        Some(1) => (
            "https://ethereum-rpc.publicnode.com",
            &[
                "https://rpc.flashbots.net",
                "https://mainnet.gateway.tenderly.co",
            ],
        ),
        Some(8453) => (
            "https://base-rpc.publicnode.com",
            &[
                "https://mainnet.base.org",
                "https://base.gateway.tenderly.co",
            ],
        ),
        _ => return vec![],
    };
    if catalog["local"] != false
        || catalog["rpcUrl"] != default
        || selected.strip_suffix('/').unwrap_or(selected) != default
    {
        return vec![];
    }
    // Older installations predate rpcFallbacks. Otherwise preserve the
    // operator's order, allowing only known destinations and no duplicates.
    let Some(urls) = catalog.get("rpcFallbacks") else {
        return candidates.to_vec();
    };
    let mut allowed = Vec::new();
    for url in urls.as_array().into_iter().flatten() {
        if let Some(&known) = candidates.iter().find(|&&candidate| url == candidate)
            && !allowed.contains(&known)
        {
            allowed.push(known);
        }
    }
    allowed
}

/// Only local resource identities cross the socket. No RPC endpoint, key or connection string
/// is sent back to the supervisor or printed.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Resources {
    bind: SocketAddr,
    config: PathBuf,
    state: PathBuf,
    databases: BTreeSet<[u8; 32]>,
    owned: Option<PathBuf>,
    origin: Option<String>,
    signers: BTreeSet<alloy::primitives::Address>,
    chain: u64,
}

fn database_id(url: &str) -> Result<[u8; 32]> {
    let settings = db::connection_config(url)?;
    let name = settings
        .get_dbname()
        .or(settings.get_user())
        .context("Database name")?;
    let ports = if settings.get_ports().is_empty() {
        &[5432][..]
    } else {
        settings.get_ports()
    };
    // Different credentials or TLS parameters do not make the same database independent.
    let hosts = settings
        .get_hosts()
        .iter()
        .map(|host| match host {
            tokio_postgres::config::Host::Tcp(name)
                if name.eq_ignore_ascii_case("localhost")
                    || matches!(name.as_str(), "127.0.0.1" | "::1") =>
            {
                "loopback".to_owned()
            }
            tokio_postgres::config::Host::Tcp(name) => {
                name.trim_end_matches('.').to_ascii_lowercase()
            }
            other => format!("{other:?}"),
        })
        .collect::<Vec<_>>();
    Ok(Sha256::digest(format!("{hosts:?}:{ports:?}:{name}")).into())
}

impl Resources {
    fn current(config: &Config, planned_database: bool) -> Result<Self> {
        let bind: SocketAddr = env::var("SEAL_BIND")?.parse()?;
        ensure!(
            bind.ip().is_loopback() && bind.port() >= 1024,
            StartupFailure("Set a distinct loopback SEAL_BIND for every network.")
        );
        let journal = PathBuf::from(env::var("SEAL_JOURNAL_PATH")?);
        let state = journal
            .parent()
            .context("Missing state directory")?
            .canonicalize()?;
        let mut databases = BTreeSet::new();
        for url in [
            Some(env::var("SEAL_DATABASE_URL")?),
            env::var("SEAL_TRANSFER_DATABASE_URL").ok(),
        ]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        {
            db::lazy_pool(&url)?;
            databases.insert(database_id(&url)?);
        }
        ensure!(
            planned_database || !databases.is_empty(),
            StartupFailure("Configure each worker's PostgreSQL first.")
        );
        let origin = env::var("SEAL_RELAYER_ORIGIN")
            .ok()
            .filter(|s| !s.is_empty())
            .map(|url| -> Result<String> {
                let parsed = reqwest::Url::parse(&url)?;
                ensure!(
                    parsed.scheme() == "https"
                        && parsed.host().is_some()
                        && parsed.username().is_empty()
                        && parsed.password().is_none()
                        && parsed.path() == "/"
                        && parsed.query().is_none()
                        && parsed.fragment().is_none(),
                    StartupFailure(
                        "Use a distinct HTTPS origin without credentials, query or path."
                    )
                );
                Ok(parsed.origin().ascii_serialization())
            })
            .transpose()?;
        let mut signers = BTreeSet::from([config.executor]);
        for name in [super::solver::KEY, super::treasury::KEY] {
            if let Some(key) = env::var(name).ok().filter(|s| !s.is_empty()) {
                let signer = key
                    .parse::<alloy::signers::local::Secp256k1Signer>()
                    .context(StartupFailure("Invalid solver or reserve key."))?;
                ensure!(
                    signers.insert(signer.address()),
                    StartupFailure("Use separate executor, solver and reserve accounts.")
                );
            }
        }
        Ok(Self {
            bind,
            state,
            databases,
            origin,
            config: fs::canonicalize(env::var("SEAL_RELAYER_CONFIG")?)?,
            owned: env::var_os(super::postgres::OWNED_VARIABLE)
                .map(fs::canonicalize)
                .transpose()?,
            signers,
            chain: config.chain_id,
        })
    }

    /// Whether a rechecked worker is the one that ran `before`. It may name more signers: its
    /// first run creates a missing solver or reserve key and saves it in its environment.
    fn resumes(&self, before: &Self) -> bool {
        let known = Self {
            signers: before.signers.clone(),
            ..self.clone()
        };
        before.signers.is_subset(&self.signers) && known == *before
    }

    fn distinct(&self, other: &Self) -> Result<()> {
        ensure!(
            self.chain != other.chain
                && self.bind != other.bind
                && self.config != other.config
                && self.state != other.state
                && self.databases.is_disjoint(&other.databases)
                && (self.owned.is_none() || self.owned != other.owned)
                && (self.origin.is_none() || self.origin != other.origin),
            StartupFailure(
                "Workers need separate bind addresses, public origins, configurations, state directories and databases."
            )
        );
        ensure!(
            self.signers.is_disjoint(&other.signers)
                || ![self.chain, other.chain].contains(&11155111),
            StartupFailure("Use dedicated Sepolia signers, separate from all production signers.")
        );
        Ok(())
    }
}

/// Accepts a rechecked worker with the resources it had, apart from keys it has created since.
/// Those are held to the same separation from every other network as at startup.
fn readmit(workers: &Mutex<BTreeMap<u64, Resources>>, next: &Resources) -> bool {
    let mut workers = workers.lock().expect("worker resources");
    let accepted = workers
        .get(&next.chain)
        .is_some_and(|before| next.resumes(before))
        && workers
            .values()
            .filter(|other| other.chain != next.chain)
            .all(|other| next.distinct(other).is_ok());
    if accepted {
        workers.insert(next.chain, next.clone());
    }
    accepted
}

pub(crate) async fn worker(
    path: &Path,
    chain: u64,
    directory: PathBuf,
    command: &str,
    mut options: super::standalone::RunOptions,
) -> Result<()> {
    let keys = signers::Keys::read(chain)?;
    let profile = bootstrap::profile(path, chain, &keys, command, &directory).await?;
    super::standalone::load_env(&profile.source)?;
    let source = profile.source.clone();
    options.worker = Some(Worker {
        chain,
        directory,
        simplify: command == "simplify-worker",
        priority: path.with_file_name(priority::FILE),
        profile,
        keys,
    });
    super::standalone::run(options, &source).await
}

pub(crate) struct Worker {
    priority: PathBuf,
    keys: signers::Keys,
    profile: bootstrap::Profile,
    pub chain: u64,
    pub simplify: bool,
    /// Holds the supervisor's socket until this worker has connected.
    pub directory: PathBuf,
}

impl Worker {
    pub(super) fn load_signers(&self, saved: &mut BTreeMap<String, String>) -> Result<()> {
        self.keys.apply(saved)
    }

    pub(super) fn environment(&self) -> &Path {
        &self.profile.destination
    }

    /// All three workers reach this barrier before any one may open its journal or sign.
    /// The priority file remains in the directory the three networks share.
    pub async fn ready(&mut self, config: &Config, env_file: &Path) -> Result<Option<UnixStream>> {
        ensure!(
            self.chain == config.chain_id,
            StartupFailure("Wrong chain for this worker.")
        );
        Rpc::new().context(StartupFailure("Check the network's SEAL_RPC_URL."))?;
        let resources =
            Resources::current(config, self.profile.preview()).context(StartupFailure(
                "Check this worker's SEAL_BIND, database URLs, state directory and public origin.",
            ))?;
        // Prepare in the worker. The supervisor never handles the contents of a wallet.
        let change = self
            .simplify
            .then(|| super::standalone::Simplification::prepare(env_file, config))
            .transpose()?;
        let mut control = UnixStream::connect(self.directory.join(self.chain.to_string())).await?;
        control.write_all(&serde_json::to_vec(&resources)?).await?;
        control.shutdown().await?;
        let mut action = [0u8; 1];
        if control.read(&mut action).await? == 0 {
            return Ok(None); // check-all or a sibling's failed preflight
        }
        if let Some(change) = change {
            ensure!(action == SAVE_ENV, "Invalid environment command");
            change.save()?;
            return Ok(None);
        }
        ensure!(action == START, "Invalid supervisor command");
        // After the barrier, so check-all leaves the directory as it found it.
        self.profile.publish()?;
        priority::join(self.priority.clone(), self.chain).context(StartupFailure(
            "Cannot open .priority in the networks directory. Check its owner.",
        ))?;
        Ok(Some(control))
    }
}

pub(super) async fn stopped(control: Option<UnixStream>) {
    match control {
        Some(mut control) => {
            let mut signal = [0; 1];
            let _ = control.read(&mut signal).await;
        }
        None => std::future::pending().await,
    }
}

struct Launch {
    executable: PathBuf,
    env_file: PathBuf,
    simplify: bool,
    check: bool,
    chain: u64,
    flags: Vec<String>,
    signers: Zeroizing<String>,
}

struct Service {
    child: Child,
    control: UnixStream,
    resources: Resources,
}

impl Launch {
    fn command(&self, runtime: &Path) -> Command {
        let mut command = Command::new(&self.executable);
        command.env_clear().stdin(Stdio::piped()).kill_on_drop(true);
        // In particular, never inherit another network's run selector, gas subsidy or keys.
        for name in [
            "HOME",
            "PATH",
            "TMPDIR",
            "SEAL_COMMIT",
            "RAYON_NUM_THREADS",
            "SEAL_MEASURED_GAS",
            "SEAL_CLI",
            "SEAL_BATCH_ROOT_KEY",
            "SEAL_STARK_BIN",
            "SEAL_PG_BIN",
            "SSL_CERT_DIR",
            "SSL_CERT_FILE",
        ] {
            if let Some(value) = env::var_os(name) {
                command.env(name, value);
            }
        }
        command
            .arg("--env")
            .arg(&self.env_file)
            .arg(if self.simplify {
                "simplify-worker"
            } else if self.check {
                "check-worker"
            } else {
                "network-worker"
            })
            .arg(self.chain.to_string())
            .arg(runtime);
        if self.chain == 11155111 {
            command.args(&self.flags);
        }
        command
    }

    async fn prepare(&self) -> Result<Service> {
        // Socket paths are short. The directory is needed only until the worker connects, so a
        // restart weeks later does not depend on one that /tmp cleaning has removed.
        let runtime = tempfile::Builder::new()
            .prefix("seal-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")?;
        let listener = UnixListener::bind(runtime.path().join(self.chain.to_string()))?;
        let mut child = self.command(runtime.path()).spawn()?;
        // Close stdin before waiting for the worker. Sepolia receives only EOF.
        child
            .stdin
            .take()
            .context("Worker input")?
            .write_all(self.signers.as_bytes())
            .await?;
        let (control, resources) = tokio::select! {
            _ = child.wait() => anyhow::bail!(StartupFailure("A worker failed its local checks. No networks started.")),
            accepted = time::timeout(Duration::from_secs(30), async {
                let (mut control, _) = listener.accept().await?;
                let mut message = Vec::new();
                (&mut control).take(65536).read_to_end(&mut message).await?;
                let resources: Resources = serde_json::from_slice(&message)?;
                ensure!(resources.chain == self.chain, "Worker chain mismatch");
                Ok::<_, anyhow::Error>((control, resources))
            }) => accepted.context(StartupFailure("Timed out waiting for worker configuration."))??,
        };
        Ok(Service {
            child,
            control,
            resources,
        })
    }
}

impl Service {
    async fn drain(mut self) {
        drop(self.control);
        if time::timeout(Duration::from_secs(12), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
}

pub(crate) async fn supervise(mut args: impl Iterator<Item = String>, command: &str) -> Result<()> {
    let directory = PathBuf::from(args.next().context(USAGE)?);
    let mut args = args.peekable();
    let mut keys = if args.next_if(|arg| arg == "--mainnet-keys-stdin").is_some() {
        signers::repository()?
    } else {
        BTreeMap::new()
    };
    let mut existing = 0;
    for (name, _) in NETWORKS {
        existing += usize::from(bootstrap::present(&directory.join(format!("{name}.env")))?);
    }
    ensure!(
        existing == NETWORKS.len()
            || (existing == 0
                && command != "simplify-env"
                && keys.contains_key(&1)
                && keys.contains_key(&8453)
                && (!directory.try_exists()? || fs::read_dir(&directory)?.next().is_none())),
        StartupFailure(
            "Restore all three worker files or use an empty INTENT_NETWORKS_DIR and provide executor and solver keys for Ethereum and Base."
        )
    );
    let flags = args.collect::<Vec<_>>();
    super::standalone::RunOptions::parse(flags.iter().cloned(), None)?;
    let mut workers: Vec<(Launch, Service)> = Vec::new();
    for (name, chain) in NETWORKS {
        let launch = Launch {
            executable: env::current_exe()?,
            env_file: directory.join(format!("{name}.env")),
            simplify: command == "simplify-env",
            check: command == "check-all",
            chain,
            flags: flags.clone(),
            signers: keys.remove(&chain).unwrap_or_default(),
        };
        eprintln!("Checking {name} configuration");
        // Let staged workers remove their unpublished files on an ordinary
        // preflight failure. Killing them here would leave a partial setup.
        let checked = match launch.prepare().await {
            Ok(service) => {
                let checks = workers
                    .iter()
                    .try_for_each(|(_, other)| service.resources.distinct(&other.resources));
                eprintln!("{name} chain {chain} on {}", service.resources.bind);
                workers.push((launch, service));
                checks
            }
            Err(error) => Err(error),
        };
        if let Err(error) = checked {
            for (_, worker) in workers {
                worker.drain().await;
            }
            return Err(error);
        }
    }
    if command == "simplify-env" {
        // All three have passed the normal checks and hold their executor locks. Never send
        // the start byte. Read each saved pair back through an ordinary check-only worker.
        for (mut launch, mut worker) in workers {
            worker.control.write_all(&SAVE_ENV).await?;
            ensure!(
                worker.child.wait().await?.success(),
                StartupFailure(
                    "Could not save all environments. Fix the error and rerun simplify-env."
                )
            );
            launch.simplify = false;
            let saved = launch.prepare().await?;
            ensure!(
                saved.resources == worker.resources,
                StartupFailure(
                    "Worker resources changed. Check the private files before starting."
                )
            );
            saved.drain().await;
        }
        println!(
            "Edit ethereum.env, base.env or sepolia.env. Back up each file and its .private.env companion. Keys unchanged. No networks started."
        );
        return Ok(());
    }
    if command == "check-all" {
        for (_, worker) in workers {
            worker.drain().await;
        }
        println!("All three local configurations passed. No networks started.");
        return Ok(());
    }
    ensure!(command == "run-all", USAGE);
    // A failed Sepolia RPC must not take the two production workers down. Recheck an exited
    // worker before restarting it, requiring the same resources selected at startup.
    let resources = Arc::new(Mutex::new(
        workers
            .iter()
            .map(|(_, worker)| (worker.resources.chain, worker.resources.clone()))
            .collect::<BTreeMap<_, _>>(),
    ));
    let (stop, stopping) = tokio::sync::watch::channel(false);
    let mut tasks = JoinSet::new();
    for (launch, mut worker) in workers {
        let mut stopping = stopping.clone();
        let resources = resources.clone();
        tasks.spawn(async move {
            let mut delay = 1;
            loop {
                if worker.control.write_all(&START).await.is_ok() {
                    let started = time::Instant::now();
                    tokio::select! {
                        _ = stopping.changed() => { worker.drain().await; return; }
                        _ = worker.child.wait() => {}
                    }
                    if started.elapsed() > Duration::from_secs(60) {
                        delay = 1;
                    }
                }
                loop {
                    eprintln!("chain {} stopped, rechecking in {delay}s", launch.chain);
                    tokio::select! {
                        _ = stopping.changed() => return,
                        _ = time::sleep(Duration::from_secs(delay)) => {}
                    }
                    delay = (delay * 2).min(60);
                    let next = tokio::select! {
                        _ = stopping.changed() => return,
                        result = launch.prepare() => result,
                    };
                    if let Ok(next) = next
                        && readmit(&resources, &next.resources)
                    {
                        worker = next;
                        break;
                    }
                    eprintln!(
                        "chain {} unavailable or its configuration changed",
                        launch.chain
                    );
                }
            }
        });
    }
    let failed = tokio::select! {
        _ = crate::shutdown() => false,
        _ = tasks.join_next() => true,
    };
    let _ = stop.send(true);
    while tasks.join_next().await.is_some() {}
    ensure!(
        !failed,
        StartupFailure("Network supervisor stopped unexpectedly.")
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy::primitives::Address;

    #[test]
    fn only_stock_ethereum_catalogs_can_use_the_archive_for_history() {
        let public = "https://ethereum-rpc.publicnode.com";
        let archive = "https://mainnet.gateway.tenderly.co";
        let mut catalog = serde_json::json!({"chainId":1,"local":false,"rpcUrl":public});
        let flashbots = "https://rpc.flashbots.net";
        assert_eq!(history_fallbacks(&catalog, public), [flashbots, archive]);
        catalog["rpcFallbacks"] = serde_json::json!([archive]);
        assert_eq!(
            history_fallbacks(&catalog, &format!("{public}/")),
            [archive]
        );
        catalog["rpcFallbacks"] = serde_json::json!([flashbots]);
        assert_eq!(history_fallbacks(&catalog, public), [flashbots]);
        catalog["rpcFallbacks"] = serde_json::json!([archive, flashbots, archive]);
        assert_eq!(history_fallbacks(&catalog, public), [archive, flashbots]);
        for selected in [
            "https://my-node.example",
            "https://ethereum-rpc.publicnode.com/project",
            "https://ethereum-rpc.publicnode.com?token=example",
            "http://127.0.0.1:8545",
            archive,
            flashbots,
        ] {
            assert!(history_fallbacks(&catalog, selected).is_empty());
        }
        for (field, value) in [
            ("local", serde_json::json!(true)),
            ("chainId", serde_json::json!(8453)),
            ("chainId", serde_json::json!(11155111)),
            ("rpcUrl", serde_json::json!("https://my-node.example")),
            ("rpcFallbacks", serde_json::json!([])),
            ("rpcFallbacks", serde_json::json!(["https://other.example"])),
        ] {
            let mut custom = catalog.clone();
            custom[field] = value;
            assert!(history_fallbacks(&custom, public).is_empty());
        }
    }

    #[test]
    fn base_receipt_fallback_is_limited_to_the_stock_mainnet_endpoint() {
        let public = "https://base-rpc.publicnode.com";
        let fallback = "https://base.gateway.tenderly.co";
        let mut catalog = serde_json::json!({"chainId":8453,"local":false,"rpcUrl":public});
        let base = "https://mainnet.base.org";
        assert_eq!(history_fallbacks(&catalog, public), [base, fallback]);
        assert!(history_fallbacks(&catalog, "https://my-node.example").is_empty());
        catalog["rpcFallbacks"] = serde_json::json!([fallback]);
        for selected in [public, "https://base-rpc.publicnode.com/"] {
            assert_eq!(history_fallbacks(&catalog, selected), [fallback]);
        }
        catalog["rpcFallbacks"] = serde_json::json!([base, "https://other.example"]);
        assert_eq!(history_fallbacks(&catalog, public), [base]);
        for selected in [
            base,
            fallback,
            "https://base-rpc.publicnode.com/project",
            "https://base-rpc.publicnode.com?token=example",
            "https://my-node.example",
        ] {
            assert!(history_fallbacks(&catalog, selected).is_empty());
        }
        for (field, value) in [
            ("local", serde_json::json!(true)),
            ("chainId", serde_json::json!(1)),
            ("chainId", serde_json::json!(11155111)),
            ("rpcUrl", serde_json::json!("https://my-node.example")),
            ("rpcFallbacks", serde_json::Value::Null),
            ("rpcFallbacks", serde_json::json!([])),
            ("rpcFallbacks", serde_json::json!(["https://other.example"])),
        ] {
            let mut custom = catalog.clone();
            custom[field] = value;
            assert!(history_fallbacks(&custom, public).is_empty());
        }
    }

    fn resources(chain: u64, signers: &[u8]) -> Resources {
        Resources {
            bind: SocketAddr::from(([127, 0, 0, 1], 8000 + (chain % 1000) as u16)),
            config: format!("/{chain}/relayer.json").into(),
            state: format!("/{chain}/state").into(),
            databases: BTreeSet::from([Sha256::digest(chain.to_string()).into()]),
            owned: None,
            origin: None,
            signers: signers
                .iter()
                .map(|n| Address::with_last_byte(*n))
                .collect(),
            chain,
        }
    }

    #[test]
    fn a_worker_restarts_with_the_keys_its_first_run_created_and_nothing_else_changed() {
        let (ethereum, sepolia) = (resources(1, &[1, 2]), resources(11155111, &[7]));
        let workers = Mutex::new(BTreeMap::from([(1, ethereum), (11155111, sepolia)]));
        // Unchanged, then with a reserve key created by the first run.
        assert!(readmit(&workers, &resources(1, &[1, 2])));
        assert!(readmit(&workers, &resources(1, &[1, 2, 3])));
        // The new key is part of the worker from then on.
        assert!(!readmit(&workers, &resources(1, &[1, 2])));
        // A key this network's sibling holds is refused, one created since startup included.
        assert!(!readmit(&workers, &resources(1, &[1, 2, 3, 7])));
        assert!(!readmit(&workers, &resources(11155111, &[7, 3])));
        assert!(readmit(&workers, &resources(11155111, &[7, 8])));
        // A replaced signer or any other changed resource is another worker.
        assert!(!readmit(&workers, &resources(1, &[1, 3, 4])));
        let mut moved = resources(1, &[1, 2, 3]);
        moved.state = "/elsewhere".into();
        assert!(!readmit(&workers, &moved));
        assert!(!readmit(&workers, &resources(8453, &[9])));
    }
}
