//! Client for the same deposit-address protocol as exchange-deposit.ts.
//! Treat relayer replies as untrusted metadata. They never establish credit.
use std::time::Duration;

pub(super) use crate::cli::relay::url;
use crate::cli::relay::{self, now, read, submit};
use alloy::primitives::{Address, B256, U256};
use anyhow::Result;
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Chain, Destination, Problem};

const ROUTE: &str = "/relay/deposit-addresses";

fn unavailable() -> Problem {
    Problem::new("relayer_unavailable",
        "Cannot verify the watch. Check deposit-address status before retrying. Do not fund this address yet.")
        .next(json!({"action":"deposit-address.status"}))
}

fn invalid() -> Problem {
    Problem::new(
        "invalid_relayer_response",
        "The relayer did not confirm the reviewed address on this deployment. Do not send funds.",
    )
}

async fn connect(chain: &Chain, d: &Destination, url: &Url) -> Result<Client> {
    let (client, info) = relay::connect(chain, url).await?;
    if serde_json::from_value::<Address>(info["depositAddresses"]["factory"].clone()).ok()
        != Some(d.factory)
    {
        return Err(Problem::new("relayer_mismatch",
            "This relayer did not advertise deposit sweeps for the selected chain, pool and factory.").into());
    }
    Ok(client)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Watch {
    address: Address,
    pub expires_at: u64,
    sweeps: u32,
    state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    transaction_hash: Option<B256>,
    #[serde(skip_serializing_if = "Option::is_none")]
    amount: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fee: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Watching,
    Received,
    Sweeping,
    Swept,
    Failed,
    Expired,
}

impl Watch {
    fn parse(value: Value, address: Address) -> Result<Self> {
        let watch: Self = serde_json::from_value(value).map_err(|_| invalid())?;
        if watch.address != address
            || watch.expires_at > 9_007_199_254_740_991
            || watch.reason.as_ref().is_some_and(|s| {
                s.is_empty()
                    || s.len() > 64
                    || !s.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_')
            })
            || [&watch.amount, &watch.fee].into_iter().flatten().any(|s| {
                s.len() > 78
                    || U256::from_str_radix(s, 10).is_err()
                    || (s.starts_with('0') && s != "0")
            })
        {
            return Err(invalid().into());
        }
        Ok(watch)
    }

    pub fn ready(&self) -> bool {
        matches!(self.state, State::Watching | State::Swept) && self.expires_at > now()
    }
}

pub(super) async fn status(chain: &Chain, d: &Destination) -> Result<Value> {
    let url = url(&chain.config)?;
    let client = connect(chain, d, &url).await?;
    let reply = client
        .get(url.join(&format!("{ROUTE}/{:#x}", d.address))?)
        .send()
        .await
        .map_err(|_| unavailable())?;
    let (status, body) = read(reply).await?;
    if status == StatusCode::NOT_FOUND && body["error"] == "not_registered" {
        return Ok(json!({"state":"not_registered"}));
    }
    if !status.is_success() {
        return Err(unavailable().into());
    }
    Ok(json!(Watch::parse(body, d.address)?))
}

pub(super) async fn register(chain: &Chain, d: &Destination, url: Url) -> Result<Watch> {
    let client = connect(chain, d, &url).await?;
    let endpoint = url.join(ROUTE)?;
    let body = serde_json::to_vec(&d.registration())?;
    // As in the app, respect a short explicit cooldown once. Never
    // resubmit after an uncertain response, or on a daily quota.
    let mut waited = false;
    loop {
        let response = submit(&client, &endpoint, &body).await?;
        let seconds = response
            .headers()
            .get("retry-after")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok());
        let (status, answer) = read(response).await?;
        if status.is_success() {
            return Watch::parse(answer, d.address);
        }
        if status == StatusCode::TOO_MANY_REQUESTS {
            if answer["error"] == "client_limit" || answer["reason"] == "client_limit" {
                return Err(Problem::new(
                    "watch_quota",
                    "The relayer's daily registration limit was reached. Do not send funds.",
                )
                .into());
            }
            if !waited && let Some(delay @ 1..=60) = seconds {
                tokio::time::sleep(Duration::from_secs(delay)).await;
                waited = true;
                continue;
            }
            return Err(Problem::new(
                "watch_rate_limited",
                "Registration is rate limited. Wait before reviewing again. Do not send funds.",
            )
            .next(json!({"action":"deposit-address.review","retryAfterSeconds":seconds}))
            .into());
        }
        return Err(Problem::new("watch_refused",
            format!("Relayer refused the watch (HTTP {}). Do not send. Check the deployment or use the app.",status.as_u16())).into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_current_matching_watch_can_invite_funding() {
        let address = Address::with_last_byte(2);
        let mut report =
            json!({"address":address,"state":"watching","expiresAt":now()+3600,"sweeps":0});
        assert!(Watch::parse(report.clone(), address).unwrap().ready());
        assert!(Watch::parse(report.clone(), Address::ZERO).is_err());
        for state in ["received", "sweeping", "failed", "expired"] {
            report["state"] = json!(state);
            assert!(!Watch::parse(report.clone(), address).unwrap().ready());
        }
        report["state"] = json!("watching");
        report["expiresAt"] = json!(now());
        assert!(!Watch::parse(report.clone(), address).unwrap().ready());
        report["amount"] = json!("5e3");
        assert!(Watch::parse(report, address).is_err());
    }
}
