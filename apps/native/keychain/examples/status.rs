//! `cargo run -p seal-app-keychain --example status`: what Face ID or Touch ID this device offers,
//! and whether this build can enroll a protected item. No Keychain data is read or written.
fn main() {
    let status = seal_app_keychain::status();
    println!(
        "method: {}, ready: {}",
        status.method.map_or("none", |m| m.name()),
        status.ready
    );
    println!("protected storage: {}", status.protected);
}
