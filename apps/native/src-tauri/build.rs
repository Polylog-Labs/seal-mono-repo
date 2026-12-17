use sha2::{Digest, Sha256};

fn main() {
    // The bundle resources and the library containing the web view are built
    // in separate steps. Stamp the library too, so the package check detects
    // a stale archive paired with a newer set of resources.
    let record = "../../web/dist-app/.well-known/seal-build-inputs.json";
    println!("cargo:rerun-if-changed={record}");
    let bytes = std::fs::read(record).expect("Build the app UI with npm run build:ui");
    let build: serde_json::Value = serde_json::from_slice(&bytes).expect("Invalid app record");
    assert_eq!(build["shell"], "app", "Build the app UI, not the website");
    let mode = if cfg!(feature = "smoke") {
        assert_eq!(
            build["target"], "testnet",
            "Smoke tests require a testnet build"
        );
        "smoke"
    } else {
        "standard"
    };
    println!(
        "cargo:rustc-env=SEAL_APP_RECORD={:x}:{mode}",
        Sha256::digest(bytes)
    );

    // Only the commands listed here exist for the page, and only the ones a capability file
    // (capabilities/) grants can be called.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "prove",
            "native_info",
            "first_frame",
            "refresh_feedback",
            "payment_file",
            "telegram_payment",
            "bench_prove",
            "biometric_status",
            "biometric_create",
            "biometric_unlock",
            "biometric_forget",
            "pin_create",
            "pin_unlock",
            "pin_forget",
            "account_copy_read",
            "account_copy_write",
            "account_copies",
            "account_copies_forget",
            "smoke_report",
        ]),
    ))
    .expect("tauri build script");
}
