//! What lets one memo store copy another's (`archivePeers`).
//!
//! The store keeps a memo for good only when a finalized `Transact` or `Consolidate` of this pool
//! binds its hash (`transport::history`), so a peer need not be trusted: [`Peer`] reads another
//! relayer's `GET /memos/feed`, checks each memo's form and hash, and keeps those this relayer's
//! own history backs.

use std::time::Duration;

use alloy::primitives::{B256, keccak256};
use anyhow::{Context, Result, ensure};
use reqwest::{Client, redirect::Policy};
use serde_json::Value;

use crate::domain::relay::check_memo;

/// Checks a peer URL from the configuration: an HTTPS origin, or HTTP on loopback for tests.
pub fn valid_peer(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|parsed| {
        let loopback = matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"));
        (parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback))
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.query().is_none()
            && parsed.fragment().is_none()
            && parsed.path() == "/"
            && !url.ends_with('/')
    })
}

/// The HTTP client peers are read with. Redirects are not followed.
pub fn client() -> Result<Client> {
    Ok(Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(Policy::none())
        .build()?)
}

async fn get_json(client: &Client, url: &str, limit: usize) -> Result<(u16, Value)> {
    let (status, bytes) = get_bytes(client, url, limit).await?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    ))
}

/// Apply the limit as bytes arrive, including responses without a Content-Length.
pub(crate) async fn get_bytes(client: &Client, url: &str, limit: usize) -> Result<(u16, Vec<u8>)> {
    let mut response = client.get(url).send().await?;
    let status = response.status().as_u16();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= limit,
            "Peer response too large"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok((status, bytes))
}

/// Memos read from a peer in one page: about 200 KB as base64 JSON.
const PAGE: usize = 100;
/// The largest page a peer may answer with.
const PAGE_BYTES: usize = 1 << 19;
/// Passes a memo may wait for this relayer's history to see its event before it is skipped.
const WAIT_PASSES: u32 = 3;

/// One memo a peer's feed lists.
pub struct Entry {
    pub sequence: i64,
    pub memo_hash: B256,
    pub memo: Vec<u8>,
}

/// What [`Peer::select`] keeps: the entries with their backing blocks, where the pass ends, and
/// an entry still waiting for its event.
pub type Selected<'a> = (Vec<(&'a Entry, u64)>, i64, Option<(i64, u32)>);

/// Another relayer's memo store that this one copies.
pub struct Peer {
    pub url: String,
    cursor: i64,
    /// An entry whose event this relayer's history has not seen yet, and the passes it has waited.
    waiting: Option<(i64, u32)>,
}

impl Peer {
    pub fn new(url: String) -> Self {
        Self {
            url,
            cursor: 0,
            waiting: None,
        }
    }

    /// The next page of the peer's feed, and whether more follows. Entries of a wrong form or hash
    /// are left out.
    pub async fn page(&self, client: &Client) -> Result<(Vec<Entry>, bool)> {
        use base64::Engine as _;
        let url = format!("{}/memos/feed?after={}&limit={PAGE}", self.url, self.cursor);
        let (status, page) = get_json(client, &url, PAGE_BYTES).await?;
        ensure!(status == 200, "Peer memo store unavailable");
        let mut entries = Vec::new();
        let mut previous = self.cursor;
        for entry in page["entries"].as_array().context("Malformed memo page")? {
            let sequence = entry["sequence"].as_i64().context("Invalid sequence")?;
            ensure!(sequence > previous, "Invalid memo sequence");
            previous = sequence;
            let memo = base64::engine::general_purpose::STANDARD
                .decode(entry["memo"].as_str().unwrap_or_default())
                .unwrap_or_default();
            let memo_hash = keccak256(&memo);
            if entry["memoHash"]
                .as_str()
                .and_then(|h| h.parse::<B256>().ok())
                != Some(memo_hash)
                || check_memo(&memo, memo_hash).is_err()
            {
                continue;
            }
            entries.push(Entry {
                sequence,
                memo_hash,
                memo,
            });
        }
        ensure!(entries.len() <= PAGE, "Memo page too large");
        let more = page["hasMore"] == true && previous > self.cursor;
        Ok((entries, more))
    }

    /// The entries to store now, each with the block of the event that backs it, and where this
    /// pass ends. Stops at one whose event `backed` cannot see yet, to look again next pass.
    pub fn select<'a>(
        &self,
        entries: &'a [Entry],
        backed: impl Fn(&B256) -> Option<u64>,
    ) -> Selected<'a> {
        let mut keep = Vec::new();
        let mut next = self.cursor;
        for entry in entries {
            if let Some(block) = backed(&entry.memo_hash) {
                keep.push((entry, block));
                next = entry.sequence;
                continue;
            }
            let passes = match self.waiting {
                Some((sequence, passes)) if sequence == entry.sequence => passes + 1,
                _ => 1,
            };
            if passes > WAIT_PASSES {
                // No event of this pool binds it: not a memo to keep.
                next = entry.sequence;
                continue;
            }
            return (keep, next, Some((entry.sequence, passes)));
        }
        (keep, next, None)
    }

    /// Moves past what a pass stored.
    pub fn advance(&mut self, next: i64, waiting: Option<(i64, u32)>) {
        self.cursor = next;
        self.waiting = waiting;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peers_are_https_origins() {
        assert!(valid_peer("https://relay.example"));
        assert!(valid_peer("http://127.0.0.1:8789"));
        for url in [
            "http://relay.example",
            "https://relay.example/",
            "https://user@relay.example",
            "https://relay.example/path",
        ] {
            assert!(!valid_peer(url), "{url}");
        }
    }

    #[test]
    fn a_peer_waits_for_its_memos_events_then_skips_them() {
        let memo = |sequence: i64, byte: u8| {
            let mut memo = vec![byte; crate::domain::relay::MEMO_BYTES];
            memo[0] = 2;
            Entry {
                sequence,
                memo_hash: keccak256(&memo),
                memo,
            }
        };
        let entries = [memo(1, 1), memo(2, 2), memo(3, 3)];
        let known = entries[0].memo_hash;
        let mut peer = Peer::new("https://relay.example".into());
        let backed = |hash: &B256| (*hash == known).then_some(7);
        for pass in 1..=WAIT_PASSES {
            let (keep, next, waiting) = peer.select(&entries, backed);
            assert_eq!((keep.len(), next, waiting), (1, 1, Some((2, pass))));
            peer.advance(0, waiting);
        }
        // Past its passes, the second is skipped for good; the third waits in turn.
        let (keep, next, waiting) = peer.select(&entries, backed);
        assert_eq!((keep.len(), next), (1, 2));
        assert_eq!(waiting, Some((3, 1)));
    }
}
