use super::ShareOutcome;
use block2::RcBlock;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSModalResponseCancel, NSModalResponseOK, NSSavePanel};
use objc2_foundation::NSString;
use std::cell::Cell;
use std::fs::File;
use std::io;
use std::path::Path;

/// A sheet on SEAL's own window, so the user decides where to keep sensitive
/// files. Cancel, an unavailable volume and an actual save have different outcomes.
pub fn share_file(path: &Path, done: impl FnOnce(ShareOutcome) + Send + 'static) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let app = NSApplication::sharedApplication(mtm);
    // AppKit clears mainWindow while another app is active. An export can
    // finish generating after that switch, so look for SEAL's visible window.
    let Some(window) = app.mainWindow().or_else(|| {
        app.windows()
            .iter()
            .find(|window| window.isVisible() && window.canBecomeMainWindow())
    }) else {
        return false;
    };
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    if window.attachedSheet().is_some() {
        return false;
    }
    let Ok(file) = File::open(path) else {
        return false;
    };
    // Keep an open descriptor instead of an extra recovery file on disk while
    // the sheet is open, even if the app is terminated before a choice is made.
    if std::fs::remove_file(path).is_err() {
        return false;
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
    true
}

/// The save panel handles confirmation for an existing name. Commit only a
/// complete file, with owner-only access, on the selected volume.
fn save(mut source: File, destination: &Path) -> io::Result<()> {
    let folder = destination.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut out = tempfile::NamedTempFile::new_in(folder)?;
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
