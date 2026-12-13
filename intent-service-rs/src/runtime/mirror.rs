//! A copy of the web app served by the service itself, optionally published as a Tor onion service.
//!
//! `SEAL_SITE_DIR` names a directory made by `make site`: the web
//! build in `site/`, and in `mirror.json` the response headers and rewrites the hosted app uses.
//! The site listens on loopback only (`SEAL_SITE_BIND`, default `127.0.0.1:8790`).
//!
//! Under `make run` the same listener also serves the relayer's API (`/relay/*`, `/archive/*`), so
//! the onion address is the app and its relayer on one origin. Everything on this listener is onion
//! traffic: tor gives no client address, so those requests share one budget of their own.
//!
//! With `SEAL_ONION=1` the service runs its own `tor`, which publishes that listener as an onion
//! service. Tor tells the listener each connection's circuit (`HiddenServiceExportCircuitID
//! haproxy`), so the API limits each circuit as a client of its own, inside the shared onion
//! budget; `SEAL_ONION_CIRCUITS=0` turns that off. With `SEAL_IPFS=1` it runs its own IPFS node (Kubo), which pins the site and offers it to
//! the IPFS network; the last few releases stay pinned. Both restart if they exit and stop with the
//! service, the way the service's own PostgreSQL does. Nothing about requests is logged.
//!
//! `make run` sets `SEAL_MIRROR=auto`: every relayer hosts the app unless its operator opts out.
//! The site is then the official release named by `releases/site/release.json` (or
//! `SEAL_SITE_CID`), fetched and checked by the IPFS node, else a local `make site` build. Tor and
//! IPFS run when they are installed and not turned off with `SEAL_ONION=0` or `SEAL_IPFS=0`. In this
//! mode the mirror starts beside the relayer, and a part that cannot start is logged and skipped.
//!
//! A published release is served only when the release signers approved it (`release`): with a
//! signer policy configured (`SEAL_RELEASE_SIGNERS`, else `release-signers.json` beside the
//! release record), its CID must be the one a manifest they signed names
//! (`SEAL_RELEASE_MANIFEST`, else `release-manifest.json` beside the record), at least `threshold`
//! of them signed it and none of their signatures is invalid; any other release is refused. With
//! neither signing file, the CID alone decides and the mirror logs a warning.

use std::{
    collections::BTreeMap,
    env,
    ffi::{OsStr, OsString},
    fs,
    future::Future,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
};
use serde::Deserialize;
use serde_json::json;
use tokio::{net::TcpListener, process::Command, task::JoinHandle, time};
use tower_http::services::{ServeDir, ServeFile};

use super::{direct, postgres, standalone::StartupFailure};
use crate::storage::journal::{private_dir, private_write};

mod release;

const SITE_DIR: &str = "SEAL_SITE_DIR";
const SITE_BIND: &str = "SEAL_SITE_BIND";
const ONION: &str = "SEAL_ONION";
const ONION_DIR: &str = "SEAL_ONION_DIR";
/// `1`: tor exports each connection's circuit to the site listener, for per-circuit limits.
const ONION_CIRCUITS: &str = "SEAL_ONION_CIRCUITS";
/// `1`: the onion service, and its key, live on another host whose tor forwards to this
/// service's site listener over a private network. No tor runs here.
const ONION_REMOTE: &str = "SEAL_ONION_REMOTE";
const TOR_BIN: &str = "SEAL_TOR_BIN";
const IPFS: &str = "SEAL_IPFS";
const IPFS_DIR: &str = "SEAL_IPFS_DIR";
const IPFS_BIN: &str = "SEAL_IPFS_BIN";
const DEFAULT_SITE_BIND: &str = "127.0.0.1:8790";
/// Kubo's control API and gateway stay on loopback; only its peer-to-peer port is public.
const IPFS_API: &str = "127.0.0.1:5101";
const IPFS_GATEWAY: &str = "127.0.0.1:8791";
/// Tor's client socket, inside the onion directory. It reaches onion addresses only, and lets
/// `/relay/checks` load the onion mirror the way a visitor would.
const ONION_SOCKS: &str = "socks";
/// Unix socket paths longer than this do not fit `sockaddr_un` on every platform.
const MAX_SOCKET_PATH: usize = 100;
/// Releases kept pinned, so links to a recent version keep working after an upgrade.
const IPFS_RELEASES: usize = 3;
/// The Go memory limit (`GOMEMLIMIT`) of the IPFS node, unless the service's own environment sets
/// one. Go collects garbage harder as the node nears it; with the settings below the node stays
/// well under it.
const IPFS_MEMORY_LIMIT: &str = "256MiB";
const FORMAT: &str = "seal-mirror-site";
const MIRROR: &str = "SEAL_MIRROR";
const SITE_CID: &str = "SEAL_SITE_CID";
const SITE_RELEASE: &str = "SEAL_SITE_RELEASE";
const SITE_LOCAL: &str = "SEAL_SITE_LOCAL";
/// The published release, relative to the working directory, when `SEAL_SITE_RELEASE` is unset.
const RELEASE_RECORD: &str = "releases/site/release.json";
/// Where `make site` packages the site, relative to the working directory.
const LOCAL_SITE: &str = ".local/site";
const RELEASE_FORMAT: &str = "seal-site-release";
/// How long the IPFS node may take to fetch a published release from the network.
const FETCH_TIMEOUT: Duration = Duration::from_secs(20 * 60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    format: String,
    version: u32,
    /// Headers every response carries, apart from the content security policy.
    headers: BTreeMap<String, String>,
    document_policy: String,
    /// Proof workers keep their own, stricter policy.
    worker_policy: String,
    worker_paths: Vec<String>,
    /// Paths served from another file, such as `/app` from `/index.html`.
    rewrites: Vec<Rewrite>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rewrite {
    source: String,
    destination: String,
}

/// A literal site path: no parent segments, queries or encoded characters.
fn literal(path: &str) -> bool {
    path.starts_with('/')
        && !path.split('/').any(|segment| segment == "..")
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(&b))
}

pub struct Site {
    root: PathBuf,
    manifest: Manifest,
    bind: SocketAddr,
}

fn site_bind() -> Result<SocketAddr> {
    env::var(SITE_BIND)
        .unwrap_or(DEFAULT_SITE_BIND.into())
        .parse::<SocketAddr>()
        .context(StartupFailure(
            "Invalid SEAL_SITE_BIND. Use a loopback address and port.",
        ))
}

impl Site {
    /// A site packaged by `make site`: the build in `site/`, its manifest beside it.
    fn open(directory: &Path, bind: SocketAddr) -> Result<Self> {
        let root = directory.join("site");
        // Serve the same policy as a second host retrieving this exact CID.
        let policy = fs::read(directory.join("mirror.json")).context(StartupFailure(
            "No mirror.json beside the site. Rebuild it with `make site`.",
        ))?;
        ensure!(
            fs::read(root.join("mirror.json")).is_ok_and(|file| file == policy),
            StartupFailure("The two copies of mirror.json must match. Rebuild with `make site`.")
        );
        Self::open_release(&root, bind)
    }

    /// A release fetched by its CID: the site directory itself, which carries its manifest.
    fn open_release(root: &Path, bind: SocketAddr) -> Result<Self> {
        check_site_tree(root, root).context(StartupFailure(
            "Unexpected link, special file or hidden entry in the mirror. Rebuild with `make site`.",
        ))?;
        ensure!(
            site_bind_allowed(bind, remote_onion(&environment)?),
            StartupFailure(
                "SEAL_SITE_BIND must be a loopback port of 1024 or above, or a private-network address with SEAL_ONION_REMOTE=1."
            )
        );
        let manifest: Manifest = serde_json::from_slice(
            &fs::read(root.join("mirror.json")).context(StartupFailure(
                "The site has no mirror.json. Run `make site` and point SEAL_SITE_DIR at its output.",
            ))?,
        )
        .context(StartupFailure("mirror.json is not a site manifest. Rebuild it with `make site`."))?;
        ensure!(
            manifest.format == FORMAT && manifest.version == 1,
            StartupFailure("mirror.json has an unsupported format. Rebuild it with `make site`.")
        );
        let site = Self {
            root: root.to_path_buf(),
            manifest,
            bind,
        };
        // Fail at start, not on the first request.
        let _ = site.router()?;
        Ok(site)
    }

    fn file(&self, path: &str) -> Result<PathBuf> {
        ensure!(
            literal(path),
            "mirror.json names an unsupported path: {path}"
        );
        let file = self.root.join(path.trim_start_matches('/'));
        ensure!(
            file.is_file(),
            "mirror.json names a file the site does not contain: {path}"
        );
        Ok(file)
    }

    fn headers(&self, policy: &str) -> Result<HeaderMap> {
        let mut headers = HeaderMap::new();
        for (name, value) in &self.manifest.headers {
            let name = HeaderName::try_from(name.as_str())?;
            ensure!(
                name != "content-security-policy",
                "mirror.json sets the content security policy outside its policy fields"
            );
            headers.insert(name, HeaderValue::try_from(value.as_str())?);
        }
        headers.insert(
            HeaderName::from_static("content-security-policy"),
            HeaderValue::try_from(policy)?,
        );
        Ok(headers)
    }

    fn router(&self) -> Result<Router> {
        let mut pages = Router::new();
        for rewrite in &self.manifest.rewrites {
            ensure!(
                literal(&rewrite.source),
                "Unsupported rewrite: {}",
                rewrite.source
            );
            pages = pages.route_service(
                &rewrite.source,
                ServeFile::new(self.file(&rewrite.destination)?),
            );
        }
        let pages = with_headers(
            pages.fallback_service(ServeDir::new(&self.root)),
            self.headers(&self.manifest.document_policy)?,
        );
        let mut workers = Router::new();
        for path in &self.manifest.worker_paths {
            workers = workers.route_service(path, ServeFile::new(self.file(path)?));
        }
        Ok(with_headers(workers, self.headers(&self.manifest.worker_policy)?).merge(pages))
    }
}

/// What a mirror without a relayer answers for the API, so the app sees at once that this origin
/// relays nothing and offers the wallet path.
fn no_relayer() -> Router {
    let answer = || async {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error":"This mirror runs no relayer."})),
        )
            .into_response()
    };
    Router::new()
        .route("/relay/{*rest}", any(answer))
        .route("/archive/{*rest}", any(answer))
        .route("/backup/{*rest}", any(answer))
}

/// The site, and on the same origin the relayer's API, or an answer that there is none.
fn served(site: Router, relayer: Option<Router>) -> Router {
    relayer.unwrap_or_else(no_relayer).merge(site)
}

fn with_headers(router: Router, headers: HeaderMap) -> Router {
    router.layer(axum::middleware::map_response(
        move |mut response: Response| {
            let headers = headers.clone();
            async move {
                for (name, value) in &headers {
                    response.headers_mut().insert(name, value.clone());
                }
                response
            }
        },
    ))
}

/// The service's own tor. Dropping it stops tor.
struct Onion {
    task: JoinHandle<()>,
    /// The onion address, without a scheme.
    host: String,
    socks: Option<PathBuf>,
}

impl Drop for Onion {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A private state directory: the named setting, else `name/` beside the recovery journal, else
/// `.local/name` in the working directory (a mirror run without a relayer has no journal).
fn state_directory(setting: &str, name: &str) -> Result<PathBuf> {
    if let Some(directory) = env::var_os(setting).filter(|value| !value.is_empty()) {
        return Ok(directory.into());
    }
    if let Some(parent) = env::var_os("SEAL_JOURNAL_PATH")
        .filter(|value| !value.is_empty())
        .and_then(|journal| Path::new(&journal).parent().map(Path::to_path_buf))
    {
        return Ok(parent.join(name));
    }
    Ok(env::current_dir()?.join(".local").join(name))
}

fn program(setting: &str, default: &str) -> PathBuf {
    env::var_os(setting)
        .filter(|value| !value.is_empty())
        .map_or_else(|| PathBuf::from(default), PathBuf::from)
}

/// The client socket for the onion self-check, when its path is short enough to bind.
fn socks_path(directory: &Path) -> Option<PathBuf> {
    let path = directory.join(ONION_SOCKS);
    (path.as_os_str().len() <= MAX_SOCKET_PATH).then_some(path)
}

fn torrc(
    directory: &Path,
    target: SocketAddr,
    proof_of_work: bool,
    circuits: bool,
) -> Result<String> {
    let path = |name: &str| -> Result<String> {
        let path = directory.join(name);
        let text = path
            .to_str()
            .context("The onion directory path is not valid UTF-8")?;
        ensure!(
            !text
                .chars()
                .any(|c| c.is_whitespace() || "\"\\#".contains(c)),
            StartupFailure("The onion directory path must not contain spaces, quotes or #.")
        );
        Ok(text.to_owned())
    };
    Ok(format!(
        "# Written by seal-intent-service on every start. Change the SEAL_* settings instead.\n\
         # service/hs_ed25519_secret_key is the onion address: back it up.\n\
         {}\n\
         DataDirectory {}\n\
         Log notice file {}\n\
         # Under a flood, tor drops circuits once this much data waits in its queues. Its own\n\
         # default is three quarters of the host's memory.\n\
         MaxMemInQueues 64 MB\n\
         HiddenServiceDir {}\n\
         HiddenServicePort 80 {target}\n{}{}",
        match socks_path(directory) {
            // Owner-only, like the directory it is in, and limited to onion addresses.
            Some(_) => format!("SocksPort unix:{} OnionTrafficOnly", path(ONION_SOCKS)?),
            None => "SocksPort 0".to_owned(),
        },
        path("data")?,
        path("tor.log")?,
        path("service")?,
        if proof_of_work {
            "# Under load, clients solve a small puzzle before connecting.\nHiddenServicePoWDefensesEnabled 1\n"
        } else {
            ""
        },
        if circuits {
            "# Each connection opens with a PROXY line naming its circuit, for per-circuit limits.\nHiddenServiceExportCircuitID haproxy\n"
        } else {
            ""
        }
    ))
}

/// Whether the onion service runs on another host (`SEAL_ONION_REMOTE=1`).
fn remote_onion(setting: &Settings) -> Result<bool> {
    match setting(ONION_REMOTE).as_deref() {
        None | Some("0") => Ok(false),
        Some("1") => Ok(true),
        _ => bail!(StartupFailure("SEAL_ONION_REMOTE must be 0 or 1.")),
    }
}

/// Where the site listener may bind: loopback, where this host's tor reaches it; with a remote
/// onion service, also a private-network address (RFC 1918, 100.64.0.0/10 as WireGuard and
/// Tailscale use, or an IPv6 unique-local address) that the onion host reaches. Never a public
/// or unspecified address, which would serve onion traffic to anyone.
fn site_bind_allowed(bind: SocketAddr, remote: bool) -> bool {
    use std::net::IpAddr;
    let private = match bind.ip() {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            ip.is_private() || (a == 100 && (64..128).contains(&b))
        }
        IpAddr::V6(ip) => (ip.segments()[0] & 0xfe00) == 0xfc00,
    };
    bind.port() >= 1024 && (bind.ip().is_loopback() || (remote && private))
}

/// Per-circuit limits are on unless `SEAL_ONION_CIRCUITS=0`: without them every Tor client shares
/// one budget, which one client can spend for all.
fn circuits_wanted(setting: &Settings) -> Result<bool> {
    match setting(ONION_CIRCUITS).as_deref() {
        Some("0") => Ok(false),
        None | Some("1") => Ok(true),
        _ => bail!(StartupFailure("SEAL_ONION_CIRCUITS must be 0 or 1.")),
    }
}

/// Runs a program to completion and returns its standard output.
async fn output(program: &Path, args: &[&OsStr], ipfs_repo: Option<&Path>) -> Result<String> {
    let mut command = Command::new(program);
    super::child::Helper::Mirror.prepare(command.as_std_mut());
    command
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(repo) = ipfs_repo {
        command.env("IPFS_PATH", repo);
    }
    let output = command.output().await?;
    ensure!(
        output.status.success(),
        "{} exited with {}",
        program.display(),
        output.status
    );
    Ok(String::from_utf8(output.stdout)?.trim().to_owned())
}

impl Onion {
    async fn start(target: SocketAddr, circuits: bool) -> Result<Self> {
        ensure!(
            !postgres::running_as_root(),
            StartupFailure(
                "Tor must not run as root. Run the service as a regular user to publish the onion mirror."
            )
        );
        let tor = program(TOR_BIN, "tor");
        let modules = output(&tor, &["--list-modules".as_ref()], None)
            .await
            .context(StartupFailure(
                "Cannot run tor. Install tor 0.4.8 or later, set SEAL_TOR_BIN, or set SEAL_ONION=0.",
            ))?;
        let proof_of_work = modules.lines().any(|line| line.trim() == "pow: yes");
        let directory = state_directory(ONION_DIR, "tor").context(StartupFailure(
            "Set SEAL_ONION_DIR to a private directory for tor.",
        ))?;
        for path in [
            &directory,
            &directory.join("data"),
            &directory.join("service"),
        ] {
            private_dir(path)?;
        }
        let config = directory.join("torrc");
        let _ = fs::remove_file(&config);
        private_write(
            &config,
            torrc(&directory, target, proof_of_work, circuits)?.as_bytes(),
        )?;
        output(&tor, &["--verify-config".as_ref(), "-f".as_ref(), config.as_os_str()], None)
            .await
            .context(StartupFailure(
                "Tor rejected its configuration. Run `tor --verify-config -f` on the torrc in the onion directory to see why.",
            ))?;
        if !proof_of_work {
            direct::log(
                "onion proof-of-work unavailable",
                json!({"reason":"this tor build lacks the pow module; the Tor Project's packages include it"}),
            );
        }
        let task = tokio::spawn(supervise(
            "tor",
            tor,
            vec!["-f".into(), config.into()],
            None,
        ));
        let hostname = directory.join("service/hostname");
        for _ in 0..300 {
            if let Ok(name) = fs::read_to_string(&hostname) {
                let host = name.trim().to_owned();
                direct::log(
                    "onion mirror ready",
                    json!({"address":format!("http://{host}"),"proofOfWork":proof_of_work}),
                );
                return Ok(Self {
                    task,
                    host,
                    socks: socks_path(&directory),
                });
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        task.abort();
        bail!(StartupFailure(
            "Tor did not create the onion address within 30 seconds. Inspect tor.log in the onion directory."
        ))
    }
}

/// The service's own IPFS node. Dropping it stops the node; the pins stay in its repository.
struct Ipfs {
    task: JoinHandle<()>,
    cid: String,
    node: Node,
}

impl Drop for Ipfs {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A loopback `host:port` as a multiaddress.
fn loopback_multiaddr(address: &str) -> String {
    format!(
        "/ip4/127.0.0.1/tcp/{}",
        address.rsplit(':').next().unwrap_or_default()
    )
}

/// Kubo settings written on every start, so a repository made by an older release gets them too.
/// They keep the node small enough for a 1 GB host, beside the relayer, PostgreSQL and tor, while
/// it still announces and serves the pinned site. Keys and values are those of Kubo v0.32.
fn ipfs_settings() -> Vec<(&'static str, serde_json::Value)> {
    vec![
        ("Addresses.API", json!(loopback_multiaddr(IPFS_API))),
        ("Addresses.Gateway", json!(loopback_multiaddr(IPFS_GATEWAY))),
        // A DHT client: it finds content and announces its own, and answers nobody else's queries.
        // The DHT's routing work for others is the largest cost of a default node.
        ("Routing.Type", json!("autoclient")),
        // Announce the pinned releases, every block of them, and nothing else.
        ("Reprovider.Strategy", json!("pinned")),
        // Services for other peers.
        ("AutoNAT.ServiceMode", json!("disabled")),
        ("Swarm.RelayService.Enabled", json!(false)),
        ("Swarm.DisableBandwidthMetrics", json!(true)),
        // The connection limits of Kubo's lowpower profile.
        ("Swarm.ConnMgr.Type", json!("basic")),
        ("Swarm.ConnMgr.LowWater", json!(20)),
        ("Swarm.ConnMgr.HighWater", json!(40)),
        ("Swarm.ConnMgr.GracePeriod", json!("1m")),
        // What libp2p may use for connections and streams. Kubo's default is half the host's RAM.
        ("Swarm.ResourceMgr.MaxMemory", json!("128MB")),
        // With `daemon --enable-gc`, unpinned blocks are removed once the store passes 90% of this.
        ("Datastore.StorageMax", json!("2GB")),
    ]
}

/// Adds `cid` as the newest release and returns the releases that fall out of the kept window.
fn rotate(releases: &mut Vec<String>, cid: &str) -> Vec<String> {
    releases.retain(|release| release != cid);
    releases.push(cid.to_owned());
    let excess = releases.len().saturating_sub(IPFS_RELEASES);
    releases.drain(..excess).collect()
}

impl Ipfs {
    /// Starts the node and waits for its control API. It pins nothing yet.
    async fn launch() -> Result<Self> {
        let ipfs = program(IPFS_BIN, "ipfs");
        let repo = state_directory(IPFS_DIR, "ipfs").context(StartupFailure(
            "Set SEAL_IPFS_DIR to a private directory for the IPFS node.",
        ))?;
        let node = Node {
            program: ipfs.clone(),
            repo: repo.clone(),
        };
        node.run(&["version"]).await.context(StartupFailure(
            "Cannot run ipfs. Install Kubo (see docs/operations/MIRRORS.md), set SEAL_IPFS_BIN, or set SEAL_IPFS=0.",
        ))?;
        private_dir(&repo)?;
        if !repo.join("config").exists() {
            // The server profile stops the node from probing private networks around the host.
            node.run(&["init", "--profile", "server", "--empty-repo"])
                .await
                .context(StartupFailure("Cannot create the IPFS repository."))?;
        }
        for (key, value) in ipfs_settings() {
            node.run(&["config", "--json", key, &value.to_string()])
                .await
                .context(StartupFailure("Cannot configure the IPFS repository."))?;
        }
        let peer = node.run(&["config", "Identity.PeerID"]).await?;
        ensure!(
            !peer.is_empty(),
            StartupFailure("The IPFS repository has no peer ID.")
        );
        // Held as `Self` from here, so a failed start stops the node.
        let running = Self {
            task: tokio::spawn(supervise(
                "ipfs",
                ipfs,
                vec!["daemon".into(), "--migrate".into(), "--enable-gc".into()],
                Some(repo.clone()),
            )),
            cid: String::new(),
            node,
        };
        let started = time::timeout(Duration::from_secs(60), async {
            while !running.node.ready(&peer).await {
                time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        ensure!(
            started.is_ok(),
            StartupFailure(
                "The IPFS node did not start within 60 seconds. Check loopback ports 5101 and 8791 and run `ipfs daemon` with IPFS_PATH set to its repository."
            )
        );
        Ok(running)
    }

    /// Pins a local build of the site and offers it to the network.
    async fn add(&mut self, site: &Path) -> Result<()> {
        let cid = self
            .node
            .cid_of(site, false)
            .await
            .context(StartupFailure("Cannot pin the site on the IPFS node."))?;
        self.pinned(cid).await
    }

    /// Fetches and pins a published release, checks that its files give exactly that CID, and
    /// returns the directory that holds them. A release fetched before is reused.
    async fn fetch(&mut self, cid: &str) -> Result<PathBuf> {
        let sites = self.node.repo.join("seal-sites");
        private_dir(&sites)?;
        let directory = sites.join(cid);
        let pinned = time::timeout(
            FETCH_TIMEOUT,
            self.node.run(&["pin", "add", "--progress=false", cid]),
        )
        .await;
        ensure!(
            matches!(pinned, Ok(Ok(_))),
            StartupFailure(
                "The IPFS node could not fetch the published site release. Check that TCP and UDP 4001 are open."
            )
        );
        if !directory.is_dir() {
            let partial = sites.join(format!("{cid}.partial"));
            let _ = fs::remove_dir_all(&partial);
            let output = partial.to_str().context("Invalid IPFS directory path")?;
            self.node
                .run(&["get", "--progress=false", "-o", output, cid])
                .await
                .context(StartupFailure(
                    "Cannot read the published site release from IPFS.",
                ))?;
            fs::rename(&partial, &directory)?;
        }
        // The node checks every block it fetches; this checks that the files are the release.
        let check = self.node.cid_of(&directory, true).await;
        if check.as_deref().ok() != Some(cid) {
            let _ = fs::remove_dir_all(&directory);
            bail!(StartupFailure(
                "The fetched site does not hash to its published CID. It was removed."
            ));
        }
        self.pinned(cid.to_owned()).await?;
        Ok(directory)
    }

    /// Records `cid` as the newest release and unpins those that fall out of the kept window.
    async fn pinned(&mut self, cid: String) -> Result<()> {
        let record = self.node.repo.join("seal-releases.json");
        let mut releases: Vec<String> = fs::read(&record)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        for old in rotate(&mut releases, &cid) {
            let _ = self.node.run(&["pin", "rm", &old]).await;
            let _ = fs::remove_dir_all(self.node.repo.join("seal-sites").join(&old));
        }
        let _ = fs::remove_file(&record);
        private_write(&record, &serde_json::to_vec(&releases)?)?;
        direct::log(
            "ipfs mirror pinned",
            json!({"cid":cid,"gateway":format!("https://{cid}.ipfs.dweb.link"),"keptReleases":releases}),
        );
        self.cid = cid;
        Ok(())
    }
}

/// The `ipfs` program and its repository.
struct Node {
    program: PathBuf,
    repo: PathBuf,
}

impl Node {
    async fn run(&self, args: &[&str]) -> Result<String> {
        let args: Vec<&OsStr> = args.iter().map(OsStr::new).collect();
        output(&self.program, &args, Some(&self.repo)).await
    }

    /// Kubo can accept TCP connections before it writes the repository's api file.
    /// An early CLI invocation then opens the locked repo instead of using the daemon.
    /// Wait for both listeners and ask the API which node it is before pinning anything.
    async fn ready(&self, peer: &str) -> bool {
        let address = loopback_multiaddr(IPFS_API);
        if fs::read_to_string(self.repo.join("api"))
            .map(|s| s.trim() != address)
            .unwrap_or(true)
            || tokio::net::TcpStream::connect(IPFS_GATEWAY).await.is_err()
        {
            return false;
        }
        self.run(&["--api", &address, "id", "-f=<id>"])
            .await
            .is_ok_and(|id| id == peer)
    }

    /// The CID of a directory, with the settings anyone can use to check it. Pins it unless
    /// `only_hash`.
    async fn cid_of(&self, site: &Path, only_hash: bool) -> Result<String> {
        // Hash the same files as SHA256SUMS, including the build record in .well-known.
        check_site_tree(site, site)?;
        let mut args = vec!["add", "-r", "-Q", "--hidden", "--cid-version=1"];
        args.push(if only_hash {
            "--only-hash"
        } else {
            "--pin=true"
        });
        let site = site.to_str().context("Invalid site path")?;
        args.push(site);
        self.run(&args).await
    }
}

/// `--hidden` must never publish a stray dotfile or a link outside the build.
fn check_site_tree(root: &Path, directory: &Path) -> Result<()> {
    ensure!(
        fs::symlink_metadata(directory)?.is_dir(),
        "Expected a site directory"
    );
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        let relative = path.strip_prefix(root)?;
        let kind = entry.file_type()?;
        ensure!(kind.is_dir() || kind.is_file(), "Unexpected site entry");
        ensure!(relative.components().count() <= 32, "Site tree is too deep");
        if relative
            .components()
            .any(|part| part.as_os_str().as_encoded_bytes().starts_with(b"."))
        {
            let allowed = match relative.to_str() {
                Some(".well-known" | ".vite") => kind.is_dir(),
                Some(
                    ".well-known/security.txt"
                    | ".well-known/seal-build-inputs.json"
                    | ".vite/manifest.json",
                ) => kind.is_file(),
                _ => false,
            };
            ensure!(allowed, "Unexpected hidden site entry");
        }
        if kind.is_dir() {
            check_site_tree(root, &path)?;
        }
    }
    Ok(())
}

/// A CIDv1 in base32, as `ipfs add --cid-version=1` prints it.
fn valid_cid(cid: &str) -> bool {
    cid.len() >= 50
        && cid.len() <= 128
        && cid.starts_with('b')
        && cid
            .bytes()
            .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b))
}

/// The release record: `SEAL_SITE_RELEASE`, else `releases/site/release.json`. The signed
/// manifest and the signer policy sit beside it.
fn release_record(setting: &Settings) -> PathBuf {
    setting(SITE_RELEASE).map_or_else(|| PathBuf::from(RELEASE_RECORD), PathBuf::from)
}

/// The official site release: `SEAL_SITE_CID`, else the CID that `releases/site/release.json`
/// records. `None` until one is published.
fn release_cid(setting: &Settings) -> Result<Option<String>> {
    let cid = match setting(SITE_CID) {
        Some(cid) => Some(cid),
        None => {
            let path = release_record(setting);
            match fs::read(&path) {
                Ok(bytes) => {
                    let record: serde_json::Value = serde_json::from_slice(&bytes).context(
                        StartupFailure("releases/site/release.json is not valid JSON."),
                    )?;
                    ensure!(
                        record["format"] == RELEASE_FORMAT && record["version"] == 1,
                        StartupFailure("releases/site/release.json has an unsupported format.")
                    );
                    match &record["cid"] {
                        serde_json::Value::String(cid) => Some(cid.clone()),
                        serde_json::Value::Null if record.get("cid").is_some() => None,
                        _ => bail!(StartupFailure(
                            "The release record needs a CID string or null."
                        )),
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => {
                    return Err(error)
                        .context(StartupFailure("Cannot read the site release record."));
                }
            }
        }
    };
    if let Some(cid) = &cid {
        ensure!(
            valid_cid(cid),
            StartupFailure("The published site CID must be a CIDv1 in base32, such as bafy…")
        );
    }
    Ok(cid)
}

/// Keeps a program running for as long as the service runs. Aborting this task kills it.
async fn supervise(
    name: &'static str,
    program: PathBuf,
    args: Vec<OsString>,
    ipfs_repo: Option<PathBuf>,
) {
    loop {
        let mut command = Command::new(&program);
        super::child::Helper::Mirror.prepare(command.as_std_mut());
        command
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(repo) = &ipfs_repo {
            command.env("IPFS_PATH", repo);
            if env::var_os("GOMEMLIMIT").is_none() {
                command.env("GOMEMLIMIT", IPFS_MEMORY_LIMIT);
            }
        }
        match command.spawn() {
            Ok(mut child) => {
                let status = child.wait().await;
                direct::log(
                    "mirror process stopped; restarting",
                    json!({"process":name,"status":format!("{status:?}")}),
                );
            }
            Err(error) => direct::log(
                "mirror process cannot start",
                json!({"process":name,"error":error.to_string()}),
            ),
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    }
}

/// The mirror's running parts. Dropping this stops the site, tor and the IPFS node.
pub struct Running {
    site: Option<JoinHandle<()>>,
    _onion: Option<Onion>,
    _ipfs: Option<Ipfs>,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(site) = &self.site {
            site.abort();
        }
    }
}

/// A mirror that runs, or is being started beside the relayer. Dropping it stops it.
pub struct Mirror {
    _running: Option<Running>,
    starting: Option<JoinHandle<()>>,
}

impl Drop for Mirror {
    fn drop(&mut self) {
        if let Some(task) = &self.starting {
            task.abort();
        }
    }
}

/// Whether a part of the mirror runs.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Want {
    Off,
    /// When its program is installed. A failure is logged and the part skipped.
    Try,
    /// A failure stops the service.
    Need,
}

/// Where the site comes from.
#[derive(Debug, PartialEq)]
enum Source {
    /// A directory packaged by `make site`.
    Package(PathBuf),
    /// The official release, fetched by the IPFS node. A local build stands in if it cannot be.
    Release {
        cid: String,
        fallback: Option<PathBuf>,
    },
}

#[derive(Debug, PartialEq)]
struct Plan {
    source: Source,
    onion: Want,
    ipfs: Want,
    /// Set by explicit settings: start before the relayer and fail on any error.
    strict: bool,
}

/// Reads a setting; an empty one is unset.
type Settings = dyn Fn(&str) -> Option<String>;

fn environment(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

/// `SEAL_ONION` or `SEAL_IPFS`: unset, `0` or `1`.
fn flag(setting: &Settings, name: &str) -> Result<Option<bool>> {
    match setting(name).as_deref() {
        None => Ok(None),
        Some("0") => Ok(Some(false)),
        Some("1") => Ok(Some(true)),
        _ => bail!(StartupFailure("SEAL_ONION and SEAL_IPFS must be 0 or 1.")),
    }
}

/// The launcher asks as the service user after loading its private environment.
/// Only a fixed target name crosses into the public, isolated build process.
pub fn build_target() -> Result<Option<&'static str>> {
    if !needs_build(&environment)? {
        return Ok(None);
    }
    Ok(
        match crate::config::Config::read_file()?["chainId"].as_u64() {
            Some(11155111) => Some("testnet"),
            Some(1) => Some("mainnet"),
            _ => None,
        },
    )
}

fn needs_build(setting: &Settings) -> Result<bool> {
    if !matches!(setting(MIRROR).as_deref(), Some("auto" | "1"))
        || (flag(setting, IPFS)? == Some(false)
            && flag(setting, ONION)? == Some(false)
            && !remote_onion(setting)?)
        || setting(SITE_DIR).is_some()
        || setting(SITE_LOCAL).is_some()
        || release_cid(setting)?.is_some()
    {
        return Ok(false);
    }
    Ok(release::signing(setting, &release_record(setting)).is_none())
}

/// What to start, from the environment. `None` when the mirror is off.
fn plan() -> Result<Option<Plan>> {
    plan_with(&environment)
}

fn plan_with(setting: &Settings) -> Result<Option<Plan>> {
    let onion = flag(setting, ONION)?;
    let ipfs = flag(setting, IPFS)?;
    let auto = match setting(MIRROR).as_deref() {
        None | Some("0") => false,
        Some("auto" | "1") => true,
        _ => bail!(StartupFailure("SEAL_MIRROR must be auto or 0.")),
    };
    let directory = setting(SITE_DIR).map(PathBuf::from);
    // A remote onion host holds the onion key: this host runs no tor, and serves what it forwards.
    let remote = remote_onion(setting)?;
    ensure!(
        !(remote && onion == Some(true)),
        StartupFailure("SEAL_ONION_REMOTE=1 runs no tor here: unset SEAL_ONION.")
    );
    let onion = if remote { Some(false) } else { onion };
    let required = directory.is_some() || remote || onion == Some(true) || ipfs == Some(true);
    if !required && !auto {
        return Ok(None);
    }
    // An explicit release selection must never degrade to an unrelated local package.
    let selected = setting(SITE_CID).is_some()
        || setting(release::SIGNERS).is_some()
        || setting(release::MANIFEST).is_some();
    ensure!(
        !selected || (directory.is_none() && ipfs != Some(false) && (auto || ipfs == Some(true))),
        StartupFailure("A selected IPFS release needs IPFS enabled and SEAL_SITE_DIR unset.")
    );
    let strict = required || selected;
    let want = |setting: Option<bool>| match setting {
        Some(true) => Want::Need,
        Some(false) => Want::Off,
        None if auto => Want::Try,
        None => Want::Off,
    };
    let onion = want(onion);
    let ipfs = if selected { Want::Need } else { want(ipfs) };
    // Never substitute a local build for a signed release, including on fetch failure.
    // An operator can still select a package explicitly with SEAL_SITE_DIR.
    let signing = release::signing(setting, &release_record(setting));
    let local = setting(SITE_LOCAL).map_or_else(|| PathBuf::from(LOCAL_SITE), PathBuf::from);
    let local = (signing.is_none() && local.join("mirror.json").is_file()).then_some(local);
    let cid = release_cid(setting)?;
    ensure!(
        !selected || cid.is_some(),
        StartupFailure("Set SEAL_SITE_CID or provide a release record with a CID.")
    );
    if directory.is_none() && signing.is_some() && (cid.is_none() || ipfs == Want::Off) {
        let reason = "A signed mirror needs a release CID and IPFS enabled.";
        ensure!(!strict, StartupFailure(reason));
        direct::log("mirror off", json!({"reason":reason}));
        return Ok(None);
    }
    let published = match (&directory, cid) {
        (None, Some(cid)) if ipfs != Want::Off => match release::check(signing.as_ref(), &cid) {
            Ok(()) => Some(cid),
            Err(error) if strict => return Err(error),
            Err(_) => return Ok(None),
        },
        (_, cid) => cid,
    };
    let source = match (directory, published) {
        (Some(directory), _) => Source::Package(directory),
        // The release comes through the IPFS node; with the node turned off, the local build.
        (None, Some(cid)) if ipfs != Want::Off => Source::Release {
            cid,
            // A strict operator who selects a CID must never silently serve another release.
            fallback: if strict { None } else { local },
        },
        (None, _) => match local {
            Some(local) => Source::Package(local),
            None if strict => bail!(StartupFailure(
                "SEAL_ONION and SEAL_IPFS need a site: run `make site`, set SEAL_SITE_DIR, or publish a release CID."
            )),
            None => {
                direct::log(
                    "mirror off",
                    json!({"reason":"no published site release and no local build; run make site to host the app"}),
                );
                return Ok(None);
            }
        },
    };
    Ok(Some(Plan {
        source,
        onion,
        ipfs,
        strict,
    }))
}

/// Logs a part that could not start, when it may be skipped. Returns the error when it may not.
fn skipped<T>(want: Want, part: &str, result: Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if want == Want::Need => Err(error),
        Err(error) => {
            let reason = error
                .downcast_ref::<StartupFailure>()
                .map_or("could not start", |failure| failure.0);
            direct::log("mirror part skipped", json!({"part":part,"reason":reason}));
            Ok(None)
        }
    }
}

/// Starts what the plan names. `report` hears where the mirror can be reached once it can.
async fn launch(
    plan: Plan,
    shutdown: impl Future<Output = ()> + Send + 'static,
    relayer: Option<Router>,
    report: impl Fn(Reach),
) -> Result<Running> {
    let bind = site_bind()?;
    let mut running = Running {
        site: None,
        _onion: None,
        _ipfs: None,
    };
    // A published release needs the node first: it is where the site comes from.
    let site = match plan.source {
        Source::Package(directory) => Site::open(&directory, bind)?,
        Source::Release { cid, fallback } => {
            let fetched = async {
                let mut node = Ipfs::launch().await?;
                let directory = node.fetch(&cid).await?;
                Ok::<_, anyhow::Error>((node, directory))
            }
            .await;
            match (fetched, fallback) {
                (Ok((node, directory)), _) => {
                    running._ipfs = Some(node);
                    Site::open_release(&directory, bind)?
                }
                (Err(error), Some(fallback)) => {
                    let reason = error
                        .downcast_ref::<StartupFailure>()
                        .map_or("could not fetch", |failure| failure.0);
                    direct::log(
                        "mirror release unavailable; serving the local build",
                        json!({"cid":cid,"reason":reason}),
                    );
                    Site::open(&fallback, bind)?
                }
                (Err(error), None) => return Err(error),
            }
        }
    };
    let listener = TcpListener::bind(site.bind).await.context(StartupFailure(
        "Cannot bind SEAL_SITE_BIND. Check whether another process is listening.",
    ))?;
    let router = served(site.router()?, relayer);
    // Circuits come from the service's own tor, which is told to send them, or from a remote
    // onion host's tor configured the same way.
    let circuits =
        (plan.onion != Want::Off || remote_onion(&environment)?) && circuits_wanted(&environment)?;
    running.site = Some(if circuits {
        use axum::serve::ListenerExt;
        let listener = crate::transport::circuits::CircuitListener::new(listener)?.tap_io(|_| {});
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(shutdown)
            .await;
        })
    } else {
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(shutdown)
            .await;
        })
    });
    direct::log("mirror site ready", json!({"bind":site.bind.to_string()}));
    // A failed start drops `running`, which stops whatever already started.
    if plan.onion != Want::Off {
        running._onion = skipped(plan.onion, "onion", Onion::start(site.bind, circuits).await)?;
    }
    if plan.ipfs != Want::Off && running._ipfs.is_none() {
        let added = async {
            let mut node = Ipfs::launch().await?;
            node.add(&site.root).await?;
            Ok(node)
        }
        .await;
        running._ipfs = skipped(plan.ipfs, "ipfs", added)?;
    }
    report(running.reach());
    Ok(running)
}

impl Running {
    /// Where the mirror can be reached, for `/relay/checks`.
    pub fn reach(&self) -> Reach {
        Reach {
            onion: self._onion.as_ref().map(|onion| onion.host.clone()),
            onion_socks: self._onion.as_ref().and_then(|onion| onion.socks.clone()),
            ipfs_cid: self._ipfs.as_ref().map(|ipfs| ipfs.cid.clone()),
            ipfs_gateway: self._ipfs.as_ref().map(|_| IPFS_GATEWAY.to_owned()),
        }
    }
}

/// The mirror's addresses. Empty when the mirror, or one of its copies, is off.
#[derive(Clone, Default)]
pub struct Reach {
    pub onion: Option<String>,
    pub onion_socks: Option<PathBuf>,
    pub ipfs_cid: Option<String>,
    pub ipfs_gateway: Option<String>,
}

/// `seal-intent-service mirror`: the site, and its onion and IPFS copies, without a relayer.
/// Anyone can run this to keep the app reachable.
pub async fn run_alone(shutdown: impl Future<Output = ()> + Send + 'static) -> Result<()> {
    let Some(plan) = plan()? else {
        bail!(StartupFailure(
            "Nothing to serve: run `make site`, set SEAL_SITE_DIR, or publish a release CID."
        ));
    };
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    // Parts the settings require stop it when they cannot start; optional ones are skipped.
    let running = launch(
        plan,
        async {
            let _ = stopped.await;
        },
        None,
        |_| {},
    )
    .await?;
    shutdown.await;
    let _ = stop.send(());
    drop(running);
    Ok(())
}

/// Starts the mirror the settings ask for, or does nothing when it is off. `relayer` is the API
/// the site's origin serves beside it, marked as onion traffic. Explicit settings start it before
/// the relayer and fail the start on any error. `make run`'s default (`SEAL_MIRROR=auto`) starts it
/// in the background, since fetching a release can take minutes, and logs what it skips.
pub async fn start(
    shutdown: impl Future<Output = ()> + Send + 'static,
    relayer: Option<Router>,
    report: impl Fn(Reach) + Send + 'static,
) -> Result<Option<Mirror>> {
    let Some(plan) = plan()? else {
        return Ok(None);
    };
    if plan.strict {
        return Ok(Some(Mirror {
            _running: Some(launch(plan, shutdown, relayer, report).await?),
            starting: None,
        }));
    }
    let starting = tokio::spawn(async move {
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let launched = launch(
            plan,
            async {
                let _ = stopped.await;
            },
            relayer,
            report,
        )
        .await;
        match launched {
            Ok(running) => {
                shutdown.await;
                let _ = stop.send(());
                drop(running);
            }
            Err(error) => {
                let reason = error
                    .downcast_ref::<StartupFailure>()
                    .map_or("could not start", |failure| failure.0);
                direct::log("mirror off", json!({"reason":reason}));
            }
        }
    });
    Ok(Some(Mirror {
        _running: None,
        starting: Some(starting),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    fn fixture() -> PathBuf {
        let directory = env::temp_dir().join(format!(
            "seal-mirror-{}",
            hex::encode(crate::crypto::random_key())
        ));
        fs::create_dir_all(directory.join("site/assets")).unwrap();
        fs::write(directory.join("site/index.html"), "<!doctype html>app").unwrap();
        fs::write(directory.join("site/prover.js"), "worker").unwrap();
        fs::write(directory.join("site/assets/app.js"), "script").unwrap();
        fs::write(directory.join("secret.txt"), "outside").unwrap();
        fs::write(
            directory.join("mirror.json"),
            json!({
                "format": FORMAT,
                "version": 1,
                "headers": {"X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer"},
                "documentPolicy": "default-src 'none'; frame-ancestors 'none'",
                "workerPolicy": "default-src 'none'; connect-src 'self'",
                "workerPaths": ["/prover.js"],
                "rewrites": [{"source": "/app", "destination": "/index.html"}],
            })
            .to_string(),
        )
        .unwrap();
        fs::copy(
            directory.join("mirror.json"),
            directory.join("site/mirror.json"),
        )
        .unwrap();
        directory
    }

    async fn get(router: &Router, path: &str) -> Response {
        router
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    fn site(directory: &Path) -> Result<Site> {
        Site::open(directory, "127.0.0.1:8790".parse().unwrap())
    }

    #[tokio::test]
    async fn serves_pages_rewrites_and_workers_with_the_hosted_headers() {
        let directory = fixture();
        let router = site(&directory).unwrap().router().unwrap();
        for path in ["/", "/app", "/assets/app.js"] {
            let response = get(&router, path).await;
            assert_eq!(response.status(), 200, "{path}");
            assert_eq!(response.headers()["x-frame-options"], "DENY");
            assert_eq!(
                response.headers()["content-security-policy"],
                "default-src 'none'; frame-ancestors 'none'"
            );
        }
        let worker = get(&router, "/prover.js").await;
        assert_eq!(worker.status(), 200);
        assert_eq!(
            worker.headers()["content-security-policy"],
            "default-src 'none'; connect-src 'self'"
        );
        assert_eq!(worker.headers()["referrer-policy"], "no-referrer");
        let missing = get(&router, "/missing.js").await;
        assert_eq!(missing.status(), 404);
        assert_eq!(missing.headers()["x-frame-options"], "DENY");
        for escape in [
            "/../secret.txt",
            "/%2e%2e/secret.txt",
            "/assets/../../secret.txt",
        ] {
            assert_eq!(get(&router, escape).await.status(), 404, "{escape}");
        }
        let post = router
            .clone()
            .oneshot(Request::post("/app").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_ne!(post.status(), 200);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rejects_manifests_that_reach_outside_the_site_or_bind_publicly() {
        let directory = fixture();
        let rewrite = |destination: &str| {
            let mut manifest: serde_json::Value =
                serde_json::from_slice(&fs::read(directory.join("mirror.json")).unwrap()).unwrap();
            manifest["rewrites"][0]["destination"] = destination.into();
            fs::write(directory.join("mirror.json"), manifest.to_string()).unwrap();
            fs::write(directory.join("site/mirror.json"), manifest.to_string()).unwrap();
            site(&directory)
        };
        assert!(rewrite("/../secret.txt").is_err());
        assert!(rewrite("/absent.html").is_err());
        assert!(rewrite("/index.html").is_ok());
        assert!(Site::open(&directory, "0.0.0.0:8790".parse().unwrap()).is_err());
        assert!(Site::open(&directory, "10.0.0.2:8790".parse().unwrap()).is_err());
        assert!(Site::open(&directory, "127.0.0.1:80".parse().unwrap()).is_err());
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(directory.join("mirror.json")).unwrap()).unwrap();
        manifest["headers"]["Content-Security-Policy"] = "default-src *".into();
        fs::write(directory.join("mirror.json"), manifest.to_string()).unwrap();
        fs::write(directory.join("site/mirror.json"), manifest.to_string()).unwrap();
        assert!(site(&directory).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn keeps_the_newest_releases_pinned() {
        let mut releases = vec!["a".to_owned(), "b".to_owned(), "c".to_owned()];
        assert_eq!(rotate(&mut releases, "b"), Vec::<String>::new());
        assert_eq!(releases, ["a", "c", "b"]);
        assert_eq!(rotate(&mut releases, "d"), ["a"]);
        assert_eq!(releases, ["c", "b", "d"]);
        let mut empty = Vec::new();
        assert!(rotate(&mut empty, "x").is_empty());
    }

    #[test]
    fn writes_a_torrc_that_serves_the_site_and_reaches_only_onions() {
        let target = "127.0.0.1:8790".parse().unwrap();
        let text = torrc(Path::new("/var/lib/seal/tor"), target, true, false).unwrap();
        assert!(text.contains("SocksPort unix:/var/lib/seal/tor/socks OnionTrafficOnly\n"));
        assert!(!text.contains("SocksPort 0"));
        // A directory too deep for a socket path keeps tor serving, without the self-check.
        let deep = format!("/{}", "d".repeat(MAX_SOCKET_PATH));
        assert!(
            torrc(Path::new(&deep), target, true, false)
                .unwrap()
                .contains("SocksPort 0\n")
        );
        assert!(text.contains("HiddenServiceDir /var/lib/seal/tor/service\n"));
        assert!(text.contains("HiddenServicePort 80 127.0.0.1:8790\n"));
        assert!(text.contains("HiddenServicePoWDefensesEnabled 1\n"));
        // Bounded on a small host, not three quarters of its memory.
        assert!(text.contains("\nMaxMemInQueues 64 MB\n"));
        assert!(
            !torrc(Path::new("/srv/tor"), target, false, false)
                .unwrap()
                .contains("PoW")
        );
        assert!(torrc(Path::new("/srv/my tor"), target, true, false).is_err());
        // Circuits are exported only when asked for.
        assert!(!text.contains("HiddenServiceExportCircuitID"));
        assert!(
            torrc(Path::new("/srv/tor"), target, true, true)
                .unwrap()
                .contains("\nHiddenServiceExportCircuitID haproxy\n")
        );
        let setting = |value: &'static str| {
            move |name: &str| (name == ONION_CIRCUITS).then(|| value.to_owned())
        };
        // On by default: only `0` leaves every Tor client on one shared budget.
        assert!(circuits_wanted(&|_: &str| None).unwrap());
        assert!(!circuits_wanted(&setting("0")).unwrap());
        assert!(circuits_wanted(&setting("1")).unwrap());
        assert!(circuits_wanted(&setting("yes")).is_err());
        assert!(torrc(Path::new("/srv/tor#x"), target, true, false).is_err());
    }

    #[test]
    fn only_the_public_build_metadata_can_be_hidden_in_a_site() {
        let directory = fixture();
        let root = directory.join("site");
        fs::create_dir(root.join(".well-known")).unwrap();
        fs::create_dir(root.join(".vite")).unwrap();
        for path in [
            ".well-known/security.txt",
            ".well-known/seal-build-inputs.json",
            ".vite/manifest.json",
        ] {
            fs::write(root.join(path), "public").unwrap();
        }
        check_site_tree(&root, &root).unwrap();
        let deep = root.join("sub/".repeat(33));
        fs::create_dir_all(&deep).unwrap();
        assert!(check_site_tree(&root, &root).is_err());
        fs::remove_dir_all(root.join("sub")).unwrap();
        for path in [
            ".env",
            "assets/.private",
            ".well-known/backup",
            ".vite/token",
        ] {
            let file = root.join(path);
            fs::write(&file, "unpublished").unwrap();
            assert!(check_site_tree(&root, &root).is_err());
            fs::remove_file(file).unwrap();
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(directory.join("secret.txt"), root.join("alias")).unwrap();
            assert!(check_site_tree(&root, &root).is_err());
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn a_partial_start_or_different_api_is_not_a_ready_node() {
        let repo = tempfile::tempdir().unwrap();
        let node = Node {
            program: "ipfs".into(),
            repo: repo.path().into(),
        };
        assert!(!node.ready("expected").await);
        fs::write(repo.path().join("api"), "/ip4/127.0.0.1/tcp/5001").unwrap();
        assert!(!node.ready("expected").await);
    }

    #[test]
    fn the_ipfs_node_is_a_small_dht_client_that_announces_its_pins() {
        let settings: BTreeMap<_, _> = ipfs_settings().into_iter().collect();
        // One value per key, each a JSON value for `ipfs config --json`.
        assert_eq!(settings.len(), ipfs_settings().len());
        assert_eq!(settings["Addresses.API"], "/ip4/127.0.0.1/tcp/5101");
        assert_eq!(settings["Addresses.Gateway"], "/ip4/127.0.0.1/tcp/8791");
        assert_eq!(settings["Routing.Type"], "autoclient");
        assert_eq!(settings["Reprovider.Strategy"], "pinned");
        assert_eq!(settings["AutoNAT.ServiceMode"], "disabled");
        assert_eq!(settings["Swarm.RelayService.Enabled"], false);
        assert!(
            settings["Swarm.ConnMgr.LowWater"].as_u64()
                < settings["Swarm.ConnMgr.HighWater"].as_u64()
        );
        assert_eq!(settings["Swarm.ResourceMgr.MaxMemory"], "128MB");
        assert_eq!(settings["Datastore.StorageMax"], "2GB");
        assert_eq!(settings["Routing.Type"].to_string(), "\"autoclient\"");
    }

    const CID: &str = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

    /// With `SEAL_ONION_REMOTE=1` the onion key lives on another host: no tor runs here, and the
    /// site listener may bind a private-network address that host reaches, never a public one.
    #[test]
    fn a_remote_onion_host_keeps_the_onion_key_off_this_host() {
        let bind = |text: &str| text.parse::<SocketAddr>().unwrap();
        for (address, local, remote) in [
            ("127.0.0.1:8790", true, true),
            ("[::1]:8790", true, true),
            ("10.0.0.2:8790", false, true),
            ("192.168.1.5:8790", false, true),
            ("172.16.0.9:8790", false, true),
            ("100.101.102.103:8790", false, true),
            ("[fd12:3456::2]:8790", false, true),
            ("0.0.0.0:8790", false, false),
            ("[::]:8790", false, false),
            ("203.0.113.7:8790", false, false),
            ("100.128.0.1:8790", false, false),
            ("[2001:db8::1]:8790", false, false),
            ("10.0.0.2:80", false, false),
        ] {
            assert_eq!(site_bind_allowed(bind(address), false), local, "{address}");
            assert_eq!(site_bind_allowed(bind(address), true), remote, "{address}");
        }
        let directory = env::temp_dir().join(format!("seal-remote-{}", std::process::id()));
        let site = directory.join("site");
        fs::create_dir_all(&site).unwrap();
        fs::write(site.join("index.html"), "<!doctype html>").unwrap();
        fs::write(
            directory.join("mirror.json"),
            r#"{"headers":{},"rewrites":[]}"#,
        )
        .unwrap();
        let text = directory.to_str().unwrap();
        let plan = plan_of(&[(SITE_DIR, text), (ONION_REMOTE, "1")])
            .unwrap()
            .unwrap();
        assert_eq!((plan.onion, plan.strict), (Want::Off, true));
        assert!(plan_of(&[(SITE_DIR, text), (ONION_REMOTE, "1"), (ONION, "1")]).is_err());
        assert!(plan_of(&[(SITE_DIR, text), (ONION_REMOTE, "yes")]).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    fn plan_of(settings: &[(&str, &str)]) -> Result<Option<Plan>> {
        let settings: BTreeMap<String, String> = settings
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        plan_with(&move |name: &str| settings.get(name).cloned().filter(|v| !v.is_empty()))
    }

    #[test]
    fn startup_builds_only_when_no_other_source_or_release_policy_was_selected() {
        let directory = fixture();
        let record = directory.join("release.json");
        let build = |extra: &[(&str, &str)]| {
            let mut settings = BTreeMap::from([
                (MIRROR.to_string(), "auto".to_string()),
                (
                    SITE_RELEASE.to_string(),
                    record.to_str().unwrap().to_string(),
                ),
            ]);
            for (key, value) in extra {
                settings.insert(key.to_string(), value.to_string());
            }
            needs_build(&move |key: &str| settings.get(key).cloned())
        };
        let write = |cid| {
            fs::write(
                &record,
                json!({"format": RELEASE_FORMAT, "version": 1, "cid": cid}).to_string(),
            )
            .unwrap();
        };
        write(json!(null));
        assert!(build(&[]).unwrap());
        assert!(build(&[(IPFS, "0"), (ONION, "1")]).unwrap());
        assert!(build(&[(IPFS, "1"), (ONION, "0")]).unwrap());
        assert!(build(&[(IPFS, "0"), (ONION, "0"), (ONION_REMOTE, "1")]).unwrap());
        for flags in [
            vec![(MIRROR, "0")],
            vec![(IPFS, "0"), (ONION, "0")],
            vec![(SITE_DIR, "/manual")],
            vec![(SITE_LOCAL, "/operator")],
            vec![(SITE_CID, CID)],
            vec![(release::SIGNERS, "/policy")],
            vec![(release::MANIFEST, "/manifest")],
        ] {
            assert!(!build(&flags).unwrap(), "{flags:?}");
        }
        for name in ["release-signers.json", "release-manifest.json"] {
            let file = directory.join(name);
            fs::write(&file, b"{}").unwrap();
            assert!(!build(&[]).unwrap());
            fs::remove_file(file).unwrap();
        }
        write(json!(CID));
        assert!(!build(&[]).unwrap());
        write(json!(false));
        assert!(build(&[]).is_err());
        fs::write(&record, b"invalid").unwrap();
        assert!(build(&[]).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn make_run_hosts_the_published_release_else_a_local_build_unless_turned_off() {
        let local = fixture();
        let local_text = local.to_str().unwrap();
        let absent = local.join("absent");
        let absent_text = absent.to_str().unwrap();
        let release = local.join("release.json");
        let record = |cid: serde_json::Value| {
            fs::write(
                &release,
                json!({"format": RELEASE_FORMAT, "version": 1, "cid": cid}).to_string(),
            )
            .unwrap();
        };
        let release_text = release.to_str().unwrap();
        // The bare binary serves nothing unless asked.
        assert_eq!(plan_of(&[(SITE_LOCAL, local_text)]).unwrap(), None);
        // `make run`: no release published yet, so the local build, with tor and IPFS if installed.
        record(serde_json::Value::Null);
        let auto = [
            (MIRROR, "auto"),
            (SITE_LOCAL, local_text),
            (SITE_RELEASE, release_text),
        ];
        assert_eq!(
            plan_of(&auto).unwrap(),
            Some(Plan {
                source: Source::Package(local.clone()),
                onion: Want::Try,
                ipfs: Want::Try,
                strict: false,
            })
        );
        // Nothing to serve: the relayer runs without a mirror.
        assert_eq!(
            plan_of(&[
                (MIRROR, "auto"),
                (SITE_LOCAL, absent_text),
                (SITE_RELEASE, release_text)
            ])
            .unwrap(),
            None
        );
        // A published release wins, with the local build standing in if it cannot be fetched.
        record(json!(CID));
        assert_eq!(
            plan_of(&auto).unwrap().unwrap().source,
            Source::Release {
                cid: CID.into(),
                fallback: Some(local.clone()),
            }
        );
        let strict = plan_of(&[
            (IPFS, "1"),
            (SITE_LOCAL, local_text),
            (SITE_CID, CID),
            (SITE_RELEASE, release_text),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(
            strict.source,
            Source::Release {
                cid: CID.into(),
                fallback: None
            }
        );
        // Selecting a CID precludes a fallback even with a local build present.
        let configured = plan_of(&[
            (MIRROR, "auto"),
            (SITE_CID, CID),
            (SITE_LOCAL, local_text),
            (SITE_RELEASE, absent_text),
        ])
        .unwrap()
        .unwrap();
        assert!(configured.strict);
        assert_eq!(configured.ipfs, Want::Need);
        assert_eq!(
            configured.source,
            Source::Release {
                cid: CID.into(),
                fallback: None,
            }
        );
        // Without the IPFS node there is nothing to fetch the release with.
        let opted_out = [
            (MIRROR, "auto"),
            (ONION, "0"),
            (IPFS, "0"),
            (SITE_LOCAL, local_text),
            (SITE_RELEASE, release_text),
        ];
        let plan = plan_of(&opted_out).unwrap().unwrap();
        assert_eq!(plan.source, Source::Package(local.clone()));
        assert_eq!((plan.onion, plan.ipfs), (Want::Off, Want::Off));
        assert_eq!(
            plan_of(&[(MIRROR, "0"), (SITE_RELEASE, release_text)]).unwrap(),
            None
        );
        // Explicit settings behave as before: the named site, only what is turned on, and errors
        // stop the start.
        let explicit = plan_of(&[(SITE_DIR, local_text), (ONION, "1")])
            .unwrap()
            .unwrap();
        assert_eq!(explicit.source, Source::Package(local.clone()));
        assert_eq!((explicit.onion, explicit.ipfs), (Want::Need, Want::Off));
        assert!(explicit.strict);
        assert!(
            plan_of(&[
                (ONION, "1"),
                (SITE_LOCAL, absent_text),
                (SITE_RELEASE, absent_text)
            ])
            .is_err()
        );
        // Malformed settings are refused rather than guessed at.
        for bad in [
            vec![(MIRROR, "yes")],
            vec![(MIRROR, "auto"), (ONION, "true")],
            vec![(MIRROR, "auto"), (SITE_CID, "QmNotBase32")],
            vec![
                (MIRROR, "auto"),
                (SITE_CID, CID),
                (IPFS, "0"),
                (SITE_LOCAL, local_text),
            ],
            vec![(SITE_DIR, local_text), (SITE_CID, CID)],
            vec![(SITE_DIR, local_text), (release::SIGNERS, absent_text)],
            vec![
                (MIRROR, "auto"),
                (release::MANIFEST, absent_text),
                (SITE_RELEASE, absent_text),
                (SITE_LOCAL, local_text),
            ],
        ] {
            assert!(plan_of(&bad).is_err(), "{bad:?}");
        }
        fs::write(&release, json!({"format": "other", "cid": CID}).to_string()).unwrap();
        assert!(plan_of(&auto).is_err());
        fs::remove_dir_all(local).unwrap();
    }

    /// A rejected release skips automatic hosting and stops an explicit mirror.
    #[test]
    fn a_release_the_signers_did_not_sign_is_not_served() {
        let local = fixture();
        let release = local.join("release.json");
        fs::write(
            &release,
            json!({"format": RELEASE_FORMAT, "version": 1, "cid": CID}).to_string(),
        )
        .unwrap();
        fs::write(
            local.join("release-signers.json"),
            json!({"threshold": 1, "signers": [{"id": "a", "scheme": "eip191",
                "key": "0x0000000000000000000000000000000000000001"}]})
            .to_string(),
        )
        .unwrap();
        let (local_text, release_text) = (local.to_str().unwrap(), release.to_str().unwrap());
        let auto = [
            (MIRROR, "auto"),
            (SITE_LOCAL, local_text),
            (SITE_RELEASE, release_text),
        ];
        assert_eq!(plan_of(&auto).unwrap(), None);
        let mut offline = auto.to_vec();
        offline.push((IPFS, "0"));
        assert_eq!(plan_of(&offline).unwrap(), None);
        assert!(
            plan_of(&[
                (IPFS, "1"),
                (SITE_LOCAL, local_text),
                (SITE_RELEASE, release_text)
            ])
            .is_err()
        );
        fs::remove_file(&release).unwrap();
        assert_eq!(plan_of(&auto).unwrap(), None);
        fs::remove_dir_all(local).unwrap();
    }

    #[test]
    fn a_signed_mirror_cannot_switch_to_a_local_package_on_fetch_failure() {
        let directory = fixture();
        let record = directory.join("release.json");
        fs::write(
            &record,
            json!({"format": RELEASE_FORMAT, "version": 1, "cid": CID}).to_string(),
        )
        .unwrap();
        let vectors: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/release-vectors.json")).unwrap();
        let mut release = vectors["release"].clone();
        release["signatures"] = json!([
            vectors["signatures"]["alice"],
            vectors["signatures"]["carol"]
        ]);
        fs::write(directory.join("release-manifest.json"), release.to_string()).unwrap();
        let auto = [
            (MIRROR, "auto"),
            (SITE_LOCAL, directory.to_str().unwrap()),
            (SITE_RELEASE, record.to_str().unwrap()),
        ];
        assert_eq!(plan_of(&auto).unwrap(), None);
        fs::write(
            directory.join("release-signers.json"),
            vectors["policy"].to_string(),
        )
        .unwrap();
        let plan = plan_of(&auto).unwrap().unwrap();
        assert!(!plan.strict);
        assert_eq!(
            plan.source,
            Source::Release {
                cid: CID.into(),
                fallback: None
            }
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn the_committed_release_record_is_readable_and_names_a_cid_once_published() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../releases/site/release.json");
        let path = path.to_str().unwrap().to_owned();
        let cid =
            release_cid(&move |name: &str| (name == SITE_RELEASE).then(|| path.clone())).unwrap();
        assert!(cid.as_deref().is_none_or(valid_cid));
        assert!(valid_cid(CID));
        for cid in ["", "Qm", "bafy", &CID.to_uppercase(), &format!("{CID}!")] {
            assert!(!valid_cid(cid), "{cid}");
        }
    }

    #[tokio::test]
    async fn a_fetched_release_carries_its_own_manifest() {
        let directory = fixture();
        // A release is the `site/` directory alone, with the manifest inside it.
        fs::write(directory.join("mirror.json"), "{}").unwrap();
        assert!(site(&directory).is_err());
        let release =
            Site::open_release(&directory.join("site"), "127.0.0.1:8790".parse().unwrap()).unwrap();
        let router = release.router().unwrap();
        assert_eq!(get(&router, "/app").await.status(), 200);
        assert_eq!(
            get(&router, "/prover.js").await.headers()["content-security-policy"],
            "default-src 'none'; connect-src 'self'"
        );
        assert!(Site::open_release(&directory, "127.0.0.1:8790".parse().unwrap()).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    /// A request as tor delivers it: from a loopback connection, with no client address.
    fn from_tor(method: &str, path: &str, body: &str) -> Request<Body> {
        Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .extension(axum::extract::ConnectInfo(
                "127.0.0.1:40000".parse::<SocketAddr>().unwrap(),
            ))
            .body(Body::from(body.to_owned()))
            .unwrap()
    }

    #[tokio::test]
    async fn the_onion_origin_serves_the_relayer_api_to_tor_clients_as_their_own_class() {
        use crate::{
            tests::support,
            transport::api::{self, Api},
        };
        let directory = fixture();
        let mut config = support::config();
        // As `make init` writes it: loopback is the HTTPS proxy, which must name the client.
        config.trusted_proxies = vec!["127.0.0.1".parse().unwrap(), "::1".parse().unwrap()];
        let (rpc, _, server) = support::mock().await;
        let pool =
            crate::storage::db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require")
                .unwrap();
        let api = std::sync::Arc::new(Api::new(config, rpc, pool, [7; 32], [8; 32]));
        let site = || site(&directory).unwrap().router().unwrap();
        let onion = served(site(), Some(api::onion_router(api.clone())));
        let clearnet = api::router(api.clone());
        let send = |router: &Router, request| {
            let router = router.clone();
            async move { router.oneshot(request).await.unwrap() }
        };
        // The app and its relayer on one origin, each with its own headers.
        let page = send(&onion, from_tor("GET", "/app", "")).await;
        assert_eq!(page.status(), 200);
        assert_eq!(page.headers()["x-frame-options"], "DENY");
        let info = send(&onion, from_tor("GET", "/relay/info", "")).await;
        assert_eq!(info.status(), 200);
        assert_eq!(info.headers()["cache-control"], "no-store");
        assert!(!info.headers().contains_key("content-security-policy"));
        // Without a client address the clearnet API refuses the request; the onion class needs
        // none, so the write reaches admission and is asked for work.
        let request = || from_tor("POST", "/relay/submit", "{}");
        assert_eq!(send(&clearnet, request()).await.status(), 400);
        assert_eq!(send(&onion, request()).await.status(), 428);
        let archive = send(&onion, from_tor("GET", "/archive/health", "")).await;
        assert_eq!(archive.status(), 503);
        // Account backups too, with their own body limit: the encoded backup fits, as over HTTPS;
        // this relayer keeps no backups, so it says so once the body is read.
        let bucket = format!(
            "{{\"data\":\"{}\"}}",
            "A".repeat(crate::storage::backup::BUCKET.div_ceil(3) * 4)
        );
        let backup = send(
            &onion,
            from_tor("POST", &format!("/backup/{}", "ab".repeat(32)), &bucket),
        )
        .await;
        assert_eq!(backup.status(), 503);
        let relay = send(&onion, from_tor("POST", "/relay/submit", &bucket)).await;
        assert_eq!(relay.status(), 413);
        assert_eq!(
            send(&onion, from_tor("GET", "/backup/info", ""))
                .await
                .status(),
            503
        );
        // Tor users together are not held to one address's 180 requests a minute.
        for _ in 0..200 {
            assert_eq!(
                send(&onion, from_tor("GET", "/healthz", "")).await.status(),
                200
            );
        }
        // A mirror without a relayer says so on the API's paths, and still serves the app.
        let alone = served(site(), None);
        let info = send(&alone, from_tor("GET", "/relay/info", "")).await;
        assert_eq!(info.status(), 503);
        assert_eq!(
            send(&alone, from_tor("GET", "/app", "")).await.status(),
            200
        );
        server.abort();
        fs::remove_dir_all(directory).unwrap();
    }
}
