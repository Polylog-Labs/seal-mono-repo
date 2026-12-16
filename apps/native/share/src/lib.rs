//! Files exported from SEAL. WebKit only writes to a private temporary directory.
//! The user chooses a destination in the system sheet before the UI reports success.

use std::io;
use std::path::{Path, PathBuf};

/// Run a bounded read while an Apple file provider grants access. Files copied
/// into the app's own inbox may already be readable without a security scope.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn with_document<T>(path: &Path, read: impl FnOnce() -> T) -> T {
    use objc2_foundation::{NSString, NSURL};

    struct Access<'a>(&'a NSURL);
    impl Drop for Access<'_> {
        fn drop(&mut self) {
            // SAFETY: the retained URL outlives this guard, paired once with a successful start.
            unsafe { self.0.stopAccessingSecurityScopedResource() }
        }
    }
    let url =
        NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&path.to_string_lossy()), false);
    // SAFETY: the URL is a valid local file URL. A false result acquires no scope.
    let _access = unsafe { url.startAccessingSecurityScopedResource() }.then(|| Access(&url));
    read()
}

/// Keep one private directory per download. Concurrent exports may have the same
/// suggested name. Dropping the last reference also cleans up partial downloads.
pub struct Export {
    _dir: tempfile::TempDir,
    path: PathBuf,
}

impl Export {
    pub fn new(suggestion: &Path) -> io::Result<Self> {
        let name = suggestion.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        let mut builder = tempfile::Builder::new();
        builder.prefix("seal-export-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let dir = builder.tempdir()?;
        let path = dir.path().join(name);
        Ok(Self { _dir: dir, path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn ready(&self) -> bool {
        self.path
            .symlink_metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
    }

    /// Only validated address-payment documents may go to sharing services.
    /// All other Mac exports use the Save panel and never enter this picker.
    #[cfg(target_os = "macos")]
    pub fn present_payment(self, done: impl FnOnce(ShareOutcome) + Send + 'static) -> bool {
        let path = self.path.clone();
        payment_picker::present(
            path,
            Box::new(move |outcome| {
                drop(self);
                done(outcome);
            }),
        )
    }

    pub fn present(self, done: impl FnOnce(ShareOutcome) + Send + 'static) -> bool {
        let path = self.path.clone();
        share_file(&path, move |result| {
            drop(self);
            done(result);
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareOutcome {
    Completed,
    Cancelled,
    Failed,
}

// UIKit can call the handler more than once. Backing out of a destination
// returns to the sheet, where the person can still choose another one.
#[cfg(any(target_os = "ios", test))]
fn share_outcome(completed: bool, dismissed: bool, failed: bool) -> Option<ShareOutcome> {
    if failed {
        Some(ShareOutcome::Failed)
    } else if completed {
        Some(ShareOutcome::Completed)
    } else if dismissed {
        Some(ShareOutcome::Cancelled)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_name_exports_are_private_and_cleaned_independently() {
        let one = Export::new(Path::new("/Downloads/recovery.pdf")).unwrap();
        let two = Export::new(Path::new("recovery.pdf")).unwrap();
        assert_ne!(one.path(), two.path());
        assert_eq!(one.path().file_name().unwrap(), "recovery.pdf");
        assert!(!one.ready());
        std::fs::write(one.path(), b"").unwrap();
        assert!(!one.ready());
        std::fs::write(two.path(), b"test").unwrap();
        assert!(two.ready());
        let partial = one.path().to_owned();
        let written = two.path().to_owned();
        drop(one);
        assert!(!partial.exists());
        assert!(written.exists());
        drop(two);
        assert!(!written.exists());
    }

    #[test]
    fn returning_from_save_to_files_keeps_the_original_available() {
        assert_eq!(share_outcome(false, false, false), None);
        assert_eq!(
            share_outcome(true, false, false),
            Some(ShareOutcome::Completed)
        );
        assert_eq!(
            share_outcome(false, true, false),
            Some(ShareOutcome::Cancelled)
        );
        assert_eq!(
            share_outcome(false, false, true),
            Some(ShareOutcome::Failed)
        );
        assert_eq!(share_outcome(true, true, true), Some(ShareOutcome::Failed));
    }
}

#[cfg(target_os = "ios")]
mod ios;
#[cfg(target_os = "ios")]
pub use ios::clear_leftovers;
#[cfg(target_os = "ios")]
use ios::share_file;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
mod payment_picker;
#[cfg(target_os = "macos")]
pub mod telegram;
#[cfg(target_os = "macos")]
use macos::share_file;

// Non-Apple hosts can build and test the workspace without a system sheet.
#[cfg(not(any(target_os = "ios", target_os = "macos")))]
fn share_file(_path: &Path, _done: impl FnOnce(ShareOutcome) + Send + 'static) -> bool {
    false
}
