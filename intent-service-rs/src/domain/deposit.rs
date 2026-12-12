//! Sponsored deposits through `DepositAdapter` (docs/hash-based/SPEC.md §4.8): the owner of public
//! ERC-20 tokens signs a `DepositRequest` (EIP-712, domain `("Seal Deposit", "1")`, this chain,
//! the adapter), and this relayer submits it from its executor, pays the gas and takes a fee of
//! at most the request's `maxFee` in the deposited token. ETH cannot be pulled with a signature,
//! so it is not offered.
//!
//! `POST /relay/deposits/quote {owner, position, amount}` answers a signed [`Quote`]: the fee cap
//! to sign (priced like every quote: gas at the next block's price, the markup and the profit
//! floor), the owner's next adapter nonce and a deadline. `POST /relay/deposits {request,
//! signature, permitSignature}` takes the signed [`Request`] in the SDK's shape
//! (`seal-pool/packages/sdk/src/stark/deposit.ts`): every integer a decimal string, the position
//! and the three digests `bytes32` hex. Everything here is pure: the request's checks, its digest
//! and signature, and the fee rule. `transport::deposits` serves the routes and
//! `runtime::sponsored_deposits` sends the transactions.

use crate::{
    config::{Asset, Config, uint},
    domain::{
        abi::DepositAdapter,
        market,
        quote::{self, NetworkCost},
        stark,
    },
    transport::rpc::{Head, Rpc},
};
use alloy::{
    primitives::{Address, B256, Bytes, Signature, U256},
    sol_types::{Eip712Domain, SolStruct},
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

pub use DepositAdapter::{DepositRequest, depositCall, noncesCall};

/// Default quote budget for the owner's permit, the adapter transfers and the pool's deposit.
/// The executor prices each signed request from its own estimate before it charges the fee.
pub const DEPOSIT_GAS: u64 = 800_000;
/// The longest a signed request may wait for its transaction: a deadline further away is refused.
pub const MAX_DEADLINE_SECONDS: u64 = 86_400;
/// The least time a request must have left when it arrives, for its transaction to be mined.
pub const MIN_DEADLINE_SECONDS: u64 = 30;
/// Largest `s` of a canonical (low-s) signature, as the adapter checks it.
const HALF_ORDER: U256 = U256::from_be_slice(&[
    0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
]);

/// A digest in the canonical form (SPEC §1.4): every 32-bit limb below the KoalaBear modulus, as
/// `SealPool._isCanonical` checks a precommitment.
pub fn canonical(word: B256) -> bool {
    word.0
        .chunks_exact(4)
        .all(|limb| u32::from_be_bytes(limb.try_into().expect("four bytes")) < stark::P)
}

/// The adapter's EIP-712 domain.
pub fn domain(chain_id: u64, adapter: Address) -> Eip712Domain {
    Eip712Domain::new(
        Some("Seal Deposit".into()),
        Some("1".into()),
        Some(U256::from(chain_id)),
        Some(adapter),
        None,
    )
}

/// The digest the owner signs: the adapter's `depositDigest`.
pub fn digest(chain_id: u64, adapter: Address, request: &DepositRequest) -> B256 {
    request.eip712_signing_hash(&domain(chain_id, adapter))
}

/// `POST /relay/deposits/quote`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuoteRequest {
    pub owner: Address,
    pub position: B256,
    pub amount: String,
}

/// A sponsored-deposit quote, signed by the relayer's quote signer like every quote: EIP-712
/// `Quote(bytes32 quote)` over the keccak256 of its JSON with an empty `signature`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Quote {
    pub chain_id: String,
    pub adapter: Address,
    /// The request's `executor`: this relayer, the only account that may submit it.
    pub executor: Address,
    pub owner: Address,
    pub position: B256,
    pub amount: String,
    /// The fee cap to sign, in token units. The relayer takes at most this, and less when the
    /// network costs less when it submits.
    pub max_fee: String,
    /// The latest deadline to sign: Unix seconds.
    pub deadline: String,
    /// The owner's next nonce in the adapter.
    pub nonce: String,
    pub network_cost: NetworkCost,
    pub signature: String,
}
impl Quote {
    pub fn signing_bytes(&self) -> Result<Vec<u8>> {
        let mut quote = self.clone();
        quote.signature.clear();
        Ok(serde_json::to_vec(&quote)?)
    }
}

/// `POST /relay/deposits`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Submission {
    pub request: Request,
    /// The owner's 65-byte `r ‖ s ‖ v` signature over the request's digest.
    pub signature: String,
    /// An ERC-2612 permit of `amount` to the adapter with the request's deadline, the same
    /// encoding; `"0x"` when the owner approved the adapter.
    pub permit_signature: String,
}

/// The signed request, as the SDK's `DepositRequest` writes it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub owner: Address,
    /// `uint160(token) | mode << 160`.
    pub position: B256,
    pub amount: String,
    pub precommitment: B256,
    pub min_shares: String,
    pub memo_hash: B256,
    pub hint: B256,
    pub executor: Address,
    pub max_fee: String,
    pub nonce: String,
    pub deadline: String,
}

/// Why a quote request or a submission is refused: its `error` code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Malformed: a field that is not canonical, a zero precommitment or minimum, a fee cap not
    /// below the amount.
    Invalid,
    /// ETH: it cannot be pulled with a signature.
    EthUnsupported,
    /// A position this relayer does not list, or whose token it cannot price.
    UnsupportedPosition,
    /// The request names another executor, adapter or chain.
    WrongExecutor,
    /// The deadline has passed, is too close, or too far away.
    Deadline,
    /// The signature is not the owner's, or not canonical.
    BadSignature,
    /// The fee cap is below what the network charges for the deposit now.
    FeeTooLow,
    /// The amount does not cover the fee.
    AmountTooSmall,
}
impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::Invalid => "invalid_deposit",
            Self::EthUnsupported => "eth_unsupported",
            Self::UnsupportedPosition => "unsupported_position",
            Self::WrongExecutor => "wrong_executor",
            Self::Deadline => "invalid_deadline",
            Self::BadSignature => "invalid_signature",
            Self::FeeTooLow => "fee_too_low",
            Self::AmountTooSmall => "amount_below_fee",
        }
    }
    pub fn message(self) -> &'static str {
        match self {
            Self::Invalid => "Invalid sponsored deposit.",
            Self::EthUnsupported => {
                "Sponsored deposits take ERC-20 tokens only: deposit ETH from a wallet."
            }
            Self::UnsupportedPosition => {
                "This relayer does not sponsor deposits into this position."
            }
            Self::WrongExecutor => {
                "The request names another relayer, adapter or chain: ask this relayer for a quote."
            }
            Self::Deadline => "The request's deadline has passed or is out of range.",
            Self::BadSignature => "The signature is not the owner's.",
            Self::FeeTooLow => {
                "The fee cap no longer covers the network cost: ask for a new quote."
            }
            Self::AmountTooSmall => "The amount does not cover the relayer's fee.",
        }
    }
}

/// The position a request or quote names, if this relayer sponsors deposits into it: one of the
/// pool's positions it lists, of an ERC-20 token it can price a fee in.
pub fn position(
    config: &Config,
    position: B256,
) -> Result<(&crate::config::PoolPosition, &Asset), Refusal> {
    let (token, _) =
        stark::position_parts(U256::from_be_bytes(position.0)).map_err(|_| Refusal::Invalid)?;
    if token.is_zero() {
        return Err(Refusal::EthUnsupported);
    }
    let listed = config
        .positions
        .iter()
        .find(|listed| listed.id == position)
        .ok_or(Refusal::UnsupportedPosition)?;
    let asset = config
        .assets
        .get(&listed.token)
        .ok_or(Refusal::UnsupportedPosition)?;
    let priced = if config.mode == "profitable" {
        asset.native_wrapped || (!asset.usd.is_empty() && !config.native_usd.is_empty())
    } else {
        testnet_symbol(config, asset).is_some()
            || asset
                .test_fee
                .as_deref()
                .is_some_and(|fee| uint(fee).is_ok())
    };
    if !priced {
        return Err(Refusal::UnsupportedPosition);
    }
    Ok((listed, asset))
}

fn testnet_symbol<'a>(config: &Config, asset: &'a Asset) -> Option<&'a str> {
    if config.chain_id != 11155111 || config.mode != "test-subsidy" {
        return None;
    }
    asset
        .symbol
        .as_deref()
        .filter(|symbol| market::IDS.iter().any(|(known, _)| known == symbol))
}

/// An amount of tokens: a canonical decimal below 2^128, as the pool takes them.
fn amount(text: &str) -> Result<U256, Refusal> {
    let value = uint(text).map_err(|_| Refusal::Invalid)?;
    if value.is_zero() || value >= U256::from(1) << 128 {
        return Err(Refusal::Invalid);
    }
    Ok(value)
}

impl QuoteRequest {
    pub fn amount(&self) -> Result<U256, Refusal> {
        amount(&self.amount)
    }
}

impl Request {
    /// The request as the adapter takes it, after every check that needs no chain read: canonical
    /// decimals, a nonzero canonical precommitment, a nonzero minimum of shares, a fee cap below
    /// the amount, this relayer as executor, a position it sponsors and a deadline between
    /// `MIN_DEADLINE_SECONDS` and `MAX_DEADLINE_SECONDS` from `now`.
    pub fn checked(&self, config: &Config, now: u64) -> Result<DepositRequest, Refusal> {
        let request = self.parsed(config)?;
        if request.deadline < U256::from(now + MIN_DEADLINE_SECONDS)
            || request.deadline > U256::from(now + MAX_DEADLINE_SECONDS)
        {
            return Err(Refusal::Deadline);
        }
        Ok(request)
    }
    /// `checked` without the deadline's window: for a request accepted earlier, whose deadline the
    /// adapter checks itself.
    pub fn parsed(&self, config: &Config) -> Result<DepositRequest, Refusal> {
        let amount = amount(&self.amount)?;
        let min_shares = uint(&self.min_shares).map_err(|_| Refusal::Invalid)?;
        let max_fee = uint(&self.max_fee).map_err(|_| Refusal::Invalid)?;
        let nonce = uint(&self.nonce).map_err(|_| Refusal::Invalid)?;
        let deadline = uint(&self.deadline).map_err(|_| Refusal::Invalid)?;
        if self.owner.is_zero()
            || self.precommitment.is_zero()
            || !canonical(self.precommitment)
            || min_shares.is_zero()
            || max_fee >= amount
            || deadline >= U256::from(u64::MAX)
        {
            return Err(Refusal::Invalid);
        }
        position(config, self.position)?;
        if self.executor != config.executor {
            return Err(Refusal::WrongExecutor);
        }
        Ok(DepositRequest {
            owner: self.owner,
            position: U256::from_be_bytes(self.position.0),
            amount,
            precommitment: self.precommitment,
            minShares: min_shares,
            memoHash: self.memo_hash,
            hint: self.hint,
            executor: self.executor,
            maxFee: max_fee,
            nonce,
            deadline,
        })
    }
}

/// A 65-byte `r ‖ s ‖ v` signature, `0x`-prefixed hex.
fn signature_bytes(text: &str) -> Result<Vec<u8>, Refusal> {
    if text.len() != 132 || !text.starts_with("0x") {
        return Err(Refusal::BadSignature);
    }
    crate::crypto::decode(text).map_err(|_| Refusal::BadSignature)
}

/// The owner's signature, checked as the adapter checks it: canonical (low `s`, `v` 27 or 28) and
/// recovering to the owner.
pub fn owner_signature(
    chain_id: u64,
    adapter: Address,
    request: &DepositRequest,
    text: &str,
) -> Result<Bytes, Refusal> {
    let bytes = signature_bytes(text)?;
    let s = U256::from_be_slice(&bytes[32..64]);
    if !matches!(bytes[64], 27 | 28) || s > HALF_ORDER {
        return Err(Refusal::BadSignature);
    }
    let signature = Signature::from_raw(&bytes).map_err(|_| Refusal::BadSignature)?;
    let signer = signature
        .recover_address_from_prehash(&digest(chain_id, adapter, request))
        .map_err(|_| Refusal::BadSignature)?;
    if signer != request.owner {
        return Err(Refusal::BadSignature);
    }
    Ok(bytes.into())
}

/// The permit: `"0x"` for none, or 65 bytes. Whether it is valid is the token's to say, and the
/// adapter ignores one that fails: the allowance decides.
pub fn permit_signature(text: &str) -> Result<Bytes, Refusal> {
    if text == "0x" {
        return Ok(Bytes::new());
    }
    signature_bytes(text).map(Bytes::from)
}

/// What a sponsored deposit costs now and what this relayer charges for it, in the deposited
/// token's units.
#[derive(Clone, Debug)]
pub struct Priced {
    /// The network cost alone: below this a deposit runs at a loss.
    pub cost_tokens: U256,
    /// The network cost with the markup and the profit floor: what a deposit is charged now.
    pub fee_tokens: U256,
    /// The same fee at the gas price this relayer signs with (twice the next base fee plus the
    /// tip): the cap a quote asks the owner to sign. A deposit is charged at most the fee at its
    /// submission, so the cap only absorbs a gas rise between the quote and the submission.
    pub cap_tokens: U256,
    pub network_cost: NetworkCost,
}

/// Prices `gas` of a sponsored deposit at `head`, as every quote is priced: gas at the next
/// block's base fee plus the tip (with Base's L1 and operator fees), the markup rounded up and the
/// profit floor, converted to the token. Sepolia in test-subsidy mode prices Ethereum mainnet's
/// gas price (`quote::fee_price`) with public reference token prices, and local test deployments
/// can use the asset's configured test fee.
pub async fn price(
    config: &Config,
    rpc: &Rpc,
    head: &Head,
    asset: &Asset,
    gas: u64,
    gas_source: &str,
) -> Result<Priced> {
    // Ethereum mainnet's price on Sepolia in test-subsidy mode (`quote::fee_price`): the quote,
    // its cap and the submission's charge all compare mainnet's gas.
    let fee_price = quote::fee_price(config, rpc, head).await;
    let gas_price = fee_price.gas;
    let price = fee_price.price()?;
    let price_headroom_bps = fee_price.headroom_bps()?;
    let (execution, l1, operator) = rpc
        .costs_at(config, head, price, gas, config.unsigned_bytes)
        .await?;
    let total = quote::add(quote::add(execution, l1)?, operator)?;
    let markup = config.service_markup_bps;
    let floor = uint(&config.minimum_profit_wei)?;
    let (service, needed) = quote::marked_up(total, markup, floor)?;
    // The cap: the same fee with execution at the signing price. Base's L1 and operator fees do
    // not move with the execution gas price.
    let capped_execution = U256::from(gas)
        .checked_mul(fee_price.max_fee.max(price))
        .ok_or_else(|| anyhow::anyhow!("Gas cost overflow"))?;
    let (_, capped) = quote::marked_up(
        quote::add(quote::add(capped_execution, l1)?, operator)?,
        markup,
        floor,
    )?;
    let reference = match testnet_symbol(config, asset) {
        Some(symbol) => Some(market::testnet_conversion(symbol).await?),
        None => None,
    };
    let (cost_tokens, fee_tokens, cap_tokens) = if let Some(conversion) = &reference {
        let tokens = |wei| market::convert(wei, conversion, asset.decimals).map(|(_, t)| t);
        (tokens(total)?, tokens(needed)?, tokens(capped)?)
    } else if config.mode != "profitable" {
        let fee = uint(
            asset
                .test_fee
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("An explicit test fee is required"))?,
        )?;
        (fee, fee, fee)
    } else if asset.native_wrapped {
        (total, needed, capped)
    } else {
        let native = rpc.price(&config.native_usd, head).await?;
        let token = rpc.price(&asset.usd, head).await?;
        let unit = U256::from(10).pow(U256::from(18));
        let scale = U256::from(10).pow(U256::from(asset.decimals));
        let tokens = |wei: U256| -> Result<U256> {
            let usd = quote::muldiv(wei, native, unit, true)?;
            quote::muldiv(usd, scale, token, true)
        };
        (tokens(total)?, tokens(needed)?, tokens(capped)?)
    };
    ensure!(!fee_tokens.is_zero(), "Invalid fee size");
    Ok(Priced {
        cost_tokens,
        fee_tokens,
        cap_tokens: cap_tokens.max(fee_tokens),
        network_cost: NetworkCost {
            usdc_amount: None,
            estimated_usdc: None,
            fee_token_amount: Some(fee_tokens.to_string()),
            price_source: reference.as_ref().map(|price| price.source.clone()),
            price_updated_at: reference.as_ref().map(|price| price.updated),
            execution_wei: execution.to_string(),
            l1_data_wei: l1.to_string(),
            operator_wei: operator.to_string(),
            total_wei: total.to_string(),
            block_number: head.number,
            block_hash: head.hash.clone(),
            pricing: if config.mode == "profitable" || reference.is_some() {
                "network-budget-plus-service"
            } else {
                "test-fee"
            }
            .into(),
            price_headroom_bps,
            service_markup_bps: markup,
            service_wei: service.to_string(),
            minimum_usd_micros: 0,
            minimum_profit_wei: floor.to_string(),
            gas: Some(gas),
            claim_wei: None,
            gas_source: Some(gas_source.into()),
            gas_variant: None,
            gas_price_wei: Some(price.to_string()),
            next_base_fee_wei: Some(gas_price.next_base_fee.to_string()),
            priority_fee_wei: Some(gas_price.priority.to_string()),
            gas_price_source: Some(fee_price.source.name().into()),
        },
    })
}

/// The fee this relayer takes from a request whose cap is `max_fee`, priced now: what it charges,
/// never more than the cap. A profitable relayer refuses with `FeeTooLow` when the cap does not
/// cover the network cost; a subsidizing one (Sepolia's test-subsidy mode, local tests) pays the
/// difference, since a testnet's tip can move a thousandfold between the quote and submission.
pub fn charge(config: &Config, max_fee: U256, priced: &Priced) -> Result<U256, Refusal> {
    if config.mode == "profitable" && max_fee < priced.cost_tokens {
        return Err(Refusal::FeeTooLow);
    }
    Ok(max_fee.min(priced.fee_tokens))
}
