//! The OS supplies a local document. The page can only receive that document,
//! never request a path. The queue survives a cold start or a change of network.
use serde::Serialize;
use serde_json::Value;
use std::collections::VecDeque;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Manager, Url};

const MAX_BYTES: u64 = 16_384;
const MAX_FILES: usize = 4;

#[derive(Clone, Serialize)]
pub struct Payment {
    id: u64,
    // None indicates a damaged, unreadable or unsupported document.
    text: Option<String>,
}

#[derive(Default)]
struct Queue {
    sequence: u64,
    loading: usize,
    files: VecDeque<Payment>,
}

#[derive(Default)]
pub struct Inbox(Mutex<Queue>);

impl Inbox {
    fn reserve(&self) -> bool {
        let Ok(mut queue) = self.0.lock() else {
            return false;
        };
        if queue.files.len() + queue.loading >= MAX_FILES {
            return false;
        }
        queue.loading += 1;
        true
    }

    fn push(&self, text: Option<String>) {
        if let Ok(mut queue) = self.0.lock() {
            queue.loading -= 1;
            if !queue.files.iter().any(|file| file.text == text) {
                queue.sequence += 1;
                let id = queue.sequence;
                queue.files.push_back(Payment { id, text });
            }
        }
    }

    // A late acknowledgement from a previous mount cannot discard the next document.
    pub fn next(&self, received: Option<u64>) -> Option<Payment> {
        let mut queue = self.0.lock().ok()?;
        if queue
            .files
            .front()
            .is_some_and(|file| Some(file.id) == received)
        {
            queue.files.pop_front();
        }
        queue.files.front().cloned()
    }
}

fn local_path(url: &Url) -> Option<PathBuf> {
    if url.scheme() != "file"
        || url.host_str().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let path = url.to_file_path().ok()?;
    if !path.is_absolute() || !path.extension()?.eq_ignore_ascii_case("sealpayment") {
        return None;
    }
    Some(path)
}

#[cfg(target_os = "macos")]
pub(super) fn shareable_document(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("sealpayment"))
        && read_document(path).is_some()
}

fn read_document(path: &Path) -> Option<String> {
    let metadata = path.symlink_metadata().ok()?;
    if !metadata.is_file() || !(1..=MAX_BYTES).contains(&metadata.len()) {
        return None;
    }
    let mut text = String::new();
    File::open(path)
        .ok()?
        .take(MAX_BYTES + 1)
        .read_to_string(&mut text)
        .ok()?;
    if text.len() > MAX_BYTES as usize {
        return None;
    }
    // Only documents for payments to an address. A bearer link has its own
    // expiration and must never go through the address-payment importer.
    let json: Value = serde_json::from_str(&text).ok()?;
    if json["format"] != "seal-payment"
        || json["stack"] != "hash-based"
        || !matches!(json["kind"].as_str(), Some("direct" | "pending"))
        || json.get("linkSk").is_some()
        || !json["chainId"].is_u64()
        || !["pool", "position", "shares", "commitment"]
            .iter()
            .all(|key| json[key].is_string())
    {
        return None;
    }
    // The wallet verifies the pool, recipient and note commitment before import.
    Some(text)
}

pub fn opened(app: &tauri::AppHandle, urls: &[Url]) {
    for path in urls.iter().filter_map(local_path) {
        if !app.state::<Inbox>().reserve() {
            break;
        }
        let handle = app.clone();
        // A Files provider may need to fetch the attachment. Never block the UI thread.
        tauri::async_runtime::spawn_blocking(move || {
            let text = seal_app_share::with_document(&path, || read_document(&path));
            handle.state::<Inbox>().push(text);
            // No payment data, name or filesystem path on the event bus.
            let _ = handle.emit_to("main", "seal-payment-ready", ());
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn only_local_payment_urls_reach_the_reader() {
        for url in [
            "https://example.org/send.sealpayment",
            "file://example.org/send.sealpayment",
            "file:///tmp/account.json",
            "file:///tmp/document.sealpayment?foo",
            "file:///tmp/document.sealpayment#fragment",
        ] {
            assert!(local_path(&Url::parse(url).unwrap()).is_none());
        }
        assert_eq!(
            local_path(&Url::parse("file:///tmp/My%20file.SEALPAYMENT").unwrap()),
            Some(PathBuf::from("/tmp/My file.SEALPAYMENT"))
        );
    }

    #[test]
    fn ignores_unrelated_documents_bearer_keys_symlinks_and_large_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transfer.sealpayment");
        let mut payment = serde_json::json!({"format":"seal-payment","stack":"hash-based",
            "kind":"pending","pool":"pool","chainId":1,"position":"id","shares":"1","commitment":"cm"});
        for kind in ["pending", "direct"] {
            payment["kind"] = kind.into();
            let text = payment.to_string();
            fs::write(&path, &text).unwrap();
            assert_eq!(
                seal_app_share::with_document(&path, || read_document(&path)),
                Some(text)
            );
        }
        let link = dir.path().join("link.sealpayment");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(read_document(&link).is_none());
        assert!(read_document(dir.path()).is_none());
        payment["linkSk"] = serde_json::json!([1]);
        fs::write(&path, payment.to_string()).unwrap();
        assert!(read_document(&path).is_none());
        payment.as_object_mut().unwrap().remove("linkSk");
        payment["kind"] = "link".into();
        fs::write(&path, payment.to_string()).unwrap();
        assert!(read_document(&path).is_none());
        payment["kind"] = "pending".into();
        for text in [
            "{}".to_owned(),
            "{".to_owned(),
            format!("{}{}", payment, " ".repeat(MAX_BYTES as usize)),
        ] {
            fs::write(&path, text).unwrap();
            assert!(read_document(&path).is_none());
        }
    }

    #[test]
    fn cold_start_duplicates_and_late_acknowledgements_do_not_lose_the_next_payment() {
        let inbox = Inbox::default();
        for text in ["one", "one", "two"] {
            assert!(inbox.reserve());
            inbox.push(Some(text.into()));
        }
        let first = inbox.next(None).unwrap();
        assert_eq!(inbox.next(None).unwrap().id, first.id);
        let second = inbox.next(Some(first.id)).unwrap();
        assert_eq!(second.text.as_deref(), Some("two"));
        assert_eq!(inbox.next(Some(first.id)).unwrap().id, second.id);
        assert!(inbox.next(Some(second.id)).is_none());
        for _ in 0..MAX_FILES {
            assert!(inbox.reserve());
        }
        assert!(!inbox.reserve());
    }
}
