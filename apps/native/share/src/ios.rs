use std::cell::Cell;
use std::path::{Path, PathBuf};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool};
use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSArray, NSError, NSString, NSURL};
use objc2_ui_kit::{
    UIActivityType, UIActivityViewController, UIApplication, UIDevice, UIPopoverArrowDirection,
    UIUserInterfaceIdiom, UIViewController,
};

/// Opens the share sheet on the file at `path`, over whatever the app is showing, and deletes
/// the file once the sheet has closed. Returns false, leaving the file where it is, when this
/// isn't the main thread or the app has no window to show the sheet in.
pub fn share_file(path: &Path) -> bool {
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
    let file = Cell::new(Some(path.to_owned()));
    let closed = RcBlock::new(
        move |activity: *mut UIActivityType, completed: Bool, _: *mut NSArray, _: *mut NSError| {
            if (completed.as_bool() || activity.is_null())
                && let Some(file) = file.take()
            {
                let _ = std::fs::remove_file(file);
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
    // Deprecated for apps with several scenes; this app has one window.
    #[allow(deprecated)]
    let window = UIApplication::sharedApplication(mtm).keyWindow()?;
    let mut top = window.rootViewController()?;
    while let Some(next) = top.presentedViewController() {
        if next.isBeingDismissed() {
            break;
        }
        top = next;
    }
    Some(top)
}

/// Deletes what an earlier share left behind in `dir`, the downloads' temporary folder.
pub fn clear_leftovers(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path: PathBuf = entry.path();
        if path.is_file() {
            let _ = std::fs::remove_file(path);
        }
    }
}
