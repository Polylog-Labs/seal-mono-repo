//! HTTP surface of sponsored deposits (`domain::deposit`):
//!
//! - `POST /relay/deposits/quote {owner, position, amount}`: a signed quote of the fee cap to
//!   sign, the owner's adapter nonce and a deadline. The cap is the fee at the gas price the
//!   relayer signs with (twice the next base fee plus the tip), below the amount; its network
//!   cost's `feeTokenAmount` is the fee at today's price, what a deposit is charged if gas holds.
//! - `POST /relay/deposits {request, signature, permitSignature}`: checks the signed request,
//!   prices and simulates it, reserves its `(owner, nonce)` and sends it from the executor;
//!   answers `{id, status, fee, transactionHash?, reason?}`, 202 when accepted and 200 for an
//!   exact retry of a request already accepted.
//! - `GET /relay/deposits/{id}`: that status, by the request's EIP-712 digest.
//!
//! Every route answers 404 `deposits_off` where this relayer sponsors no deposits. Errors are
//! `{"error": code, "message": text}`; a simulated revert adds `reason`, the contract error.

use super::{
    api::{Api, Client, refuse},
    deposit_addresses::error,
    rpc::now,
    wire,
};
use crate::{
    domain::{
        deposit::{self, Quote, QuoteRequest, Refusal, Submission},
        quote,
        relay::WireError,
    },
    runtime::{
        deposit_screening::Screen,
        direct,
        sponsored_deposits::{self as runner, Hold},
    },
    storage::sponsored_deposits::{self as store, Reserved, State as JobState},
};
use alloy::primitives::B256;
use alloy::primitives::U256;
use axum::{
    Extension, Json,
    body::Bytes,
    extract::{MatchedPath, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::sync::Arc;

const MAX_QUOTE_BODY: usize = 1_024;
const MAX_BODY: usize = 4_096;

fn off() -> Response {
    error(
        StatusCode::NOT_FOUND,
        "deposits_off",
        "This relayer does not sponsor deposits.",
    )
}

fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "deposits_unavailable",
        "Sponsored deposits are unavailable. Try again shortly.",
    )
}

fn refused(refusal: Refusal) -> Response {
    let status = match refusal {
        Refusal::Invalid => StatusCode::BAD_REQUEST,
        _ => StatusCode::UNPROCESSABLE_ENTITY,
    };
    error(status, refusal.code(), refusal.message())
}

fn screened(screen: Screen) -> Response {
    match screen {
        Screen::Listed => error(
            StatusCode::FORBIDDEN,
            screen.code(),
            "This account is on the relayer's deposit screening list.",
        ),
        Screen::Unavailable => error(
            StatusCode::SERVICE_UNAVAILABLE,
            screen.code(),
            "Deposit screening is not loaded yet. Try again shortly.",
        ),
    }
}

fn held(hold: Hold) -> Response {
    match hold {
        Hold::Refused(refusal) => refused(refusal),
        Hold::Revert(reason) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error":"simulation_failed","message":"The deposit would revert.","reason":reason})),
        )
            .into_response(),
        Hold::Wait(reason) => error(
            StatusCode::SERVICE_UNAVAILABLE,
            reason,
            "The relayer cannot price the deposit now. Try again shortly.",
        ),
    }
}

/// Identify deposit requests carrying a recovery hash or an address-sized position.
fn has_unsupported_fields(body: &[u8]) -> bool {
    serde_json::from_slice::<Value>(body).is_ok_and(|value| {
        let request = value.get("request").unwrap_or(&value);
        request.get("recoveryHash").is_some()
            || value.get("quote").is_some()
            || value.get("operation").is_some()
            || request["position"]
                .as_str()
                .is_some_and(|position| position.len() == 42)
    })
}

pub async fn quote(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(scope) = runner::scope(&api) else {
        return off();
    };
    if body.len() > MAX_QUOTE_BODY {
        return refused(Refusal::Invalid);
    }
    if has_unsupported_fields(&body) {
        return refuse(WireError::UnsupportedFormat);
    }
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    let Ok(input) = wire::parse::<QuoteRequest>(&body, MAX_QUOTE_BODY) else {
        return refused(Refusal::Invalid);
    };
    let config = &api.config;
    let (amount, asset) = match input
        .amount()
        .and_then(|amount| Ok((amount, deposit::position(config, input.position)?.1)))
    {
        Ok(found) => found,
        Err(refusal) => return refused(refusal),
    };
    if let Err(screen) = config.screen_deposit(input.owner) {
        return screened(screen);
    }
    if let Some(response) = api.admit_write(&client, work, Some(("quote", None))) {
        return response;
    }
    let Ok(head) = api.rpc.background().head(config).await else {
        return unavailable();
    };
    let Ok(priced) = deposit::price(
        config,
        &api.rpc.background(),
        &head,
        asset,
        config.deposit_gas,
        "config",
    )
    .await
    else {
        return unavailable();
    };
    if priced.fee_tokens >= amount {
        return refused(Refusal::AmountTooSmall);
    }
    // The cap the owner signs: the fee at the signing gas price, so a gas rise before submission
    // does not refuse the deposit. It stays below the amount, as every cap must.
    let max_fee = priced.cap_tokens.min(amount - U256::from(1));
    let Ok(nonce) = api
        .rpc
        .call(scope.adapter, deposit::noncesCall(input.owner), &head)
        .await
    else {
        return unavailable();
    };
    let mut quoted = Quote {
        chain_id: config.chain_id.to_string(),
        adapter: scope.adapter,
        executor: config.executor,
        owner: input.owner,
        position: input.position,
        amount: amount.to_string(),
        max_fee: max_fee.to_string(),
        deadline: (now() + quote::quote_seconds(config, "deposit")).to_string(),
        nonce: nonce.to_string(),
        network_cost: priced.network_cost,
        signature: String::new(),
    };
    let Ok(signature) = quoted
        .signing_bytes()
        .and_then(|bytes| quote::sign(&api.quote_key, &bytes))
    else {
        return unavailable();
    };
    quoted.signature = signature;
    direct::log(
        "deposit quote issued",
        json!({"position":quoted.position,"maxFee":quoted.max_fee}),
    );
    Json(quoted).into_response()
}

pub async fn submit(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (Some(scope), Some(engine)) = (runner::scope(&api), api.direct.clone()) else {
        return off();
    };
    if body.len() > MAX_BODY {
        return refused(Refusal::Invalid);
    }
    if has_unsupported_fields(&body) {
        return refuse(WireError::UnsupportedFormat);
    }
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    let Ok(submission) = wire::parse::<Submission>(&body, MAX_BODY) else {
        return refused(Refusal::Invalid);
    };
    let config = &api.config;
    let now = now();
    let checked = submission.request.checked(config, now).and_then(|request| {
        let signature = deposit::owner_signature(
            config.chain_id,
            scope.adapter,
            &request,
            &submission.signature,
        )?;
        let permit = deposit::permit_signature(&submission.permit_signature)?;
        Ok((request, signature, permit))
    });
    let (request, signature, permit) = match checked {
        Ok(checked) => checked,
        Err(refusal) => return refused(refusal),
    };
    if let Some(response) = api.admit_write(&client, work, Some(("deposit", None))) {
        return response;
    }
    let id = deposit::digest(config.chain_id, scope.adapter, &request);
    // An exact retry is answered with the job it already is.
    match store::get(&api.db, scope, id).await {
        Ok(Some(job)) if job.submission == submission => {
            return Json(job.status()).into_response();
        }
        Ok(_) => {}
        Err(_) => return unavailable(),
    }
    if let Err(screen) = config.screen_deposit(request.owner) {
        return screened(screen);
    }
    let fee = match runner::fee(
        config,
        &api.rpc,
        scope.adapter,
        &request,
        &signature,
        &permit,
    )
    .await
    {
        Ok(fee) => fee,
        Err(hold) => return held(hold),
    };
    let deadline = request.deadline.to::<u64>();
    let reserved = store::reserve(&api.db, scope, id, &submission, fee, deadline, now).await;
    let job = match reserved {
        Ok(Reserved::Job(job)) => *job,
        // A repeated request is never sent a second time: its first sender or the runner has it.
        Ok(Reserved::Held(job)) => return Json(job.status()).into_response(),
        Ok(Reserved::Conflict) => {
            return error(
                StatusCode::CONFLICT,
                "nonce_reserved",
                "Another deposit of this owner with this nonce is pending. Wait for it, then ask for a new quote.",
            );
        }
        Err(_) => return unavailable(),
    };
    if job.state != JobState::Queued || job.transaction_hash.is_some() {
        return Json(job.status()).into_response();
    }
    let job = runner::send(config, &api.rpc, &engine, scope.adapter, job, now).await;
    if store::save(&api.db, scope, &job).await.is_err() {
        return unavailable();
    }
    direct::log(
        "sponsored deposit accepted",
        json!({"status":job.state.name(),"reason":job.reason}),
    );
    let code = match job.state {
        JobState::Failed | JobState::Expired => StatusCode::UNPROCESSABLE_ENTITY,
        _ => StatusCode::ACCEPTED,
    };
    (code, Json(job.status())).into_response()
}

pub async fn status(State(api): State<Arc<Api>>, Path(id): Path<String>) -> Response {
    let Some(scope) = runner::scope(&api) else {
        return off();
    };
    let Ok(id) = id.parse::<B256>() else {
        return refused(Refusal::Invalid);
    };
    match store::get(&api.db, scope, id).await {
        Ok(Some(job)) => Json(job.status()).into_response(),
        Ok(None) => error(
            StatusCode::NOT_FOUND,
            "not_found",
            "This relayer has no deposit with this id.",
        ),
        Err(_) => unavailable(),
    }
}
