//! HTTP surface of deposit-address sweeping: the app registers the address it shows, by its
//! terms, each time it shows it, and reads how the relayer is getting on with it.
//!
//! `POST /relay/deposit-addresses` takes `{"terms": …}` only. The relayer computes the address
//! from the terms and the factory (`domain::deposit_address::address_of`) and watches it; it never
//! takes an address from a client. Its computation is checked against the deployment's
//! `addressOf` once per factory (`derivation`), not once per request. Each write carries
//! admission work like every other. `GET /relay/deposit-addresses/{address}` reads the status.
//! Both answer 404 `deposit_sweeps_off` where this relayer does not sweep. Errors are
//! `{"error": code, "message": text}`.

use super::{
    api::{Api, Client, RpcRoute, refuse},
    rpc::{Rpc, SimulationRevert, now},
    wire,
};
use crate::{
    config::Config,
    domain::{
        deposit_address::{self as da, Refusal, Terms},
        relay::WireError,
    },
    runtime::{deposit_screening::LOOKBACK_BLOCKS, direct},
    storage::deposit_addresses::{self as store, Refused, Scope},
};
use alloy::{primitives::Address, sol_types::SolCall};
use axum::{
    Extension, Json,
    body::Bytes,
    extract::{MatchedPath, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    num::NonZeroUsize,
    sync::{Arc, Mutex},
};

/// One process's registration budget. Only a new watch needs a slot. The database
/// serializes registrations and calls the check after eliminating renewals and full lists.
/// The key is a per-process MAC. Neither the address nor its terms belong in these counters.
#[derive(Default)]
pub(crate) struct RegistrationQuota(Mutex<DailyCounts>);

struct DailyCounts {
    day: u64,
    clients: lru::LruCache<Vec<u8>, u32>,
}

impl Default for DailyCounts {
    fn default() -> Self {
        Self {
            day: 0,
            clients: lru::LruCache::new(NonZeroUsize::new(65_536).unwrap()),
        }
    }
}

impl RegistrationQuota {
    pub(crate) fn take(&self, identity: &[u8], limit: u32, now: u64) -> bool {
        let mut counts = self.0.lock().expect("deposit registration quota");
        let day = now / 86_400;
        // An earlier request may finish waiting for the registration lock after midnight.
        if day > counts.day {
            counts.clients.clear();
            counts.day = day;
        }
        let used = counts.clients.get_or_insert_mut(identity.to_vec(), || 0);
        if *used >= limit {
            return false;
        }
        *used += 1;
        true
    }
}

/// The largest registration body: one set of terms.
const MAX_BODY: usize = 2_048;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registration {
    terms: Terms,
}

/// The watch list this relayer sweeps, when it sweeps: a factory is configured, `depositSweeps`
/// is enabled, the execution engine runs and it signs.
pub fn scope(api: &Api) -> Option<Scope> {
    let config = &api.config;
    let factory = config.deposit_address_factory?;
    (config.deposit_sweeps.enabled && api.direct.is_some() && config.mode != "simulate").then_some(
        Scope {
            chain_id: config.chain_id,
            factory,
        },
    )
}

/// Read and finish watches already registered before the factory changed.
pub fn previous_scope(api: &Api) -> Option<Scope> {
    Some(Scope {
        factory: api.config.previous_deposit_address_factory?,
        ..scope(api)?
    })
}

pub(super) fn error(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({"error": code, "message": message}))).into_response()
}

fn off() -> Response {
    error(
        StatusCode::NOT_FOUND,
        "deposit_sweeps_off",
        "This relayer does not sweep deposit addresses.",
    )
}

fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "deposit_addresses_unavailable",
        "Deposit addresses are unavailable. Try again shortly.",
    )
}

// The startup watcher and concurrent first registrations share the same probe.
type FactoryCheck = Arc<tokio::sync::OnceCell<bool>>;
static DERIVATION: Mutex<BTreeMap<(u64, Address), FactoryCheck>> = Mutex::new(BTreeMap::new());

/// Whether `address_of` agrees with the factory's `addressOf` for a test vector of this
/// deployment: read once per factory and remembered; `None` while the chain cannot be read.
pub async fn derivation(config: &Config, rpc: &Rpc, factory: Address) -> Option<bool> {
    let check = DERIVATION
        .lock()
        .unwrap()
        .entry((config.chain_id, factory))
        .or_default()
        .clone();
    check
        .get_or_try_init(|| async { probe(config, rpc, factory).await.ok_or(()) })
        .await
        .ok()
        .copied()
}

async fn probe(config: &Config, rpc: &Rpc, factory: Address) -> Option<bool> {
    let terms = da::probe_terms(config)?;
    let local = da::address_of(factory, &terms);
    let call = json!({
        "to": factory,
        "data": format!("0x{}", hex::encode(da::addressOfCall { terms }.abi_encode())),
    });
    let agrees = match rpc.request("eth_call", json!([call, "latest"])).await {
        Ok(value) => {
            value
                .as_str()
                .and_then(|data| crate::crypto::decode(data).ok())
                .and_then(|data| da::addressOfCall::abi_decode_returns(&data).ok())?
                == local
        }
        Err(error) if error.is::<SimulationRevert>() => false,
        Err(_) => return None,
    };
    if !agrees {
        direct::log(
            "deposit address derivation disagrees with the factory",
            json!({"factory": factory}),
        );
    }
    Some(agrees)
}

/// Reject a recovery hash or an address-sized position.
fn has_unsupported_terms(body: &[u8]) -> bool {
    serde_json::from_slice::<Value>(body).is_ok_and(|value| {
        let terms = &value["terms"];
        terms.get("recoveryHash").is_some()
            || terms["position"]
                .as_str()
                .is_some_and(|position| position.len() == 42)
    })
}

/// The first block screening reads an address's funders from: `LOOKBACK_BLOCKS` before the head,
/// never before the pool.
async fn from_block(api: &Api) -> Option<u64> {
    let head = match api.rpc.last_head() {
        Some((number, _)) => number,
        None => crate::transport::rpc::number(
            &api.rpc
                .background()
                .request("eth_blockNumber", json!([]))
                .await
                .ok()?,
        )
        .ok()?,
    };
    Some(
        head.saturating_sub(LOOKBACK_BLOCKS)
            .max(api.config.deployment_block.unwrap_or(0)),
    )
}

pub async fn register(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(scope) = scope(&api) else {
        return off();
    };
    if body.len() > MAX_BODY {
        return error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "invalid_terms",
            "Registration too large.",
        );
    }
    if has_unsupported_terms(&body) {
        return refuse(WireError::UnsupportedFormat);
    }
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    let Ok(Registration { terms }) = wire::parse::<Registration>(&body, MAX_BODY) else {
        return error(
            StatusCode::BAD_REQUEST,
            Refusal::Invalid.code(),
            Refusal::Invalid.message(),
        );
    };
    let checked = match terms.for_registration(&api.config) {
        Ok(checked) => checked,
        Err(refusal) => {
            return error(
                StatusCode::UNPROCESSABLE_ENTITY,
                refusal.code(),
                refusal.message(),
            );
        }
    };
    if let Some(response) = api.admit_rpc(&client, work, RpcRoute::Register) {
        return response;
    }
    match derivation(&api.config, &api.rpc.background(), scope.factory).await {
        Some(true) => {}
        Some(false) => {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "address_mismatch",
                "This relayer computes deposit addresses differently from the deployment: it does not watch any.",
            );
        }
        None => return unavailable(),
    }
    let address = da::address_of(scope.factory, &checked);
    let Some(from_block) = from_block(&api).await else {
        return unavailable();
    };
    let at = now();
    let limits = &api.config.deposit_sweeps;
    match store::register(
        &api.db,
        scope,
        address,
        &terms,
        // Tor connections without a circuit already share the onion service's budget.
        || {
            client.onion
                || api
                    .registrations
                    .take(&client.identity, limits.per_client_per_day, at)
        },
        limits,
        from_block,
        at,
    )
    .await
    {
        Ok(Ok(watched)) => {
            // No address, terms or client in the log: registration is the one moment the relayer
            // could tie an address to a connection, and it keeps no record of that.
            direct::log("deposit address registered", json!({}));
            Json(watched.status()).into_response()
        }
        Ok(Err(Refused::ClientLimit)) => error(
            StatusCode::TOO_MANY_REQUESTS,
            "client_limit",
            "This connection registered as many deposit addresses as it may today. Sweep this one from a wallet, or try again tomorrow.",
        ),
        Ok(Err(Refused::Full)) => error(
            StatusCode::INSUFFICIENT_STORAGE,
            "watch_list_full",
            "This relayer watches as many funded deposit addresses as it may. Sweep this one from a wallet.",
        ),
        Err(_) => unavailable(),
    }
}

pub async fn status(State(api): State<Arc<Api>>, Path(address): Path<String>) -> Response {
    let Some(scope) = scope(&api) else {
        return off();
    };
    let Ok(address) = address.parse::<Address>() else {
        return error(
            StatusCode::BAD_REQUEST,
            "invalid_address",
            "Invalid address.",
        );
    };
    let mut result = store::get(&api.db, scope, address).await;
    if let Ok(None) = result
        && let Some(previous) = previous_scope(&api)
    {
        result = store::get(&api.db, previous, address).await;
    }
    match result {
        Ok(Some(watched)) => {
            let mut status = watched.status();
            if watched.expires_at <= now() && watched.state != da::State::Swept {
                status["state"] = json!("expired");
            }
            Json(status).into_response()
        }
        Ok(None) => error(
            StatusCode::NOT_FOUND,
            "not_registered",
            "This relayer is not watching this address.",
        ),
        Err(_) => unavailable(),
    }
}
