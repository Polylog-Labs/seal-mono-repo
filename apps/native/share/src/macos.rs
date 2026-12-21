use super::ShareOutcome;
use block2::RcBlock;
use objc2::{MainThreadMarker, rc::Retained};
use objc2_app_kit::{
    NSApplication, NSModalResponseCancel, NSModalResponseOK, NSSavePanel, NSWindow,
};
use objc2_foundation::{
    NSFileManager, NSSearchPathDirectory, NSSearchPathDomainMask, NSString, NSURL,
};
use std::cell::Cell;
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};

/// An export can finish after switching apps, when AppKit clears mainWindow.
pub(super) fn export_window(mtm: MainThreadMarker) -> Option<Retained<NSWindow>> {
    let app = NSApplication::sharedApplication(mtm);
    app.mainWindow()
        .or_else(|| {
            app.windows()
                .iter()
                .find(|window| window.isVisible() && window.canBecomeMainWindow())
        })
        .filter(|window| window.attachedSheet().is_none())
}

/// A sheet on SEAL's own window, so the user decides where to keep sensitive
/// files. Cancel, an unavailable volume and an actual save have different outcomes.
pub fn share_file(path: &Path, done: impl FnOnce(ShareOutcome) + Send + 'static) -> bool {
    try_save(path, done).is_ok()
}

/// If the sheet cannot open, return the callback to the caller. Otherwise
/// the sheet owns it until the user cancels or the file has been saved.
pub(super) fn try_save<F: FnOnce(ShareOutcome) + Send + 'static>(
    path: &Path,
    done: F,
) -> Result<(), F> {
    let Some(mtm) = MainThreadMarker::new() else {
        return Err(done);
    };
    let Some(window) = export_window(mtm) else {
        return Err(done);
    };
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return Err(done);
    };
    let Ok(file) = File::open(path) else {
        return Err(done);
    };
    // Keep an open descriptor instead of an extra recovery file on disk while
    // the sheet is open, even if the app is terminated before a choice is made.
    if std::fs::remove_file(path).is_err() {
        return Err(done);
    }
    let panel = NSSavePanel::savePanel(mtm);
    panel.setNameFieldStringValue(&NSString::from_str(name));
    panel.setCanCreateDirectories(true);
    panel.setExtensionHidden(false);
    let selected = panel.clone();
    let pending = Cell::new(Some((file, done)));
    let complete = RcBlock::new(move |response| {
        let Some((file, done)) = pending.take() else {
            return;
        };
        if response == NSModalResponseCancel {
            done(ShareOutcome::Cancelled);
        } else if response == NSModalResponseOK
            && let Some(destination) = selected.URL().and_then(|url| url.to_file_path())
        {
            // A removable drive or network volume may be slow.
            std::thread::spawn(move || {
                done(if save(file, &destination).is_ok() {
                    ShareOutcome::Completed
                } else {
                    ShareOutcome::Failed
                });
            });
        } else {
            done(ShareOutcome::Failed);
        }
    });
    panel.beginSheetModalForWindow_completionHandler(&window, &complete);
    Ok(())
}

/// A private folder on the destination's volume, from the system. App Sandbox grants
/// access to the file the user named and to nothing beside it.
struct Staging(PathBuf);

impl Staging {
    fn new(destination: &Path) -> io::Result<Self> {
        let destination = NSURL::from_file_path(destination).ok_or(io::ErrorKind::InvalidInput)?;
        NSFileManager::defaultManager()
            .URLForDirectory_inDomain_appropriateForURL_create_error(
                NSSearchPathDirectory::ItemReplacementDirectory,
                NSSearchPathDomainMask::UserDomainMask,
                Some(&destination),
                true,
            )
            .map_err(|error| io::Error::other(error.localizedDescription().to_string()))?
            .to_file_path()
            .map(Self)
            .ok_or_else(|| io::ErrorKind::InvalidInput.into())
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// The save panel handles confirmation for an existing name. Commit only a
/// complete file, with owner-only access, on the selected volume.
fn save(mut source: File, destination: &Path) -> io::Result<()> {
    let staging = Staging::new(destination)?;
    let mut out = tempfile::NamedTempFile::new_in(&staging.0)?;
    if io::copy(&mut source, &mut out)? == 0 {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    out.as_file().sync_all()?;
    out.persist(destination)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn an_incomplete_save_leaves_the_chosen_file_alone() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("Recovery 你好.pdf");
        std::fs::write(&destination, b"existing").unwrap();
        assert!(save(tempfile::tempfile().unwrap(), &destination).is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), b"existing");
        let source = directory.path().join("incoming");
        std::fs::write(&source, b"synthetic file").unwrap();
        let file = File::open(&source).unwrap();
        std::fs::remove_file(source).unwrap();
        save(file, &destination).unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"synthetic file");
        assert_eq!(
            destination.metadata().unwrap().permissions().mode() & 0o077,
            0
        );
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }
}
