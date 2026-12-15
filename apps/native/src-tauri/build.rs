fn main() {
    // Only the commands listed here exist for the page, and only the ones a capability file
    // (capabilities/) grants can be called.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "prove",
            "native_info",
            "bench_prove",
            "biometric_status",
            "biometric_create",
            "biometric_unlock",
            "biometric_forget",
            "account_copy_read",
            "account_copy_write",
            "account_copies",
                "account_copies_forget",
            "smoke_report",
        ]),
    ))
    .expect("tauri build script");
}
