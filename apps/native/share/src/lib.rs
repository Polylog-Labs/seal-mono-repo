//! The SEAL app's downloads on iPhone: the account file, statements, payment files.
//!
//! The web view saves a download to a private temporary folder, never shown in the Files app.
//! `share_file` then opens the system share sheet on it, so the person picks where it goes: Save
//! to Files (on the iPhone, iCloud Drive or a USB drive), Print, AirDrop to their own Mac. Once
//! the sheet closes the temporary copy is deleted, so the only copies are the ones they chose to
//! make. A copy left by an action cancelled halfway is deleted the next time the app opens.
//!
//! Other platforms have nothing here: the Mac app saves to the Downloads folder.

#[cfg(target_os = "ios")]
mod ios;
#[cfg(target_os = "ios")]
pub use ios::{clear_leftovers, share_file};
