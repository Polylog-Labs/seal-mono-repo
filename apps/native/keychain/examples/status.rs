//! `cargo run -p seal-app-keychain --example status`: what Face ID or Touch ID this device offers,
//! and which keychain this build's secrets go to (one is saved and deleted; nothing is asked).
fn main() {
    let status = seal_app_keychain::status();
    println!(
        "method: {}, ready: {}",
        status.method.map_or("none", |m| m.name()),
        status.ready
    );
    let id = "c2VhbC1rZXljaGFpbi1wcm9iZQ==";
    match seal_app_keychain::store_unopened(id) {
        Ok(keychain) => println!("secrets go to: {keychain:?}"),
        Err(error) => println!("saving failed: {error}"),
    }
    match seal_app_keychain::forget(id) {
        Ok(()) => println!("deleted"),
        Err(error) => println!("deleting failed: {error}"),
    }
}
