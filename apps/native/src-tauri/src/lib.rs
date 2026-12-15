//! The SEAL app shell. The page is apps/web built with `--shell app` and served from inside the
//! app (tauri.conf.json `frontendDist`): the app never loads the website. The page reaches the
//! native side only through the commands below (apps/web/src/platform/native.ts).

use seal_app_core::{Proof, ProofKind};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Url;
use tauri::webview::DownloadEvent;
use tauri_plugin_opener::OpenerExt;

/// The app's own pages: the bundled site, on the scheme each platform serves it from
/// (`tauri://localhost` on Apple platforms, `http(s)://tauri.localhost` elsewhere), plus the
/// blob: and about: URLs a page makes for itself (a file download).
fn in_app(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "blob" | "about" => true,
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// The window never leaves the app's own pages: a website can't take its place. A link to an
/// https site opens in the system browser instead; anything else is refused.
fn navigation_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|webview, url| {
            if in_app(url) {
                return true;
            }
            if url.scheme() == "https" {
                let _ = webview.opener().open_url(url.as_str(), None::<&str>);
            }
            false
        })
        .build()
}

/// Proves a witness of the browser prover natively and checks it (seal_app_core::prove). Runs
/// off the main thread so the window stays responsive.
#[tauri::command]
async fn prove(kind: ProofKind, witness: String) -> Result<Proof, String> {
    tauri::async_runtime::spawn_blocking(move || seal_app_core::prove(kind, &witness))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("{error:#}"))
}

/// Face ID or Touch ID unlock (seal_app_keychain): what the device has, and whether it's set up.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Biometrics {
    /// "Face ID", "Touch ID" or "Optic ID"; none without the hardware.
    method: Option<&'static str>,
    ready: bool,
}

#[tauri::command]
fn biometric_status() -> Biometrics {
    let status = seal_app_keychain::status();
    Biometrics {
        method: status.method.map(seal_app_keychain::Method::name),
        ready: status.ready,
    }
}

/// The page's prompt text, translated: short, one line.
fn reason(text: String) -> Result<String, String> {
    if text.trim().is_empty() || text.len() > 200 || text.contains('\n') {
        return Err("failed: bad prompt text".into());
    }
    Ok(text)
}

async fn keychain<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, seal_app_keychain::Error> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("failed: {error}"))?
        .map_err(|error| error.to_string())
}

/// Makes the unlock secret `id` and opens it once (Face ID or Touch ID). Returns its output on
/// `salt`, which the page uses as a passkey's PRF output (passkey-unlock.ts).
#[tauri::command]
async fn biometric_create(id: String, salt: Vec<u8>, reason: String) -> Result<[u8; 32], String> {
    let reason = self::reason(reason)?;
    keychain(move || seal_app_keychain::create(&id, &salt, &reason)).await
}

/// After Face ID or Touch ID: the unlock secret's output on `salt`.
#[tauri::command]
async fn biometric_unlock(id: String, salt: Vec<u8>, reason: String) -> Result<[u8; 32], String> {
    let reason = self::reason(reason)?;
    keychain(move || seal_app_keychain::unlock(&id, &salt, &reason)).await
}

#[tauri::command]
async fn biometric_forget(id: String) -> Result<(), String> {
    keychain(move || seal_app_keychain::forget(&id)).await
}

/// The account copies the app keeps (apps/web/src/account-folder-backup.ts writes them): the
/// encrypted account file, a new one a few seconds after each change, in the app's own data
/// folder. Nothing to download or choose. The newest `KEPT_COPIES` of each account are kept.
const KEPT_COPIES: usize = 30;
const MAX_COPY_BYTES: usize = 16 << 20;

fn copies_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("accounts");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

/// `seal-account-<8 hex of the id>-…​.json`, as account-folder-backup.ts names them; the prefix
/// up to the second dash after "seal-account" is the account's.
fn copy_name(name: &str) -> Result<&str, String> {
    let rest = name.strip_prefix("seal-account-").unwrap_or("");
    let account = rest.get(..8).unwrap_or("");
    if name.len() > 200
        || !name.ends_with(".json")
        || account.len() != 8
        || !account.bytes().all(|b| b.is_ascii_hexdigit())
        || rest.as_bytes().get(8) != Some(&b'-')
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        || name.contains("..")
    {
        return Err("Not an account copy name.".into());
    }
    Ok(&name[..("seal-account-".len() + 9)])
}

#[tauri::command]
async fn account_copy_read(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
    copy_name(&name)?;
    match std::fs::read_to_string(copies_dir(&app)?.join(&name)) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// Saves a copy under a name not used yet (the same text again is fine), whole or not at all.
#[tauri::command]
async fn account_copy_write(
    app: tauri::AppHandle,
    name: String,
    text: String,
) -> Result<(), String> {
    use std::io::Write;
    let account = copy_name(&name)?.to_owned();
    if text.len() > MAX_COPY_BYTES {
        return Err("The account copy is too large.".into());
    }
    let dir = copies_dir(&app)?;
    let path = dir.join(&name);
    if let Ok(saved) = std::fs::read_to_string(&path) {
        return if saved == text {
            Ok(())
        } else {
            Err("The backup generation already contains different data.".into())
        };
    }
    let partial = dir.join(format!(".{name}.partial"));
    let mut file = std::fs::File::create(&partial).map_err(|error| error.to_string())?;
    file.write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|error| error.to_string())?;
    drop(file);
    std::fs::rename(&partial, &path).map_err(|error| error.to_string())?;
    // Old copies of this account, beyond the newest few.
    let mut own: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(&dir)
        .map_err(|error| error.to_string())?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(&account))
        .filter_map(|entry| Some((entry.metadata().ok()?.modified().ok()?, entry.path())))
        .collect();
    own.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, old) in own.into_iter().skip(KEPT_COPIES) {
        let _ = std::fs::remove_file(old);
    }
    Ok(())
}

/// Deletes the copies of one account (`account`: the 8 hex digits its copies are named by), or of
/// every account: removing an account from this device, or erasing SEAL's data here, removes
/// what the app kept of it too. Its 24 words (and any relayer backup) still restore it.
#[tauri::command]
async fn account_copies_forget(
    app: tauri::AppHandle,
    account: Option<String>,
) -> Result<(), String> {
    let prefix = match &account {
        Some(hex) if hex.len() == 8 && hex.bytes().all(|b| b.is_ascii_hexdigit()) => {
            format!("seal-account-{}-", hex.to_ascii_lowercase())
        }
        Some(_) => return Err("Not an account.".into()),
        None => "seal-account-".into(),
    };
    for entry in std::fs::read_dir(copies_dir(&app)?).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.to_ascii_lowercase().starts_with(&prefix)
            || name.to_ascii_lowercase().starts_with(&format!(".{prefix}"))
        {
            std::fs::remove_file(entry.path()).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

/// The names of the account copies the app holds, newest first.
#[tauri::command]
async fn account_copies(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let mut found: Vec<(std::time::SystemTime, String)> = std::fs::read_dir(copies_dir(&app)?)
        .map_err(|error| error.to_string())?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            copy_name(&name).ok()?;
            Some((entry.metadata().ok()?.modified().ok()?, name))
        })
        .collect();
    found.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(found.into_iter().map(|(_, name)| name).collect())
}

/// What the page shows about the native side: cores and platform.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeInfo {
    threads: usize,
    os: &'static str,
    arch: &'static str,
    version: &'static str,
}

#[tauri::command]
fn native_info() -> NativeInfo {
    NativeInfo {
        threads: seal_app_core::threads(),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        version: env!("CARGO_PKG_VERSION"),
    }
}

/// Proves the sample transfer witness (a local chain, no funds) and returns its proving time
/// in milliseconds: a benchmark that needs no account.
#[tauri::command]
async fn bench_prove(kind: ProofKind) -> Result<f64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        seal_app_core::prove(kind, &seal_app_core::sample::transfer_witness()).map(|p| p.ms)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| format!("{error:#}"))
}

/// The scripted smoke run: started with SEAL_APP_SMOKE=1, the page runs src/smoke.js once it
/// has loaded and reports here. Without it the command refuses and no script is injected.
fn smoke_run() -> bool {
    std::env::var_os("SEAL_APP_SMOKE").is_some_and(|value| value == "1")
}

/// Prints the smoke report as one line (`SEAL_SMOKE {...}`) and exits: 0 if every check passed.
/// On a phone it also writes the report to the app's tmp folder (`seal-smoke.json`), since a
/// simulator run's printed output is hard to catch.
#[tauri::command]
fn smoke_report(app: tauri::AppHandle, report: serde_json::Value) -> Result<(), String> {
    if !smoke_run() {
        return Err("Not a smoke run".into());
    }
    let ok = report.get("ok").and_then(serde_json::Value::as_bool) == Some(true);
    println!("SEAL_SMOKE {report}");
    #[cfg(mobile)]
    let _ = std::fs::write(
        std::env::temp_dir().join("seal-smoke.json"),
        report.to_string(),
    );
    app.exit(if ok { 0 } else { 1 });
    Ok(())
}

/// The main window (tauri.conf.json, `create: false`), made here so it can save downloads: the
/// account file, statements, receipts. A download never replaces an existing file. On a desktop it
/// goes to the Downloads folder (wry numbers a repeated name) and is then shown in its folder,
/// ready to drag back in for the backup check. On iPhone it goes to a private temporary folder and
/// the share sheet opens on it (seal-app-share): Save to Files, Print, AirDrop. Should the sheet
/// fail to open, the file moves to the app's Documents folder, which the Files app shows as
/// On My iPhone, SEAL (Info.ios.plist).
fn main_window(app: &tauri::App) -> tauri::Result<()> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .expect("tauri.conf.json defines the main window");
    // macOS reports no path when a download finishes: keep the one chosen when it started.
    let destinations = Mutex::new(HashMap::<String, PathBuf>::new());
    tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
        .on_download(move |_webview, event| {
            match event {
                DownloadEvent::Requested { url, destination } => {
                    #[cfg(mobile)]
                    if let Some(name) = destination.file_name().map(|name| name.to_owned()) {
                        let dir = mobile_downloads();
                        let _ = std::fs::create_dir_all(&dir);
                        *destination = unused_path(dir.join(name));
                    }
                    if let Ok(mut map) = destinations.lock() {
                        map.insert(url.to_string(), destination.clone());
                    }
                }
                DownloadEvent::Finished { url, path, success } => {
                    let saved = destinations
                        .lock()
                        .ok()
                        .and_then(|mut map| map.remove(url.as_str()));
                    if let (true, Some(path)) = (success, path.or(saved)) {
                        downloaded(_webview, path);
                    }
                }
                _ => {}
            }
            true
        })
        .build()?;
    Ok(())
}

/// `path`, or the first of `name (1).ext`, `name (2).ext`, … that doesn't exist yet.
#[cfg(mobile)]
fn unused_path(path: PathBuf) -> PathBuf {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let mut candidate = path.clone();
    let mut n = 1;
    while candidate.exists() {
        candidate.set_file_name(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    candidate
}

/// Where iPhone downloads wait for the share sheet: inside the app's tmp folder, which the Files
/// app doesn't show and backups leave out.
#[cfg(mobile)]
fn mobile_downloads() -> PathBuf {
    std::env::temp_dir().join("downloads")
}

/// A finished download: shown in Finder on a desktop, offered in the share sheet on iPhone; in a
/// smoke run, reported and removed.
fn downloaded(_webview: tauri::Webview, path: PathBuf) {
    if smoke_run() {
        println!("SEAL_SMOKE_DOWNLOAD {}", path.display());
        let _ = std::fs::remove_file(path);
        return;
    }
    #[cfg(desktop)]
    let _ = tauri_plugin_opener::reveal_item_in_dir(path);
    #[cfg(mobile)]
    {
        use tauri::Manager;
        let documents = _webview.path().document_dir();
        let _ = _webview.app_handle().run_on_main_thread(move || {
            #[cfg(target_os = "ios")]
            if seal_app_share::share_file(&path) {
                return;
            }
            // No sheet: keep the file where the Files app shows it, as On My iPhone, SEAL.
            if let (Ok(dir), Some(name)) = (documents, path.file_name()) {
                let _ = std::fs::rename(&path, unused_path(dir.join(name)));
            }
        });
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(navigation_guard());
    if smoke_run() {
        builder = builder.plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("smoke")
                .js_init_script(include_str!("smoke.js").to_string())
                .build(),
        );
    }
    builder
        .setup(|app| {
            // A copy a share left behind, when an action in the sheet was cancelled halfway.
            #[cfg(target_os = "ios")]
            seal_app_share::clear_leftovers(&mobile_downloads());
            Ok(main_window(app)?)
        })
        .invoke_handler(tauri::generate_handler![
            prove,
            native_info,
            bench_prove,
            biometric_status,
            biometric_create,
            biometric_unlock,
            biometric_forget,
            account_copy_read,
            account_copy_write,
            account_copies,
            account_copies_forget,
            smoke_report
        ])
        .run(tauri::generate_context!())
        .expect("the SEAL app failed to start");
}
