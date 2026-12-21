//! The relayer's wire contract on the hash-based pool (`SealPool`, docs/hash-based/SPEC.md §4):
//! quotes, sealed submissions of transact and consolidation proofs, and the checks a submission
//! passes before the relayer pays for its transaction.
//!
//! `scripts/tests/fixtures/relayer-wire/hash-based/` holds an example of every message, with TS
//! types (`types.ts`); `src/tests/relay_wire.rs` builds them from this module and checks them.
//!
//! A submission travels sealed to the relayer's submission key (X-Wing, as `crypto::open`), so
//! nothing between the client and the executor reads it before the transaction is public. Its
//! plaintext is one frame of a fixed size class:
//!
//! ```text
//! frame = be32(len(json)) ‖ json ‖ attachment_0 ‖ … ‖ attachment_{n-1} ‖ zero bytes
//! ```
//!
//! `json` is the [`Submission`]; `request.attachments` lists the attachments' lengths, and each
//! action names its proof and memo by their index there. The frame is exactly one of
//! [`CLASS_BYTES`]: one proof and its memo, or two of each (a consolidation and the transact that
//! pays for it).

use super::stark::{self, ConsolidateValues, Context, TransactValues};
use alloy::primitives::{Address, B256, U256, keccak256};
use alloy::sol_types::SolValue;
use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};

/// Plaintext size classes: one proof and its memo (96 KiB), two of each (192 KiB). A transact
/// proof is about 76 KB and a consolidation proof about 85 KB.
pub const CLASS_BYTES: [usize; 2] = [98_304, 196_608];
/// The sealed-submission format of this pool: X-Wing, ChaCha20-Poly1305, base64 ciphertext.
/// Other versions are refused as [`WireError::UnsupportedFormat`].
pub const ENVELOPE_FORMAT: u8 = 4;
/// The largest submission JSON in a frame.
pub const MAX_JSON_BYTES: usize = 16_384;
/// A proof attachment's bound: above the largest proof of either relation.
pub const MAX_PROOF_BYTES: usize = 90_000;
/// A memo: the X-Wing envelope of `clients/memo`, exactly this long, format byte `0x02`
/// (SPEC §4.13).
pub const MEMO_BYTES: usize = 1_502;
pub const MEMO_FORMAT: u8 = 2;
/// Operations this relayer quotes.
pub const OPERATIONS: [&str; 4] = ["withdraw", "transfer", "consolidate", "convert"];
/// Operations the batch route takes: one transact each, a payment, a claim, a refund or a
/// withdrawal. Swaps, orders, RFQ trades, adapter calls, conversions and consolidations go direct.
pub const BATCH_OPERATIONS: [&str; 2] = ["transfer", "withdraw"];
/// The batch fee tiers: a slot of tier `k` pays its share of a `k`-slot batch, so a batch of its
/// tier covers itself at the price it was quoted at. 16 is the cheapest per slot and waits for the
/// most company; 4 suits one wallet's several actions, which settle together at once.
pub const BATCH_TIERS: [u8; 3] = [4, 8, 16];
/// The tier a batch quote is priced at when the request names none.
pub const DEFAULT_BATCH_TIER: u8 = 8;
/// How long a batch slot may wait, in seconds: the deadlines a batch quote offers, the first the
/// default. Only these, so a slot's deadline says nothing more about its sender.
pub const BATCH_WINDOWS: [u64; 3] = [3600, 14400, 43200];
/// A batch client proof's `actionHash` (`SealPool.BATCH_TAG`): `"seal/batch"` left-aligned in a
/// `bytes32`, zero padded. A proof that binds it settles only in a batch, never directly.
pub const BATCH_TAG: B256 = {
    let tag = b"seal/batch";
    let mut word = [0u8; 32];
    let mut i = 0;
    while i < tag.len() {
        word[i] = tag[i];
        i += 1;
    }
    B256::new(word)
};
/// A batch client proof's bound (postcard `ClientProof`, about 95 KB), in the larger size class.
pub const MAX_BATCH_PROOF_BYTES: usize = 120_000;

/// How a quoted action reaches the chain: alone in its own transaction (`direct`), or as a slot
/// of a 16-slot batch the relayer aggregates and settles once the fees cover it (`batch`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Route {
    #[default]
    Direct,
    Batch,
}
impl Route {
    pub fn is_direct(&self) -> bool {
        *self == Self::Direct
    }
}

/// Why a message is refused, as the `error` code of the answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WireError {
    /// An envelope, quote schema or route outside the SealPool wire format.
    UnsupportedFormat,
    /// An operation this relayer does not quote.
    UnsupportedOperation,
    /// Anything else malformed.
    Invalid,
}

impl WireError {
    pub fn code(self) -> &'static str {
        match self {
            Self::UnsupportedFormat => "unsupported_format",
            Self::UnsupportedOperation => "unsupported_operation",
            Self::Invalid => "invalid_intent",
        }
    }
    pub fn message(self) -> &'static str {
        match self {
            Self::UnsupportedFormat => {
                "This request format is unsupported. Update the app and try again."
            }
            Self::UnsupportedOperation => {
                "Operations are withdraw, transfer, consolidate and convert. A direct payment, a pending payment, a claim, a refund and a split are transfers."
            }
            Self::Invalid => "Invalid submission.",
        }
    }
}

impl std::fmt::Display for WireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for WireError {}

/// Names that identify an incompatible quote schema and return [`WireError::UnsupportedFormat`]. A sponsored
/// deposit is quoted at `/relay/deposits/quote` now.
const UNSUPPORTED_QUOTE_FORMATS: [&str; 7] = [
    "settle",
    "collection",
    "unwrap",
    "direct",
    "convert",
    "rfq",
    "deposit",
];

/// The operation of a quote request, or why it is refused.
pub fn operation(name: &str) -> Result<&'static str, WireError> {
    if let Some(known) = OPERATIONS.iter().find(|op| **op == name) {
        return Ok(known);
    }
    Err(if UNSUPPORTED_QUOTE_FORMATS.contains(&name) {
        WireError::UnsupportedFormat
    } else {
        WireError::UnsupportedOperation
    })
}

/// The plaintext size class of an operation on `route`: a batch client proof takes the larger.
pub fn class_of(operation: &str, route: Route) -> usize {
    if operation == "consolidate" || route == Route::Batch {
        CLASS_BYTES[1]
    } else {
        CLASS_BYTES[0]
    }
}

/// `POST /relay/quote`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuoteRequest {
    pub operation: String,
    /// The position the fee is paid in, as a `bytes32` (`uint160(token) | mode << 160`).
    pub fee_position: B256,
    /// How long a direct quote lasts. Refused on the batch route, whose answer has every window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    /// The action's notes are newer than every committed root: it proves against the pool's
    /// current root, which its transaction commits inline, and the fee prices that commit.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub new_root: bool,
    /// `direct` when absent. `batch` is quoted only for `BATCH_OPERATIONS`, and answers
    /// `BatchQuotes`: every tier at every wait window.
    #[serde(default, skip_serializing_if = "Route::is_direct")]
    pub route: Route,
}

/// One slot of the batch route's answer to `POST /relay/quote`: a quote of its tier
/// (`Quote::tier`) whose deadline is `window` seconds (one of `BATCH_WINDOWS`) after it was
/// issued.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BatchQuote {
    pub window: u64,
    pub quote: Quote,
}

/// The batch route's answer to `POST /relay/quote`: a quote for each of `BATCH_TIERS` at each
/// wait window the relayer offers, tier by tier, windows ascending, each its own quote.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BatchQuotes {
    pub quotes: Vec<BatchQuote>,
}

/// The fee note a quote asks for: output 2 of the paying transact proof (SPEC §2.1), a note of
/// `fee` shares in `feePosition` paid to `pre`. `pre` is fresh for each quote.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeeNote {
    pub pre: B256,
}

/// Why a proof against the pool's current, uncommitted root is refused under a quote that did
/// not price its inline commit (`newRoot`).
pub const ROOT_FEE_UNPAID: &str =
    "This proof commits the pool's root inline: ask for its quote with newRoot";

/// Why a batch slot paying ETH to an address with code is refused: the batch forwards 50,000 gas
/// with the payout, and a recipient that needs more would find it waiting in the pool for a
/// `claim` from that address.
pub const ETH_PAYOUT_REFUSED: &str = "This recipient cannot take an ETH payout within the batch's 50,000 gas: withdraw to it directly, or to an address without code";

/// A signed quote. Withdrawals and conversions pay `fee` in token units out of the payout;
/// `transfer` and `consolidate` pay it as a private note of `fee` shares (`feeNote`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Quote {
    pub id: String,
    pub operation: String,
    pub chain_id: String,
    pub pool: Address,
    /// The address every action's `ctx` binds as `relayer`: the executor that submits it and
    /// receives a public fee.
    pub relayer: Address,
    pub fee_position: B256,
    pub fee: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fee_note: Option<FeeNote>,
    /// `fee` prices the inline commit of the pool's current root (`QuoteRequest::new_root`): only
    /// such a quote's actions may prove against that root.
    pub new_root: bool,
    /// `batch` for a slot of the batch route; absent for the direct route.
    #[serde(default, skip_serializing_if = "Route::is_direct")]
    pub route: Route,
    /// A batch slot's fee tier (`BATCH_TIERS`): its fee is its share of a batch of this many.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<u8>,
    /// Unix seconds: the quote's end, and the `expiry` every action of the submission binds.
    pub deadline: String,
    /// The plaintext size class of the submission.
    pub size_class: usize,
    pub transport: String,
    pub submission_key: String,
    pub network_cost: super::quote::NetworkCost,
    pub signature: String,
}

impl Quote {
    pub fn fee(&self) -> Result<U256> {
        Ok(self.fee.parse()?)
    }
    pub fn deadline(&self) -> Result<u64> {
        Ok(self.deadline.parse()?)
    }
    pub fn fee_position(&self) -> U256 {
        U256::from_be_bytes(self.fee_position.0)
    }
    /// The bytes the signature covers: the quote's JSON with an empty signature.
    pub fn signing_bytes(&self) -> Result<Vec<u8>> {
        let mut quote = self.clone();
        quote.signature.clear();
        Ok(serde_json::to_vec(&quote)?)
    }
    /// The quote signer's EIP-712 signature over `signing_bytes` (`quote::signing`).
    pub fn verify_signature(&self, quote_key: &[u8]) -> Result<()> {
        ensure!(self.signature.len() == 132, "Invalid quote shape");
        super::quote::verify(quote_key, &self.signing_bytes()?, &self.signature)
    }
}

/// The JSON of a frame.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Submission {
    /// The quote exactly as issued: it must equal the one beside the envelope.
    pub quote: Quote,
    pub request: Request,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub quote_id: String,
    /// Byte lengths of the attachments, in frame order.
    pub attachments: Vec<usize>,
    /// One transact; or, for a consolidation, the transact that pays its fee and then the
    /// consolidation.
    pub actions: Vec<Action>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Transact(Transact),
    Consolidate(Consolidate),
}

/// `SealPool.transact(proof, pv, recipient, relayer, fee, actionHash, memoHash, hint, expiry)`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Transact {
    /// Attachment index of the proof bytes.
    pub proof: usize,
    /// Attachment index of the memo.
    pub memo: usize,
    pub pv: Vec<u32>,
    pub recipient: Address,
    pub relayer: Address,
    pub fee: String,
    pub action_hash: B256,
    pub memo_hash: B256,
    pub hint: B256,
    pub expiry: String,
    /// The new note's owner, bound by a conversion proof's action hash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversion_precommitment: Option<B256>,
}

/// `SealPool.consolidate(proof, pv, relayer, memoHash, hint, expiry)`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Consolidate {
    pub proof: usize,
    pub memo: usize,
    pub pv: Vec<u32>,
    pub relayer: Address,
    pub memo_hash: B256,
    pub hint: B256,
    pub expiry: String,
}

impl Transact {
    pub fn context(&self) -> Result<Context> {
        Ok(Context {
            recipient: self.recipient,
            relayer: self.relayer,
            fee: self.fee.parse()?,
            action_hash: self.action_hash,
            memo_hash: self.memo_hash,
            hint: self.hint,
            expiry: self.expiry.parse()?,
        })
    }
}

impl Consolidate {
    pub fn context(&self) -> Result<Context> {
        Ok(Context {
            recipient: Address::ZERO,
            relayer: self.relayer,
            fee: U256::ZERO,
            action_hash: B256::ZERO,
            memo_hash: self.memo_hash,
            hint: self.hint,
            expiry: self.expiry.parse()?,
        })
    }
}

/// A frame: the submission JSON and its attachments, zero-padded to `class` bytes. Clients build
/// frames; the relayer's tests build them as clients do.
#[cfg_attr(not(test), allow(dead_code))]
pub fn frame(json: &[u8], attachments: &[&[u8]], class: usize) -> Result<Vec<u8>> {
    ensure!(
        json.len() <= MAX_JSON_BYTES && CLASS_BYTES.contains(&class),
        "Invalid frame"
    );
    let mut out = Vec::with_capacity(class);
    out.extend_from_slice(&u32::try_from(json.len())?.to_be_bytes());
    out.extend_from_slice(json);
    for attachment in attachments {
        out.extend_from_slice(attachment);
    }
    ensure!(
        out.len() <= class,
        "Submission too large for its size class"
    );
    out.resize(class, 0);
    Ok(out)
}

/// A checked frame: its submission and attachments.
pub struct Unframed<'a> {
    pub submission: Submission,
    pub attachments: Vec<&'a [u8]>,
}

/// Reads a frame: one of the size classes, the operation's own, with zero padding.
pub fn unframe(plaintext: &[u8]) -> Result<Unframed<'_>> {
    ensure!(CLASS_BYTES.contains(&plaintext.len()), "Not a size class");
    let length = u32::from_be_bytes(plaintext[..4].try_into().expect("4 bytes")) as usize;
    ensure!(length <= MAX_JSON_BYTES, "Submission JSON too large");
    let json = &plaintext[4..4 + length];
    let submission: Submission = crate::transport::wire::parse(json, MAX_JSON_BYTES)?;
    ensure!(
        class_of(&submission.quote.operation, submission.quote.route) == plaintext.len(),
        "Submission is not in its operation's size class"
    );
    let mut at = 4 + length;
    let mut attachments = Vec::with_capacity(submission.request.attachments.len());
    for size in &submission.request.attachments {
        let end = at
            .checked_add(*size)
            .filter(|end| *end <= plaintext.len())
            .ok_or_else(|| anyhow::anyhow!("Attachments overrun the frame"))?;
        attachments.push(&plaintext[at..end]);
        at = end;
    }
    ensure!(
        plaintext[at..].iter().all(|b| *b == 0),
        "Invalid submission padding"
    );
    Ok(Unframed {
        submission,
        attachments,
    })
}

/// The sealed submission beside its quote in `POST /relay/submit`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
    /// [`ENVELOPE_FORMAT`].
    pub version: u8,
    /// X-Wing (`xwing::SUITE`).
    pub suite: u8,
    /// `0x` and the 1,120-byte KEM ciphertext in hex.
    pub kem_ciphertext: String,
    /// `0x` and the 12-byte nonce in hex.
    pub nonce: String,
    /// The sealed frame and its 16-byte tag, in standard base64 with padding.
    pub ciphertext: String,
}

/// `POST /relay/submit`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Enqueue {
    pub quote: Quote,
    pub envelope: Envelope,
}

impl Envelope {
    /// The KEM ciphertext, nonce and sealed bytes, or [`WireError::UnsupportedFormat`] for any
    /// other format.
    pub fn parts(&self) -> Result<(Vec<u8>, [u8; 12], Vec<u8>)> {
        use base64::Engine as _;
        if self.version != ENVELOPE_FORMAT {
            bail!(WireError::UnsupportedFormat);
        }
        ensure!(
            self.suite == crate::xwing::SUITE
                && self.ciphertext.len() <= (CLASS_BYTES[1] + 16).div_ceil(3) * 4,
            WireError::Invalid
        );
        let hex = |text: &str, bytes: usize| -> Result<Vec<u8>> {
            let raw = text
                .strip_prefix("0x")
                .ok_or_else(|| anyhow::anyhow!(WireError::Invalid))?;
            crate::xwing::lower_hex(raw, bytes)
        };
        let sealed = base64::engine::general_purpose::STANDARD
            .decode(&self.ciphertext)
            .map_err(|_| anyhow::anyhow!(WireError::Invalid))?;
        ensure!(
            CLASS_BYTES.iter().any(|class| sealed.len() == class + 16),
            WireError::Invalid
        );
        Ok((
            hex(&self.kem_ciphertext, crate::xwing::CIPHERTEXT_BYTES)?,
            hex(&self.nonce, 12)?.try_into().expect("twelve bytes"),
            sealed,
        ))
    }
}

/// A memo's own checks (SPEC §4.13): its length, its format byte and its hash.
pub fn check_memo(memo: &[u8], memo_hash: B256) -> Result<()> {
    ensure!(
        memo.len() == MEMO_BYTES && memo[0] == MEMO_FORMAT,
        "Invalid memo"
    );
    ensure!(keccak256(memo) == memo_hash, "Memo does not match its hash");
    Ok(())
}

/// One checked action, ready to be encoded and submitted.
pub enum Checked<'a> {
    Transact {
        values: TransactValues,
        context: Context,
        proof: &'a [u8],
        memo: &'a [u8],
        conversion: Option<Conversion>,
    },
    Consolidate {
        values: ConsolidateValues,
        context: Context,
        proof: &'a [u8],
        memo: &'a [u8],
    },
}

pub struct Conversion {
    pub to_position: U256,
    pub owner_precommitment: B256,
}

impl Conversion {
    fn checked(
        deployment: &Deployment,
        values: &TransactValues,
        context: &Context,
        owner_precommitment: B256,
    ) -> Result<Self> {
        let adapter = deployment
            .convert_adapter
            .ok_or(WireError::UnsupportedOperation)?;
        let to_position = values.position() ^ (U256::from(1) << 160);
        stark::position_parts(to_position)?;
        let action_hash = keccak256(
            (
                keccak256("pq3.convert"),
                U256::from(deployment.chain_id),
                adapter,
                to_position,
                owner_precommitment,
            )
                .abi_encode(),
        );
        ensure!(
            context.recipient == adapter && context.action_hash == action_hash,
            "Conversion differs from the proven action"
        );
        Ok(Self {
            to_position,
            owner_precommitment,
        })
    }
}

impl Checked<'_> {
    pub fn root(&self) -> B256 {
        match self {
            Self::Transact { values, .. } => values.root(),
            Self::Consolidate { values, .. } => values.root(),
        }
    }
    pub fn nullifiers(&self) -> Vec<B256> {
        match self {
            Self::Transact { values, .. } => values.nullifiers().to_vec(),
            Self::Consolidate { values, .. } => values.nullifiers().to_vec(),
        }
    }
    pub fn memo(&self) -> (B256, &[u8]) {
        match self {
            Self::Transact { context, memo, .. } | Self::Consolidate { context, memo, .. } => {
                (context.memo_hash, memo)
            }
        }
    }
}

/// Where the relayer's checks of a submission start from: the deployment and its own address.
pub struct Deployment {
    pub chain_id: u64,
    pub pool: Address,
    pub relayer: Address,
    pub convert_adapter: Option<Address>,
}

/// Checks a submission against its quote, statelessly: the actions the operation needs, each
/// action's context, scope, memo and proof, and the fee. What needs the pool's state (a committed
/// root, unspent nullifiers, the payout) is the caller's and the simulation's.
pub fn check<'a>(
    unframed: &Unframed<'a>,
    deployment: &Deployment,
    verify: bool,
) -> Result<Vec<Checked<'a>>> {
    let quote = &unframed.submission.quote;
    let request = &unframed.submission.request;
    ensure!(request.quote_id == quote.id, "Wrong quote reference");
    ensure!(
        quote.relayer == deployment.relayer
            && quote.pool == deployment.pool
            && quote.chain_id == deployment.chain_id.to_string(),
        "Quote is for another relayer"
    );
    let expiry = quote.deadline()?;
    let attachment = |index: usize| -> Result<&'a [u8]> {
        unframed
            .attachments
            .get(index)
            .copied()
            .ok_or_else(|| anyhow::anyhow!("Missing attachment"))
    };
    // Each attachment is used once.
    let mut used = vec![false; unframed.attachments.len()];
    let mut take = |index: usize| -> Result<&'a [u8]> {
        let bytes = attachment(index)?;
        ensure!(
            !std::mem::replace(&mut used[index], true),
            "Attachment reused"
        );
        Ok(bytes)
    };
    let kinds: Vec<&str> = request
        .actions
        .iter()
        .map(|a| match a {
            Action::Transact(_) => "transact",
            Action::Consolidate(_) => "consolidate",
        })
        .collect();
    let batch = quote.route == Route::Batch;
    if batch && !BATCH_OPERATIONS.contains(&quote.operation.as_str()) {
        bail!(WireError::UnsupportedOperation);
    }
    let expected: &[&str] = match quote.operation.as_str() {
        "withdraw" | "transfer" | "convert" => &["transact"],
        "consolidate" => &["transact", "consolidate"],
        _ => bail!(WireError::UnsupportedOperation),
    };
    ensure!(kinds == expected, "Wrong actions for the operation");
    let mut checked = Vec::new();
    for action in &request.actions {
        match action {
            Action::Transact(t) => {
                let context = t.context()?;
                let values = TransactValues::new(t.pv.clone())?;
                let proof = take(t.proof)?;
                let memo = take(t.memo)?;
                let bound = if batch {
                    MAX_BATCH_PROOF_BYTES
                } else {
                    MAX_PROOF_BYTES
                };
                ensure!(proof.len() <= bound, "Proof too large");
                check_memo(memo, t.memo_hash)?;
                values.check(deployment.chain_id, deployment.pool, &context)?;
                ensure!(
                    context.expiry == expiry && context.relayer == deployment.relayer,
                    "Action differs from its quote"
                );
                let conversion = match (quote.operation.as_str(), t.conversion_precommitment) {
                    // A batch slot binds the batch tag and nothing else: `seal-stark batch-check`
                    // verifies its proof against it.
                    (_, None) if batch && context.action_hash == BATCH_TAG => None,
                    _ if batch => bail!("A batch slot binds the batch tag"),
                    ("convert", Some(pre)) => {
                        Some(Conversion::checked(deployment, &values, &context, pre)?)
                    }
                    ("convert", None) => bail!("Missing conversion precommitment"),
                    (_, None) if context.action_hash.is_zero() => None,
                    _ => bail!("Unexpected adapter action"),
                };
                check_fee(quote, &values, &context)?;
                if verify && !batch {
                    values.verify(proof)?;
                }
                checked.push(Checked::Transact {
                    values,
                    context,
                    proof,
                    memo,
                    conversion,
                });
            }
            Action::Consolidate(c) => {
                let context = c.context()?;
                let values = ConsolidateValues::new(c.pv.clone())?;
                let proof = take(c.proof)?;
                let memo = take(c.memo)?;
                ensure!(proof.len() <= MAX_PROOF_BYTES, "Proof too large");
                check_memo(memo, c.memo_hash)?;
                values.check(deployment.chain_id, deployment.pool, &context)?;
                ensure!(
                    context.expiry == expiry && context.relayer == deployment.relayer,
                    "Action differs from its quote"
                );
                if verify {
                    values.verify(proof)?;
                }
                checked.push(Checked::Consolidate {
                    values,
                    context,
                    proof,
                    memo,
                });
            }
        }
    }
    ensure!(used.iter().all(|u| *u), "Unused attachment");
    let mut nullifiers = std::collections::BTreeSet::new();
    ensure!(
        checked
            .iter()
            .flat_map(Checked::nullifiers)
            .all(|n| nullifiers.insert(n)),
        "Duplicate nullifier"
    );
    Ok(checked)
}

/// The fee rule of the quote's operation:
/// * Withdrawals and conversions: a public output in the fee's position, and `ctx.fee` the quoted fee in token
///   units, paid to the relayer by the pool;
/// * `transfer`, and the paying transact of `consolidate`: no public output and no public fee;
///   output 2 is the quote's fee note (`noteCommitment(feePosition, fee, feeNote.pre)`),
///   recomputed here from the quote alone and never asked of an RPC.
fn check_fee(quote: &Quote, values: &TransactValues, context: &Context) -> Result<()> {
    let fee = quote.fee()?;
    let paid = match (quote.operation.as_str(), &quote.fee_note) {
        ("withdraw" | "convert", None) => {
            ensure!(
                !values.public_out().is_zero()
                    && values.position() == quote.fee_position()
                    && !context.recipient.is_zero(),
                "Payout differs from its quote"
            );
            context.fee == fee
        }
        ("transfer" | "consolidate", Some(note)) => {
            ensure!(
                values.public_out().is_zero() && context.fee.is_zero(),
                "A transfer pays no public fee"
            );
            values.commitments()[2]
                == stark::note_commitment(note.pre, quote.fee_position(), u128::try_from(fee)?)?
        }
        _ => bail!("Quote has the wrong fee form"),
    };
    ensure!(paid, "Fee differs from the quote");
    Ok(())
}
