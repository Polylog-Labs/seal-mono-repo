//! `GET /relay/checks`: whether each way of reaching SEAL works, checked from this server.
//!
//! Each check loads what a visitor would load: the relayer's own state, the RPC head, any sites the
//! operator names, the onion mirror through tor, and the IPFS copy through this node and a public gateway.
//! Checks run only while someone reads them, at most once a minute, so an idle service sends nothing.
//! Nothing about a user is checked or returned.

use std::{
    collections::BTreeMap,
    env,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use axum::{Json, extract::State};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::watch,
    task::JoinSet,
    time,
};

use super::{
    api::Api,
    rpc::{now, quantity},
};
use crate::runtime::mirror::Reach;

/// Results are reused for this long; a read after that starts the next round.
pub const REFRESH_SECONDS: u64 = 60;
/// The first read waits this long for a round to finish before answering with what it has.
const FIRST_WAIT: Duration = Duration::from_secs(10);
const SITE_TIMEOUT: Duration = Duration::from_secs(20);
/// Onion circuits and public gateway lookups can take tens of seconds when cold.
const SLOW_TIMEOUT: Duration = Duration::from_secs(60);
/// The order book is swept every few seconds; this long without a sweep means it has stopped.
const SWEEP_STALE_SECONDS: u64 = 120;
/// `name=url` pairs, separated by commas. Unset or empty checks no site: a relayer contacts a
/// site only when its operator names it, so no domain's owner learns every relayer's address.
const SITES: &str = "SEAL_STATUS_SITES";
const IPFS_FALLBACK: &str = "SEAL_STATUS_IPFS_FALLBACK";
const IPFS_PRIMARY: &str = "ipfs.dweb.link";
const OFF: &str = "mirror not enabled";

pub struct Checks {
    reach: Mutex<Reach>,
    results: Mutex<Results>,
    rounds: watch::Sender<u64>,
    client: reqwest::Client,
    primary: Gateway,
    fallback: Gateway,
}

#[derive(Default)]
struct Results {
    entries: BTreeMap<String, Value>,
    refreshed_at: Option<u64>,
    running: bool,
}

impl Default for Checks {
    fn default() -> Self {
        Self {
            reach: Mutex::default(),
            results: Mutex::default(),
            primary: Gateway::default(),
            fallback: Gateway::default(),
            rounds: watch::channel(0).0,
            client: reqwest::Client::builder()
                .timeout(SITE_TIMEOUT)
                .user_agent("seal-status-check")
                .build()
                .expect("an HTTP client with default TLS roots"),
        }
    }
}

impl Checks {
    /// Records where the mirror is published, once it has started.
    pub fn mirrored(&self, reach: Reach) {
        *self.reach.lock().unwrap() = reach;
    }
}

/// One check's outcome. `ok` is `None` when the thing checked is turned off.
#[derive(Default)]
struct Outcome {
    ok: Option<bool>,
    detail: String,
    fallback: bool,
    /// Time of the last 429 when the gateway was skipped this round.
    cached_at: Option<u64>,
}

impl Outcome {
    fn up(detail: impl Into<String>) -> Self {
        Self {
            ok: Some(true),
            detail: detail.into(),
            ..Self::default()
        }
    }
    fn down(detail: impl Into<String>) -> Self {
        Self {
            ok: Some(false),
            detail: detail.into(),
            ..Self::default()
        }
    }
    fn off() -> Self {
        Self {
            ok: None,
            detail: OFF.into(),
            ..Self::default()
        }
    }
}

/// What to check, in the order the answer lists it.
#[derive(Clone)]
enum Check {
    Relayer,
    Rpc,
    Site(String),
    Onion,
    IpfsLocal,
    IpfsPublic,
}

fn sites() -> Vec<(String, String)> {
    parse_sites(&env::var(SITES).unwrap_or_default())
}

fn parse_sites(setting: &str) -> Vec<(String, String)> {
    setting
        .split(',')
        .filter_map(|pair| {
            let (name, url) = pair.trim().split_once('=')?;
            let name = name.trim();
            let url = url.trim();
            let named =
                !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
            let reserved = ["relayer", "rpc", "onion", "ipfs-local", "ipfs-public"].contains(&name);
            (named && !reserved && (url.starts_with("https://") || url.starts_with("http://")))
                .then(|| (name.to_owned(), url.to_owned()))
        })
        .collect()
}

fn plan(sites: Vec<(String, String)>) -> Vec<(String, Check)> {
    let mut plan = vec![
        ("relayer".to_owned(), Check::Relayer),
        ("rpc".to_owned(), Check::Rpc),
    ];
    plan.extend(
        sites
            .into_iter()
            .map(|(name, url)| (name, Check::Site(url))),
    );
    plan.extend([
        ("onion".to_owned(), Check::Onion),
        ("ipfs-local".to_owned(), Check::IpfsLocal),
        ("ipfs-public".to_owned(), Check::IpfsPublic),
    ]);
    plan
}

pub async fn checks(State(api): State<Arc<Api>>) -> Json<Value> {
    let (start, first) = {
        let mut results = api.checks.results.lock().unwrap();
        let stale = results
            .refreshed_at
            .is_none_or(|at| now() >= at + REFRESH_SECONDS);
        let start = stale && !results.running;
        if start {
            results.running = true;
        }
        (start, results.refreshed_at.is_none())
    };
    let mut rounds = api.checks.rounds.subscribe();
    if start {
        tokio::spawn(refresh(api.clone()));
    }
    if first {
        let _ = time::timeout(FIRST_WAIT, rounds.changed()).await;
    }
    Json(answer(&api))
}

fn answer(api: &Api) -> Value {
    let reach = api.checks.reach.lock().unwrap().clone();
    let results = api.checks.results.lock().unwrap();
    let checks: Vec<Value> = plan(sites())
        .into_iter()
        .map(|(name, _)| {
            results.entries.get(&name).cloned().unwrap_or_else(|| {
                json!({"name":name,"ok":null,"latencyMs":null,"checkedAt":null,"detail":"checking"})
            })
        })
        .collect();
    json!({
        "checks": checks,
        "history": api.history.status(),
        "onionAddress": reach.onion.map(|host| format!("http://{host}")),
        "ipfsCid": reach.ipfs_cid,
        "refreshSeconds": REFRESH_SECONDS,
        "refreshedAt": results.refreshed_at,
    })
}

/// Runs every check at once and records each as it finishes.
async fn refresh(api: Arc<Api>) {
    let mut round = JoinSet::new();
    for (name, check) in plan(sites()) {
        let api = api.clone();
        round.spawn(async move {
            let started = Instant::now();
            let outcome = run(&api, &check).await;
            let latency = (outcome.ok.is_some() && outcome.cached_at.is_none())
                .then(|| u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX));
            let mut entry = json!({
                "name": name, "ok": outcome.ok, "latencyMs": latency,
                "checkedAt": outcome.cached_at.unwrap_or_else(now), "detail": outcome.detail,
            });
            if outcome.fallback {
                entry["fallback"] = json!(true);
            }
            api.checks
                .results
                .lock()
                .unwrap()
                .entries
                .insert(name, entry);
        });
    }
    while round.join_next().await.is_some() {}
    {
        let mut results = api.checks.results.lock().unwrap();
        results.refreshed_at = Some(now());
        results.running = false;
    }
    api.checks.rounds.send_modify(|round| *round += 1);
}

async fn run(api: &Api, check: &Check) -> Outcome {
    let reach = api.checks.reach.lock().unwrap().clone();
    match check {
        Check::Relayer => relayer(api).await,
        Check::Rpc => match api.rpc.head(&api.config).await {
            Ok(head) => {
                let age = now().saturating_sub(head.timestamp);
                let detail = format!("block {}, {age} s old", head.number);
                if age <= api.config.max_block_age_seconds {
                    Outcome::up(detail)
                } else {
                    Outcome::down(detail)
                }
            }
            Err(_) => Outcome::down("no answer"),
        },
        Check::Site(url) => http(&api.checks.client, url, SITE_TIMEOUT).await,
        Check::Onion => match (reach.onion, reach.onion_socks) {
            (Some(host), Some(socks)) => {
                match time::timeout(SLOW_TIMEOUT, onion(&socks, &host)).await {
                    Ok(Ok(status)) if (200..400).contains(&status) => {
                        Outcome::up(format!("HTTP {status} through tor"))
                    }
                    Ok(Ok(status)) => Outcome::down(format!("HTTP {status} through tor")),
                    Ok(Err(error)) => Outcome::down(format!("{error:#}")),
                    Err(_) => Outcome::down("timed out"),
                }
            }
            (Some(_), None) => Outcome {
                detail: "onion published; self-check needs a shorter SEAL_ONION_DIR path".into(),
                ..Outcome::off()
            },
            (None, _) => Outcome::off(),
        },
        Check::IpfsLocal => match (reach.ipfs_cid, reach.ipfs_gateway) {
            (Some(cid), Some(gateway)) => {
                http(
                    &api.checks.client,
                    &format!("http://{gateway}/ipfs/{cid}/"),
                    SITE_TIMEOUT,
                )
                .await
            }
            _ => Outcome::off(),
        },
        Check::IpfsPublic => match reach.ipfs_cid {
            Some(cid) => {
                let fallback = env::var(IPFS_FALLBACK)
                    .ok()
                    .and_then(|host| fallback_url(&cid, host.trim()));
                api.checks
                    .public_ipfs(
                        &format!("https://{cid}.{IPFS_PRIMARY}/"),
                        fallback.as_deref(),
                    )
                    .await
            }
            None => Outcome::off(),
        },
    }
}

/// The relayer can take actions: signing is on, the executor holds ETH, and the book is swept.
async fn relayer(api: &Api) -> Outcome {
    let config = &api.config;
    if config.pause_signing {
        return Outcome::down("signing paused");
    }
    if api.direct.is_none() {
        return Outcome::down("relayer not running");
    }
    match api
        .rpc
        .request("eth_getBalance", json!([config.executor, "latest"]))
        .await
        .and_then(|balance| quantity(&balance))
    {
        Ok(balance) if balance.is_zero() => return Outcome::down("executor has no ETH"),
        Ok(_) => {}
        Err(_) => return Outcome::down("executor balance unavailable"),
    }
    if config.intent_adapter.is_some() {
        let (last, error) = api.health.book_state();
        match last {
            Some(at) if now().saturating_sub(at) <= SWEEP_STALE_SECONDS => {}
            Some(at) => {
                return Outcome::down(format!(
                    "order book last swept {} s ago{}",
                    now().saturating_sub(at),
                    error
                        .map(|stage| format!(" ({stage} failing)"))
                        .unwrap_or_default()
                ));
            }
            None if now().saturating_sub(api.health.started_at()) <= SWEEP_STALE_SECONDS => {}
            None => {
                return Outcome::down(format!(
                    "order book not swept yet{}",
                    error
                        .map(|stage| format!(" ({stage} failing)"))
                        .unwrap_or_default()
                ));
            }
        }
    }
    Outcome::up("accepting actions")
}

/// A subdomain gateway gives each release its own origin. The operator names just the suffix.
fn fallback_url(cid: &str, host: &str) -> Option<String> {
    if host.eq_ignore_ascii_case(IPFS_PRIMARY)
        || !host.contains('.')
        || !host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
    {
        return None;
    }
    Some(format!("https://{cid}.{host}/"))
}

#[derive(Default)]
struct Gateway {
    cooldown: Mutex<Option<(Instant, u64)>>,
}

impl Gateway {
    async fn check(&self, client: &reqwest::Client, url: &str) -> Outcome {
        if let Some((retry_at, checked_at)) = *self.cooldown.lock().unwrap()
            && Instant::now() < retry_at
        {
            return Outcome {
                cached_at: Some(checked_at),
                ..Outcome::down("HTTP 429")
            };
        }
        let result = client.get(url).timeout(SLOW_TIMEOUT).send().await;
        if let Ok(response) = &result
            && response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS
        {
            let seconds = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok()?.parse::<u64>().ok())
                .unwrap_or(300)
                .clamp(REFRESH_SECONDS, 3600);
            *self.cooldown.lock().unwrap() =
                Some((Instant::now() + Duration::from_secs(seconds), now()));
        }
        http_outcome(result)
    }
}

impl Checks {
    async fn public_ipfs(&self, primary: &str, fallback: Option<&str>) -> Outcome {
        let outcome = self.primary.check(&self.client, primary).await;
        if outcome.ok == Some(false)
            && let Some(url) = fallback
        {
            let alternate = self.fallback.check(&self.client, url).await;
            if alternate.ok == Some(true) {
                return Outcome {
                    fallback: true,
                    ..alternate
                };
            }
        }
        outcome
    }
}

async fn http(client: &reqwest::Client, url: &str, timeout: Duration) -> Outcome {
    http_outcome(client.get(url).timeout(timeout).send().await)
}

fn http_outcome(result: reqwest::Result<reqwest::Response>) -> Outcome {
    match result {
        Ok(response) if response.status().is_success() => {
            Outcome::up(format!("HTTP {}", response.status().as_u16()))
        }
        Ok(response) => Outcome::down(format!("HTTP {}", response.status().as_u16())),
        Err(error) if error.is_timeout() => Outcome::down("timed out"),
        Err(error) if error.is_connect() => Outcome::down("connection failed"),
        Err(_) => Outcome::down("request failed"),
    }
}

/// Loads the onion mirror's front page through tor's client socket, the way a visitor would.
async fn onion(socks: &Path, host: &str) -> Result<u16> {
    let stream = tokio::net::UnixStream::connect(socks)
        .await
        .context("tor client socket unavailable")?;
    fetch_through_socks(stream, host).await
}

/// A SOCKS5 connect to `host:80` (RFC 1928, no authentication), then `GET /`. Returns the status.
async fn fetch_through_socks(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    host: &str,
) -> Result<u16> {
    let name = u8::try_from(host.len()).context("onion address too long")?;
    stream.write_all(&[5, 1, 0]).await?;
    let mut choice = [0u8; 2];
    stream.read_exact(&mut choice).await?;
    ensure!(choice == [5, 0], "tor refused the SOCKS greeting");
    let mut request = vec![5, 1, 0, 3, name];
    request.extend_from_slice(host.as_bytes());
    request.extend_from_slice(&80u16.to_be_bytes());
    stream.write_all(&request).await?;
    let mut reply = [0u8; 4];
    stream.read_exact(&mut reply).await?;
    ensure!(reply[0] == 5, "tor sent an invalid SOCKS reply");
    if reply[1] != 0 {
        // Tor's extended codes for onion services (0xF0 and up) say which step failed.
        bail!(match reply[1] {
            4 | 0xF0 => "onion service not found",
            6 | 0xF2 | 0xF3 => "onion service did not answer",
            0xF1 => "onion descriptor invalid",
            0xF6 => "onion address invalid",
            _ => "tor could not connect to the onion service",
        });
    }
    let bound = match reply[3] {
        1 => 4,
        4 => 16,
        3 => usize::from(stream.read_u8().await?),
        _ => bail!("tor sent an invalid SOCKS address"),
    };
    let mut address = vec![0u8; bound + 2];
    stream.read_exact(&mut address).await?;
    stream
        .write_all(
            format!("GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nUser-Agent: seal-status-check\r\n\r\n")
                .as_bytes(),
        )
        .await?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n") && head.len() < 256 {
        if stream.read(&mut byte).await? == 0 {
            break;
        }
        head.push(byte[0]);
    }
    let line = String::from_utf8_lossy(&head);
    let mut parts = line.split_whitespace();
    ensure!(
        parts
            .next()
            .is_some_and(|version| version.starts_with("HTTP/1.")),
        "the onion mirror did not answer over HTTP"
    );
    parts
        .next()
        .and_then(|status| status.parse::<u16>().ok())
        .context("the onion mirror sent no status")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    /// A tor stand-in: checks the SOCKS5 exchange, then answers the HTTP request.
    async fn tor(mut stream: tokio::io::DuplexStream, code: u8, answer: &'static [u8]) {
        let mut greeting = [0u8; 3];
        stream.read_exact(&mut greeting).await.unwrap();
        assert_eq!(greeting, [5, 1, 0]);
        stream.write_all(&[5, 0]).await.unwrap();
        let mut head = [0u8; 5];
        stream.read_exact(&mut head).await.unwrap();
        assert_eq!(head[..4], [5, 1, 0, 3]);
        let mut host = vec![0u8; usize::from(head[4]) + 2];
        stream.read_exact(&mut host).await.unwrap();
        assert_eq!(&host[..host.len() - 2], b"example.onion");
        assert_eq!(host[host.len() - 2..], [0, 80]);
        stream
            .write_all(&[5, code, 0, 1, 0, 0, 0, 0, 0, 0])
            .await
            .unwrap();
        if code != 0 {
            return;
        }
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            request.push(stream.read_u8().await.unwrap());
        }
        assert!(request.starts_with(b"GET / HTTP/1.1\r\nHost: example.onion\r\n"));
        stream.write_all(answer).await.unwrap();
    }

    async fn fetch(code: u8, answer: &'static [u8]) -> Result<u16> {
        let (client, server) = duplex(1024);
        let tor = tokio::spawn(tor(server, code, answer));
        let status = fetch_through_socks(client, "example.onion").await;
        tor.await.unwrap();
        status
    }

    #[tokio::test]
    async fn loads_the_onion_front_page_through_socks() {
        assert_eq!(
            fetch(0, b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap(),
            200
        );
        assert_eq!(fetch(0, b"HTTP/1.1 503 Busy\r\n\r\n").await.unwrap(), 503);
        assert_eq!(
            fetch(0xF0, b"").await.unwrap_err().to_string(),
            "onion service not found"
        );
        assert!(fetch(0, b"SSH-2.0\r\n").await.is_err());
    }

    #[test]
    fn fallback_uses_a_distinct_subdomain_gateway() {
        assert_eq!(
            fallback_url("bafy", "ipfs.example.org").unwrap(),
            "https://bafy.ipfs.example.org/"
        );
        for host in [
            "",
            IPFS_PRIMARY,
            "https://example.org",
            "example.org/path",
            "a@b.example",
            "example..org",
        ] {
            assert!(fallback_url("bafy", host).is_none());
        }
    }

    #[tokio::test]
    async fn rate_limited_gateway_waits_before_retrying_and_recovers() {
        use axum::{Router, routing::get};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let primary = format!("http://{}/", listener.local_addr().unwrap());
        let fallback = format!("{primary}fallback");
        let app = Router::new()
            .route(
                "/",
                get(async move || {
                    if counter.fetch_add(1, Ordering::Relaxed) == 0 {
                        (
                            axum::http::StatusCode::TOO_MANY_REQUESTS,
                            [("retry-after", "900")],
                        )
                    } else {
                        (axum::http::StatusCode::OK, [("retry-after", "0")])
                    }
                }),
            )
            .route("/fallback", get(async || "ok"));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let checks = Checks::default();
        let before = Instant::now();
        let answer = checks.public_ipfs(&primary, Some(&fallback)).await;
        assert!(answer.fallback && answer.ok == Some(true));
        assert!(
            checks.primary.cooldown.lock().unwrap().unwrap().0 >= before + Duration::from_secs(900)
        );
        let limited = checks.public_ipfs(&primary, None).await;
        assert!(limited.cached_at.is_some());
        assert_eq!(
            (limited.ok, limited.detail.as_str()),
            (Some(false), "HTTP 429")
        );
        assert!(checks.public_ipfs(&primary, Some(&fallback)).await.fallback);
        assert_eq!(hits.load(Ordering::Relaxed), 1);
        *checks.primary.cooldown.lock().unwrap() = Some((Instant::now(), now()));
        let recovered = checks.public_ipfs(&primary, Some(&fallback)).await;
        assert_eq!(recovered.ok, Some(true));
        assert!(!recovered.fallback);
        assert_eq!(hits.load(Ordering::Relaxed), 2);
        server.abort();
    }

    #[test]
    fn sites_come_from_the_setting_and_cannot_replace_built_in_checks() {
        let names = |setting: &str| -> Vec<String> {
            plan(parse_sites(setting))
                .into_iter()
                .map(|(name, _)| name)
                .collect()
        };
        // No site is checked unless the operator names one.
        assert_eq!(
            names(""),
            ["relayer", "rpc", "onion", "ipfs-local", "ipfs-public"]
        );
        assert_eq!(
            names("app=https://app.example.org,docs=https://docs.example.org"),
            [
                "relayer",
                "rpc",
                "app",
                "docs",
                "onion",
                "ipfs-local",
                "ipfs-public"
            ]
        );
        assert_eq!(
            parse_sites(
                " mine = https://example.org , rpc=https://x.org, bad name=https://y.org, ftp=ftp://z"
            ),
            [("mine".to_owned(), "https://example.org".to_owned())]
        );
        assert!(parse_sites("").is_empty());
    }
}
