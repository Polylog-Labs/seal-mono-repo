use super::{
    Dispenser,
    payment::{Asset, Payment},
    store::{Previous, Ticket},
    work,
};
use crate::{
    domain::abi::SealPool,
    transport::{
        api::{Api, fail},
        rpc::{Head, now},
    },
};
use alloy::primitives::B256;
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) fn routes(api: &Api) -> Router<Arc<Api>> {
    let Some(dispenser) = api.dispenser.clone() else {
        return Router::new();
    };
    Router::new()
        .route("/relay/testnet/status", get(status))
        .route("/relay/testnet/donate", post(donate))
        .route("/relay/testnet/challenge", post(challenge))
        .route("/relay/testnet/redeem", post(redeem))
        .layer(DefaultBodyLimit::max(2048))
        .layer(Extension(dispenser))
}

// Don't hand out a payment about to expire while its holder opens the wallet.
const CLAIM_WINDOW: u64 = 15 * 60;
const EMPTY: Error = Error(StatusCode::CONFLICT, "No test payments are available yet.");
const GONE: Error = Error(StatusCode::GONE, "This payment was claimed or expired.");
const INVALID: Error = Error(StatusCode::BAD_REQUEST, "Invalid test payment request.");
const UNAVAILABLE: Error = Error(
    StatusCode::SERVICE_UNAVAILABLE,
    "The test payment service is temporarily unavailable.",
);

struct Error(StatusCode, &'static str);

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        fail(self.0, self.1)
    }
}

impl From<anyhow::Error> for Error {
    fn from(_: anyhow::Error) -> Self {
        UNAVAILABLE
    }
}

type Reply = Result<Json<Value>, Error>;

// Parse manually so an extractor never echoes invalid bearer material.
fn body<T: DeserializeOwned>(bytes: &Bytes) -> Result<T, Error> {
    serde_json::from_slice(bytes).map_err(|_| INVALID)
}

async fn spent(api: &Api, nullifier: B256, head: &Head) -> anyhow::Result<bool> {
    api.rpc
        .call(
            api.config.pool,
            SealPool::nullifierSpentCall(nullifier),
            head,
        )
        .await
}

async fn available(api: &Api, ticket: &Ticket) -> anyhow::Result<bool> {
    let head = api.rpc.head(&api.config).await?;
    if let Some(block) = ticket.source {
        let live = block.timestamp(&api.rpc, &head).await?.is_some()
            && !spent(api, ticket.nullifier, &head).await?;
        api.rpc.canonical(&head).await?;
        return Ok(live);
    }
    Ok(!spent(api, ticket.nullifier, &head).await?)
}

/// `app` is the iPhone app saying what it is. It is a courtesy, not a credential: it keeps the
/// app's links off the public page, and a modified client could still ask for one.
#[derive(Deserialize)]
struct Caller {
    #[serde(default)]
    app: bool,
    asset: Option<Asset>,
}

async fn status(
    State(api): State<Arc<Api>>,
    Extension(service): Extension<Arc<Dispenser>>,
    Query(Caller { app, asset }): Query<Caller>,
) -> Reply {
    let remaining = service
        .store
        .count(now() + CLAIM_WINDOW, app, asset)
        .await?;
    Ok(Json(
        json!({ "chainId": api.config.chain_id, "pool": api.config.pool, "remaining": remaining }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Donation {
    code: String,
    /// Keep the link for the iPhone app.
    #[serde(default)]
    app: bool,
}

async fn donate(
    State(api): State<Arc<Api>>,
    Extension(service): Extension<Arc<Dispenser>>,
    bytes: Bytes,
) -> Reply {
    let Donation { code, app } = body(&bytes)?;
    let payment = Payment::decode(&api.config, &code).ok_or(Error(
        StatusCode::BAD_REQUEST,
        "Use a SEAL payment link for Sepolia USDC or USDT on this pool.",
    ))?;
    let finalized = service.transfers.lock().map_err(|_| UNAVAILABLE)?.find(
        &api.config,
        &api.history,
        &payment,
    );
    let head = api.rpc.head(&api.config).await?;
    let funded = match finalized {
        Some(funded) => funded,
        None => service
            .recent
            .find(&api, &payment, &head)
            .await?
            .ok_or(Error(
                StatusCode::TOO_EARLY,
                "Waiting for the Sepolia transfer. Retry with the same link.",
            ))?,
    };
    if funded.expires <= now() + CLAIM_WINDOW {
        return Err(Error(
            StatusCode::GONE,
            "Choose a payment with at least 15 minutes left.",
        ));
    }
    if spent(&api, funded.nullifier, &head).await? {
        return Err(GONE);
    }
    if funded.source.is_some() {
        api.rpc.canonical(&head).await?;
    }
    if !service.store.donate(&funded, &code, app).await? {
        return Err(Error(
            StatusCode::CONFLICT,
            "This payment has already been donated.",
        ));
    }
    Ok(Json(json!({ "expires": funded.expires * 1000 })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    token: String,
    #[serde(default)]
    app: bool,
    asset: Option<Asset>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    token: String,
    until: u64,
    nonces: Vec<u32>,
    #[serde(default)]
    app: bool,
    asset: Option<Asset>,
}

fn issued(ticket: Ticket) -> Json<Value> {
    Json(json!({ "code": ticket.code, "expires": ticket.expires * 1000 }))
}

async fn recover(
    api: &Api,
    service: &Dispenser,
    id: &work::Receipt,
) -> Result<Option<Json<Value>>, Error> {
    match service.store.recover(id, now()).await? {
        Previous::New => Ok(None),
        Previous::Unavailable => Err(GONE),
        Previous::Assigned(ticket) => {
            if !available(api, &ticket).await? {
                service.store.discard(ticket.commitment).await?;
                return Err(GONE);
            }
            Ok(Some(issued(ticket)))
        }
    }
}

async fn challenge(
    State(api): State<Arc<Api>>,
    Extension(service): Extension<Arc<Dispenser>>,
    bytes: Bytes,
) -> Reply {
    let Request { token, app, asset } = body(&bytes)?;
    let id = work::receipt(&token).ok_or(INVALID)?;
    if let Some(ticket) = recover(&api, &service, &id).await? {
        return Ok(ticket);
    }
    if service
        .store
        .count(now() + CLAIM_WINDOW, app, asset)
        .await?
        == 0
    {
        return Err(EMPTY);
    }
    let until = now() * 1000 + work::LIFETIME_MS;
    let seed = work::seed(&service.puzzle_key, &id, until);
    Ok(Json(
        json!({ "seed": hex::encode(seed), "bits": work::BITS, "until": until }),
    ))
}

async fn redeem(
    State(api): State<Arc<Api>>,
    Extension(service): Extension<Arc<Dispenser>>,
    bytes: Bytes,
) -> Reply {
    let Answer {
        token,
        until,
        nonces,
        app,
        asset,
    } = body(&bytes)?;
    let id = work::receipt(&token).ok_or(INVALID)?;
    if !work::valid(&service.puzzle_key, &id, until, &nonces, now() * 1000) {
        return Err(Error(
            StatusCode::BAD_REQUEST,
            "This puzzle is invalid or expired. Try again.",
        ));
    }
    // Limit chain reads for stale inventory and races. A retry can reuse the proof.
    for _ in 0..4 {
        if let Some(ticket) = recover(&api, &service, &id).await? {
            return Ok(ticket);
        }
        let Some(ticket) = service.store.next(now() + CLAIM_WINDOW, app, asset).await? else {
            return recover(&api, &service, &id).await?.ok_or(EMPTY);
        };
        if !available(&api, &ticket).await? {
            service.store.discard(ticket.commitment).await?;
            continue;
        }
        if service
            .store
            .assign(ticket.commitment, &id, now() + CLAIM_WINDOW)
            .await?
        {
            return Ok(issued(ticket));
        }
    }
    Err(UNAVAILABLE)
}
