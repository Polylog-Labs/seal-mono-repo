//! One foreground command, three independent service processes. Each child loads exactly one
//! environment. A private Unix socket carries the preflight result and stays open for shutdown.
use super::{priority, standalone::StartupFailure};
use crate::{config::Config, storage::db, transport::rpc::Rpc};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet, env, fs, net::SocketAddr, os::unix::fs::PermissionsExt, path::PathBuf,
    process::Stdio, time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    process::{Child, Command},
    task::JoinSet,
    time,
};

const NETWORKS: [(&str, u64); 3] = [("ethereum", 1), ("base", 8453), ("sepolia", 11155111)];
const USAGE: StartupFailure = StartupFailure(
    "Use check-all DIRECTORY or run-all DIRECTORY [--testnet|--testnet-if-supported] [--subsidize]. Supply ethereum.env, base.env and sepolia.env in DIRECTORY.",
);

/// Only local resource identities cross the socket. No RPC endpoint, key or connection string
/// is sent back to the supervisor or printed.
#[derive(Serialize, Deserialize, PartialEq, Eq)]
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
    fn current(config: &Config) -> Result<Self> {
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
            !databases.is_empty(),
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

pub(crate) struct Worker {
    pub chain: u64,
    pub directory: PathBuf,
}

impl Worker {
    /// All three workers reach this barrier before any one may open its journal or sign.
    pub async fn ready(&self, config: &Config) -> Result<Option<UnixStream>> {
        ensure!(
            self.chain == config.chain_id,
            StartupFailure("Wrong chain for this worker.")
        );
        Rpc::new().context(StartupFailure("Check the network's SEAL_RPC_URL."))?;
        let resources = Resources::current(config).context(StartupFailure(
            "Check this worker's SEAL_BIND, database URLs, state directory and public origin.",
        ))?;
        priority::join(self.directory.join("priority"), self.chain)?;
        let mut control = UnixStream::connect(self.directory.join(self.chain.to_string())).await?;
        control.write_all(&serde_json::to_vec(&resources)?).await?;
        control.shutdown().await?;
        let mut start = [0u8; 1];
        if control.read(&mut start).await? == 0 {
            return Ok(None); // check-all or a sibling's failed preflight
        }
        ensure!(start == [1], "Invalid supervisor command");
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
    chain: u64,
    runtime: PathBuf,
    flags: Vec<String>,
}

struct Service {
    child: Child,
    control: UnixStream,
    resources: Resources,
}

impl Launch {
    fn command(&self) -> Command {
        let mut command = Command::new(&self.executable);
        command.env_clear().stdin(Stdio::null()).kill_on_drop(true);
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
            .arg("network-worker")
            .arg(self.chain.to_string())
            .arg(&self.runtime);
        if self.chain == 11155111 {
            command.args(&self.flags);
        }
        command
    }

    async fn prepare(&self) -> Result<Service> {
        let socket = self.runtime.join(self.chain.to_string());
        if socket.try_exists()? {
            fs::remove_file(&socket)?;
        }
        let listener = UnixListener::bind(&socket)?;
        let mut child = self.command().spawn()?;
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

pub(crate) async fn supervise(mut args: impl Iterator<Item = String>, check: bool) -> Result<()> {
    let directory = PathBuf::from(args.next().context(USAGE)?);
    let flags = args.collect::<Vec<_>>();
    super::standalone::RunOptions::parse(flags.iter().cloned(), None)?;
    let runtime = tempfile::Builder::new()
        .prefix("seal-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in("/tmp")?;
    fs::File::create_new(runtime.path().join("priority"))?;
    let mut workers: Vec<(Launch, Service)> = Vec::new();
    for (name, chain) in NETWORKS {
        let launch = Launch {
            executable: env::current_exe()?,
            env_file: directory.join(format!("{name}.env")),
            chain,
            runtime: runtime.path().to_path_buf(),
            flags: flags.clone(),
        };
        eprintln!("Checking {name} configuration");
        let service = launch.prepare().await?;
        for (_, other) in &workers {
            service.resources.distinct(&other.resources)?;
        }
        eprintln!("{name} chain {chain} on {}", service.resources.bind);
        workers.push((launch, service));
    }
    if check {
        for (_, worker) in workers {
            worker.drain().await;
        }
        println!("All three local configurations passed. No networks started.");
        return Ok(());
    }
    // A failed Sepolia RPC must not take the two production workers down. Recheck an exited
    // worker before restarting it, requiring the same resources selected at startup.
    let (stop, stopping) = tokio::sync::watch::channel(false);
    let mut tasks = JoinSet::new();
    for (launch, mut worker) in workers {
        let mut stopping = stopping.clone();
        tasks.spawn(async move {
            let mut delay = 1;
            loop {
                if worker.control.write_all(&[1]).await.is_ok() {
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
                        && next.resources == worker.resources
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
