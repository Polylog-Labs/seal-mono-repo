//! Replication of encrypted account backups between relayers, read-through.
//!
//! `SEAL_BACKUP_PEERS` lists other relayers (comma-separated HTTPS origins). There is no index to
//! follow: a slot is named only by its owner's recovery words, and nothing lists them. When a
//! client asks this relayer for a slot it lacks, it asks its peers for that slot alone
//! (`?local`, so they don't ask theirs), and returns a copy only if it verifies as a write would:
//! signed by the key the slot is named after (`storage::backup::Slot::from_json`). A peer can
//! therefore withhold copies, never plant or alter one. An erased slot is passed on, not kept:
//! only its owner can check the token. Verified peer copies also stay off the local disk.

use super::standalone::StartupFailure;
use crate::storage::backup::{self, Slot};
use anyhow::{Context, Result, ensure};
use reqwest::{Client, Url, redirect::Policy};
use std::{env, sync::OnceLock, time::Duration};
use tokio::task::JoinSet;

/// Keep the shared database limit when unset. Zero freezes growth without
/// disabling authenticated reads, owner erasure or recovery from peers.
pub fn max_bytes() -> Result<Option<i64>> {
    parse_max_bytes(env::var_os("SEAL_BACKUP_MAX_BYTES").as_deref())
}

fn parse_max_bytes(setting: Option<&std::ffi::OsStr>) -> Result<Option<i64>> {
    let Some(value) = setting else {
        return Ok(None);
    };
    let parsed = value.to_str().filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&n| n == 0 || n >= (backup::BUCKET + backup::SIGNATURE) as i64)
        .context(StartupFailure("Set SEAL_BACKUP_MAX_BYTES to 0 to pause new copies, or to a budget of at least 1064960 bytes."))?;
    Ok(Some(parsed))
}

const PEERS: &str = "SEAL_BACKUP_PEERS";
const MAX_PEERS: usize = 8;
const TIMEOUT: Duration = Duration::from_secs(10);

/// Peer origins from `SEAL_BACKUP_PEERS`: HTTPS, or HTTP on loopback for local tests. Unset, the
/// relayers whose transfer archives this one copies (`archivePeers`) are its backup peers too.
pub fn peers(archive_peers: &[String]) -> Result<Vec<String>> {
    peers_from(env::var(PEERS).ok().as_deref(), archive_peers)
}
fn peers_from(setting: Option<&str>, archive_peers: &[String]) -> Result<Vec<String>> {
    let value = setting.map_or_else(|| archive_peers.join(","), str::to_owned);
    parse_peers(&value).context(StartupFailure(
        "Invalid SEAL_BACKUP_PEERS. List up to 8 relayer origins such as https://relay.example, separated by commas.",
    ))
}
fn parse_peers(value: &str) -> Result<Vec<String>> {
    let mut peers = Vec::new();
    for item in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let url = Url::parse(item)?;
        let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        ensure!(
            (url.scheme() == "https" || url.scheme() == "http" && loopback)
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && matches!(url.path(), "" | "/"),
            "Invalid peer"
        );
        let origin = url.origin().ascii_serialization();
        if !peers.contains(&origin) {
            peers.push(origin);
        }
    }
    ensure!(peers.len() <= MAX_PEERS, "Too many peers");
    Ok(peers)
}

fn client() -> Option<&'static Client> {
    static CLIENT: OnceLock<Option<Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .timeout(TIMEOUT)
                .redirect(Policy::none())
                .build()
                .ok()
        })
        .as_ref()
}

async fn fetch(client: &Client, url: &str, max: usize) -> Result<serde_json::Value> {
    let mut response = client.get(url).send().await?;
    ensure!(response.status().is_success(), "Peer refused");
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(bytes.len() + chunk.len() <= max, "Peer response too large");
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes)?)
}

/// Slot `id` from the first peer whose copy verifies, without storing it; or an erase claim, passed on.
pub async fn read_through(peers: &[String], id: &str) -> Option<Slot> {
    let client = client()?;
    let mut asks = JoinSet::new();
    for peer in peers {
        let (client, peer, id) = (client.clone(), peer.clone(), id.to_owned());
        asks.spawn(async move {
            // `/archive/backup/` passes a peer's proxy set up from the guide; `/backup/` reaches
            // one whose proxy forwards everything.
            for base in crate::transport::backup::BASES {
                let url = format!("{peer}{base}/{id}?local");
                if let Ok(value) = fetch(&client, &url, backup::MAX_BODY).await {
                    return Slot::from_json(&id, &value).ok();
                }
            }
            None
        });
    }
    let mut erased = None;
    // One peer may not hold the read longer than one request may take, whichever path it tries.
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while let Ok(Some(answer)) = tokio::time::timeout_at(deadline, asks.join_next()).await {
        match answer.ok().flatten() {
            Some(slot @ Slot::Stored { .. }) => {
                asks.abort_all();
                return Some(slot);
            }
            Some(slot @ Slot::Erased { .. }) => erased = erased.or(Some(slot)),
            None => {}
        }
    }
    erased
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::backup::Store;

    #[test]
    fn backup_budget_is_explicit_and_never_rounds_up() {
        assert_eq!(parse_max_bytes(None).unwrap(), None);
        for budget in [0, 1064960, 8589934592, i64::MAX] {
            assert_eq!(
                parse_max_bytes(Some(budget.to_string().as_ref())).unwrap(),
                Some(budget)
            );
        }
        for invalid in [
            "",
            "1",
            "1064959",
            "-1",
            "+0",
            " 0",
            "32MB",
            "9223372036854775808",
        ] {
            assert!(parse_max_bytes(Some(invalid.as_ref())).is_err());
        }
    }
    use crate::storage::backup::{BUCKET, tests::SlotKey};

    #[tokio::test]
    #[ignore = "Starts two disposable loopback PostgreSQL servers; set SEAL_TEST_PG_BIN"]
    async fn verified_peer_slots_are_served_without_using_local_storage() {
        use crate::tests::{postgres::Database, support};
        use crate::transport::{
            api::{self, Api},
            backup::Backups,
        };
        use std::{net::SocketAddr, sync::Arc};
        use tokio::net::TcpListener;

        let (peer_db, local_db) = (Database::start(), Database::start());
        let peer = Store {
            pool: peer_db.pool(),
            max_bytes: None,
        };
        let local = Store {
            pool: local_db.pool(),
            max_bytes: None,
        };
        for store in [&peer, &local] {
            store
                .pool
                .get()
                .await
                .unwrap()
                .batch_execute(crate::storage::backup::SCHEMA)
                .await
                .unwrap();
        }
        let prf = [3; 32];
        let (kept, erased, planted) = (
            SlotKey::new(&prf, 0),
            SlotKey::new(&prf, 1),
            SlotKey::new(&prf, 2),
        );
        peer.put(&kept.write(vec![6; BUCKET]), None, 1)
            .await
            .unwrap();
        peer.put(&erased.write(vec![7; BUCKET]), None, 1)
            .await
            .unwrap();
        peer.erase(&hex::encode(erased.id), &erased.erase_token)
            .await
            .unwrap();
        // A peer that plants another copy under a slot it can't sign for: stored behind the
        // store's back, as a misbehaving relayer could.
        let forged = SlotKey::new(&[4; 32], 2).write(vec![8; BUCKET]);
        peer.pool
            .get()
            .await
            .unwrap()
            .execute(
                "INSERT INTO seal_backup.copies(id,data,signature,erase) VALUES($1,$2,$3,$4)",
                &[
                    &planted.id.to_vec(),
                    &forged.data,
                    &forged.signature,
                    &forged.erase.to_vec(),
                ],
            )
            .await
            .unwrap();

        let serve = |store: Store, peers: Vec<String>| async move {
            let (rpc, _, server) = support::mock().await;
            let mut api = Api::new(support::config(), rpc, store.pool.clone(), [7; 32], [8; 32]);
            api.backup = Some(Backups::new(store, peers));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let serving = tokio::spawn(async move {
                axum::serve(
                    listener,
                    api::router(Arc::new(api)).into_make_service_with_connect_info::<SocketAddr>(),
                )
                .await
            });
            (origin, serving, server)
        };
        let (peer_origin, peer_serving, peer_server) = serve(peer.clone(), vec![]).await;
        let (local_origin, local_serving, local_server) =
            serve(local.clone(), vec![peer_origin.clone()]).await;
        let get = |path: String| {
            let url = format!("{local_origin}{path}");
            async move {
                let response = reqwest::get(url).await.unwrap();
                (
                    response.status().as_u16(),
                    response
                        .json::<serde_json::Value>()
                        .await
                        .unwrap_or_default(),
                )
            }
        };
        let id = hex::encode(kept.id);
        // Asked for itself only, the relayer has nothing.
        assert_eq!(get(format!("/backup/{id}?local")).await.0, 404);
        // Asked plainly, it verifies the peer response and returns it without storing it.
        let (status, slot) = get(format!("/backup/{id}")).await;
        assert_eq!(status, 200);
        assert_eq!(slot["state"], "stored");
        crate::storage::backup::tests::assert_no_time_or_order(&slot);
        assert!(local.get(&id).await.unwrap().is_none());
        // An erased slot is passed on with its token, not kept: only the owner can check it.
        let gone = hex::encode(erased.id);
        let (status, slot) = get(format!("/backup/{gone}")).await;
        assert_eq!(status, 200);
        assert_eq!(slot["token"], hex::encode(erased.erase_token));
        assert!(local.get(&gone).await.unwrap().is_none());
        // A planted copy doesn't verify: not served, not kept.
        let planted = hex::encode(planted.id);
        assert_eq!(get(format!("/backup/{planted}")).await.0, 404);
        assert!(local.get(&planted).await.unwrap().is_none());
        assert_eq!(
            get(format!("/backup/{}", hex::encode([9; 32]))).await.0,
            404
        );
        for task in [peer_serving, local_serving] {
            task.abort();
        }
        peer_server.abort();
        local_server.abort();
    }

    #[test]
    fn peers_are_https_origins_or_loopback() {
        assert_eq!(
            parse_peers(" https://a.example, https://b.example/ ,https://a.example").unwrap(),
            vec!["https://a.example", "https://b.example"]
        );
        assert_eq!(
            parse_peers("http://127.0.0.1:8789").unwrap(),
            vec!["http://127.0.0.1:8789"]
        );
        assert!(parse_peers("").unwrap().is_empty());
        for bad in [
            "http://relay.example",
            "https://user:pw@relay.example",
            "https://relay.example/path",
            "https://relay.example/?q=1",
            "ftp://relay.example",
        ] {
            assert!(parse_peers(bad).is_err(), "{bad}");
        }
        let many = (0..9)
            .map(|i| format!("https://r{i}.example"))
            .collect::<Vec<_>>()
            .join(",");
        assert!(parse_peers(&many).is_err());
    }

    #[test]
    fn backup_peers_default_to_the_archive_peers_and_the_setting_overrides_them() {
        let archive = vec![
            "https://a.example".to_owned(),
            "https://b.example".to_owned(),
        ];
        assert_eq!(peers_from(None, &archive).unwrap(), archive);
        assert_eq!(
            peers_from(Some("https://c.example"), &archive).unwrap(),
            vec!["https://c.example"]
        );
        // Set but empty: no backup peers, whatever the archive copies.
        assert!(peers_from(Some(""), &archive).unwrap().is_empty());
        assert!(peers_from(None, &[]).unwrap().is_empty());
    }
}
