//! HTTP surface of the order hub: publish an intent, read the open book, look one intent up, learn
//! that one was cancelled, and quote a market swap.
//!
//! Everything served here is public. Reads carry complete intents, proofs included, because that is
//! what a solver needs to fill one. The hub can decline to publish; it cannot alter or spend. An
//! owner cancels an intent by spending one of the notes its proof spends (a split of one note,
//! relayed like any transaction); `POST /relay/intents/cancel` only asks the hub to notice now.

use std::sync::Arc;

use alloy::primitives::{Address, B256, U256};
use axum::{
    Extension, Json,
    body::Bytes,
    extract::{MatchedPath, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{
    admission::AdmissionError,
    api::{Api, Client, RpcRoute, Work, fail, refuse},
    rpc::{Head, Rpc, SimulationRevert, now},
    wire,
};
use crate::{
    domain::{
        abi::SealPool,
        auction::{
            Checked, IntentTerms, MAX_INTENT_BYTES, WireIntent, decimal, feeBpsCall, validateCall,
        },
        market,
        quote::{self as fees, muldiv},
        relay::WireError,
        solver::{gas_in_token, swap_terms},
    },
    runtime::{
        book::{nullifiers, outcome},
        solver::{FILL_BYTES, FILL_GAS, PRICED_CHAINS, Pricing, Routes, position_token},
    },
    storage::book::{self, Admission, Outcome, Placement},
};

/// Largest page of open intents a reader can request.
const MAX_PAGE: i32 = 200;
/// USD micros in a dollar.
const MICROS: u64 = 1_000_000;
/// A market swap's auction: it starts at the quote, lasts about a minute, falls by this much
/// below it, and the intent expires a few minutes after it starts.
const SWAP_AUCTION_SECONDS: u64 = 60;
const SWAP_EXPIRY_SECONDS: u64 = 300;
const SWAP_SLIPPAGE_BPS: u64 = 50;
/// A market swap's network cost is quoted at this share of the next block's price, so a fill
/// still pays a few blocks later.
const SWAP_GAS_HEADROOM_BPS: u64 = 12_500;

/// A refusal's body: the code clients branch on, the reason behind it, and its details.
pub(crate) fn refusal(code: &str, reason: &str, detail: Value) -> Value {
    let mut body = json!({"error":code,"reason":reason});
    if let (Some(body), Some(detail)) = (body.as_object_mut(), detail.as_object()) {
        body.extend(detail.clone());
    }
    body
}

/// A refusal of an intent (`refusal`).
fn refused(status: StatusCode, code: &str, reason: &str, detail: Value) -> Response {
    let mut response = (status, Json(refusal(code, reason, detail))).into_response();
    if status == StatusCode::SERVICE_UNAVAILABLE {
        response
            .headers_mut()
            .insert("retry-after", "60".parse().unwrap());
    }
    response
}

/// Dollars, from USD micros rounded up, as clients show them.
fn dollars(micros: u64) -> String {
    micros.div_ceil(MICROS).to_string()
}

/// Whether an intent contains a `PoolProof` object (`signals`, `profile`) or
/// terms with an ECDSA cancel authority.
fn has_unsupported_intent_fields(body: &Value) -> bool {
    body["proof"].is_object()
        || body.get("signals").is_some()
        || body["terms"].get("cancelAuthority").is_some()
        || body["terms"].get("recoveryHash").is_some()
}

/// Whether a cancellation includes signed terms.
fn has_signed_cancel_terms(body: &Value) -> bool {
    ["terms", "deadline", "signature"]
        .iter()
        .any(|key| body.get(key).is_some())
}

/// What an intent is worth, in USD micros at the oracle price: its sold shares where the sold
/// token has a USD feed in `assets` that reads now, else the least it accepts in bought tokens
/// (`endAmount`) where the bought token has one. `None` when neither side can be valued now.
async fn worth(
    api: &Api,
    rpc: &Rpc,
    head: &Head,
    terms: &IntentTerms,
) -> Result<Option<u64>, AdmissionError> {
    let priced = |position: U256| {
        position_token(position).ok().and_then(|token| {
            api.config
                .assets
                .get(&token)
                .filter(|asset| !asset.usd.is_empty())
        })
    };
    let micros = |amount: U256, price: U256, decimals: u8| {
        let scale = U256::from(10).pow(U256::from(u64::from(decimals) + 12));
        (amount.saturating_mul(price) / scale).saturating_to::<u64>()
    };
    if let Some(asset) = priced(terms.sellPosition) {
        let redeem = SealPool::previewRedeemCall {
            id: terms.sellPosition,
            shares: U256::from(terms.sellShares),
        };
        let redeemed = match rpc.call(api.config.pool, redeem, head).await {
            Ok(redeemed) => Some(redeemed),
            // The adapter's `validate` already accepted the position, so a revert says nothing new.
            Err(error) if error.is::<SimulationRevert>() => None,
            Err(_) => return Err(AdmissionError::RpcUnavailable),
        };
        if let (Some(redeemed), Ok(price)) = (redeemed, rpc.price(&asset.usd, head).await) {
            return Ok(Some(micros(redeemed, price, asset.decimals)));
        }
    }
    if let Some(asset) = priced(terms.buyPosition)
        && let Ok(price) = rpc.price(&asset.usd, head).await
    {
        return Ok(Some(micros(
            U256::from(terms.endAmount),
            price,
            asset.decimals,
        )));
    }
    Ok(None)
}

/// The value an intent is listed at: what `worth` found, else exactly the minimum. An intent no
/// feed can value right now is not exempt from the minimum's purpose: it is admitted only while
/// its pair asks no more than the floor, and refused as `pair_busy` once the pair holds enough
/// open intents to double it, so unpriced intents cannot fill a market with small orders.
fn listed_worth(worth: Option<u64>, floor: u64) -> u64 {
    worth.unwrap_or(floor)
}

/// `POST /relay/intents`. Publishes an intent whose proof verifies and that the adapter accepts in
/// the current block, and that does not spend a note an open intent spends.
pub async fn submit(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if api.config.intent_adapter.is_none() {
        return AdmissionError::Unavailable.into_response();
    }
    // Check the request format before charging admission work.
    if serde_json::from_slice::<Value>(&body)
        .is_ok_and(|value| has_unsupported_intent_fields(&value))
    {
        return refuse(WireError::UnsupportedFormat);
    }
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    admit(
        &api,
        &api.rpc.background(),
        &body,
        Publisher::Client(&client, work),
    )
    .await
}

/// The answer of `POST /relay/intents` for an intent that is open.
pub(crate) fn listed_body(id: B256, expires_at: u64) -> Value {
    json!({"id":id,"status":"open","expiresAt":expires_at.to_string()})
}

fn listed(checked: &Checked) -> Response {
    Json(listed_body(checked.id, checked.expires_at)).into_response()
}

pub(crate) enum Publisher<'a> {
    Client(&'a Client, Work),
    Peer(B256),
}

/// The same terms, proof, deployment and storage checks for local and peer publication.
/// A peer worker uses background RPC priority and has its own bounded intake.
pub(crate) async fn admit(api: &Api, rpc: &Rpc, body: &[u8], publisher: Publisher<'_>) -> Response {
    let Some(adapter) = api.config.intent_adapter else {
        return AdmissionError::Unavailable.into_response();
    };
    let Ok(intent) = wire::parse::<WireIntent>(body, MAX_INTENT_BYTES) else {
        return AdmissionError::Invalid.into_response();
    };
    let config = &api.config;
    let Ok(checked) = intent.check(config.chain_id, config.pool, adapter, now()) else {
        return AdmissionError::Invalid.into_response();
    };
    match publisher {
        Publisher::Client(client, work) => {
            if let Some(response) = api.admit_rpc(client, work, RpcRoute::Publish) {
                return response;
            }
        }
        Publisher::Peer(id) if id != checked.id => return AdmissionError::Invalid.into_response(),
        Publisher::Peer(_) => {}
    }
    // A repeat of an intent that is already listed costs the hub one indexed read and no RPC.
    if let Ok(Some(saved)) = book::lookup(&api.db, checked.id).await
        && saved.status == "open"
        && serde_json::to_value(&intent).is_ok_and(|same| same == saved.intent)
    {
        return listed(&checked);
    }
    // A forged proof costs the hub its own CPU, never an RPC call.
    let checked = match tokio::task::spawn_blocking(move || checked.verified()).await {
        Ok(Ok(checked)) => checked,
        _ => {
            return refused(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_intent",
                "proof_invalid",
                json!({}),
            );
        }
    };
    let Ok(head) = api.fee_grid.admission_head(&api.config, rpc).await else {
        return AdmissionError::RpcUnavailable.into_response();
    };
    let terms = checked.intent.terms.clone();
    // The contract is the authority on whether an intent can fill now: its root, its unspent
    // nullifiers, its registered positions.
    let call = validateCall {
        intent: checked.intent.clone(),
    };
    match rpc.validate_intent(adapter, call, &head).await {
        Ok(id) if id == checked.id => {}
        Ok(_) => return AdmissionError::Invalid.into_response(),
        Err(error) => {
            return match error.downcast_ref::<SimulationRevert>() {
                Some(revert) => AdmissionError::SimulationFailed(revert.0),
                None => AdmissionError::RpcUnavailable,
            }
            .into_response();
        }
    }
    let limits = &api.config.limits;
    let floor = limits
        .minimum_intent_usd(api.config.chain_id)
        .saturating_mul(MICROS);
    let worth = match worth(api, rpc, &head, &terms).await {
        Ok(worth) => worth,
        Err(error) => return error.into_response(),
    };
    if worth.is_some_and(|worth| worth < floor) {
        return refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "intent_too_small",
            "below_minimum",
            json!({"minimumUsd":dollars(floor)}),
        );
    }
    let Ok(stored) = serde_json::to_value(&intent) else {
        return AdmissionError::Invalid.into_response();
    };
    let placement = Placement {
        pair: Placement::pair(terms.sellPosition, terms.buyPosition),
        worth: Some(listed_worth(worth, floor)),
        floor,
        pair_capacity: limits.pair_intents,
        doubling: limits.pair_doubling_intents,
    };
    let admission = book::admit(
        &api.db,
        api.config.chain_id,
        adapter,
        checked.id,
        &stored,
        checked.expires_at,
        &checked.nullifiers(),
        &placement,
    )
    .await;
    match admission {
        Ok(Admission::Admitted | Admission::Known) => listed(&checked),
        Ok(Admission::Reserved) => AdmissionError::InputsReserved.into_response(),
        Ok(Admission::Full) => AdmissionError::Capacity.into_response(),
        Ok(Admission::PairFull) => refused(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_at_capacity",
            "pair_full",
            json!({}),
        ),
        // The pair is busy: it lists only larger orders until some of its intents close.
        Ok(Admission::BelowFloor(required)) => refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "intent_too_small",
            "pair_busy",
            json!({"minimumUsd":dollars(required)}),
        ),
        Ok(Admission::Rejected) => AdmissionError::Conflict.into_response(),
        Err(_) => AdmissionError::Unavailable.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageQuery {
    /// Return intents published after this cursor. Omit to start from the oldest open intent.
    after: Option<i64>,
    limit: Option<i32>,
}

/// `GET /relay/intents`. Open intents, oldest first. Pass `next` back as `after` to continue; an
/// empty page means the reader has caught up and may poll again with the same cursor.
pub async fn list(State(api): State<Arc<Api>>, Query(query): Query<PageQuery>) -> Response {
    let Some(adapter) = api.config.intent_adapter else {
        return AdmissionError::Unavailable.into_response();
    };
    let after = query.after.unwrap_or(0).max(0);
    let limit = query.limit.unwrap_or(MAX_PAGE).clamp(1, MAX_PAGE);
    let Ok(page) = book::page(&api.db, api.config.chain_id, adapter, after, limit).await else {
        return AdmissionError::Unavailable.into_response();
    };
    let time = i64::try_from(now()).unwrap_or(i64::MAX);
    let next = page.last().map_or(after, |open| open.sequence);
    // The sweep closes expired intents shortly; until then they are simply not served.
    let page: Vec<_> = page
        .into_iter()
        .filter(|open| open.expires_at >= time)
        .collect();
    let config = &api.config;
    let public_url = config.intent_public_url.as_deref();
    Json(page_body(config.chain_id, adapter, public_url, &page, next)).into_response()
}

/// The answer of `GET /relay/intents`: a page of open intents and the cursor after it.
pub(crate) fn page_body(
    chain_id: u64,
    adapter: Address,
    public_url: Option<&str>,
    page: &[book::Open],
    next: i64,
) -> Value {
    let intents: Vec<_> = page
        .iter()
        .map(|open| {
            json!({"sequence":open.sequence.to_string(),"id":open.id,
                "expiresAt":open.expires_at.to_string(),"intent":open.intent})
        })
        .collect();
    json!({"chainId":chain_id.to_string(),"adapter":adapter,"publicUrl":public_url,
        "intents":intents,"next":next.to_string()})
}

/// The answer of `GET /relay/intents/{id}`.
pub(crate) fn status_body(id: B256, status: &str, saved: &book::Saved) -> Value {
    let mut body = json!({"id":id,"status":status,"expiresAt":saved.expires_at.to_string(),
        "intent":saved.intent});
    if let Some(fill) = &saved.fill {
        body["fill"] = fill.clone();
    }
    body
}

/// `GET /relay/intents/{id}`. The hub's last known state of one intent, and its fill once
/// filled.
pub async fn status(State(api): State<Arc<Api>>, Path(id): Path<String>) -> Response {
    if api.config.intent_adapter.is_none() {
        return AdmissionError::Unavailable.into_response();
    }
    let Ok(id) = id.parse::<B256>() else {
        return fail(StatusCode::BAD_REQUEST, "Invalid intent identifier");
    };
    match book::lookup(&api.db, id).await {
        Ok(Some(saved)) => {
            let expired = saved.status == "open"
                && saved.expires_at < i64::try_from(now()).unwrap_or(i64::MAX);
            let status = if expired {
                "expired"
            } else {
                saved.status.as_str()
            };
            Json(status_body(id, status, &saved)).into_response()
        }
        Ok(None) => fail(StatusCode::NOT_FOUND, "Unknown intent"),
        Err(_) => AdmissionError::Unavailable.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireCancel {
    id: B256,
}

/// `POST /relay/intents/cancel` `{id}`. The owner cancels an intent by spending one of the notes
/// its proof spends; this reads the chain now rather than at the next sweep. A spent nullifier
/// closes the intent, as filled where its fill is on the chain and else as cancelled. While both
/// are unspent the intent stays open: `409 intent_open`, reason `spend_a_note`. A
/// signed cancellation is refused as `unsupported_format`.
pub async fn cancel(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(adapter) = api.config.intent_adapter else {
        return AdmissionError::Unavailable.into_response();
    };
    if serde_json::from_slice::<Value>(&body).is_ok_and(|value| has_signed_cancel_terms(&value)) {
        return refuse(WireError::UnsupportedFormat);
    }
    let Ok(WireCancel { id }) = wire::parse::<WireCancel>(&body, 1024) else {
        return refuse(WireError::Invalid);
    };
    // It costs the hub two chain reads, and a log query when a note was spent.
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    if let Some(response) = api.admit_rpc(&client, work, RpcRoute::Cancel) {
        return response;
    }
    let saved = match book::lookup(&api.db, id).await {
        Ok(Some(saved)) => saved,
        Ok(None) => return fail(StatusCode::NOT_FOUND, "Unknown intent"),
        Err(_) => return AdmissionError::Unavailable.into_response(),
    };
    if saved.status != "open" {
        return closed(id, &saved.status, saved.fill);
    }
    let Ok(spends) = nullifiers(&saved.intent) else {
        return AdmissionError::Unavailable.into_response();
    };
    let Ok(head) = api.rpc.background().head(&api.config).await else {
        return AdmissionError::RpcUnavailable.into_response();
    };
    match outcome(&api, &api.rpc.background(), adapter, &head, id, &spends).await {
        Ok(Some(outcome)) => {
            if book::close(&api.db, id, &outcome).await.is_err() {
                return AdmissionError::Unavailable.into_response();
            }
            match outcome {
                Outcome::Filled(fill) => closed(id, "filled", Some(fill)),
                _ => closed(id, "cancelled", None),
            }
        }
        Ok(None) => refused(
            StatusCode::CONFLICT,
            "intent_open",
            "spend_a_note",
            json!({}),
        ),
        Err(_) => AdmissionError::RpcUnavailable.into_response(),
    }
}

/// The answer of `POST /relay/intents/cancel` for an intent that is closed.
pub(crate) fn closed_body(id: B256, status: &str, fill: Option<Value>) -> Value {
    let mut body = json!({"id":id,"status":status});
    if let Some(fill) = fill {
        body["fill"] = fill;
    }
    body
}

fn closed(id: B256, status: &str, fill: Option<Value>) -> Response {
    Json(closed_body(id, status, fill)).into_response()
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SwapQuoteRequest {
    pub sell_position: B256,
    pub buy_position: B256,
    pub sell_shares: String,
}

/// The answer of `POST /relay/intents/quote`. Amounts and times are decimal strings; `feeBps`
/// and `block` are numbers.
pub(crate) struct SwapQuote {
    pub sell_amount: U256,
    pub buy_amount: U256,
    pub network_cost: U256,
    pub fee_bps: u16,
    pub start_amount: u128,
    pub end_amount: u128,
    pub auction_start: u64,
    pub adapter: Address,
    pub solver: Address,
    pub block: u64,
}

impl SwapQuote {
    pub(crate) fn body(&self, request: &SwapQuoteRequest, shares: U256) -> Value {
        json!({
            "sellPosition": request.sell_position,
            "buyPosition": request.buy_position,
            "sellShares": shares.to_string(),
            "sellAmount": self.sell_amount.to_string(),
            "buyAmount": self.buy_amount.to_string(),
            "networkCost": self.network_cost.to_string(),
            "feeBps": self.fee_bps,
            "startAmount": self.start_amount.to_string(),
            "endAmount": self.end_amount.to_string(),
            "auctionStart": self.auction_start.to_string(),
            "auctionEnd": (self.auction_start + SWAP_AUCTION_SECONDS).to_string(),
            "expiresAt": (self.auction_start + SWAP_EXPIRY_SECONDS).to_string(),
            "adapter": self.adapter,
            "solver": self.solver,
            "block": self.block,
        })
    }
}

/// `POST /relay/intents/quote` `{sellPosition, buyPosition, sellShares}`. What a market swap of
/// `sellShares` asks so that this relayer's solver fills it at once: the sold tokens the pool
/// redeems for it (`sellAmount`), what the best route returns for them (`buyAmount`), the fill's
/// network cost in the bought token, and the adapter's fee; then the auction an intent signs, from
/// what is left of the quote down by a small slippage band within about a minute. Admitted like
/// the other quotes (work and a brief cooldown).
pub async fn quote(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > 1024 {
        return fail(StatusCode::PAYLOAD_TOO_LARGE, "Quote request too large");
    }
    let (Some(adapter), true) = (api.config.intent_adapter, api.config.solver.is_some()) else {
        return AdmissionError::Unavailable.into_response();
    };
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    let Ok(request) = wire::parse::<SwapQuoteRequest>(&body, 1024) else {
        return fail(StatusCode::BAD_REQUEST, "Invalid quote request");
    };
    let registered = |position: B256| {
        api.config
            .positions
            .iter()
            .any(|known| known.id == position)
    };
    let shares = decimal(&request.sell_shares, 128);
    let (Ok(shares), true, true, true) = (
        shares,
        registered(request.sell_position),
        registered(request.buy_position),
        request.sell_position != request.buy_position,
    ) else {
        return fail(StatusCode::BAD_REQUEST, "Invalid quote request");
    };
    if shares.is_zero() {
        return fail(StatusCode::BAD_REQUEST, "Invalid quote request");
    }
    if let Some(response) = api.admit_rpc(&client, work, RpcRoute::SwapQuote) {
        return response;
    }
    let Ok(head) = api
        .fee_grid
        .admission_head(&api.config, &api.rpc.background())
        .await
    else {
        return AdmissionError::RpcUnavailable.into_response();
    };
    match swap_quote(&api, adapter, &head, &request, shares).await {
        Ok(quote) => Json(quote).into_response(),
        Err(response) => response,
    }
}

/// What converts a fill's gas into `token` on Sepolia: the public reference prices of ETH and of
/// the token (`market::testnet_conversion`), for ETH, WETH and the test tokens they price.
async fn reference_pricing(
    config: &crate::config::Config,
    weth: Address,
    token: Address,
) -> Option<Pricing> {
    let (symbol, decimals) = if token.is_zero() || token == weth {
        ("WETH", 18)
    } else {
        let asset = config.assets.get(&token).or_else(|| {
            config
                .assets
                .values()
                .find(|asset| asset.underlying == token)
        })?;
        (asset.symbol.as_deref()?, asset.decimals)
    };
    market::IDS.iter().find(|(known, _)| *known == symbol)?;
    let conversion = market::testnet_conversion(symbol).await.ok()?;
    Some(Pricing {
        native: conversion.native_usd,
        token: conversion.token_usd,
        decimals,
    })
}

/// A market swap's quote at `head`, or the answer that refuses it.
async fn swap_quote(
    api: &Api,
    adapter: Address,
    head: &Head,
    request: &SwapQuoteRequest,
    shares: U256,
) -> Result<Value, Response> {
    let unavailable = |reason: &str| {
        refused(
            StatusCode::SERVICE_UNAVAILABLE,
            "quote_unavailable",
            reason,
            json!({}),
        )
    };
    let rpc_failed = |_| AdmissionError::RpcUnavailable.into_response();
    let config = &api.config;
    let rpc = api.rpc.background();
    let (sell, buy) = (
        U256::from_be_bytes(request.sell_position.0),
        U256::from_be_bytes(request.buy_position.0),
    );
    let (Ok(sell_token), Ok(buy_token)) = (position_token(sell), position_token(buy)) else {
        return Err(fail(StatusCode::BAD_REQUEST, "Invalid quote request"));
    };
    let redeem = SealPool::previewRedeemCall { id: sell, shares };
    let sell_amount = match rpc.call(config.pool, redeem, head).await {
        Ok(amount) if !amount.is_zero() => amount,
        Ok(_) => return Err(unavailable("nothing_redeemed")),
        Err(error) if error.is::<SimulationRevert>() => {
            return Err(unavailable("nothing_redeemed"));
        }
        Err(error) => return Err(rpc_failed(error)),
    };
    let weth = rpc
        .call(config.pool, SealPool::wethCall {}, head)
        .await
        .map_err(rpc_failed)?;
    let Some(mut routes) = Routes::new(config, rpc.clone(), weth) else {
        return Err(AdmissionError::Unavailable.into_response());
    };
    let routes = routes.for_pair(sell_token, buy_token);
    // Sepolia in test-subsidy mode prices the fill as Ethereum mainnet would: at mainnet's gas
    // price (`quote::fee_price`), converted at the public reference prices its other fees use.
    // Without those prices the fill goes unpriced, as before.
    let (pricing, price) = if config.quotes_mainnet_gas() {
        let price = fees::fee_price(config, &rpc, head)
            .await
            .price()
            .map_err(|_| unavailable("network_cost_unavailable"))?;
        (reference_pricing(config, weth, buy_token).await, price)
    } else {
        (
            routes.pricing(buy_token, head).await.map_err(rpc_failed)?,
            head.next_base_fee.saturating_add(head.priority),
        )
    };
    let pooled = |token| routes.venue.pooled(token);
    if routes.quoter.is_none() && pooled(sell_token) != pooled(buy_token) {
        return Err(unavailable("no_quoter"));
    }
    let cost = pricing.map(|pricing| (price, pricing));
    let Some(route) = routes
        .market_quotes(sell_token, buy_token, sell_amount, cost, head)
        .await
        .map_err(rpc_failed)?
        .into_iter()
        .next()
    else {
        return Err(unavailable("no_route"));
    };
    let network_cost = match pricing {
        Some(pricing) => {
            let (execution, l1, operator) = rpc
                .costs_at(
                    config,
                    head,
                    price,
                    route.gas.unwrap_or(FILL_GAS),
                    FILL_BYTES,
                )
                .await
                .map_err(rpc_failed)?;
            let wei = execution.saturating_add(l1).saturating_add(operator);
            let margin = config
                .solver
                .as_ref()
                .map_or(0, |solver| solver.min_gas_margin_bps);
            let bps = U256::from(10_000u64);
            // The route budget already includes headroom for proof verification.
            let headroom = if route.gas.is_some() {
                10_000
            } else {
                SWAP_GAS_HEADROOM_BPS
            };
            let wei = muldiv(wei, U256::from(headroom), bps, true)
                .and_then(|wei| muldiv(wei, bps + U256::from(margin), bps, true))
                .and_then(|wei| gas_in_token(wei, pricing.native, pricing.token, pricing.decimals));
            wei.map_err(|_| unavailable("network_cost_unavailable"))?
        }
        // Where fills may go unpriced, the solver fills at no gas cost.
        None if !PRICED_CHAINS.contains(&config.chain_id) => U256::ZERO,
        None => return Err(unavailable("reference_prices_unavailable")),
    };
    let fee_bps = rpc
        .call(adapter, feeBpsCall {}, head)
        .await
        .map_err(rpc_failed)?;
    let Ok(Some((start, end))) = swap_terms(route.output, network_cost, fee_bps, SWAP_SLIPPAGE_BPS)
    else {
        return Err(refused(
            StatusCode::UNPROCESSABLE_ENTITY,
            "quote_unavailable",
            "below_network_cost",
            json!({"buyAmount":route.output.to_string(),"networkCost":network_cost.to_string()}),
        ));
    };
    let quote = SwapQuote {
        sell_amount,
        buy_amount: route.output,
        network_cost,
        fee_bps,
        start_amount: start,
        end_amount: end,
        auction_start: head.timestamp,
        adapter,
        solver: routes.venue.solver,
        block: head.number,
    };
    Ok(quote.body(request, shares))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::auction::tests::real;

    /// An intent no feed values is listed at exactly the minimum: never exempt from it, and never
    /// above a valued intent's own worth.
    #[test]
    fn an_unvalued_intent_is_listed_at_the_floor() {
        assert_eq!(listed_worth(None, 25 * MICROS), 25 * MICROS);
        assert_eq!(listed_worth(Some(7), 25 * MICROS), 7);
        assert_eq!(listed_worth(Some(90 * MICROS), 25 * MICROS), 90 * MICROS);
    }

    /// Reject proof signals and signed cancellations.
    #[test]
    fn unsupported_intents_and_signed_cancellations_are_recognised() {
        let current = serde_json::to_value(real().wire).unwrap();
        assert!(!has_unsupported_intent_fields(&current));
        let mut old = current.clone();
        old["proof"] = json!({"data":"0x00","profile":"1","signals":["0"]});
        assert!(has_unsupported_intent_fields(&old));
        let mut old = current.clone();
        old["terms"]["cancelAuthority"] = json!(Address::repeat_byte(3));
        assert!(has_unsupported_intent_fields(&old));
        assert!(!has_signed_cancel_terms(
            &json!({"id": B256::repeat_byte(1)})
        ));
        assert!(has_signed_cancel_terms(
            &json!({"terms":{},"deadline":"1","signature":"0x00"})
        ));
    }

    async fn app() -> (axum::Router, tokio::task::JoinHandle<()>) {
        let (rpc, _, server) = crate::tests::support::mock().await;
        let mut config = crate::tests::support::config();
        config.intent_adapter = Some(Address::repeat_byte(0xAD));
        let pool =
            crate::storage::db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require")
                .unwrap();
        let api = Api::new(config, rpc, pool, [7; 32], [8; 32]);
        (super::super::api::router(Arc::new(api)), server)
    }

    async fn send(app: &axum::Router, path: &str, body: &str, work: Option<&str>) -> (u16, Value) {
        use tower::ServiceExt;
        let mut request = axum::http::Request::builder()
            .method("POST")
            .uri(path)
            .header("content-type", "application/json")
            .extension(axum::extract::ConnectInfo(
                "192.0.2.9:1234".parse::<std::net::SocketAddr>().unwrap(),
            ));
        if let Some(work) = work {
            request = request.header("x-seal-work", work);
        }
        let request = request
            .body(axum::body::Body::from(body.to_owned()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), 65536)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// Asks for work, solves it and sends `body`.
    async fn with_work(app: &axum::Router, path: &str, body: &str) -> (u16, Value) {
        let (status, challenge) = send(app, path, body, None).await;
        assert_eq!(status, 428, "{challenge}");
        let work = crate::tests::support::solve_work(&challenge, path, body.as_bytes());
        send(app, path, body, Some(&work)).await
    }

    /// Unsupported bodies are refused before any work is asked for; a cancellation of this
    /// pool's form costs work, and a book that cannot be read answers that it is unavailable.
    #[tokio::test]
    async fn old_formats_are_refused_and_a_cancellation_costs_work() {
        let (app, server) = app().await;
        let mut old = serde_json::to_value(real().wire).unwrap();
        old["proof"] = json!({"data":"0x00","profile":"1","signals":["0"]});
        let (status, body) = send(&app, "/relay/intents", &old.to_string(), None).await;
        assert_eq!(
            (status, body["error"].as_str()),
            (400, Some("unsupported_format"))
        );
        let signed = json!({"terms":{"nonce":B256::ZERO},"deadline":"1","signature":"0x00"});
        let (status, body) = send(&app, "/relay/intents/cancel", &signed.to_string(), None).await;
        assert_eq!(
            (status, body["error"].as_str()),
            (400, Some("unsupported_format"))
        );
        let (status, body) = send(&app, "/relay/intents/cancel", r#"{"id":"0x01"}"#, None).await;
        assert_eq!(
            (status, body["error"].as_str()),
            (422, Some("invalid_intent"))
        );
        let cancel = json!({"id": B256::repeat_byte(1)}).to_string();
        let (status, body) = with_work(&app, "/relay/intents/cancel", &cancel).await;
        assert_eq!(
            (status, body["error"].as_str()),
            (503, Some("admission_unavailable"))
        );
        server.abort();
    }

    /// A swap quote is admitted like the other quotes, and names only registered positions.
    #[tokio::test]
    async fn a_swap_quote_costs_work_and_names_registered_positions() {
        let (app, server) = app().await;
        let path = "/relay/intents/quote";
        // Without a solver this relayer quotes no swaps.
        let request = json!({"sellPosition": B256::ZERO, "buyPosition": B256::with_last_byte(1),
            "sellShares": "1"})
        .to_string();
        let (status, body) = send(&app, path, &request, None).await;
        assert_eq!(
            (status, body["error"].as_str()),
            (503, Some("admission_unavailable"))
        );
        server.abort();
    }
}
