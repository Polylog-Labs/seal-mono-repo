//! A share extension is optional on macOS. Offer a Telegram link when a known
//! desktop client is installed. There is no web fallback or recipient parameter.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use block2::RcBlock;
use objc2::rc::Retained;
use objc2_app_kit::{NSRunningApplication, NSWorkspace, NSWorkspaceOpenConfiguration};
use objc2_foundation::{NSArray, NSError, NSString, NSURL};

fn client(workspace: &NSWorkspace) -> Option<Retained<NSURL>> {
    ["ru.keepcoder.Telegram", "org.telegram.desktop"]
        .iter()
        .find_map(|id| workspace.URLForApplicationWithBundleIdentifier(&NSString::from_str(id)))
}

pub fn available() -> bool {
    client(&NSWorkspace::sharedWorkspace()).is_some()
}

// The fixed direct and pending layouts in apps/web/src/seal-payments.ts. A
// bearer code or a URL supplied by the web view must never reach this route.
fn compose_url(code: &str) -> Option<String> {
    if !matches!(code.len(), 226 | 268) {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(code).ok()?;
    if !matches!((bytes.first()?, bytes.len()), (0x13, 169) | (0x11, 201)) {
        return None;
    }
    Some(format!(
        "tg://msg_url?url=https%3A%2F%2Fapp.sealpool.app%2F%23payment%3D{code}"
    ))
}

/// Reports whether the client opened the chooser. Only the user can send.
pub fn compose(code: &str, opened: impl Fn(bool) + Send + Sync + 'static) {
    let workspace = NSWorkspace::sharedWorkspace();
    let Some(url) = compose_url(code).and_then(|s| NSURL::URLWithString(&NSString::from_str(&s)))
    else {
        opened(false);
        return;
    };
    let Some(app) = client(&workspace) else {
        opened(false);
        return;
    };
    let completion = RcBlock::new(
        move |client: *mut NSRunningApplication, error: *mut NSError| {
            opened(!client.is_null() && error.is_null());
        },
    );
    workspace.openURLs_withApplicationAtURL_configuration_completionHandler(
        &NSArray::from_slice(&[&*url]),
        &app,
        &NSWorkspaceOpenConfiguration::configuration(),
        Some(&completion),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_compact_address_payments_are_composed() {
        for (version, length) in [(0x11, 201), (0x13, 169)] {
            let mut bytes = vec![0; length];
            bytes[0] = version;
            let code = URL_SAFE_NO_PAD.encode(&bytes);
            let url = compose_url(&code).unwrap();
            assert!(
                url.starts_with("tg://msg_url?url=https%3A%2F%2Fapp.sealpool.app%2F%23payment%3D")
            );
            assert!(url.ends_with(&code));
            assert!(!url.contains('&'));
            bytes[0] = 0x10;
            assert!(compose_url(&URL_SAFE_NO_PAD.encode(&bytes)).is_none());
            assert!(compose_url(&code[1..]).is_none());
            assert!(compose_url(&format!("{}&x=1", &code[..code.len() - 4])).is_none());
        }
        assert!(compose_url("https://example.org/").is_none());
    }
}
