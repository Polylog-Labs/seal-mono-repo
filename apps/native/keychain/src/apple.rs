//! macOS and iOS: the Keychain and LocalAuthentication.
#![allow(unsafe_code)]

use super::{Error, Method, SALT_BYTES, Status};
use core_foundation::base::{CFType, CFTypeRef, TCFType};
use core_foundation::string::CFString;
use hmac::{Hmac, Mac};
use objc2::rc::Retained;
use objc2_foundation::NSString;
use objc2_local_authentication::{LABiometryType, LAContext, LAPolicy};
use security_framework::access_control::{ProtectionMode, SecAccessControl};
use security_framework::passwords::{
    AccessControlOptions, PasswordOptions, delete_generic_password_options, generic_password,
    set_generic_password_options,
};
use security_framework_sys::item::kSecUseAuthenticationContext;
use sha2::Sha256;

const SERVICE: &str = "app.sealpool.wallet.unlock";
const ERR_NOT_FOUND: i32 = -25300;
const ERR_USER_CANCELED: i32 = -128;
const ERR_AUTH_FAILED: i32 = -25293;
const ERR_INTERACTION_NOT_ALLOWED: i32 = -25308;
#[cfg(target_os = "macos")]
const ERR_MISSING_ENTITLEMENT: i32 = -34018;

const BIOMETRICS: LAPolicy = LAPolicy::DeviceOwnerAuthenticationWithBiometrics;

/// The data protection keychain uses the main executable's signed application
/// identifier. Never substitute the login keychain for a new wallet when the
/// build is unsigned. Checking our entitlements doesn't touch any user's items.
#[cfg(target_os = "macos")]
fn protected_access() -> bool {
    use core_foundation::base::CFAllocatorRef;
    use core_foundation::error::CFErrorRef;
    use core_foundation::string::CFStringRef;
    use std::ptr;

    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        fn SecTaskCreateFromSelf(allocator: CFAllocatorRef) -> CFTypeRef;
        fn SecTaskCopyValueForEntitlement(
            task: CFTypeRef,
            key: CFStringRef,
            error: *mut CFErrorRef,
        ) -> CFTypeRef;
    }

    let key = CFString::new("com.apple.application-identifier");
    // SAFETY: Security.framework's SecTask.h returns owned Core Foundation
    // objects or null from both calls. Keep the task and string alive for the
    // second call. Each non-null result is released exactly once by its owner.
    unsafe {
        let raw = SecTaskCreateFromSelf(ptr::null());
        if raw.is_null() {
            return false;
        }
        let task = CFType::wrap_under_create_rule(raw);
        let value = SecTaskCopyValueForEntitlement(
            task.as_CFTypeRef(),
            key.as_concrete_TypeRef(),
            ptr::null_mut(),
        );
        if value.is_null() {
            return false;
        }
        CFType::wrap_under_create_rule(value)
            .downcast::<CFString>()
            .is_some_and(|id| !id.to_string().is_empty())
    }
}

pub fn status() -> Status {
    let context = unsafe { LAContext::new() };
    // biometryType is set only once canEvaluatePolicy has run.
    let can = unsafe { context.canEvaluatePolicy_error(BIOMETRICS) };
    let method = match unsafe { context.biometryType() } {
        LABiometryType::FaceID => Some(Method::FaceId),
        LABiometryType::TouchID => Some(Method::TouchId),
        LABiometryType::OpticID => Some(Method::OpticId),
        _ => None,
    };
    Status {
        method,
        ready: can.is_ok() && method.is_some(),
        #[cfg(target_os = "macos")]
        protected: protected_access(),
        #[cfg(target_os = "ios")]
        protected: true,
    }
}

/// A context with the page's reason, and no "Enter Password" button: the item has no passcode
/// fallback, so that button could only fail.
fn context(reason: &str) -> Retained<LAContext> {
    let context = unsafe { LAContext::new() };
    unsafe {
        context.setLocalizedReason(&NSString::from_str(reason));
        context.setLocalizedFallbackTitle(Some(&NSString::from_str("")));
    }
    context
}

fn protected(id: &str) -> PasswordOptions {
    let mut options = PasswordOptions::new_generic_password(SERVICE, id);
    options.use_protected_keychain();
    options
}

#[cfg(target_os = "macos")]
fn login_keychain(id: &str) -> PasswordOptions {
    PasswordOptions::new_generic_password(SERVICE, id)
}

pub(super) fn keychain_error(error: security_framework::base::Error) -> Error {
    match error.code() {
        ERR_NOT_FOUND => Error::Missing,
        ERR_USER_CANCELED => Error::Cancelled,
        ERR_AUTH_FAILED => Error::Failed("Face ID or Touch ID didn’t recognize you".into()),
        ERR_INTERACTION_NOT_ALLOWED => Error::Failed("the app is in the background".into()),
        code => Error::Failed(
            error
                .message()
                .unwrap_or_else(|| format!("Keychain error {code}")),
        ),
    }
}

#[cfg(target_os = "macos")]
fn la_error(code: isize, message: String) -> Error {
    use objc2_local_authentication::LAError;
    match LAError(code) {
        LAError::UserCancel
        | LAError::SystemCancel
        | LAError::AppCancel
        | LAError::UserFallback => Error::Cancelled,
        LAError::BiometryNotAvailable | LAError::BiometryNotEnrolled | LAError::BiometryLockout => {
            Error::Unavailable(message)
        }
        _ => Error::Failed(message),
    }
}

pub fn create(id: &str, salt: &[u8], reason: &str) -> Result<[u8; 32], Error> {
    let now = status();
    if !now.protected {
        return Err(Error::Unavailable(
            "This build cannot create a protected Keychain item".into(),
        ));
    }
    if !now.ready {
        return Err(Error::Unavailable(
            "Face ID or Touch ID isn’t set up on this device".into(),
        ));
    }
    store(id)?;
    match unlock(id, salt, reason) {
        Ok(output) => Ok(output),
        Err(error) => {
            let _ = forget(id);
            Err(error)
        }
    }
}

/// Only the data protection keychain can satisfy this account's unlock policy.
fn store(id: &str) -> Result<(), Error> {
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|e| Error::Failed(e.to_string()))?;
    let access = SecAccessControl::create_with_protection(
        Some(ProtectionMode::AccessibleWhenPasscodeSetThisDeviceOnly),
        AccessControlOptions::BIOMETRY_CURRENT_SET.bits(),
    )
    .map_err(keychain_error)?;
    let mut options = protected(id);
    options.set_access_control(access);
    options.set_access_synchronized(Some(false));
    options.set_label("SEAL unlock");
    let saved = set_generic_password_options(&secret, options);
    secret.fill(0);
    saved.map_err(keychain_error)
}

pub fn unlock(id: &str, salt: &[u8], reason: &str) -> Result<[u8; 32], Error> {
    let context = context(reason);
    let mut options = protected(id);
    // The read is where the system asks for Face ID or Touch ID, with this context's reason.
    #[allow(deprecated)]
    options.query.push((
        unsafe { CFString::wrap_under_get_rule(kSecUseAuthenticationContext) },
        unsafe {
            CFType::wrap_under_get_rule(
                Retained::as_ptr(&context).cast::<std::ffi::c_void>() as CFTypeRef
            )
        },
    ));
    let read = generic_password(options);
    #[cfg(target_os = "macos")]
    let read = match read {
        Err(error) if [ERR_MISSING_ENTITLEMENT, ERR_NOT_FOUND].contains(&error.code()) => {
            return read_legacy_login_keychain(id, salt, &context);
        }
        other => other,
    };
    derive(read.map_err(keychain_error)?, salt)
}

/// Accounts from older unsigned Mac builds still need Touch ID to read their original item.
#[cfg(target_os = "macos")]
fn read_legacy_login_keychain(
    id: &str,
    salt: &[u8],
    context: &LAContext,
) -> Result<[u8; 32], Error> {
    // Nothing to ask about when there is no secret.
    generic_password_exists(id)?;
    evaluate(context)?;
    derive(
        generic_password(login_keychain(id)).map_err(keychain_error)?,
        salt,
    )
}

/// Whether the login keychain holds `id`, without reading the secret.
#[cfg(target_os = "macos")]
fn generic_password_exists(id: &str) -> Result<(), Error> {
    use security_framework::item::{ItemClass, ItemSearchOptions};
    ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(SERVICE)
        .account(id)
        .load_attributes(true)
        .search()
        .map(|_| ())
        .map_err(keychain_error)
}

/// Face ID or Touch ID, without the Keychain.
#[cfg(target_os = "macos")]
fn evaluate(context: &LAContext) -> Result<(), Error> {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::NSError;
    let (send, receive) = std::sync::mpsc::channel::<Result<(), (isize, String)>>();
    let reply = RcBlock::new(move |ok: Bool, error: *mut NSError| {
        let result = if ok.as_bool() {
            Ok(())
        } else if let Some(error) = unsafe { error.as_ref() } {
            Err((error.code(), error.localizedDescription().to_string()))
        } else {
            Err((0, "Face ID or Touch ID failed".into()))
        };
        let _ = send.send(result);
    });
    unsafe {
        context.evaluatePolicy_localizedReason_reply(BIOMETRICS, &context.localizedReason(), &reply)
    };
    match receive.recv() {
        Ok(Ok(())) => Ok(()),
        Ok(Err((code, message))) => Err(la_error(code, message)),
        Err(_) => Err(Error::Failed("no answer from LocalAuthentication".into())),
    }
}

fn derive(mut secret: Vec<u8>, salt: &[u8]) -> Result<[u8; 32], Error> {
    if secret.len() != 32 || salt.len() != SALT_BYTES {
        secret.fill(0);
        return Err(Error::Failed("the saved unlock secret is damaged".into()));
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(&secret).expect("HMAC takes any key length");
    secret.fill(0);
    mac.update(salt);
    Ok(mac.finalize().into_bytes().into())
}

/// Deletes the secret for `id`. Asks nothing; deleting what isn't there is fine.
pub fn forget(id: &str) -> Result<(), Error> {
    super::check(id, None)?;
    let gone = |result: Result<(), security_framework::base::Error>| match result {
        Ok(()) => Ok(()),
        Err(error) if error.code() == ERR_NOT_FOUND => Ok(()),
        #[cfg(target_os = "macos")]
        Err(error) if error.code() == ERR_MISSING_ENTITLEMENT => Ok(()),
        Err(error) => Err(keychain_error(error)),
    };
    gone(delete_generic_password_options(protected(id)))?;
    #[cfg(target_os = "macos")]
    gone(delete_generic_password_options(login_keychain(id)))?;
    Ok(())
}
