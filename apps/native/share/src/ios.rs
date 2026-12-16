use super::ShareOutcome;
use std::cell::Cell;
use std::path::Path;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool};
use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSArray, NSError, NSString, NSURL};
use objc2_ui_kit::{
    UIActivityType, UIActivityViewController, UIApplication, UIDevice, UIPopoverArrowDirection,
    UISceneActivationState, UIUserInterfaceIdiom, UIViewController, UIWindowScene,
};

/// Keep the export alive until the user finishes in the active scene.
pub fn share_file(path: &Path, done: impl FnOnce(ShareOutcome) + 'static) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let Some(top) = top_view_controller(mtm) else {
        return false;
    };
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    let item: &AnyObject = &url;
    let items = NSArray::from_slice(&[item]);
    // SAFETY: the one item is an NSURL, a type the share sheet takes.
    let sheet = unsafe {
        UIActivityViewController::initWithActivityItems_applicationActivities(
            UIActivityViewController::alloc(mtm),
            &items,
            None,
        )
    };
    // The handler also runs when an action inside the sheet is cancelled, such as backing out
    // of Save to Files: the sheet is then still open, and the file must stay for the next try.
    // It is closed when an action finished, or when no action was chosen.
    let completion = Cell::new(Some(done));
    let closed = RcBlock::new(
        move |activity: *mut UIActivityType,
              completed: Bool,
              _: *mut NSArray,
              error: *mut NSError| {
            if let Some(result) =
                super::share_outcome(completed.as_bool(), activity.is_null(), !error.is_null())
                && let Some(done) = completion.take()
            {
                done(result);
            }
        },
    );
    // SAFETY: the block has the handler's signature, and the sheet copies it.
    unsafe { sheet.setCompletionWithItemsHandler(RcBlock::as_ptr(&closed)) };
    // On an iPad the sheet is a popover, which needs something to point at: the screen's middle.
    // Not on an iPhone: given a point there, iOS 26 shows a small glass popover at it instead of
    // the sheet that rises from the bottom.
    if UIDevice::currentDevice(mtm).userInterfaceIdiom() == UIUserInterfaceIdiom::Pad
        && let (Some(popover), Some(view)) = (sheet.popoverPresentationController(), top.view())
    {
        let bounds = view.bounds();
        popover.setSourceView(Some(&view));
        popover.setSourceRect(CGRect::new(
            CGPoint::new(bounds.size.width / 2.0, bounds.size.height / 2.0),
            CGSize::new(0.0, 0.0),
        ));
        popover.setPermittedArrowDirections(UIPopoverArrowDirection::empty());
    }
    top.presentViewController_animated_completion(&sheet, true, None);
    true
}

/// The view controller on top: the window's root, or whatever it is presenting.
fn top_view_controller(mtm: MainThreadMarker) -> Option<Retained<UIViewController>> {
    let scenes = UIApplication::sharedApplication(mtm).connectedScenes();
    let window = scenes.iter().find_map(|scene| {
        let scene = scene.downcast_ref::<UIWindowScene>()?;
        if scene.activationState() != UISceneActivationState::ForegroundActive {
            return None;
        }
        scene.keyWindow()
    })?;
    let mut top = window.rootViewController()?;
    while let Some(next) = top.presentedViewController() {
        if next.isBeingDismissed() || next.isBeingPresented() {
            return None;
        }
        top = next;
    }
    Some(top)
}

/// An interrupted process cannot drop its exports. iOS gives each app its own
/// tmp directory. Only clean up SEAL's directories before creating the window.
pub fn clear_leftovers() {
    let dir = std::env::temp_dir();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_string_lossy()
                .starts_with("seal-export-")
                && entry.file_type().is_ok_and(|kind| kind.is_dir())
            {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
    // Prior versions staged files directly in tmp/downloads.
    if let Ok(entries) = std::fs::read_dir(dir.join("downloads")) {
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_file()) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}
