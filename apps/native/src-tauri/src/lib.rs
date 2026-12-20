//! The SEAL app shell. The page is apps/web built with `--shell app` and served from inside the
//! app (tauri.conf.json `frontendDist`): the app never loads the website. The page reaches the
//! native side only through the commands below (apps/web/src/platform/native.ts).

mod copies;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod payments;
#[cfg(target_os = "macos")]
mod zoom;

use seal_app_core::{Proof, ProofKind};
use seal_app_share::{Export, ShareOutcome};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::webview::DownloadEvent;
use tauri::{Emitter, Url};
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

/// Only the launch cover has this tag (main.mm). This command can never
/// remove the separate privacy cover used when the app is inactive.
#[cfg(target_os = "ios")]
#[tauri::command]
fn first_frame(app: tauri::AppHandle) -> Result<(), String> {
    use objc2_ui_kit::{UIApplication, UIWindowScene};

    app.run_on_main_thread(|| {
        let Some(main) = objc2::MainThreadMarker::new() else {
            return;
        };
        for scene in UIApplication::sharedApplication(main)
            .connectedScenes()
            .iter()
        {
            if let Some(scene) = scene.downcast_ref::<UIWindowScene>() {
                for window in scene.windows().iter() {
                    if let Some(launch) = window.viewWithTag(0x5345_414C) {
                        launch.removeFromSuperview();
                    }
                }
            }
        }
    })
    .map_err(|error| error.to_string())
}

/// Open the Mac window once the sidebar, theme and initial account state
/// have been laid out. Reloading or switching networks shouldn't raise it.
#[cfg(target_os = "macos")]
#[tauri::command]
fn first_frame(window: tauri::WebviewWindow) -> Result<(), String> {
    use std::sync::atomic::{AtomicBool, Ordering};
    static SHOWN: AtomicBool = AtomicBool::new(false);
    if !SHOWN.swap(true, Ordering::Relaxed)
        && let Err(error) = window.show()
    {
        SHOWN.store(false, Ordering::Relaxed);
        return Err(error.to_string());
    }
    Ok(())
}

/// One detent on the Overview ring. Preparing the same generator between
/// detents reduces latency without playing anything while the finger rests.
#[cfg(target_os = "ios")]
#[tauri::command]
fn refresh_feedback(app: tauri::AppHandle, intensity: f64) -> Result<(), String> {
    use objc2::rc::Retained;
    use objc2_ui_kit::UIImpactFeedbackGenerator;
    use std::cell::OnceCell;

    thread_local! {
        static GENERATOR: OnceCell<Retained<UIImpactFeedbackGenerator>> = const { OnceCell::new() };
    }
    app.run_on_main_thread(move || {
        if let Some(main) = objc2::MainThreadMarker::new() {
            GENERATOR.with(|cell| {
                let impact = cell.get_or_init(|| UIImpactFeedbackGenerator::new(main));
                impact.impactOccurredWithIntensity(intensity.clamp(0.0, 1.0));
                if intensity < 1.0 {
                    impact.prepare();
                }
            });
        }
    })
    .map_err(|error| error.to_string())
}

/// Face ID or Touch ID unlock (seal_app_keychain): what the device has, and whether it's set up.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Biometrics {
    /// "Face ID", "Touch ID" or "Optic ID"; none without the hardware.
    method: Option<&'static str>,
    ready: bool,
    protected: bool,
}

#[tauri::command]
fn biometric_status() -> Biometrics {
    let status = seal_app_keychain::status();
    Biometrics {
        method: status.method.map(seal_app_keychain::Method::name),
        ready: status.ready,
        protected: status.protected,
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

#[cfg(target_os = "ios")]
#[tauri::command]
async fn pin_create(id: String, pin: String, salt: Vec<u8>) -> Result<[u8; 32], String> {
    keychain(move || seal_app_keychain::pin::create(&id, pin, &salt)).await
}

#[cfg(target_os = "ios")]
#[tauri::command]
async fn pin_unlock(id: String, pin: String, salt: Vec<u8>) -> Result<[u8; 32], String> {
    keychain(move || seal_app_keychain::pin::unlock(&id, pin, &salt)).await
}

#[cfg(target_os = "ios")]
#[tauri::command]
async fn pin_forget(id: String) -> Result<(), String> {
    keychain(move || seal_app_keychain::pin::forget(&id)).await
}

/// SEAL's own copies stay in the application data directory.
fn copies_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    // A smoke check must never list, modify or delete the owner's backups.
    let dir = if smoke_run() {
        std::env::temp_dir().join(format!("seal-smoke-copies-{}", std::process::id()))
    } else {
        app.path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join("accounts")
    };
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

#[tauri::command]
async fn account_copy_read(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
    copies::read(&copies_dir(&app)?, &name)
}

#[tauri::command]
async fn account_copy_write(
    app: tauri::AppHandle,
    name: String,
    text: String,
) -> Result<(), String> {
    copies::write(&copies_dir(&app)?, &name, &text)
}

#[tauri::command]
async fn account_copies_forget(
    app: tauri::AppHandle,
    account: Option<String>,
    include_legacy: bool,
) -> Result<(), String> {
    copies::forget(&copies_dir(&app)?, account.as_deref(), include_legacy)
}

#[tauri::command]
async fn account_copies(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    copies::list(&copies_dir(&app)?)
}

/// What the page shows about the native side: cores and platform.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeInfo {
    threads: usize,
    os: &'static str,
    arch: &'static str,
    version: &'static str,
    build: &'static str,
}

#[tauri::command]
fn native_info() -> NativeInfo {
    NativeInfo {
        threads: seal_app_core::threads(),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        version: env!("CARGO_PKG_VERSION"),
        build: concat!("seal-app-record:", env!("SEAL_APP_RECORD")),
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
    cfg!(feature = "smoke") && std::env::var_os("SEAL_APP_SMOKE").is_some_and(|value| value == "1")
}

/// The Mac process reports to stdout. The simulator runner reads a complete report from
/// the app's temporary folder and stops the process itself. iOS owns the app lifecycle.
#[cfg(feature = "smoke")]
#[tauri::command]
fn smoke_report(app: tauri::AppHandle, report: serde_json::Value) -> Result<(), String> {
    if !smoke_run() {
        return Err("Not a smoke run".into());
    }
    #[cfg(target_os = "macos")]
    let report = {
        let mut report = report;
        // Inspect the actual system menu after the page has installed its
        // shortcuts. This also exercises the menu permissions in the bundle.
        let menus = app
            .menu()
            .and_then(|menu| menu.items().ok())
            .unwrap_or_default();
        let has = |index: usize, id: &str| {
            menus
                .get(index)
                .and_then(|menu| menu.as_submenu())
                .is_some_and(|menu| menu.get(id).is_some())
        };
        let view = menus
            .get(menus.len().saturating_sub(3))
            .and_then(|menu| menu.as_submenu())
            .and_then(|view| view.items().ok())
            .unwrap_or_default();
        let actions = view
            .iter()
            .map(|item| item.id().as_ref())
            .filter(|id| id.starts_with("seal-"));
        let installed = has(0, "seal-settings")
            && has(0, "seal-lock")
            && actions.eq([
                "seal-overview",
                "seal-shield",
                "seal-swap",
                "seal-notes",
                "seal-activity",
                "seal-pool",
                "seal-refresh",
                "seal-zoom-in",
                "seal-zoom-out",
                "seal-actual-size",
            ])
            && has(menus.len().saturating_sub(1), "seal-docs");
        report["checks"]["menu"] = serde_json::json!({"ok":installed});
        if !installed {
            report["ok"] = serde_json::Value::Bool(false);
        }
        report
    };
    if cfg!(mobile) {
        let file = tempfile::NamedTempFile::new().map_err(|e| e.to_string())?;
        serde_json::to_writer(&file, &report).map_err(|e| e.to_string())?;
        file.persist(std::env::temp_dir().join("seal-smoke.json"))
            .map_err(|e| e.to_string())?;
    } else {
        let ok = report.get("ok").and_then(serde_json::Value::as_bool) == Some(true);
        println!("SEAL_SMOKE {report}");
        app.exit(if ok { 0 } else { 1 });
    }
    Ok(())
}

/// Hand only the app's own blob downloads to an Apple export sheet. Hold
/// WebKit's private staging directory until the user makes their choice.
fn main_window(app: &tauri::App) -> tauri::Result<()> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .expect("tauri.conf.json defines the main window");
    // WebKit reports the URL but no path when a download finishes.
    let pending = Mutex::new(HashMap::<String, Export>::new());
    let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
    // Ask iOS to match the device's preferences (including per-app language)
    // to our bundled localizations. Expose just that match before first paint.
    #[cfg(target_os = "ios")]
    let builder = {
        let language = objc2_foundation::NSBundle::mainBundle()
            .preferredLocalizations()
            .firstObject()
            .map(|code| code.to_string())
            .unwrap_or_else(|| "en".into());
        builder.initialization_script(format!(
            "window.__SEAL_IOS_LANGUAGE__ = {};",
            serde_json::Value::String(language)
        ))
    };
    #[cfg(target_os = "macos")]
    let builder = builder.visible(false);
    let _window = builder
        .incognito(smoke_run())
        .on_download(move |webview, event| {
            match event {
                DownloadEvent::Requested { url, destination } => {
                    if url.scheme() != "blob" {
                        return false;
                    }
                    if let Ok(export) = Export::new(destination)
                        && let Ok(mut map) = pending.lock()
                    {
                        *destination = export.path().to_owned();
                        map.insert(url.to_string(), export);
                    } else {
                        export_result(&webview, url.as_str(), "failed");
                        return false;
                    }
                }
                DownloadEvent::Finished { url, success, .. } => {
                    let saved = pending
                        .lock()
                        .ok()
                        .and_then(|mut map| map.remove(url.as_str()));
                    if let Some(export) = saved.filter(|file| success && file.ready()) {
                        downloaded(webview, export, url.to_string());
                    } else {
                        export_result(&webview, url.as_str(), "failed");
                    }
                }
                _ => {}
            }
            true
        })
        .build()?;
    // Surface even a startup failure if the page never reaches the bridge.
    #[cfg(target_os = "macos")]
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(7));
        let _ = first_frame(_window);
    });
    Ok(())
}

/// Only the opaque blob URL is sent back. No file paths or data reach the event bus.
fn export_result(webview: &tauri::Webview, url: &str, status: &str) {
    let _ = webview.emit(
        "seal-export",
        serde_json::json!({ "url": url, "status": status }),
    );
}

fn downloaded(webview: tauri::Webview, export: Export, url: String) {
    if smoke_run() {
        drop(export);
        export_result(&webview, &url, "completed");
        return;
    }
    use tauri::Manager;
    #[cfg(target_os = "macos")]
    let payment = payments::shareable_document(export.path());
    let view = webview.clone();
    let id = url.clone();
    if webview
        .app_handle()
        .run_on_main_thread(move || {
            let callback = view.clone();
            let key = id.clone();
            let done = move |outcome| {
                let status = match outcome {
                    ShareOutcome::Completed => "completed",
                    ShareOutcome::Cancelled => "cancelled",
                    ShareOutcome::Failed => "failed",
                };
                export_result(&callback, &key, status);
            };
            #[cfg(target_os = "macos")]
            let presented = if payment {
                export.present_payment(done)
            } else {
                export.present(done)
            };
            #[cfg(not(target_os = "macos"))]
            let presented = export.present(done);
            if !presented {
                export_result(&view, &id, "failed");
            }
        })
        .is_err()
    {
        export_result(&webview, &url, "failed");
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn telegram_payment(code: Option<String>) -> bool {
    use seal_app_share::telegram;
    if smoke_run() {
        return false;
    }
    let Some(code) = code else {
        return telegram::available();
    };
    let (opened, mut result) = tauri::async_runtime::channel(1);
    telegram::compose(&code, move |success| {
        let _ = opened.try_send(success);
    });
    result.recv().await.unwrap_or(false)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
#[tauri::command]
fn payment_file(
    inbox: tauri::State<'_, payments::Inbox>,
    received: Option<u64>,
) -> Option<payments::Payment> {
    inbox.next(received)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Don't open the user's regular window if the wrong binary was used for a test.
    #[cfg(all(target_os = "macos", not(feature = "smoke")))]
    if std::env::var_os("SEAL_APP_SMOKE").is_some_and(|value| value == "1") {
        eprintln!("Use the testnet build with the smoke feature");
        std::process::exit(2);
    }
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(navigation_guard());
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.manage(payments::Inbox::default());
    #[cfg(target_os = "macos")]
    let builder = builder
        .manage(Mutex::new(zoom::Zoom::default()))
        .on_menu_event(zoom::menu)
        .on_window_event(zoom::resize);
    #[cfg(feature = "smoke")]
    let builder = if smoke_run() {
        builder.plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("smoke")
                .js_init_script(include_str!("smoke.js").to_string())
                .build(),
        )
    } else {
        builder
    };
    builder
        .setup(|app| {
            #[cfg(target_os = "ios")]
            if !smoke_run() {
                seal_app_share::clear_leftovers();
            }
            #[cfg(target_os = "macos")]
            zoom::plus_shortcut(app);
            Ok(main_window(app)?)
        })
        .invoke_handler(tauri::generate_handler![
            prove,
            native_info,
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            first_frame,
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            payment_file,
            #[cfg(target_os = "macos")]
            telegram_payment,
            #[cfg(target_os = "ios")]
            refresh_feedback,
            bench_prove,
            biometric_status,
            biometric_create,
            biometric_unlock,
            biometric_forget,
            #[cfg(target_os = "ios")]
            pin_create,
            #[cfg(target_os = "ios")]
            pin_unlock,
            #[cfg(target_os = "ios")]
            pin_forget,
            account_copy_read,
            account_copy_write,
            account_copies,
            account_copies_forget,
            #[cfg(feature = "smoke")]
            smoke_report
        ])
        .build(tauri::generate_context!())
        .expect("the SEAL app failed to start")
        .run(|_app, _event| {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = _event {
                payments::opened(_app, &urls);
            }
        });
}
