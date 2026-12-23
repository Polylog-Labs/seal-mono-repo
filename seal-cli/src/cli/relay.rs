//! Deployment checks, bounded responses and the relayer's standard write
//! admission shared by address registration and private quotes.
use super::{Chain, Config, Problem};
use alloy::primitives::Address;
use anyhow::Result;
use reqwest::{Client, Response, StatusCode, Url, redirect};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn unavailable() -> Problem {
    Problem::new(
        "relayer_unavailable",
        "Cannot confirm the relayer response. Reconcile any previous request before retrying.",
    )
}

fn invalid() -> Problem {
    Problem::new(
        "invalid_relayer_response",
        "The relayer returned an invalid response. Stop and check the original request.",
    )
}

pub(super) fn url(config: &Config) -> Result<Url> {
    let invalid = || {
        Problem::new(
            "relayer_required",
            "Configure relayerUrl with an HTTPS origin or a local loopback server.",
        )
        .field("relayerUrl")
    };
    let base: Url = config
        .relayer_url
        .as_deref()
        .ok_or_else(invalid)?
        .parse()
        .map_err(|_| invalid())?;
    let local = matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if (base.scheme() != "https" && !(base.scheme() == "http" && local))
        || base.host_str().is_none()
        || !base.username().is_empty()
        || base.password().is_some()
        || base.query().is_some()
        || base.fragment().is_some()
        || base.path() != "/"
    {
        return Err(invalid().into());
    }
    Ok(base)
}

pub(super) async fn read(mut response: Response) -> Result<(StatusCode, Value)> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
        if bytes.len() + chunk.len() > 256 * 1024 {
            return Err(invalid().into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((
        response.status(),
        serde_json::from_slice(&bytes).map_err(|_| invalid())?,
    ))
}

/// Verify the public deployment before disclosing any private request.
pub(super) async fn connect(chain: &Chain, url: &Url) -> Result<(Client, Value)> {
    let client = Client::builder()
        .redirect(redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| unavailable())?;
    let response = client
        .get(url.join("/relay/info")?)
        .send()
        .await
        .map_err(|_| unavailable())?;
    let (status, info) = read(response).await?;
    let id = &info["chainId"];
    if !status.is_success()
        || (*id != json!(chain.chain_id()) && *id != json!(chain.chain_id().to_string()))
        || serde_json::from_value::<Address>(info["pool"].clone()).ok() != Some(chain.pool)
    {
        return Err(Problem::new(
            "relayer_mismatch",
            "The relayer does not match the selected chain and pool.",
        )
        .into());
    }
    Ok((client, info))
}

/// Pay the relayer's normal per-write admission cost as in the SDK's
/// admittedFetch. Bind the work to this exact request body and route.
/// Reject malformed or excessive server requests and limit elapsed time.
fn admission(challenge: &Value, body: &[u8], route: &str) -> Result<String> {
    let token = challenge["token"].as_str().ok_or_else(invalid)?;
    let (epoch, tag) = token.split_once('.').ok_or_else(invalid)?;
    let expires = challenge["expiresAt"].as_u64().ok_or_else(invalid)?;
    let bits = challenge["difficulty"].as_u64().ok_or_else(invalid)?;
    if !(1..=25).contains(&bits)
        || expires <= now()
        || !(1..=12).contains(&epoch.len())
        || !epoch.bytes().all(|b| b.is_ascii_digit())
        || tag.len() != 64
        || !tag
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(invalid().into());
    }
    let start = Instant::now();
    let salt = hex::encode(crate::util::random_bytes::<8>());
    let prefix = Sha256::new()
        .chain_update(format!("seal.admission:{token}:{route}:"))
        .chain_update(Sha256::digest(body));
    for index in 0..(1u32 << 28) {
        if index % 2048 == 0 && (now() >= expires || start.elapsed() >= Duration::from_secs(12)) {
            break;
        }
        let nonce = format!("{salt}{index:08x}");
        let digest = prefix
            .clone()
            .chain_update(b":")
            .chain_update(nonce.as_bytes())
            .finalize();
        if u32::from_be_bytes(digest[..4].try_into().unwrap()).leading_zeros() >= bits as u32
            && now() < expires
        {
            return Ok(format!("{token}:{nonce}"));
        }
    }
    Err(Problem::new(
        "admission_timeout",
        "The relayer admission expired. No submission was confirmed.",
    )
    .into())
}

pub(super) async fn submit(client: &Client, endpoint: &Url, body: &[u8]) -> Result<Response> {
    let request = || {
        client
            .post(endpoint.clone())
            .header("content-type", "application/json")
            .body(body.to_vec())
    };
    let response = request().send().await.map_err(|_| unavailable())?;
    if response.status() != StatusCode::PRECONDITION_REQUIRED {
        return Ok(response);
    }
    let (_, answer) = read(response).await?;
    let stamp = admission(&answer["admission"], body, endpoint.path())?;
    Ok(request()
        .header("x-seal-work", stamp)
        .send()
        .await
        .map_err(|_| unavailable())?)
}
