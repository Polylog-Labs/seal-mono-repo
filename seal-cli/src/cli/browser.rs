//! Foreground, read-only wallet viewer. The socket has no route to any CLI
//! command, path or signer. Only the projection worker opens the local wallet.
use super::{Cli, Problem, output, units};
use crate::util::{random_bytes, write_new_private};
use anyhow::Result;
use axum::{
    Router,
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri, header},
    response::{Html, IntoResponse, Redirect, Response},
};
use clap::Subcommand;
use serde_json::{Value, json};
use std::{
    io::{IsTerminal, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot},
    time::{Instant, sleep},
};

mod assets;
mod source;
mod view;
use source::Source;

#[derive(Subcommand)]
pub(super) enum Action {
    /// Read the same wallet snapshot as the browser without starting a server
    Show {
        /// Number of recent activity rows. Set 0 to omit activity
        #[arg(long, default_value_t = 10, value_parser=clap::value_parser!(u8).range(..=100))]
        limit: u8,
        /// Also show filled, cancelled and expired local orders
        #[arg(long)]
        include_closed: bool,
    },
    /// Serve this wallet on loopback and open a read-only browser tab. Leave the process running
    Open(Open),
}

#[derive(clap::Args)]
pub(super) struct Open {
    /// Start without launching a browser, e.g. on a headless machine
    #[arg(long)]
    no_open: bool,
    /// Write the private local link to a NEW file instead of printing it
    #[arg(long)]
    url_file: Option<PathBuf>,
    /// TCP port on 127.0.0.1. By default the OS picks a free port
    #[arg(long, default_value_t = 0)]
    port: u16,
    /// Stop serving after this duration, or press Ctrl+C to stop earlier
    #[arg(long,value_parser=units::duration,default_value="30m")]
    timeout: Duration,
}

pub(super) async fn snapshot(cli: &Cli, limit: u8, include_closed: bool) -> Result<Value> {
    let mut data = Source::select(cli).await?.read().await?;
    data["action"] = json!("wallet.show");
    data["readOnly"] = json!(true);
    if let Some(rows) = data["activity"].as_array_mut() {
        rows.truncate(limit.into());
    }
    if let Some(orders) = data["orders"].as_array_mut() {
        let open = orders.iter().filter(|o| active_order(o)).count();
        if !include_closed {
            orders.retain(active_order);
        }
        data["openOrders"] = json!(open);
    }
    Ok(data)
}

fn active_order(order: &Value) -> bool {
    matches!(order["status"].as_str(), Some("open" | "cancelling"))
}

type Channel = oneshot::Sender<Option<Arc<Value>>>;

const ISSUED: u8 = 0;
const OPEN: u8 = 1;
const CLOSED: u8 = 2;

#[derive(Clone)]
struct Session {
    host: String,
    authorization: String,
    entry: String,
    scope: String,
    cookie: String,
    phase: Arc<AtomicU8>,
    snapshots: mpsc::Sender<Channel>,
}

fn denied() -> Response {
    StatusCode::FORBIDDEN.into_response()
}

impl Session {
    async fn snapshot(&self) -> Option<Arc<Value>> {
        let (reply, result) = oneshot::channel();
        self.snapshots.try_send(reply).ok()?;
        result.await.ok().flatten()
    }

    fn enter(&self) -> Response {
        // Retire the launch credential on first use. The redirected URL
        // contains only a random cookie scope and display preferences.
        if self
            .phase
            .compare_exchange(ISSUED, OPEN, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return denied();
        }
        let cookie = format!(
            "{}; HttpOnly; SameSite=Strict; Path={}",
            self.cookie, self.scope
        );
        (
            [(header::SET_COOKIE, cookie)],
            Redirect::to(&format!("{}0-0-0", self.scope)),
        )
            .into_response()
    }

    async fn show(&self, headers: &HeaderMap, path: &str) -> Response {
        if self.phase.load(Ordering::Acquire) != OPEN
            || !headers
                .get_all(header::COOKIE)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(';'))
                .any(|v| v.trim() == self.cookie)
        {
            return denied();
        }
        if path == "close" {
            self.phase.store(CLOSED, Ordering::Release);
            let cookie = format!(
                "seal_view=; HttpOnly; SameSite=Strict; Max-Age=0; Path={}",
                self.scope
            );
            return (
                [(header::SET_COOKIE, cookie)],
                Html(view::notice(
                    "Wallet view closed",
                    "Stop the terminal session with Ctrl+C. Run seal wallet open for a new view.",
                    false,
                )),
            )
                .into_response();
        }
        let Some(screen) = view::Screen::parse(path) else {
            return denied();
        };
        let Some(data) = self.snapshot().await else {
            // RPC errors can contain credentials. Never return their text to a tab.
            return Html(view::notice(
                "Wallet connection paused",
                "Retrying locally. Check the wallet and network in your terminal.",
                true,
            ))
            .into_response();
        };
        if self.phase.load(Ordering::Acquire) != OPEN {
            return denied();
        }
        Html(view::render(screen, &data)).into_response()
    }
}

async fn route(State(s): State<Session>, method: Method, uri: Uri, headers: HeaderMap) -> Response {
    let response = if headers
        .get(header::HOST)
        .is_none_or(|v| v != s.host.as_str())
        || headers
            .get(header::ORIGIN)
            .is_some_and(|v| v != format!("http://{}", s.host).as_str())
        || uri.authority().is_some()
        || uri.query().is_some()
        || headers
            .get("sec-fetch-site")
            .is_some_and(|v| v != "same-origin" && v != "none")
    {
        denied()
    } else if method != Method::GET {
        StatusCode::METHOD_NOT_ALLOWED.into_response()
    } else if uri.path() == s.entry {
        s.enter()
    } else if let Some(path) = uri.path().strip_prefix(&s.scope) {
        s.show(&headers, path).await
    } else if uri.path() == "/" {
        Html(view::notice(
            "Local wallet",
            "Open the private link from your terminal to view this wallet.",
            false,
        ))
        .into_response()
    } else if uri.path() == "/api/wallet" {
        if s.phase.load(Ordering::Acquire) != ISSUED
            || headers
                .get(header::AUTHORIZATION)
                .is_none_or(|auth| auth != s.authorization.as_str())
        {
            denied()
        } else if let Some(data) = s.snapshot().await {
            (
                [(header::CONTENT_TYPE, "application/json")],
                data.to_string(),
            )
                .into_response()
        } else {
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    } else if let Some((kind, bytes)) = assets::get(uri.path()) {
        ([(header::CONTENT_TYPE, kind)], bytes).into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    };
    ([
        (header::CACHE_CONTROL,"no-store"),
        (header::REFERRER_POLICY,"no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS,"nosniff"),
        (header::X_FRAME_OPTIONS,"DENY"),
        (header::CONTENT_SECURITY_POLICY,"default-src 'none'; script-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
        (header::HeaderName::from_static("cross-origin-resource-policy"),"same-origin")
    ],response).into_response()
}

async fn feed(mut source: Source, mut requests: mpsc::Receiver<Channel>, first: Value) {
    let mut snapshot = Some(Arc::new(first));
    let mut checked = Instant::now();
    while let Some(reply) = requests.recv().await {
        if checked.elapsed() >= Duration::from_secs(1) {
            snapshot = source.read().await.ok().map(Arc::new);
            checked = Instant::now();
        }
        let _ = reply.send(snapshot.clone());
    }
}

fn launch(url: &str) -> bool {
    #[cfg(target_os = "macos")]
    let mut command = Command::new("/usr/bin/open");
    #[cfg(windows)]
    let mut command = {
        let mut runner = Command::new("rundll32");
        runner.arg("url.dll,FileProtocolHandler");
        runner
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut command = Command::new("xdg-open");
    // No shell expansion. Keep SEAL-specific secrets out of the opener.
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("SEAL_") {
            command.env_remove(key);
        }
    }
    let Ok(mut child) = command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    true
}

async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = terminate.recv() => {},
                _ = tokio::signal::ctrl_c() => {},
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

pub(super) async fn serve(cli: &Cli, action: &Open) -> Result<()> {
    let Open {
        no_open,
        url_file,
        port,
        timeout,
    } = action;
    if Instant::now().checked_add(*timeout).is_none() {
        return Err(
            Problem::new("invalid_duration", "Choose a shorter wallet session.")
                .field("timeout")
                .usage()
                .into(),
        );
    }
    let mut source = Source::select(cli).await?;
    let first = source.read().await?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, *port))
        .await
        .map_err(|_| {
            Problem::new(
                "wallet_port_unavailable",
                "Cannot start the local wallet. Use --port 0 to choose a free port.",
            )
            .field("port")
        })?;
    let host = listener.local_addr()?.to_string();
    let origin = format!("http://{host}");
    let secret = hex::encode(random_bytes::<32>());
    let entry = format!("/open/{secret}");
    let link = format!("{origin}{entry}");
    let (snapshots, requests) = mpsc::channel(1);
    let session = Session {
        host,
        authorization: format!("Bearer {secret}"),
        entry,
        // Cookies are not port-scoped. Use an unpredictable, per-session
        // path rather than setting a cookie for every 127.0.0.1 service.
        scope: format!("/view/{}/", hex::encode(random_bytes::<16>())),
        cookie: format!("seal_view={}", hex::encode(random_bytes::<32>())),
        phase: Arc::new(AtomicU8::new(ISSUED)),
        snapshots,
    };
    let app = Router::new().fallback(route).with_state(session);

    // The single-use link is a viewing credential. A JSON consumer gets
    // only the path to a private file, never that credential on stdout.
    let link_path = url_file.clone().or_else(|| {
        (cli.json || !std::io::stdout().is_terminal()).then(|| {
            std::env::temp_dir().join(format!(
                "seal-view-{}.url",
                hex::encode(random_bytes::<12>())
            ))
        })
    });
    if let Some(path) = &link_path {
        write_new_private(path, link.as_bytes()).map_err(|_| {
            Problem::new(
                "private_output_required",
                "Choose a new private file for the wallet link.",
            )
            .field("urlFile")
        })?;
    }
    let launched = !*no_open && launch(&link);
    if cli.json {
        let ready = json!({"stage":"serving","origin":origin,"urlFile":link_path,"browserRequested":launched,
            "readOnly":true,"singleUse":true,"timeoutSeconds":timeout.as_secs(),"profile":cli.profile});
        let _ = output::finish(true, Ok(ready));
    } else {
        println!("SEAL · read-only wallet · {origin}");
        if launched {
            println!("Opening the local wallet in your browser.");
        }
        if let Some(file) = &link_path {
            println!("Private viewing link saved to {}", file.display());
        } else {
            println!("Single-use link · keep this on your device\n  {link}");
        }
        println!("Keep this process running. Press Ctrl+C to close the session.");
    }
    let _ = std::io::stdout().flush();

    tokio::select! {
        _=async {let _=axum::serve(listener,app).await;}=>{},
        _=feed(source,requests,first)=>{},
        _=stop_signal()=>{},
        _=sleep(*timeout)=>{},
    }
    if let Some(path) = link_path
        && std::fs::symlink_metadata(&path)
            .is_ok_and(|m| m.is_file() && m.len() == link.len() as u64)
        && std::fs::read(&path).is_ok_and(|bytes| bytes == link.as_bytes())
    {
        let _ = std::fs::remove_file(path);
    }
    Ok(())
}
