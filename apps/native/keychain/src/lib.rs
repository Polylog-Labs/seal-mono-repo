//! The SEAL app's unlock secret, for Face ID and Touch ID unlock.
//!
//! The website unlocks an account with a passkey: its PRF output (WebAuthn hmac-secret) on a salt
//! kept with the account wraps the account's vault key (apps/web/src/passkey-unlock.ts). The app's
//! pages aren't a website a passkey could name, so here the same output comes from the Keychain:
//!
//! - `create` makes 32 random bytes and keeps them in a Keychain item that only the current
//!   Face ID or Touch ID enrolment opens (`kSecAccessControlBiometryCurrentSet`, no passcode
//!   fallback), on this device only (`…WhenPasscodeSetThisDeviceOnly`: never synced, never in a
//!   backup, gone if the passcode is removed).
//! - `unlock` opens the item, which is when the system asks for Face ID or Touch ID, and returns
//!   HMAC-SHA256(secret, salt): the PRF output's shape, so the page wraps and unwraps the vault
//!   key exactly as it does with a passkey.
//!
//! Enrolling another face or finger makes the item unreadable: the account then opens with its
//! password, if it has one, or its 24 words, and Face ID can be turned on again.
//!
//! An unsigned macOS build has no Keychain entitlement, so the data protection keychain refuses
//! it (`errSecMissingEntitlement`). There the secret goes to the login keychain, which no other
//! app reads without asking, and this code asks for Touch ID before it reads it: the check is
//! the app's rather than the Keychain's. Signed builds (and every iPhone build) never take
//! this path.

use std::fmt;

/// The salt the page keeps with the account (passkey-unlock.ts `SALT_BYTES`).
pub const SALT_BYTES: usize = 32;

/// The biometrics this device has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    FaceId,
    TouchId,
    OpticId,
}

impl Method {
    /// The name people know it by, as the page shows it.
    pub fn name(self) -> &'static str {
        match self {
            Method::FaceId => "Face ID",
            Method::TouchId => "Touch ID",
            Method::OpticId => "Optic ID",
        }
    }
}

/// What this device offers now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Status {
    /// The biometrics the hardware has, enrolled or not.
    pub method: Option<Method>,
    /// Enrolled and usable now.
    pub ready: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// No usable Face ID or Touch ID: none, not enrolled, or locked out.
    Unavailable(String),
    /// The person closed the prompt, or the system did.
    Cancelled,
    /// No secret under this id: forgotten, or another face or finger was enrolled since.
    Missing,
    Failed(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Unavailable(why) => write!(f, "unavailable: {why}"),
            Error::Cancelled => f.write_str("cancelled"),
            Error::Missing => f.write_str("missing"),
            Error::Failed(why) => write!(f, "failed: {why}"),
        }
    }
}

impl std::error::Error for Error {}

/// An id the page made: base64 of random bytes, nothing else (it names a Keychain item).
fn check(id: &str, salt: Option<&[u8]>) -> Result<(), Error> {
    let fine = (16..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b));
    if !fine {
        return Err(Error::Failed("bad id".into()));
    }
    if salt.is_some_and(|salt| salt.len() != SALT_BYTES) {
        return Err(Error::Failed("bad salt".into()));
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod apple;

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub use apple::{Keychain, forget, status};

/// Saves a secret for `id` without opening it, and says where: for checking a build's Keychain
/// access (`cargo run --example status`). The app uses `create`.
#[cfg(any(target_os = "macos", target_os = "ios"))]
#[doc(hidden)]
pub fn store_unopened(id: &str) -> Result<Keychain, Error> {
    check(id, None)?;
    apple::store(id)
}

/// Makes the secret for `id` and opens it once, so one Face ID or Touch ID can't be relied on
/// before it has worked. Returns HMAC-SHA256(secret, salt).
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn create(id: &str, salt: &[u8], reason: &str) -> Result<[u8; 32], Error> {
    check(id, Some(salt))?;
    apple::create(id, salt, reason)
}

/// After Face ID or Touch ID: HMAC-SHA256(secret, salt).
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn unlock(id: &str, salt: &[u8], reason: &str) -> Result<[u8; 32], Error> {
    check(id, Some(salt))?;
    apple::unlock(id, salt, reason)
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
mod other {
    use super::{Error, Status};
    const NONE: &str = "this platform has no Face ID or Touch ID";
    pub fn status() -> Status {
        Status {
            method: None,
            ready: false,
        }
    }
    pub fn create(_: &str, _: &[u8], _: &str) -> Result<[u8; 32], Error> {
        Err(Error::Unavailable(NONE.into()))
    }
    pub fn unlock(_: &str, _: &[u8], _: &str) -> Result<[u8; 32], Error> {
        Err(Error::Unavailable(NONE.into()))
    }
    pub fn forget(_: &str) -> Result<(), Error> {
        Ok(())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub use other::{create, forget, status, unlock};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_salts_are_checked() {
        assert!(check("AAAAAAAAAAAAAAAAAAAAAA==", Some(&[0; 32])).is_ok());
        assert!(check("short", None).is_err());
        assert!(check("AAAAAAAAAAAAAAAAAAAAAA==\"", None).is_err());
        assert!(check("AAAAAAAAAAAAAAAAAAAAAA==", Some(&[0; 31])).is_err());
    }
}
