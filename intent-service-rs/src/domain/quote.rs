use super::super::{
    config::{Config, GasSource, MEASURED_GAS_ALLOWANCE_BPS, uint},
    crypto,
    transport::rpc::{Head, Rpc, now, number, quantity},
    xwing::PublicKey,
};
use super::market::{self, Conversion};
use alloy::primitives::U256;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// The quote of the hash-based pool's wire contract (`domain::relay`).
pub use super::relay::{Quote, Route};
/// `networkCost.pricing` of a batch slot's quote: its share of a full batch, plus the margin.
pub const BATCH_PRICING: &str = "batch-share-plus-margin";
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkCost {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usdc_amount: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_usdc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fee_token_amount: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_updated_at: Option<u64>,
    pub execution_wei: String,
    pub l1_data_wei: String,
    pub operator_wei: String,
    pub total_wei: String,
    pub block_number: u64,
    pub block_hash: String,
    pub pricing: String,
    pub price_headroom_bps: u64,
    pub service_markup_bps: u64,
    pub service_wei: String,
    pub minimum_usd_micros: u64,
    pub minimum_profit_wei: String,
    /// Gas the fee covers: the measured gas of the action with its allowance, else its
    /// `actionGas` budget, for each action of a batch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gas: Option<u64>,
    /// The fee note's share of the claim that consolidates it, included in `execution_wei`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_wei: Option<String>,
    /// `measured` or `config`: where `gas` came from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gas_source: Option<String>,
    /// The fee position's mode, only when a direct quote used a receipt for that mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gas_variant: Option<String>,
    /// The price per gas charged: the next block's base fee plus the priority fee.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gas_price_wei: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_base_fee_wei: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority_fee_wei: Option<String>,
    /// The network whose gas price `gasPriceWei` is (`GasPriceSource`): the relayer's own chain,
    /// or on Sepolia in test-subsidy mode `ethereum-mainnet`, what the action would cost there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gas_price_source: Option<String>,
}
/// Operations paid in tokens out of the action's own public output, never as a fee note.
pub fn token_fee(operation: &str) -> bool {
    matches!(operation, "withdraw" | "convert")
}
/// Fee notes a quote's fee is paid with, each later spent eight at a time in a consolidation: one
/// for a private action, none for one paid in tokens.
pub fn fee_notes(operation: &str, _batch: u64) -> u64 {
    if token_fee(operation) { 0 } else { 1 }
}

/// Blocks of `eth_feeHistory` a quote reads: the next base fee comes from the newest, the tip
/// from all of them.
pub const FEE_HISTORY_BLOCKS: u64 = 10;
/// The reward percentile read per block: the tip the median transaction paid.
pub const TIP_PERCENTILE: u64 = 50;

/// The gas price a quote charges, one block ahead. Signing sends the same tip and caps the fee
/// at twice the next base fee plus it, so transactions land at the price charged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GasPrice {
    /// The head block's base fee.
    pub base_fee: U256,
    /// The next block's base fee, from `eth_feeHistory`.
    pub next_base_fee: U256,
    /// The tip paid and signed: the median of the recent blocks' median rewards, else
    /// `eth_maxPriorityFeePerGas` when the history has none.
    pub priority: U256,
}
impl GasPrice {
    pub fn price(&self) -> Result<U256> {
        add(self.next_base_fee, self.priority)
    }
}
/// The base fee of the block after `head`, from an `eth_feeHistory` ending at `head`: its last
/// entry. Off Base, EIP-1559 moves the base fee at most an eighth per block; a reply outside
/// that is refused rather than priced.
pub fn next_base_fee(chain_id: u64, head: &Head, history: &Value) -> Result<U256> {
    let fees = history["baseFeePerGas"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("Missing fee history"))?;
    let blocks = u64::try_from(fees.len())?.saturating_sub(1);
    ensure!(
        (1..=FEE_HISTORY_BLOCKS).contains(&blocks)
            && number(&history["oldestBlock"])?.checked_add(blocks - 1) == Some(head.number),
        "Fee history does not end at the head block"
    );
    let (base, next) = (
        quantity(&fees[fees.len() - 2])?,
        quantity(&fees[fees.len() - 1])?,
    );
    ensure!(
        base == head.base_fee,
        "Fee history does not match the head block"
    );
    if chain_id != 8453 {
        let step = (base / U256::from(8)).max(U256::from(1));
        ensure!(
            next <= add(base, step)? && add(next, base / U256::from(8))? >= base,
            "Implausible next base fee"
        );
    }
    Ok(next)
}
/// The tip transactions paid: the median of each recent block's `TIP_PERCENTILE` reward, the
/// upper one of an even count. Empty blocks pay none and are left out. None when the history
/// has no rewards.
pub fn median_tip(history: &Value) -> Result<Option<U256>> {
    let Some(rewards) = history["reward"].as_array().filter(|r| !r.is_empty()) else {
        return Ok(None);
    };
    let used = history["gasUsedRatio"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("Missing fee history"))?;
    ensure!(
        rewards.len() == used.len()
            && history["baseFeePerGas"]
                .as_array()
                .is_some_and(|fees| fees.len() == rewards.len() + 1),
        "Fee history rewards do not match its blocks"
    );
    let mut tips = Vec::with_capacity(rewards.len());
    for (reward, used) in rewards.iter().zip(used) {
        let reward = reward
            .as_array()
            .filter(|reward| reward.len() == 1)
            .ok_or_else(|| anyhow::anyhow!("Invalid fee history reward"))?;
        let used = used
            .as_f64()
            .ok_or_else(|| anyhow::anyhow!("Invalid fee history"))?;
        ensure!(
            used.is_finite() && (0.0..=1.0).contains(&used),
            "Invalid fee history"
        );
        if used > 0.0 {
            tips.push(quantity(&reward[0])?);
        }
    }
    tips.sort_unstable();
    Ok(tips.get(tips.len() / 2).copied())
}
/// `head` signing with `tip`: twice its next base fee plus the tip is the fee cap.
pub fn with_tip(head: &Head, tip: U256) -> Result<Head> {
    Ok(Head {
        priority: tip,
        max_fee: add(
            head.next_base_fee
                .checked_mul(U256::from(2))
                .ok_or_else(|| anyhow::anyhow!("Gas price overflow"))?,
            tip,
        )?,
        ..head.clone()
    })
}
/// The head a quoted action is signed at: with the tip the quote charged, so the relayer pays
/// the tip it was paid for whatever recent blocks paid since. A quote priced at another network's
/// gas (`GasPriceSource`) signs with the head's own tip. Only the base fee then moves between the
/// quote and the signature.
pub fn signing_head(config: &Config, quote: &Quote, head: &Head) -> Result<Head> {
    // A tip read from another network (Sepolia's fees at mainnet's price) is not this chain's:
    // such an action signs with the head's own.
    let own = quote.network_cost.gas_price_source.as_deref()
        == Some(GasPriceSource::of(config.chain_id).name());
    let tip = match &quote.network_cost.priority_fee_wei {
        Some(tip) if own => uint(tip)?,
        _ => head.priority,
    };
    let head = with_tip(head, tip)?;
    ensure!(
        head.max_fee <= uint(&config.max_fee_per_gas_wei)?,
        "Gas price exceeds policy"
    );
    Ok(head)
}
/// What `head` prices one block ahead: its next base fee and the tip it signs.
pub fn gas_price(head: &Head) -> GasPrice {
    GasPrice {
        base_fee: head.base_fee,
        next_base_fee: head.next_base_fee,
        priority: head.priority,
    }
}

/// The network a fee's gas price was read from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GasPriceSource {
    EthereumMainnet,
    Base,
    Sepolia,
    /// A local or forked test chain.
    Local,
}
impl GasPriceSource {
    /// The chain `chain_id`'s own.
    pub fn of(chain_id: u64) -> Self {
        match chain_id {
            1 => Self::EthereumMainnet,
            8453 => Self::Base,
            11155111 => Self::Sepolia,
            _ => Self::Local,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::EthereumMainnet => "ethereum-mainnet",
            Self::Base => "base",
            Self::Sepolia => "sepolia",
            Self::Local => "local",
        }
    }
    /// Where `config`'s fees take their gas price: Ethereum mainnet's on Sepolia in test-subsidy
    /// mode (`Config::quotes_mainnet_gas`), the chain's own elsewhere.
    pub fn quoted(config: &Config) -> Self {
        if config.quotes_mainnet_gas() {
            Self::EthereumMainnet
        } else {
            Self::of(config.chain_id)
        }
    }
}
/// The gas price a fee is quoted and charged at, the signing cap at that price, and where both
/// were read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FeePrice {
    pub gas: GasPrice,
    /// Twice the next base fee plus the tip: what a deposit's cap is priced at.
    pub max_fee: U256,
    pub source: GasPriceSource,
}
impl FeePrice {
    pub fn price(&self) -> Result<U256> {
        self.gas.price()
    }
    /// `max_fee` over the price, in basis points: the headroom a quote discloses.
    pub fn headroom_bps(&self) -> Result<u64> {
        Ok(muldiv(self.max_fee, U256::from(10000), self.price()?, true)?.try_into()?)
    }
}
/// The gas price `config`'s fees are priced at now. On Sepolia in test-subsidy mode it is Ethereum
/// mainnet's (`transport::reference_gas`), what the action would cost there; Sepolia's own head's
/// when no mainnet endpoint answers, which is logged. Elsewhere, `head`'s. Transactions are
/// signed at `head` either way.
pub async fn fee_price(config: &Config, rpc: &Rpc, head: &Head) -> FeePrice {
    if config.quotes_mainnet_gas()
        && let Some(reading) = rpc.mainnet_gas().await
    {
        return FeePrice {
            gas: reading.price,
            max_fee: reading.max_fee,
            source: GasPriceSource::EthereumMainnet,
        };
    }
    FeePrice {
        gas: gas_price(head),
        max_fee: head.max_fee,
        source: GasPriceSource::of(config.chain_id),
    }
}

/// A network cost at one gas price.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Priced {
    /// Gas times the price, plus `claim_wei`.
    pub execution: U256,
    /// Base only: the action's L1 data fee.
    pub l1: U256,
    /// Base only: the action's operator fee.
    pub operator: U256,
    /// The fee notes' share of the claim that consolidates them, included in `execution`.
    pub claim_wei: U256,
}
impl Priced {
    pub fn total(&self) -> Result<U256> {
        add(add(self.execution, self.l1)?, self.operator)
    }
}
/// What a quote and the submission check charge for `gas` at `price`: the action's own cost, plus
/// each fee note's share of the claim that later consolidates it with the others, rounded up to
/// the wei. On Base the action's and the claim's costs include their L1 data and operator fees
/// from the chain's oracle.
pub async fn network_cost(
    config: &Config,
    rpc: &Rpc,
    head: &Head,
    price: U256,
    operation: &str,
    batch: u64,
    gas: u64,
) -> Result<Priced> {
    let notes = fee_notes(operation, batch);
    // Both transactions use the same byte limit at this block. Read the
    // L1 bound once, charge it to each, and price their gas independently.
    let ((mut execution, l1, operator), claim) = tokio::try_join!(
        rpc.costs_at(config, head, price, gas, config.unsigned_bytes),
        async {
            if notes == 0 {
                Ok(None)
            } else {
                rpc.gas_cost_at(config, head, price, config.claim_gas().0)
                    .await
                    .map(Some)
            }
        }
    )?;
    let mut claim_wei = U256::ZERO;
    if let Some((claim_execution, claim_operator)) = claim {
        let share = muldiv(
            add(add(claim_execution, l1)?, claim_operator)?,
            U256::from(1),
            U256::from(config.claim_batch()),
            true,
        )?;
        claim_wei = share
            .checked_mul(U256::from(notes))
            .ok_or_else(|| anyhow::anyhow!("Claim cost overflow"))?;
        execution = add(execution, claim_wei)?;
    }
    Ok(Priced {
        execution,
        l1,
        operator,
        claim_wei,
    })
}
/// The `pricing` block of `/relay/info`: the formula's inputs this relayer quotes with, so a
/// client and the Gas Station page can show its real price before asking for a quote.
pub fn pricing_info(config: &Config) -> Value {
    let (claim_gas, claim_source) = config.claim_gas();
    // Whether each pricing setting is this release's default or the operator's own (`set`).
    let sources = [
        "serviceMarkupBps",
        "serviceMarkupBpsByOperation",
        "minimumProfitWei",
        "quoteSeconds",
    ]
    .into_iter()
    .map(|field| {
        let source = if config.overrides.contains_key(field) {
            "override"
        } else {
            "default"
        };
        (field.to_owned(), json!(source))
    })
    .collect::<serde_json::Map<_, _>>();
    let operations = config
        .action_gas
        .keys()
        .filter_map(|operation| {
            let (gas, source) = config.quoted_gas(operation)?;
            let mut entry = json!({
                "serviceMarkupBps": config.markup_bps(operation),
                "gas": gas,
                "gasSource": source.name(),
                "claimShare": fee_notes(operation, 1) > 0,
            });
            // The forms a quote can name, each priced at its own measurement; `gas` is the price
            // when it names none.
            if let Some(forms) = config
                .measured_gas
                .as_ref()
                .and_then(|measured| measured.variants.get(operation))
            {
                let forms = forms
                    .keys()
                    .filter_map(|form| {
                        let gas = config.measured_variant_gas(operation, form)?;
                        Some((form.clone(), json!(gas)))
                    })
                    .collect::<serde_json::Map<_, _>>();
                entry["variants"] = Value::Object(forms);
            }
            Some((operation.clone(), entry))
        })
        .collect::<serde_json::Map<_, _>>();
    json!({
        "formula": "(gas * (nextBaseFee + priorityFee) + claimShare) * (1 + serviceMarkupBps / 10000) + minimumProfitWei",
        // The network whose gas price quotes charge. A quote names the one it used: its chain's
        // own when this is `ethereum-mainnet` on Sepolia and no mainnet endpoint answered.
        "gasPriceSource": GasPriceSource::quoted(config).name(),
        "serviceMarkupBps": config.service_markup_bps,
        "minimumProfitWei": config.minimum_profit_wei,
        "quoteSeconds": config.quote_seconds,
        "gasSource": if config.measured_gas.is_some() { GasSource::Measured } else { GasSource::Config }.name(),
        "measuredGasDigest": config.measured_gas.as_ref().map(|measured| measured.source_digest.clone()),
        // Measured gas, `claimGas` included, is quoted this much higher; `gas` and `claimGas`
        // here already include it.
        "measuredGasAllowanceBps": MEASURED_GAS_ALLOWANCE_BPS,
        "claimBatch": config.claim_batch(),
        "claimGas": claim_gas,
        "claimGasSource": claim_source.name(),
        "operations": operations,
        "sources": sources,
    })
}
/// The quoted fee in wei, before conversion to the fee token: the network cost, the markup on
/// it rounded up, and the profit floor. Returns `(service, fee)`, `service` being markup and floor.
pub fn marked_up(total: U256, markup_bps: u64, floor: U256) -> Result<(U256, U256)> {
    let service = add(
        muldiv(total, U256::from(markup_bps), U256::from(10000), true)?,
        floor,
    )?;
    Ok((service, add(total, service)?))
}
/// The longest any relayed quote lasts: a quote is priced at today's gas, and a
/// quote that outlived it could be spent when gas is dear. A relayed action's proof binds its
/// deadline, so a client proves within this.
pub const MAX_RELAYED_SECONDS: u64 = 600;
/// An Ethereum slot is twelve seconds. Leave two slots for new direct executions.
pub const DIRECT_INCLUSION_SECONDS: u64 = 2 * crate::batch::engine::BLOCK_SECONDS;

pub fn has_inclusion_window(deadline: u64, timestamp: u64) -> bool {
    deadline
        .checked_sub(timestamp)
        .is_some_and(|remaining| remaining >= DIRECT_INCLUSION_SECONDS)
}

/// What a quote request without `timeoutSeconds` gets.
pub const DEFAULT_INTENT_SECONDS: u64 = MAX_RELAYED_SECONDS;
/// Contracts require a nonzero deadline. This representable far-future value disables
/// practical expiry while remaining compatible with PostgreSQL bigint and browser numbers.
pub const NO_TIMEOUT_DEADLINE: u64 = (1u64 << 53) - 1;
/// The unsigned size a `commitRoot` transaction's L1 data fee is priced at (Base): a 4-byte call.
pub const ROOT_COMMIT_BYTES: u64 = 200;

/// `amount` of the fee asset in the quote's fee unit: token units for an operation paid out of
/// its payout, else shares of the fee position, with one extra share covering rounding.
async fn fee_units(
    config: &Config,
    rpc: &Rpc,
    head: &Head,
    position: &crate::config::PoolPosition,
    operation: &str,
    amount: U256,
) -> Result<U256> {
    if token_fee(operation) {
        return Ok(amount);
    }
    // Shares of the fee position, spent later without a pool fee: one extra share covers
    // rounding.
    add(
        rpc.call(
            config.pool,
            super::abi::SealPool::previewDepositCall {
                token: position.token,
                mode: U256::from(position.mode_number()),
                amount,
            },
            head,
        )
        .await?,
        U256::from(1),
    )
}

pub fn quote_seconds(config: &Config, _operation: &str) -> u64 {
    config.quote_seconds
}
/// Gas envelope admission and signing enforce: the operation's `actionGas` per action.
pub fn gas_budget(config: &Config, quote: &Quote) -> Result<u64> {
    // A quote that prices the commitment of the pool's root allows its gas too.
    let root = if quote.new_root {
        config.root_commit_gas().0
    } else {
        0
    };
    config
        .action_gas
        .get(&quote.operation)
        .and_then(|gas| gas.checked_mul(quote.batch_size()))
        .and_then(|gas| gas.checked_add(root))
        .ok_or_else(|| anyhow::anyhow!("Missing gas bound"))
}
pub fn add(a: U256, b: U256) -> Result<U256> {
    a.checked_add(b)
        .ok_or_else(|| anyhow::anyhow!("Cost overflow"))
}
pub fn muldiv(a: U256, b: U256, divisor: U256, ceil: bool) -> Result<U256> {
    ensure!(!divisor.is_zero(), "Invalid price denominator");
    let n = a
        .checked_mul(b)
        .ok_or_else(|| anyhow::anyhow!("Cost overflow"))?;
    let q = n / divisor;
    if ceil && n % divisor != U256::ZERO {
        add(q, U256::from(1))
    } else {
        Ok(q)
    }
}
/// Quotes are signed, so a client holds evidence of what the relayer offered and accepted.
///
/// The quote key is never the executor's: a host that answers quotes need not hold the key that
/// spends the executor's ETH. A secp256k1 quote signer is derived from it, and the executor
/// certifies that signer once (`certificate`). `/relay/info` publishes both as `quoteSigner`.
/// Every signature is EIP-712 under the domain `{name: "SEAL Relayer", version: "1"}`:
///
/// - `QuoteSigner(address executor,address signer)`, signed by the executor: the certificate.
/// - `Quote(bytes32 quote)`, signed by the quote signer, where `quote` is the keccak256 of the
///   quote's JSON with `signature` set to the empty string (the JSON as served, which a client
///   reproduces with `JSON.stringify({...quote, signature: ""})`).
/// - `Acceptance(bytes32 quote,bytes32 request,uint256 acceptedAt)`, signed by the quote signer
///   when `/relay/submit` accepts a submission: `request` is the keccak256 of the exact body
///   sent. With the chain showing no execution by the quote's deadline, the receipt is evidence
///   that this executor accepted the action and did not execute it.
pub mod signing {
    use alloy::{
        primitives::{Address, B256, Signature, U256, keccak256},
        signers::{SignerSync, local::Secp256k1Signer},
        sol,
        sol_types::{Eip712Domain, SolStruct},
    };
    use anyhow::{Result, ensure};
    use hkdf::Hkdf;
    use sha2::Sha256;
    use zeroize::Zeroizing;

    sol! {
        struct QuoteSigner { address executor; address signer; }
        struct Quote { bytes32 quote; }
        struct Acceptance { bytes32 quote; bytes32 request; uint256 acceptedAt; }
    }

    pub fn domain() -> Eip712Domain {
        Eip712Domain::new(
            Some("SEAL Relayer".into()),
            Some("1".into()),
            None,
            None,
            None,
        )
    }

    /// The key that signs this relayer's quotes and receipts, derived from its quote key.
    pub fn signer(quote_key: &[u8]) -> Result<Secp256k1Signer> {
        let hkdf = Hkdf::<Sha256>::new(Some(b"seal.relayer.quote-signer"), quote_key);
        for counter in 0u8..=255 {
            let mut key = Zeroizing::new([0u8; 32]);
            hkdf.expand(&[counter], key.as_mut())
                .map_err(|_| anyhow::anyhow!("Invalid quote key"))?;
            // Fails only for zero or a value at or above the curve order: about 2^-128.
            if let Ok(signer) = Secp256k1Signer::from_slice(key.as_ref()) {
                return Ok(signer);
            }
        }
        anyhow::bail!("Invalid quote key")
    }

    pub(super) fn hex(signature: &Signature) -> String {
        format!("0x{}", hex::encode(signature.as_bytes()))
    }

    pub fn recover(signature: &str, digest: B256) -> Result<Address> {
        ensure!(
            signature.len() == 132 && signature.starts_with("0x"),
            "Invalid signature"
        );
        let bytes = crate::crypto::decode(signature)?;
        Ok(Signature::from_raw(&bytes)?.recover_address_from_prehash(&digest)?)
    }

    pub fn quote_digest(signing_bytes: &[u8]) -> B256 {
        Quote {
            quote: keccak256(signing_bytes),
        }
        .eip712_signing_hash(&domain())
    }

    /// The executor's certificate for a quote signer.
    pub fn certificate(executor: &Secp256k1Signer, signer: Address) -> Result<String> {
        let digest = QuoteSigner {
            executor: executor.address(),
            signer,
        }
        .eip712_signing_hash(&domain());
        Ok(hex(&executor.sign_hash_sync(&digest)?))
    }

    /// Whether `certificate` is `executor`'s for `signer`.
    #[cfg(test)]
    pub fn certifies(executor: Address, signer: Address, certificate: &str) -> bool {
        let digest = QuoteSigner { executor, signer }.eip712_signing_hash(&domain());
        recover(certificate, digest).is_ok_and(|recovered| recovered == executor)
    }

    /// A signed receipt for an accepted submission of the quote `quote_bytes` signs.
    pub fn acceptance(
        quote_key: &[u8],
        quote_bytes: &[u8],
        request: &[u8],
        accepted_at: u64,
    ) -> Result<serde_json::Value> {
        let quote = keccak256(quote_bytes);
        let request = keccak256(request);
        let digest = Acceptance {
            quote,
            request,
            acceptedAt: U256::from(accepted_at),
        }
        .eip712_signing_hash(&domain());
        let signature = hex(&signer(quote_key)?.sign_hash_sync(&digest)?);
        Ok(serde_json::json!({
            "quote": quote, "request": request, "acceptedAt": accepted_at, "signature": signature,
        }))
    }
}

/// A quote's signature: EIP-712 by the quote signer (see `signing`).
pub(crate) fn sign(secret: &[u8], bytes: &[u8]) -> Result<String> {
    use alloy::signers::SignerSync;
    let digest = signing::quote_digest(bytes);
    Ok(signing::hex(
        &signing::signer(secret)?.sign_hash_sync(&digest)?,
    ))
}

/// Checks a quote's signature.
pub(crate) fn verify(secret: &[u8], bytes: &[u8], signature: &str) -> Result<()> {
    let signer = signing::signer(secret)?.address();
    ensure!(
        signing::recover(signature, signing::quote_digest(bytes))? == signer,
        "Invalid quote authentication"
    );
    Ok(())
}

impl Quote {
    /// Direct action proofs bind the signed quote deadline. A verified head can be
    /// ahead of local time; elapsed simulation or signing time also consumes the window.
    pub fn has_direct_window(&self, head_time: u64) -> Result<bool> {
        Ok(has_inclusion_window(
            uint(&self.deadline)?.try_into()?,
            now().max(head_time),
        ))
    }
    /// Actions this quote prices: one transaction's, a consolidation's pair included.
    pub fn batch_size(&self) -> u64 {
        1
    }
    pub fn authenticate(&self, config: &Config, secret: &[u8]) -> Result<()> {
        self.authenticate_retry(config, secret)?;
        ensure!(uint(&self.deadline)? > U256::from(now()), "Quote expired");
        Ok(())
    }
    /// `authenticate` for a quote about to back a new transaction: its deadline is within the
    /// relayed limit, as every quote this relayer issues is.
    pub fn authenticate_for_signing(&self, config: &Config, secret: &[u8]) -> Result<()> {
        self.authenticate(config, secret)?;
        // A batch slot's proof binds the batch tag: it never backs a transaction of its own.
        ensure!(self.route == Route::Direct, "Batch quote");
        ensure!(
            uint(&self.deadline)? <= U256::from(now() + MAX_RELAYED_SECONDS + 60),
            "Quote outlives the relayed limit"
        );
        Ok(())
    }
    /// The quote is this relayer's, for this deployment, and unchanged. Exact accepted retries may
    /// retrieve status after the quote has expired.
    pub fn authenticate_retry(&self, config: &Config, secret: &[u8]) -> Result<()> {
        ensure!(
            self.signature.len() == 132
                && self.id.len() == 64
                && self.operation.len() <= 16
                && self.transport.len() <= 32
                && self.network_cost.pricing.len() <= 32
                && self.network_cost.block_hash.len() == 66,
            "Invalid quote shape"
        );
        for field in [
            &self.chain_id,
            &self.fee,
            &self.deadline,
            &self.network_cost.execution_wei,
            &self.network_cost.l1_data_wei,
            &self.network_cost.operator_wei,
            &self.network_cost.total_wei,
            &self.network_cost.service_wei,
            &self.network_cost.minimum_profit_wei,
        ]
        .into_iter()
        .chain(
            [
                &self.network_cost.claim_wei,
                &self.network_cost.gas_price_wei,
                &self.network_cost.next_base_fee_wei,
                &self.network_cost.priority_fee_wei,
            ]
            .into_iter()
            .flatten(),
        ) {
            uint(field)?;
        }
        // Every quote discloses the gas it prices and the price per gas it charges.
        ensure!(
            self.network_cost.gas.is_some()
                && self.network_cost.claim_wei.is_some()
                && self.network_cost.gas_price_wei.is_some()
                && self.network_cost.next_base_fee_wei.is_some()
                && self.network_cost.priority_fee_wei.is_some()
                && self
                    .network_cost
                    .gas_source
                    .as_deref()
                    .is_some_and(|source| ["measured", "config"].contains(&source))
                && self
                    .network_cost
                    .gas_variant
                    .as_deref()
                    .is_none_or(|variant| ["idle", "aave"].contains(&variant))
                && self
                    .network_cost
                    .gas_price_source
                    .as_deref()
                    .is_some_and(|source| {
                        source == GasPriceSource::of(config.chain_id).name()
                            || source == GasPriceSource::quoted(config).name()
                    }),
            "Invalid quote shape"
        );
        PublicKey::from_prefixed(&self.submission_key)?;
        self.verify_signature(secret)?;
        crypto::id_hash(&self.id)?;
        let position = config
            .positions
            .iter()
            .find(|position| position.id == self.fee_position);
        ensure!(
            self.transport == "private-queue"
                && self.chain_id == config.chain_id.to_string()
                && self.pool == config.pool
                && self.relayer == config.executor
                && self.submission_key == config.submission_key
                && config.action_gas.contains_key(&self.operation)
                && position.is_some_and(|position| config.assets.contains_key(&position.token))
                && self.size_class == super::relay::class_of(&self.operation, self.route)
                && (self.route == Route::Direct
                    || config.batch_settlement.is_some()
                        && super::relay::BATCH_OPERATIONS.contains(&self.operation.as_str()))
                && self.fee_note.is_some() != token_fee(&self.operation),
            "Wrong quote identity"
        );
        let deadline: u64 = uint(&self.deadline)?.try_into()?;
        let fee = uint(&self.fee)?;
        ensure!(
            deadline <= NO_TIMEOUT_DEADLINE && !fee.is_zero() && fee < (U256::from(1) << 128),
            "Invalid quote terms"
        );
        Ok(())
    }
    /// The direct quote of this price lasting `seconds` from now: 1 to `MAX_RELAYED_SECONDS`. Every
    /// action of the submission binds its deadline as its `expiry`. A quote of its own
    /// (`issued`).
    pub fn lasting(
        &self,
        fee_key: &super::stark::FeeKey,
        seconds: u64,
        secret: &[u8],
    ) -> Result<Self> {
        ensure!(
            self.route == Route::Direct
                && (DIRECT_INCLUSION_SECONDS..=MAX_RELAYED_SECONDS).contains(&seconds),
            "A relayed quote lasts 24 to 600 seconds"
        );
        self.issued(fee_key, now() + seconds, secret)
    }
    /// The batch slot of this price whose deadline is `seconds` from now: one of `BATCH_WINDOWS`,
    /// with enough time for a proof and admission. A quote of its own (`issued`).
    pub fn for_window(
        &self,
        config: &Config,
        fee_key: &super::stark::FeeKey,
        seconds: u64,
        secret: &[u8],
    ) -> Result<Self> {
        ensure!(
            self.route == Route::Batch && crate::batch::windows(config).contains(&seconds),
            "A batch quote must use an offered window"
        );
        self.issued(fee_key, now() + seconds, secret)
    }
    /// A quote of this price (`Terms::price` made it, or another quote of it) ending at
    /// `deadline`: a fresh id and, paid with a fee note, a fresh precommitment of `fee_key`, so it
    /// serves its own submission, signed. All a request does with a price it did not make.
    pub fn issued(
        &self,
        fee_key: &super::stark::FeeKey,
        deadline: u64,
        secret: &[u8],
    ) -> Result<Self> {
        let mut quote = self.clone();
        quote.id = hex::encode(crypto::random_key());
        if let Some(note) = &mut quote.fee_note {
            note.pre = fee_key.pre(&quote.id);
        }
        quote.deadline = deadline.to_string();
        quote.signature = sign(secret, &quote.signing_bytes()?)?;
        Ok(quote)
    }
    #[cfg(test)]
    pub async fn issue(
        config: &Config,
        rpc: &Rpc,
        secret: &[u8],
        operation: &str,
        fee_position: alloy::primitives::B256,
    ) -> Result<Self> {
        Self::issue_priced(
            config,
            rpc,
            secret,
            &crate::tests::support::fee_key(),
            operation,
            fee_position,
            None,
            false,
            Route::Direct,
            crate::domain::relay::DEFAULT_BATCH_TIER,
        )
        .await
    }
    /// The fee is `(gas × price + claimShare) × (1 + markup) + minimumProfitWei`, in the fee
    /// position's token, rounded up: `gas` the action's measured gas with
    /// `MEASURED_GAS_ALLOWANCE_BPS` (else its `actionGas`), `price` the next block's base fee
    /// plus the priority fee (Ethereum mainnet's on Sepolia in test-subsidy mode, `fee_price`),
    /// and `claimShare` an eighth of the consolidation that later spends
    /// the fee note, for actions paid with one. On Base the L1 data and operator fees join the
    /// network cost. `withdraw` charges token units, paid out of the withdrawal; the others charge
    /// shares of the fee position, as a note to a fresh precommitment of `fee_key`.
    ///
    /// With `new_root` the action proves against the pool's current root. Its fee covers the
    /// separate `commitRoot` transaction's gas (`Config::root_commit_gas`) at the
    /// same price and markup. The full network cost includes it. Without, it prices no commit.
    ///
    /// On the batch `route` a slot's fee is its share of a batch of `tier` slots
    /// (`batch::pricing`): `ceil(cost(tier) / tier)`, its own payout and the fee note's claim
    /// share, with the batch margin (`batch.marginBps`) in place of the markup and no profit
    /// floor, converted to the fee unit as a direct fee is. Its deadline is the first of
    /// `BATCH_WINDOWS` away; `for_window` makes one for another. `tier` is ignored off it. Test
    /// pricing reads its own head; the service prices from `fee_grid`.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub async fn issue_priced(
        config: &Config,
        rpc: &Rpc,
        secret: &[u8],
        fee_key: &super::stark::FeeKey,
        operation: &str,
        fee_position: alloy::primitives::B256,
        conversion: Option<Conversion>,
        new_root: bool,
        route: Route,
        tier: u8,
    ) -> Result<Self> {
        let head = rpc.head(config).await?;
        let fee_price = fee_price(config, rpc, &head).await;
        let price = Terms::at(config, operation, fee_position, route, &head, fee_price)?
            .price(config, rpc, conversion.as_ref(), new_root, tier)
            .await?;
        let seconds = if route == Route::Batch {
            *crate::batch::windows(config)
                .first()
                .context("No batch window")?
        } else {
            quote_seconds(config, operation)
        };
        price.issued(fee_key, now() + seconds, secret)
    }
}

/// What a price is made from: the operation and fee position it names, the route, and the head
/// and gas price it is priced at, which every price of one snapshot (`fee_grid`) shares.
pub struct Terms<'a> {
    operation: &'static str,
    position: &'a crate::config::PoolPosition,
    asset: &'a crate::config::Asset,
    route: Route,
    head: &'a Head,
    fee_price: FeePrice,
}

impl<'a> Terms<'a> {
    /// The terms of `operation` with its fee in `fee_position` on `route`, priced at `head` and
    /// `fee_price` (`fee_price`), once they are ones this relayer quotes.
    pub fn at(
        config: &'a Config,
        operation: &str,
        fee_position: alloy::primitives::B256,
        route: Route,
        head: &'a Head,
        fee_price: FeePrice,
    ) -> Result<Self> {
        let (operation, position, asset) = Self::market(config, operation, fee_position, route)?;
        Ok(Self {
            operation,
            position,
            asset,
            route,
            head,
            fee_price,
        })
    }

    /// Validate the operation and positions using deployment configuration alone.
    pub fn market(
        config: &'a Config,
        operation: &str,
        fee_position: alloy::primitives::B256,
        route: Route,
    ) -> Result<(
        &'static str,
        &'a crate::config::PoolPosition,
        &'a crate::config::Asset,
    )> {
        let operation = super::relay::operation(operation).map_err(anyhow::Error::from)?;
        if route == Route::Batch
            && (config.batch_settlement.is_none()
                || !super::relay::BATCH_OPERATIONS.contains(&operation))
        {
            anyhow::bail!(super::relay::WireError::UnsupportedOperation);
        }
        let position = config
            .positions
            .iter()
            .find(|position| position.id == fee_position)
            .ok_or_else(|| anyhow::anyhow!("Unsupported fee asset"))?;
        let asset = config
            .assets
            .get(&position.token)
            .ok_or_else(|| anyhow::anyhow!("Unsupported fee asset"))?;
        config.transaction_target(operation)?;
        if operation == "convert" {
            let other = position.id ^ alloy::primitives::B256::from(U256::from(1) << 160);
            ensure!(
                config.positions.iter().any(|position| position.id == other),
                "Unsupported conversion destination"
            );
        }
        Ok((operation, position, asset))
    }

    /// The price of a slot of `tier` (on the batch route; ignored off it) under these terms, as a
    /// quote with no id, fee note precommitment, deadline or signature yet: `Quote::issued` gives
    /// it those. Its fee is valued at `conversion` (`market::valued`).
    pub async fn price(
        &self,
        config: &Config,
        rpc: &Rpc,
        conversion: Option<&Conversion>,
        new_root: bool,
        tier: u8,
    ) -> Result<Quote> {
        ensure!(
            super::relay::BATCH_TIERS.contains(&tier),
            "Unsupported batch tier"
        );
        let Self {
            operation,
            position,
            asset,
            route,
            head,
            fee_price,
        } = *self;
        let fee_position = position.id;
        let batch = route == Route::Batch;
        let variant_gas = if batch {
            None
        } else {
            config.measured_variant_gas(operation, &position.mode)
        };
        let gas_price = fee_price.gas;
        let price = if batch {
            // A batch slot is priced at the price a batch must pay for itself at to start: one
            // block of the base fee's fastest rise above the next block's.
            crate::batch::pricing::start_price(fee_price.gas.next_base_fee, fee_price.gas.priority)
        } else {
            fee_price.price()?
        };
        let price_headroom_bps = fee_price.headroom_bps()?;
        let (mut gas, gas_source, mut cost, markup, floor) = if batch {
            let (gas, cost) = crate::batch::pricing::slot_cost(
                config, rpc, head, price, operation, position, tier,
            )
            .await?;
            (
                gas,
                config.batch_fixed_gas().1,
                cost,
                config.batch.margin_bps,
                U256::ZERO,
            )
        } else {
            let (gas, gas_source) = variant_gas
                .map(|gas| (gas, GasSource::Measured))
                .or_else(|| config.quoted_gas(operation))
                .ok_or_else(|| anyhow::anyhow!("Unsupported operation"))?;
            let cost = network_cost(config, rpc, head, price, operation, 1, gas).await?;
            (
                gas,
                gas_source,
                cost,
                config.markup_bps(operation),
                uint(&config.minimum_profit_wei)?,
            )
        };
        // The signed breakdown and the fee use the same cost. Apply the markup, profit
        // floor and token rounding once, including any requested root commitment.
        let mut test_fee_basis = None;
        if new_root {
            // Only a fixed test fee has no exchange rate. Scale it from the price
            // without the commit, preserving the test network's subsidy.
            if conversion.is_none() && config.mode != "profitable" {
                test_fee_basis = Some(marked_up(cost.total()?, markup, floor)?.1);
            }
            let root_gas = config.root_commit_gas().0;
            let (execution, l1, operator) = rpc
                .costs_at(config, head, price, root_gas, ROOT_COMMIT_BYTES)
                .await?;
            gas = gas.checked_add(root_gas).context("Root gas overflow")?;
            cost.execution = add(cost.execution, execution)?;
            cost.l1 = add(cost.l1, l1)?;
            cost.operator = add(cost.operator, operator)?;
        }
        let total = cost.total()?;
        let (service, needed) = marked_up(total, markup, floor)?;
        let converted = conversion
            .map(|c| market::convert(needed, c, asset.decimals))
            .transpose()?;
        let estimated_usdc = conversion
            .map(|c| market::convert(total, c, asset.decimals).map(|(u, _)| u.to_string()))
            .transpose()?;
        let amount = if let Some((_, amount)) = converted {
            amount
        } else if config.mode != "profitable" {
            let fee = uint(
                asset
                    .test_fee
                    .as_ref()
                    .context("An explicit simulated/test fee is required")?,
            )?;
            if let Some(basis) = test_fee_basis {
                let extra = needed.checked_sub(basis).context("Invalid root price")?;
                let commit = if basis.is_zero() {
                    extra
                } else {
                    muldiv(fee, extra, basis, true)?
                };
                add(fee, commit.max(U256::from(1)))?
            } else {
                fee
            }
        } else if asset.native_wrapped || position.token.is_zero() {
            needed
        } else {
            let native = rpc.price(&config.native_usd, head).await?;
            let token = rpc.price(&asset.usd, head).await?;
            let usd = muldiv(needed, native, U256::from(10).pow(U256::from(18)), true)?;
            muldiv(
                usd,
                U256::from(10).pow(U256::from(asset.decimals)),
                token,
                true,
            )?
        };
        let fee = fee_units(config, rpc, head, position, operation, amount).await?;
        ensure!(
            !fee.is_zero() && fee < (U256::from(1) << 128),
            "Invalid fee size"
        );
        // `issued` names the fee note's precommitment, with the id it is derived from.
        let fee_note = (!token_fee(operation)).then_some(super::relay::FeeNote {
            pre: alloy::primitives::B256::ZERO,
        });
        Ok(Quote {
            id: String::new(),
            operation: operation.into(),
            chain_id: config.chain_id.to_string(),
            pool: config.pool,
            relayer: config.executor,
            fee_position,
            fee: fee.to_string(),
            fee_note,
            new_root,
            route,
            tier: batch.then_some(tier),
            deadline: String::new(),
            size_class: super::relay::class_of(operation, route),
            transport: "private-queue".into(),
            submission_key: config.submission_key.clone(),
            network_cost: NetworkCost {
                usdc_amount: converted.map(|(u, _)| u.to_string()),
                estimated_usdc,
                fee_token_amount: converted.map(|(_, t)| t.to_string()),
                price_source: conversion.map(|c| c.source.clone()),
                price_updated_at: conversion.map(|c| c.updated),
                execution_wei: cost.execution.to_string(),
                l1_data_wei: cost.l1.to_string(),
                operator_wei: cost.operator.to_string(),
                total_wei: total.to_string(),
                block_number: head.number,
                block_hash: head.hash.clone(),
                pricing: if batch {
                    BATCH_PRICING
                } else {
                    "network-budget-plus-service"
                }
                .into(),
                price_headroom_bps,
                service_markup_bps: markup,
                service_wei: service.to_string(),
                minimum_usd_micros: 0,
                minimum_profit_wei: floor.to_string(),
                gas: Some(gas),
                claim_wei: Some(cost.claim_wei.to_string()),
                gas_source: Some(gas_source.name().into()),
                gas_variant: variant_gas.map(|_| position.mode.clone()),
                gas_price_wei: Some(price.to_string()),
                next_base_fee_wei: Some(gas_price.next_base_fee.to_string()),
                priority_fee_wei: Some(gas_price.priority.to_string()),
                gas_price_source: Some(fee_price.source.name().into()),
            },
            signature: String::new(),
        })
    }
}
#[cfg(test)]
mod tests {
    #[test]
    fn direct_inclusion_requires_two_full_slots() {
        assert!(!super::has_inclusion_window(112, 100));
        assert!(!super::has_inclusion_window(123, 100));
        assert!(super::has_inclusion_window(124, 100));
        assert!(!super::has_inclusion_window(99, 100));
    }

    use super::*;

    #[test]
    fn conservative_rounding_and_overflow() {
        assert_eq!(
            muldiv(U256::from(10), U256::from(2), U256::from(3), true).unwrap(),
            U256::from(7)
        );
        assert_eq!(
            muldiv(U256::from(10), U256::from(2), U256::from(3), false).unwrap(),
            U256::from(6)
        );
        assert!(muldiv(U256::MAX, U256::from(2), U256::from(2), true).is_err());
        assert!(add(U256::MAX, U256::from(1)).is_err());
    }
}
