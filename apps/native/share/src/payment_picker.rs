//! The system picker can share a file via AirDrop, Mail and installed share
//! extensions. Keep the private file alive until the chosen service finishes.
use super::{ShareOutcome, macos};
use block2::RcBlock;
use objc2::rc::{Retained, Weak};
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{
    AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, Message, define_class, msg_send,
};
use objc2_app_kit::{
    NSImage, NSSavePanel, NSSharingService, NSSharingServiceDelegate, NSSharingServicePicker,
    NSSharingServicePickerDelegate,
};
use objc2_foundation::{
    NSArray, NSError, NSObject, NSObjectProtocol, NSRect, NSRectEdge, NSSize, NSString, NSURL,
    ns_string,
};
use std::cell::{Cell, RefCell};
use std::path::PathBuf;

type Completion = Box<dyn FnOnce(ShareOutcome) + Send>;

struct State {
    picker: Retained<NSSharingServicePicker>,
    path: PathBuf,
    done: Cell<Option<Completion>>,
}

// Both AppKit delegates are weak. One payment picker belongs to the one app window.
thread_local! {
    static ACTIVE: RefCell<Option<Retained<PaymentPicker>>> = const { RefCell::new(None) };
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements. AppKit calls on the main thread.
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[ivars = State]
    #[name = "SealPaymentPicker"]
    struct PaymentPicker;

    // SAFETY: No additional requirements.
    unsafe impl NSObjectProtocol for PaymentPicker {}

    // SAFETY: The signatures match the AppKit delegate methods.
    unsafe impl NSSharingServicePickerDelegate for PaymentPicker {
        #[unsafe(method_id(sharingServicePicker:sharingServicesForItems:proposedSharingServices:))]
        unsafe fn services(
            &self,
            _: &NSSharingServicePicker,
            _: &NSArray,
            proposed: &NSArray<NSSharingService>,
        ) -> Retained<NSArray<NSSharingService>> {
            self.with_save(proposed)
        }

        #[unsafe(method_id(sharingServicePicker:delegateForSharingService:))]
        fn delegate(
            &self,
            _: &NSSharingServicePicker,
            _: &NSSharingService,
        ) -> Option<Retained<ProtocolObject<dyn NSSharingServiceDelegate>>> {
            Some(ProtocolObject::from_retained(self.retain()))
        }

        #[unsafe(method(sharingServicePicker:didChooseSharingService:))]
        fn selected(&self, _: &NSSharingServicePicker, service: Option<&NSSharingService>) {
            if service.is_none() {
                self.finish(ShareOutcome::Cancelled);
            }
        }
    }

    // SAFETY: AppKit owns the arguments for the duration of each callback.
    unsafe impl NSSharingServiceDelegate for PaymentPicker {
        #[unsafe(method(sharingService:didShareItems:))]
        unsafe fn sent(&self, _: &NSSharingService, _: &NSArray) {
            self.finish(ShareOutcome::Completed);
        }

        #[unsafe(method(sharingService:didFailToShareItems:error:))]
        unsafe fn failed(&self, _: &NSSharingService, _: &NSArray, error: &NSError) {
            self.finish(if error.code() == 3072 {
                ShareOutcome::Cancelled
            } else {
                ShareOutcome::Failed
            });
        }
    }
);

impl PaymentPicker {
    fn with_save(
        &self,
        proposed: &NSArray<NSSharingService>,
    ) -> Retained<NSArray<NSSharingService>> {
        let Some(image) = NSImage::imageWithSystemSymbolName_accessibilityDescription(
            ns_string!("square.and.arrow.down"),
            None,
        ) else {
            return proposed.retain();
        };
        let delegate = Weak::new(self);
        let save = RcBlock::new(move || {
            if let Some(delegate) = delegate.load() {
                delegate.save();
            }
        });
        let title = NSSavePanel::savePanel(self.mtm()).prompt();
        let action = NSSharingService::initWithTitle_image_alternateImage_handler(
            NSSharingService::alloc(),
            &title,
            &image,
            None,
            &save,
        );
        let mut choices: Vec<_> = proposed.iter().collect();
        choices.push(action);
        NSArray::from_retained_slice(&choices)
    }

    fn take(&self) -> Option<Completion> {
        let done = self.ivars().done.take()?;
        ACTIVE.with(|active| active.borrow_mut().take());
        Some(done)
    }

    fn finish(&self, result: ShareOutcome) {
        if let Some(done) = self.take() {
            done(result);
        }
    }

    // Hand ownership to Save before AppKit completes the custom service.
    fn save(&self) {
        let Some(done) = self.take() else { return };
        if let Err(done) = macos::try_save(&self.ivars().path, done) {
            done(ShareOutcome::Failed);
        }
    }
}

pub(super) fn present(path: PathBuf, done: Completion) -> bool {
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let Some(window) = macos::export_window(mtm) else {
        return false;
    };
    let Some(view) = window.contentView() else {
        return false;
    };
    if ACTIVE.with(|active| active.borrow().is_some()) {
        return false;
    }
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    let item: &AnyObject = &url;
    let items = NSArray::from_slice(&[item]);
    // SAFETY: NSURL is an AppKit share item. The export owns its file.
    let picker =
        unsafe { NSSharingServicePicker::initWithItems(NSSharingServicePicker::alloc(), &items) };
    let state = State {
        picker,
        path,
        done: Cell::new(Some(done)),
    };
    let this = PaymentPicker::alloc(mtm).set_ivars(state);
    // SAFETY: NSObject's designated initializer takes no arguments.
    let owner: Retained<PaymentPicker> = unsafe { msg_send![super(this), init] };
    let picker = &owner.ivars().picker;
    picker.setDelegate(Some(ProtocolObject::from_ref(&*owner)));
    ACTIVE.with(|active| active.replace(Some(owner.clone())));
    let point = view.convertPoint_fromView(window.mouseLocationOutsideOfEventStream(), None);
    let anchor = NSRect::new(point, NSSize::new(1.0, 1.0));
    picker.showRelativeToRect_ofView_preferredEdge(anchor, &view, NSRectEdge::MinY);
    true
}
