//! Opt-in gas sponsorship for the two opening methods of SealMarginSponsor.
//! The quote needs no proof or order, just its digest, size and gas estimate.
//! On submission we independently simulate and reprice the complete call.
//! Only the pinned sponsor can collect the signed USDC payment, atomically.
use super::{
    api::{Api, Client, RpcRoute},
    deposit_addresses::error,
    rpc::{self, Head, Rpc, now},
    wire,
};
use crate::{
    config::{Config, uint},
    domain::quote::{self, add, muldiv},
    runtime::{direct::Sponsored, worker::MAX_TRANSACTION_GAS},
};
use alloy::{
    primitives::{Address, B256, Bytes, U256, keccak256},
    sol_types::SolCall,
};
use anyhow::{Result, ensure};
use axum::{
    Extension, Json,
    body::Bytes as Body,
    extract::{MatchedPath, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

alloy::sol! {
    interface Sponsor {
        function USDC() external view returns (address);
        function open(bytes opening, address payer, uint256 fee, uint8 v, bytes32 r, bytes32 s) external;
    }
}

const VALID_SECONDS: u64 = 120;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    payer: Address,
    opening_hash: B256,
    gas: u64,
    size: usize,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Quote {
    chain_id: String,
    sponsor: Address,
    executor: Address,
    usdc: Address,
    payer: Address,
    opening_hash: B256,
    gas: u64,
    size: usize,
    network_wei: String,
    network_usdc: String,
    fee: String,
    expires_at: u64,
    signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Submission {
    quote: Quote,
    opening: Bytes,
    authorization: Bytes,
}

impl Quote {
    fn signing_bytes(&self) -> Result<Vec<u8>> {
        let mut quote = self.clone();
        quote.signature.clear();
        Ok(serde_json::to_vec(&quote)?)
    }
}

fn charge(cost: U256) -> Result<U256> {
    // Exactly 10% over gas in six-decimal USDC. No pool fee or profit floor.
    Ok(quote::marked_up(cost, 1_000, U256::ZERO)?.1)
}

impl Submission {
    fn call(
        &self,
        key: &[u8; 32],
        config: &Config,
        sponsor: Address,
        time: u64,
    ) -> Result<Sponsored> {
        let q = &self.quote;
        quote::verify(key, &q.signing_bytes()?, &q.signature)?;
        ensure!(
            q.chain_id == config.chain_id.to_string()
                && q.executor == config.executor
                && q.sponsor == sponsor
                && q.expires_at > time
                && q.expires_at <= time + VALID_SECONDS
                && self.opening.len() == q.size
                && keccak256(&self.opening) == q.opening_hash,
            "Quote differs from the opening"
        );
        let authorization = &self.authorization;
        ensure!(
            authorization.len() == 65 && matches!(authorization[64], 27 | 28),
            "Invalid USDC signature"
        );
        let fee = uint(&q.fee)?;
        ensure!(
            fee == charge(uint(&q.network_usdc)?)? && !fee.is_zero(),
            "Invalid fee"
        );
        let input = Sponsor::openCall {
            opening: self.opening.clone(),
            payer: q.payer,
            fee,
            v: authorization[64],
            r: B256::from_slice(&authorization[..32]),
            s: B256::from_slice(&authorization[32..64]),
        }
        .abi_encode()
        .into();
        Ok(Sponsored {
            to: sponsor,
            value: U256::ZERO,
            input,
        })
    }
}

struct Cost {
    token: Address,
    wei: U256,
    usdc: U256,
}

async fn price(
    config: &Config,
    rpc: &Rpc,
    head: &Head,
    sponsor: Address,
    gas: u64,
    calldata: usize,
) -> Result<Cost> {
    ensure!(
        (21_000..=MAX_TRANSACTION_GAS).contains(&gas),
        "Invalid gas estimate"
    );
    let token = rpc.call(sponsor, Sponsor::USDCCall {}, head).await?;
    let asset = config
        .assets
        .get(&token)
        .ok_or_else(|| anyhow::anyhow!("Unknown fee token"))?;
    ensure!(
        asset.symbol.as_deref() == Some("USDC") && asset.decimals == 6 && asset.underlying == token,
        "Expected USDC"
    );
    let gas_price = add(head.next_base_fee, head.priority)?;
    // Charge Base's L1 data and operator fees as well as execution. The
    // transaction overhead matches Direct's byte budget for sponsored calls.
    let (execution, l1, operator) = rpc
        .costs_at(config, head, gas_price, gas, calldata as u64 + 256)
        .await?;
    let wei = add(add(execution, l1)?, operator)?;
    let (native, usdc) = tokio::try_join!(
        rpc.price(&config.native_usd, head),
        rpc.price(&asset.usd, head)
    )?;
    let usd = muldiv(wei, native, U256::from(1_000_000_000_000_000_000u64), true)?;
    let usdc = muldiv(usd, U256::from(1_000_000), usdc, true)?;
    ensure!(!usdc.is_zero(), "Invalid network fee");
    Ok(Cost { token, wei, usdc })
}

fn off() -> Response {
    error(
        StatusCode::NOT_FOUND,
        "margin_off",
        "Margin sponsorship is unavailable.",
    )
}
fn invalid() -> Response {
    error(
        StatusCode::UNPROCESSABLE_ENTITY,
        "margin_invalid",
        "The opening or gas quote is invalid or expired. Review the position again.",
    )
}
fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "margin_unavailable",
        "The relayer cannot sponsor this opening now.",
    )
}

pub async fn quote_open(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let config = &api.config;
    let Some(sponsor) = config
        .margin_sponsor
        .filter(|_| api.direct.is_some() && config.mode != "simulate" && !config.pause_signing)
    else {
        return off();
    };
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    let Ok(input) = wire::parse::<Request>(&body, 1024) else {
        return invalid();
    };
    if input.payer.is_zero()
        || input.opening_hash.is_zero()
        || !(21_000..=MAX_TRANSACTION_GAS).contains(&input.gas)
        || !(4..=wire::MAX_BODY / 2 - 1024).contains(&input.size)
        || config.screen_deposit(input.payer).is_err()
    {
        return invalid();
    }
    if let Some(response) = api.admit_rpc(&client, work, RpcRoute::MarginQuote) {
        return response;
    }
    let rpc = api.rpc.background();
    let Ok(head) = api.fee_grid.admission_head(config, &rpc).await else {
        return unavailable();
    };
    // selector, six words, opening length, padded opening
    let size = 4 + 7 * 32 + input.size.next_multiple_of(32);
    let Ok(cost) = price(config, &rpc, &head, sponsor, input.gas, size).await else {
        return unavailable();
    };
    let Ok(fee) = charge(cost.usdc) else {
        return unavailable();
    };
    let mut q = Quote {
        chain_id: config.chain_id.to_string(),
        sponsor,
        executor: config.executor,
        usdc: cost.token,
        payer: input.payer,
        opening_hash: input.opening_hash,
        gas: input.gas,
        size: input.size,
        network_wei: cost.wei.to_string(),
        network_usdc: cost.usdc.to_string(),
        fee: fee.to_string(),
        expires_at: now() + VALID_SECONDS,
        signature: String::new(),
    };
    let Ok(signature) = q
        .signing_bytes()
        .and_then(|bytes| quote::sign(&api.quote_key, &bytes))
    else {
        return unavailable();
    };
    q.signature = signature;
    Json(q).into_response()
}

pub async fn submit(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let config = &api.config;
    let (Some(sponsor), Some(direct)) = (config.margin_sponsor, api.direct.as_ref()) else {
        return off();
    };
    if config.mode == "simulate" || config.pause_signing {
        return off();
    }
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    let Ok(input) = wire::parse::<Submission>(&body, wire::MAX_BODY) else {
        return invalid();
    };
    let Ok(call) = input.call(&api.quote_key, config, sponsor, now()) else {
        return invalid();
    };
    if config.screen_deposit(input.quote.payer).is_err() {
        return invalid();
    }
    if let Some(response) = api.admit_rpc(&client, work, RpcRoute::Margin) {
        return response;
    }
    let rpc = api.rpc.background();
    let Ok(head) = rpc.head(config).await else {
        return unavailable();
    };
    let tx = json!({"from":config.executor,"to":sponsor,"data":call.input,"value":"0x0"});
    let Ok(estimate) = rpc
        .request("eth_estimateGas", json!([tx, head.tag()]))
        .await
    else {
        return invalid();
    };
    let Ok(gas) = rpc::number(&estimate) else {
        return unavailable();
    };
    let Ok(cost) = price(config, &rpc, &head, sponsor, gas, call.input.len()).await else {
        return unavailable();
    };
    // Refuse underquoted work and stale quotes. Never increase the exact
    // authorized fee. Direct checks simulation, nonce and both spend budgets.
    if input.quote.usdc != cost.token
        || gas > input.quote.gas
        || input.quote.expires_at <= now()
        || !uint(&input.quote.fee).is_ok_and(|fee| fee >= cost.usdc)
    {
        return invalid();
    }
    match direct.sponsor(call).await {
        Ok(hash) => Json(json!({"transactionHash":hash})).into_response(),
        Err(_) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn charges_ten_percent_rounded_up_without_a_minimum() {
        for (gas, total) in [(1, 2), (10, 11), (11, 13), (1_000_000, 1_100_000)] {
            assert_eq!(charge(U256::from(gas)).unwrap(), U256::from(total));
        }
        assert!(charge(U256::MAX).is_err());
    }

    #[test]
    fn validates_signed_opening_before_assembling_sponsored_call() {
        let config = crate::tests::support::config();
        let sponsor = Address::repeat_byte(3);
        let key = [17; 32];
        let opening = Bytes::from_static(b"test call");
        let mut auth = vec![0; 65];
        auth[64] = 27;
        let mut q = Quote {
            chain_id: config.chain_id.to_string(),
            sponsor,
            executor: config.executor,
            usdc: Address::repeat_byte(4),
            payer: Address::repeat_byte(5),
            opening_hash: keccak256(&opening),
            gas: 1_300_000,
            size: opening.len(),
            network_wei: "100".into(),
            network_usdc: "1000000".into(),
            fee: "1100000".into(),
            expires_at: 100 + VALID_SECONDS,
            signature: String::new(),
        };
        q.signature = quote::sign(&key, &q.signing_bytes().unwrap()).unwrap();
        let mut submission = Submission {
            quote: q,
            opening,
            authorization: auth.into(),
        };
        let tx = submission.call(&key, &config, sponsor, 100).unwrap();
        assert_eq!(tx.to, sponsor);
        assert!(tx.value.is_zero());
        let decoded = Sponsor::openCall::abi_decode(&tx.input).unwrap();
        assert_eq!(decoded.opening, submission.opening);
        assert_eq!(decoded.fee, U256::from(1_100_000));
        assert_eq!(decoded.payer, submission.quote.payer);
        assert_eq!(decoded.v, 27);
        assert!(
            submission
                .call(&key, &config, sponsor, 100 + VALID_SECONDS)
                .is_err()
        );
        assert!(submission.call(&key, &config, Address::ZERO, 100).is_err());
        submission.opening = Bytes::from_static(b"new order");
        assert!(submission.call(&key, &config, sponsor, 100).is_err());
        submission.opening = decoded.opening;
        submission.quote.fee = "990000".into();
        assert!(submission.call(&key, &config, sponsor, 100).is_err());
        submission.quote.signature =
            quote::sign(&key, &submission.quote.signing_bytes().unwrap()).unwrap();
        assert!(submission.call(&key, &config, sponsor, 100).is_err());
    }
}
