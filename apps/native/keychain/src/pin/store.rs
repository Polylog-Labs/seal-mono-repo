//! The lock covers the entire read, attempt and update, including competing IPC calls.
use super::Credential;
use crate::{Error, apple::keychain_error, check};
use security_framework::access_control::{ProtectionMode, SecAccessControl};
use security_framework::passwords::{
    PasswordOptions, delete_generic_password_options, generic_password,
    set_generic_password_options,
};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use zeroize::Zeroizing;

static LOCK: Mutex<()> = Mutex::new(());

fn item(id: &str) -> PasswordOptions {
    let mut options = PasswordOptions::new_generic_password("app.sealpool.wallet.pin", id);
    options.use_protected_keychain();
    options.set_access_synchronized(Some(false));
    options
}

fn read(id: &str) -> Result<Credential, Error> {
    let bytes = Zeroizing::new(generic_password(item(id)).map_err(keychain_error)?);
    Credential::read(&bytes)
}

pub fn create(id: &str, pin: String, salt: &[u8]) -> Result<[u8; 32], Error> {
    let pin = Zeroizing::new(pin);
    check(id, Some(salt))?;
    let _guard = LOCK.lock().map_err(|_| Error::Missing)?;
    // set_generic_password_options can replace a duplicate. Never reset retries
    // or an existing credential, even if the caller supplies a reused id.
    match generic_password(item(id)).map_err(keychain_error) {
        Err(Error::Missing) => (),
        Err(error) => return Err(error),
        Ok(bytes) => {
            drop(Zeroizing::new(bytes));
            return Err(Error::Failed("credential already exists".into()));
        }
    }
    let credential = Credential::new(pin.as_bytes())?;
    let mut options = item(id);
    let access = SecAccessControl::create_with_protection(
        Some(ProtectionMode::AccessibleWhenPasscodeSetThisDeviceOnly),
        0,
    )
    .map_err(keychain_error)?;
    options.set_access_control(access);
    options.set_label("SEAL PIN");
    set_generic_password_options(&credential.0[..], options).map_err(keychain_error)?;
    // Verify the actual item before the first vault write depends on it.
    let result =
        read(id).and_then(|saved| saved.verify(pin.as_bytes(), salt).ok_or(Error::Missing));
    if result.is_err() {
        let _ = delete_generic_password_options(item(id));
    }
    result
}

pub fn unlock(id: &str, pin: String, salt: &[u8]) -> Result<[u8; 32], Error> {
    let pin = Zeroizing::new(pin);
    check(id, Some(salt))?;
    let _guard = LOCK.lock().map_err(|_| Error::Missing)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Missing)?
        .as_secs();
    read(id)?.attempt(pin.as_bytes(), salt, now, |bytes| {
        set_generic_password_options(bytes, item(id)).map_err(keychain_error)
    })
}

pub fn forget(id: &str) -> Result<(), Error> {
    check(id, None)?;
    let _guard = LOCK.lock().map_err(|_| Error::Missing)?;
    match delete_generic_password_options(item(id)).map_err(keychain_error) {
        Err(Error::Missing) => Ok(()),
        result => result,
    }
}
