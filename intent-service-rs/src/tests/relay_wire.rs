//! The relayer's wire contract on the hash-based pool (`domain::relay`), as vectors.
//!
//! Every message of the contract is built here from the relayer's own types under a fixed
//! deployment, fixed keys and a fixed clock, checked by the same functions that check live
//! traffic, and compared with the files in `scripts/tests/fixtures/relayer-wire/hash-based/`.
//! `types.ts` there describes them, and `scripts/tests/unit/relayer-wire.test.ts` type-checks
//! every file against it, so a change of format fails one side or the other. After a deliberate
//! change, regenerate them with `SEAL_UPDATE_WIRE_FIXTURES=1`, run `just format`, and keep the TS
//! test passing. The comparison is of JSON values, so formatting does not matter.
//!
//! The proofs in the vectors are placeholders (one word repeated) of the post-regeneration sizes
//! (about 154 KB for a transact proof, 164 KB for a consolidation): the wire carries them as opaque
//! bytes, and the
//! relayer's native verifier is tested on real proofs in `domain::stark` and on the Anvil fork.
//! Everything else is consistent: each action's public values bind its context and the pool's
//! scope, each memo hashes to its `memoHash`, and each fee note is the quote's.

use super::super::{
    crypto,
    domain::{
        abi::SealPool,
        quote::{self, NetworkCost},
        relay::{self, Action, Deployment, Enqueue, Envelope, FeeNote, Quote, Submission},
        stark::{self, Context, FeeKey},
    },
};
use alloy::{
    primitives::{Address, B256, U256, keccak256},
    signers::local::Secp256k1Signer,
    sol_types::SolEvent,
};
use base64::Engine as _;
use serde_json::{Value, json};
use std::{collections::BTreeMap, env, fs, path::PathBuf};

const UPDATE: &str = "SEAL_UPDATE_WIRE_FIXTURES";
/// The clock of the vectors, in Unix seconds.
const NOW: u64 = 1_800_000_000;
const TIMEOUT: u64 = 600;
const QUOTE_KEY: [u8; 32] = [7; 32];
const SUBMISSION_SEED: [u8; 32] = [9; 32];
const EXECUTOR_KEY: [u8; 32] = [0x5e; 32];
const FEE_SPEND_KEY: [u32; 8] = [11, 22, 33, 44, 55, 66, 77, 88];
pub(crate) const CHAIN_ID: u64 = 31337;
pub(crate) const POOL: &str = "0x5eA1000000000000000000000000000000000001";
const USDC: &str = "0x5eA1000000000000000000000000000000000101";
const RFQ_ADAPTER: &str = "0x5ea10000000000000000000000000000000000a0";
const RECIPIENT: &str = "0x00000000000000000000000000000000000B0b00";
/// The intent book's adapter and the solver that fills its market swaps.
const ADAPTER: &str = "0x5eA1000000000000000000000000000000000a0a";
const SOLVER: &str = "0x5eA1000000000000000000000000000000000505";
/// The pool's first block in the history vector.
const FROM_BLOCK: u64 = 21_000_000;
/// Placeholder proof sizes.
const TRANSACT_PROOF_BYTES: usize = 154_000;
const CONSOLIDATE_PROOF_BYTES: usize = 164_000;
const INTENT_PROOF_BYTES: usize = 256;
/// `commitRoot`'s measured 1,028,501 gas with the 15% allowance.
const ROOT_COMMIT_GAS: u64 = 1_182_777;

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../scripts/tests/fixtures/relayer-wire/hash-based")
}

/// Deterministic bytes: a keccak stream of `name`.
fn stream(name: &str, len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(len + 32);
    let mut block = 0u32;
    while out.len() < len {
        out.extend_from_slice(keccak256(format!("seal.relayer-wire:{name}:{block}")).as_slice());
        block += 1;
    }
    out.truncate(len);
    out
}
/// A placeholder proof: one keccak word of `name` repeated to `len` bytes.
fn placeholder(name: &str, len: usize) -> Vec<u8> {
    keccak256(format!("seal.relayer-wire:{name}"))
        .iter()
        .copied()
        .cycle()
        .take(len)
        .collect()
}
/// A placeholder batch client proof: postcard's `ClientProof` ends with its public values, 124 of
/// them, each four little-endian bytes in Montgomery form (`x·2³² mod p`).
pub(crate) fn batch_proof(name: &str, pv: &[u32]) -> Vec<u8> {
    let mut proof = placeholder(&format!("{name}:batch-proof"), 4096);
    proof.push(124);
    for value in pv {
        let monty = ((u64::from(*value) << 32) % 0x7f00_0001) as u32;
        proof.extend(monty.to_le_bytes());
    }
    proof
}
fn word(name: &str) -> B256 {
    B256::from_slice(&stream(name, 32))
}
fn fixed_hex(name: &str) -> String {
    hex::encode(stream(name, 32))
}
/// The public values carry BLAKE3 as sixteen little-endian 16-bit limbs.
fn digest(name: &str) -> Vec<u32> {
    limbs_of_word(word(name))
}
fn limbs_of_word(word: B256) -> Vec<u32> {
    word.0
        .chunks_exact(2)
        .map(|c| u32::from(u16::from_le_bytes(c.try_into().unwrap())))
        .collect()
}
fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}
fn position(token: Address, mode: u8) -> U256 {
    U256::from_be_bytes(token.into_word().0) | (U256::from(mode) << 160)
}
fn position_word(position: U256) -> B256 {
    B256::from(position.to_be_bytes::<32>())
}

struct Vectors {
    pool: Address,
    executor: Secp256k1Signer,
    fee_key: FeeKey,
    submission: crypto::SubmissionKeys,
    eth: U256,
    usdc: U256,
    usdc_aave: U256,
}

impl Vectors {
    fn new() -> Self {
        let usdc: Address = USDC.parse().unwrap();
        Self {
            pool: POOL.parse().unwrap(),
            executor: Secp256k1Signer::from_slice(&EXECUTOR_KEY).unwrap(),
            fee_key: FeeKey::new(&FEE_SPEND_KEY).unwrap(),
            submission: crypto::SubmissionKeys::new(&SUBMISSION_SEED),
            eth: U256::ZERO,
            usdc: position(usdc, 0),
            usdc_aave: position(usdc, 1),
        }
    }
    fn relayer(&self) -> Address {
        self.executor.address()
    }
    fn deployment(&self) -> Deployment {
        Deployment {
            chain_id: CHAIN_ID,
            pool: self.pool,
            relayer: self.relayer(),
            convert_adapter: None,
        }
    }
    fn submission_key(&self) -> String {
        format!("0x{}", hex::encode(self.submission.public().as_bytes()))
    }

    /// A quote as the relayer issues it, signed.
    fn quote(&self, operation: &str, fee_position: U256, fee: &str, gas: u64) -> Quote {
        let id = fixed_hex(&format!("quote-{operation}"));
        let note = (operation != "withdraw").then(|| FeeNote {
            pre: self.fee_key.pre(&id),
        });
        let price = 2_000_000_000u64; // 2 gwei
        let execution = U256::from(gas) * U256::from(price);
        let mut quote = Quote {
            id,
            operation: operation.into(),
            chain_id: CHAIN_ID.to_string(),
            pool: self.pool,
            relayer: self.relayer(),
            fee_position: position_word(fee_position),
            fee: fee.into(),
            fee_note: note,
            new_root: false,
            route: relay::Route::Direct,
            tier: None,
            deadline: (NOW + TIMEOUT).to_string(),
            size_class: relay::class_of(operation, relay::Route::Direct),
            transport: "private-queue".into(),
            submission_key: self.submission_key(),
            network_cost: NetworkCost {
                usdc_amount: Some("27000".into()),
                estimated_usdc: None,
                fee_token_amount: Some(fee.into()),
                price_source: Some("chainlink".into()),
                price_updated_at: Some(NOW - 30),
                execution_wei: execution.to_string(),
                l1_data_wei: "0".into(),
                operator_wei: "0".into(),
                total_wei: execution.to_string(),
                block_number: FROM_BLOCK + 500,
                block_hash: format!("0x{}", fixed_hex("head")),
                pricing: "profitable".into(),
                price_headroom_bps: 1000,
                service_markup_bps: 1000,
                service_wei: (execution / U256::from(10)).to_string(),
                minimum_usd_micros: 0,
                minimum_profit_wei: "0".into(),
                gas: Some(gas),
                claim_wei: Some("0".into()),
                gas_source: Some("measured".into()),
                gas_variant: None,
                gas_price_wei: Some(price.to_string()),
                next_base_fee_wei: Some("1500000000".into()),
                priority_fee_wei: Some("500000000".into()),
                gas_price_source: Some("local".into()),
            },
            signature: String::new(),
        };
        quote.signature = quote::sign(&QUOTE_KEY, &quote.signing_bytes().unwrap()).unwrap();
        quote
    }

    /// A quote asked with `newRoot`: its one fee and its gas also price the inline commit.
    fn quote_new_root(&self, operation: &str, fee_position: U256, fee: &str, gas: u64) -> Quote {
        let mut quote = self.quote(operation, fee_position, fee, gas + ROOT_COMMIT_GAS);
        quote.id = fixed_hex(&format!("quote-{operation}-new-root"));
        if quote.fee_note.is_some() {
            quote.fee_note = Some(FeeNote {
                pre: self.fee_key.pre(&quote.id),
            });
        }
        quote.new_root = true;
        quote.signature = quote::sign(&QUOTE_KEY, &quote.signing_bytes().unwrap()).unwrap();
        quote
    }
}

/// The public values of a transact proof bound to `ctx`, with output 2 `fee_note` when given.
fn transact_values(
    name: &str,
    ctx: &Context,
    fee_note: Option<B256>,
    public: Option<(U256, U256)>,
    at: (u64, Address),
) -> Vec<u32> {
    let mut pv = Vec::with_capacity(stark::TRANSACT_VALUES);
    pv.extend(digest(&format!("{name}:root")));
    pv.extend(digest(&format!("{name}:nf0")));
    pv.extend(digest(&format!("{name}:nf1")));
    pv.extend(digest(&format!("{name}:cm0")));
    pv.extend(digest(&format!("{name}:cm1")));
    match fee_note {
        Some(cm) => pv.extend(limbs_of_word(cm)),
        None => pv.extend(digest(&format!("{name}:cm2"))),
    }
    let (position, shares) = public.unwrap_or_default();
    let limbs = |value: U256, bits: usize, count: usize| -> Vec<u32> {
        let mask = (U256::from(1) << bits) - U256::from(1);
        (0..count)
            .map(|i| ((value >> (bits * i)) & mask).to::<u32>())
            .collect()
    };
    pv.extend(limbs(position, 27, 6));
    pv.extend(limbs(shares, 16, 8));
    pv.extend(ctx.limbs(at.0, at.1).unwrap());
    pv.extend(stark::scope(at.0, at.1));
    pv.push(0);
    assert_eq!(pv.len(), stark::TRANSACT_VALUES);
    pv
}

/// The chain and pool a quote is for, which its proofs bind.
fn deployment_of(quote: &Quote) -> (u64, Address) {
    (quote.chain_id.parse().unwrap(), quote.pool)
}

fn consolidate_values(name: &str, ctx: &Context, at: (u64, Address)) -> Vec<u32> {
    let mut pv = Vec::with_capacity(stark::CONSOLIDATE_VALUES);
    pv.extend(digest(&format!("{name}:root")));
    for i in 0..8 {
        pv.extend(digest(&format!("{name}:nf{i}")));
    }
    pv.extend(digest(&format!("{name}:cm")));
    pv.extend(ctx.limbs(at.0, at.1).unwrap());
    pv.extend(stark::scope(at.0, at.1));
    assert_eq!(pv.len(), stark::CONSOLIDATE_VALUES);
    pv
}

/// A memo: format byte 0x02 and 1,501 opaque bytes, as `clients/memo` seals them.
fn memo(name: &str) -> Vec<u8> {
    let mut memo = stream(&format!("{name}:memo"), relay::MEMO_BYTES);
    memo[0] = relay::MEMO_FORMAT;
    memo
}

/// One submission's plaintext layer: the JSON, its attachments and the frame.
pub(crate) struct Plain {
    pub(crate) submission: Submission,
    pub(crate) attachments: Vec<Vec<u8>>,
}

impl Plain {
    pub(crate) fn frame(&self) -> Vec<u8> {
        let json = serde_json::to_vec(&self.submission).unwrap();
        let attachments: Vec<&[u8]> = self.attachments.iter().map(Vec::as_slice).collect();
        relay::frame(&json, &attachments, self.submission.quote.size_class).unwrap()
    }
    fn fixture(&self) -> Value {
        json!({
            "class": self.submission.quote.size_class,
            "submission": self.submission,
            "attachments": self.attachments.iter().map(|a| b64(a)).collect::<Vec<_>>(),
        })
    }
}

/// A transact action and its attachments, appended to `attachments`.
fn transact_action(
    name: &str,
    quote: &Quote,
    relayer: Address,
    recipient: Address,
    fee: U256,
    attachments: &mut Vec<Vec<u8>>,
) -> Action {
    let memo = memo(name);
    let ctx = Context {
        recipient,
        relayer,
        fee: if quote.operation == "withdraw" {
            fee
        } else {
            U256::ZERO
        },
        // A batch slot binds the batch tag.
        action_hash: if quote.route == relay::Route::Batch {
            relay::BATCH_TAG
        } else {
            B256::ZERO
        },
        memo_hash: keccak256(&memo),
        hint: word(&format!("{name}:hint")),
        expiry: quote.deadline().unwrap(),
    };
    let fee_note = quote.fee_note.as_ref().map(|note| {
        stark::note_commitment(note.pre, quote.fee_position(), fee.to::<u128>()).unwrap()
    });
    let public = (quote.operation == "withdraw").then(|| {
        (
            quote.fee_position(),
            U256::from(100_000_000u64), // 100 USDC
        )
    });
    let pv = transact_values(name, &ctx, fee_note, public, deployment_of(quote));
    attachments.push(if quote.route == relay::Route::Batch {
        batch_proof(name, &pv)
    } else {
        placeholder(&format!("{name}:proof"), TRANSACT_PROOF_BYTES)
    });
    attachments.push(memo);
    let n = attachments.len();
    Action::Transact(relay::Transact {
        proof: n - 2,
        memo: n - 1,
        pv,
        recipient,
        relayer: ctx.relayer,
        fee: ctx.fee.to_string(),
        action_hash: ctx.action_hash,
        memo_hash: ctx.memo_hash,
        hint: ctx.hint,
        expiry: ctx.expiry.to_string(),
        conversion_precommitment: None,
    })
}

/// A submission for `quote` as a wallet builds it, on the vectors' chain and pool: consistent in
/// everything but its placeholder proofs, which tests do not verify (`worker::VERIFY_PROOFS`).
pub(crate) fn submission(name: &str, quote: &Quote, relayer: Address, recipient: Address) -> Plain {
    submission_paying(name, quote, relayer, recipient, quote.fee().unwrap())
}

/// `submission` binding `fee` (the quote's, or with its root commit) in place of the quote's.
pub(crate) fn submission_paying(
    name: &str,
    quote: &Quote,
    relayer: Address,
    recipient: Address,
    fee: U256,
) -> Plain {
    let mut attachments = Vec::new();
    let mut actions = vec![transact_action(
        name,
        quote,
        relayer,
        recipient,
        fee,
        &mut attachments,
    )];
    if quote.operation == "consolidate" {
        let memo = memo(&format!("{name}:merge"));
        let ctx = Context {
            recipient: Address::ZERO,
            relayer,
            fee: U256::ZERO,
            action_hash: B256::ZERO,
            memo_hash: keccak256(&memo),
            hint: word(&format!("{name}:merge:hint")),
            expiry: quote.deadline().unwrap(),
        };
        let pv = consolidate_values(&format!("{name}:merge"), &ctx, deployment_of(quote));
        attachments.push(placeholder(
            &format!("{name}:merge:proof"),
            CONSOLIDATE_PROOF_BYTES,
        ));
        attachments.push(memo);
        let n = attachments.len();
        actions.push(Action::Consolidate(relay::Consolidate {
            proof: n - 2,
            memo: n - 1,
            pv,
            relayer: ctx.relayer,
            memo_hash: ctx.memo_hash,
            hint: ctx.hint,
            expiry: ctx.expiry.to_string(),
        }));
    }
    Plain {
        submission: Submission {
            quote: quote.clone(),
            request: relay::Request {
                quote_id: quote.id.clone(),
                attachments: attachments.iter().map(Vec::len).collect(),
                actions,
            },
        },
        attachments,
    }
}

fn http(method: &str, path: &str, request: Option<Value>, status: u16, body: Value) -> Value {
    let mut value = json!({"request": {"method": method, "path": path}, "status": status});
    if let Some(request) = request {
        value["request"]["body"] = request;
    }
    value["body"] = body;
    value
}

fn error(code: relay::WireError) -> Value {
    json!({"error": code.code(), "message": code.message()})
}

fn log_value(block: u64, index: u64, tx: &str, log: alloy::primitives::LogData) -> Value {
    json!({
        "block": block,
        "blockHash": format!("0x{}", fixed_hex(&format!("block-{block}"))),
        "time": NOW - 3600 + (block - FROM_BLOCK) * 12,
        "transactionHash": format!("0x{}", fixed_hex(tx)),
        "transactionIndex": 0,
        "index": index,
        "topics": log.topics(),
        "data": log.data,
    })
}

/// Every vector, by file name.
fn fixtures() -> BTreeMap<String, Value> {
    let v = Vectors::new();
    let deployment = v.deployment();
    let mut out = BTreeMap::new();
    let recipient: Address = RECIPIENT.parse().unwrap();

    // Discovery.
    let signer = quote::signing::signer(&QUOTE_KEY).unwrap().address();
    let positions = [
        (v.eth, Address::ZERO, 0, "ETH", 18),
        (v.usdc, USDC.parse().unwrap(), 0, "USDC", 6),
        (v.usdc_aave, USDC.parse().unwrap(), 1, "USDC", 6),
    ];
    out.insert(
        "info".into(),
        http(
            "GET",
            "/relay/info",
            None,
            200,
            json!({
                "stack": "hash-based",
                "chainId": CHAIN_ID.to_string(),
                "pool": v.pool,
                "relayer": v.relayer(),
                "transport": "private-queue",
                "submissionKey": v.submission_key(),
                "envelopeFormat": relay::ENVELOPE_FORMAT,
                "sizeClasses": relay::CLASS_BYTES,
                "maxBodyBytes": crate::transport::wire::MAX_BODY,
                "operations": relay::OPERATIONS,
                "positions": positions.iter().map(|(id, token, mode, symbol, decimals)| json!({
                    "id": position_word(*id), "token": token, "mode": mode,
                    "symbol": symbol, "decimals": decimals,
                })).collect::<Vec<_>>(),
                "defaultTimeoutSeconds": TIMEOUT,
                "maxTimeoutSeconds": quote::MAX_RELAYED_SECONDS,
                "memos": {"bytes": relay::MEMO_BYTES, "provisionalSeconds": 3600},
                "history": {
                    "fromBlock": FROM_BLOCK,
                    "tip": {"block": FROM_BLOCK + 300, "timestamp": NOW, "leaves": 5},
                },
                "mode": "profitable",
                "quoteSigner": {
                    "address": signer,
                    "certificate": quote::signing::certificate(&v.executor, signer).unwrap(),
                    "scheme": "eip712",
                },
            }),
        ),
    );

    // Quotes.
    let withdraw = v.quote("withdraw", v.usdc, "250000", 4_500_000);
    let transfer = v.quote("transfer", v.usdc, "250000", 4_500_000);
    let consolidate = v.quote("consolidate", v.eth, "120000000000000", 9_100_000);
    // Notes newer than every committed root: the fee prices the inline commit too.
    let transfer_new_root = v.quote_new_root("transfer", v.usdc, "315700", 4_500_000);
    for (name, quote) in [
        ("withdraw", &withdraw),
        ("transfer", &transfer),
        ("consolidate", &consolidate),
        ("transfer-new-root", &transfer_new_root),
    ] {
        let request = relay::QuoteRequest {
            operation: quote.operation.clone(),
            fee_position: quote.fee_position,
            timeout_seconds: Some(TIMEOUT),
            new_root: quote.new_root,
            route: quote.route,
        };
        out.insert(
            format!("quote-{name}"),
            http(
                "POST",
                "/relay/quote",
                Some(json!(request)),
                200,
                json!(quote),
            ),
        );
    }
    out.insert(
        "quote-refused-fee-asset".into(),
        http(
            "POST",
            "/relay/quote",
            Some(json!({"operation": "settle", "feeAsset": USDC})),
            400,
            error(relay::WireError::UnsupportedFormat),
        ),
    );
    out.insert(
        "quote-refused-operation".into(),
        http(
            "POST",
            "/relay/quote",
            Some(json!({"operation": "swap", "feePosition": position_word(v.usdc)})),
            400,
            error(relay::WireError::UnsupportedOperation),
        ),
    );

    // Submissions: the plaintext layer.
    let plains = [
        (
            "withdraw",
            submission("withdraw", &withdraw, v.relayer(), recipient),
        ),
        (
            "pending-payment",
            submission("pending-payment", &transfer, v.relayer(), Address::ZERO),
        ),
        (
            "direct-payment",
            submission("direct-payment", &transfer, v.relayer(), Address::ZERO),
        ),
        (
            "consolidate",
            submission("consolidate", &consolidate, v.relayer(), Address::ZERO),
        ),
    ];
    for (name, plain) in &plains {
        // Each passes the relayer's checks.
        let frame = plain.frame();
        let unframed = relay::unframe(&frame).unwrap();
        relay::check(&unframed, &deployment, false).unwrap();
        out.insert(format!("submission-{name}"), plain.fixture());
    }

    // The sealed submission and the answers to it.
    let withdraw_plain = &plains[0].1;
    let id = crypto::id_hash(&withdraw.id).unwrap();
    let aad = format!(
        "seal.relay-intent:{}:{}:{}",
        hex::encode(id),
        CHAIN_ID,
        POOL.to_lowercase()
    );
    let (kem, nonce, sealed) = crypto::seal_parts_deterministic(
        v.submission.public(),
        aad.as_bytes(),
        &withdraw_plain.frame(),
        &[3; 32],
    )
    .unwrap();
    let enqueue = Enqueue {
        quote: withdraw.clone(),
        envelope: Envelope {
            version: relay::ENVELOPE_FORMAT,
            suite: crate::xwing::SUITE,
            kem_ciphertext: format!("0x{}", hex::encode(kem)),
            nonce: format!("0x{}", hex::encode(nonce)),
            ciphertext: b64(&sealed),
        },
    };
    let opened = v
        .submission
        .open_relay(aad.as_bytes(), &enqueue.envelope)
        .unwrap();
    assert_eq!(opened, withdraw_plain.frame());
    let body = serde_json::to_vec(&enqueue).unwrap();
    assert!(body.len() <= crate::transport::wire::MAX_BODY);
    let progress = |stages: &[&str]| {
        json!({
            "stage": stages.last().unwrap(),
            "revision": stages.len(),
            "updatedAt": NOW,
            "attempt": 1,
            "history": stages.iter().enumerate().map(|(i, stage)| json!({
                "stage": stage, "at": NOW, "revision": i + 1,
            })).collect::<Vec<_>>(),
        })
    };
    let broadcast = [
        "received",
        "processing",
        "picked_up",
        "simulating",
        "executing",
        "signed",
        "broadcast",
    ];
    let tx = format!("0x{}", fixed_hex("tx-withdraw"));
    let mut sealed_fixture = http(
        "POST",
        "/relay/submit",
        Some(json!(enqueue)),
        202,
        json!({
            "state": "broadcast",
            "executionState": "broadcast",
            "progress": progress(&broadcast),
            "transactionHash": tx,
            "receipt": quote::signing::acceptance(
                &QUOTE_KEY, &withdraw.signing_bytes().unwrap(), &body, NOW,
            ).unwrap(),
        }),
    );
    sealed_fixture["vector"] = json!({
        "plaintext": "submission-withdraw",
        "submissionSeed": format!("0x{}", hex::encode(SUBMISSION_SEED)),
        "aad": aad,
    });
    out.insert("submit-withdraw".into(), sealed_fixture);
    let mut wrong_version = json!(enqueue);
    wrong_version["envelope"]["version"] = json!(3);
    wrong_version["envelope"]["ciphertext"] = json!(format!("0x{}", hex::encode(&sealed[..64])));
    out.insert(
        "submit-refused-envelope-version".into(),
        http(
            "POST",
            "/relay/submit",
            Some(wrong_version),
            400,
            error(relay::WireError::UnsupportedFormat),
        ),
    );
    out.insert(
        "submit-invalid".into(),
        http(
            "POST",
            "/relay/submit",
            Some(json!({})),
            422,
            json!({"error": "invalid_intent"}),
        ),
    );

    // Status.
    let mut confirmed = broadcast.to_vec();
    confirmed.push("confirmed");
    out.insert(
        "status-confirmed".into(),
        http(
            "GET",
            "/relay/status/{id}",
            None,
            200,
            json!({
                "state": "broadcast",
                "executionState": "confirmed",
                "progress": progress(&confirmed),
                "transactionHash": tx,
            }),
        ),
    );
    out.insert(
        "status-consolidate".into(),
        http(
            "GET",
            "/relay/status/{id}",
            None,
            200,
            json!({
                "state": "broadcast",
                "executionState": "confirmed",
                "progress": progress(&confirmed),
                "transactionHash": format!("0x{}", fixed_hex("tx-consolidate-fee")),
                "followUp": {
                    "kind": "consolidate",
                    "state": "broadcast",
                    "transactionHash": format!("0x{}", fixed_hex("tx-consolidate")),
                },
            }),
        ),
    );
    out.insert(
        "status-unknown".into(),
        http(
            "GET",
            "/relay/status/{id}",
            None,
            200,
            json!({"state": "unknown"}),
        ),
    );

    // Memos.
    let stored = memo("pending-payment");
    let stored_hash = keccak256(&stored);
    out.insert(
        "memo-put".into(),
        json!({
            "request": {"method": "PUT", "path": format!("/memos/{stored_hash}"),
                        "contentType": "application/octet-stream", "bodyBase64": b64(&stored)},
            "status": 201,
            "body": {"memoHash": stored_hash, "backed": false, "expiresAt": NOW + 3600},
        }),
    );
    out.insert(
        "memo-put-backed".into(),
        json!({
            "request": {"method": "PUT", "path": format!("/memos/{stored_hash}"),
                        "contentType": "application/octet-stream", "bodyBase64": b64(&stored)},
            "status": 200,
            "body": {"memoHash": stored_hash, "backed": true, "expiresAt": null},
        }),
    );
    let mut wrong = stored.clone();
    wrong[1] ^= 1;
    out.insert(
        "memo-put-mismatch".into(),
        json!({
            "request": {"method": "PUT", "path": format!("/memos/{stored_hash}"),
                        "contentType": "application/octet-stream", "bodyBase64": b64(&wrong)},
            "status": 400,
            "body": {"error": "memo_mismatch", "message": "The memo is 1,502 bytes, format 0x02, and hashes to the memoHash in its path."},
        }),
    );
    out.insert(
        "memo-get".into(),
        json!({
            "request": {"method": "GET", "path": format!("/memos/{stored_hash}")},
            "status": 200,
            "contentType": "application/octet-stream",
            "bodyBase64": b64(&stored),
        }),
    );
    out.insert(
        "memo-get-missing".into(),
        http(
            "GET",
            &format!("/memos/{}", word("missing")),
            None,
            404,
            json!({"error": "memo_not_found"}),
        ),
    );
    let consolidated = memo("consolidate:merge");
    out.insert(
        "memo-feed".into(),
        http(
            "GET",
            "/memos/feed?after=0&limit=2",
            None,
            200,
            json!({
                "entries": [
                    {"sequence": 1, "memoHash": stored_hash, "block": FROM_BLOCK + 10, "memo": b64(&stored)},
                    {"sequence": 2, "memoHash": keccak256(&consolidated), "block": FROM_BLOCK + 12, "memo": b64(&consolidated)},
                ],
                "next": 2,
                "hasMore": false,
                "head": 2,
            }),
        ),
    );

    // History: the pool's raw logs, as the chain has them.
    let digest_word = |name: &str| B256::from_slice(&stream(name, 32));
    let deposit = SealPool::Deposit {
        positionId: v.usdc,
        commitment: digest_word("deposit:cm"),
        index: U256::from(0),
        amount: U256::from(150_000_000u64),
        shares: U256::from(150_000_000u64),
        hint: digest_word("deposit:hint"),
    };
    let committed = SealPool::RootCommitted {
        root: digest_word("root:1"),
        leaves: U256::from(1),
    };
    let transacted = SealPool::Transact {
        nf0: digest_word("pending-payment:nf0"),
        nf1: digest_word("pending-payment:nf1"),
        cm0: digest_word("pending-payment:cm0"),
        cm1: digest_word("pending-payment:cm1"),
        cm2: digest_word("pending-payment:cm2"),
        firstIndex: U256::from(1),
        memoHash: stored_hash,
        hint: word("pending-payment:hint"),
    };
    let merged = SealPool::Consolidate {
        nf: std::array::from_fn(|i| digest_word(&format!("consolidate:nf{i}"))),
        cm: digest_word("consolidate:cm"),
        index: U256::from(4),
        memoHash: keccak256(&consolidated),
        hint: word("consolidate:merge:hint"),
    };
    out.insert(
        "history-logs".into(),
        http(
            "GET",
            "/history/logs?after=0&limit=1000",
            None,
            200,
            json!({
                "fromBlock": FROM_BLOCK,
                "through": FROM_BLOCK + 64,
                "hash": format!("0x{}", fixed_hex(&format!("block-{}", FROM_BLOCK + 64))),
                "logs": [
                    log_value(FROM_BLOCK + 2, 0, "tx-deposit", deposit.encode_log_data()),
                    log_value(FROM_BLOCK + 4, 0, "tx-commit", committed.encode_log_data()),
                    log_value(FROM_BLOCK + 10, 0, "tx-transfer", transacted.encode_log_data()),
                    log_value(FROM_BLOCK + 12, 0, "tx-consolidate", merged.encode_log_data()),
                ],
                "next": null,
                "chainId": CHAIN_ID.to_string(),
                "pool": v.pool,
            }),
        ),
    );

    deposits(&v, &mut out);
    rfq_fixtures(&v, &mut out);
    intent_fixtures(&v, &mut out);

    // Routes outside the relay API.
    out.insert(
        "archive-refused".into(),
        http(
            "GET",
            "/archive/feed",
            None,
            410,
            error(relay::WireError::UnsupportedFormat),
        ),
    );
    out
}

const DEPOSIT_ADAPTER: &str = "0x5eA1000000000000000000000000000000000dad";
const DEPOSIT_FACTORY: &str = "0x16B98e487d36b5B2839eD9a14c8D83055CDC0f7f";

#[test]
fn conversion_binds_the_adapter_and_the_new_note() {
    use alloy::sol_types::SolValue;

    let v = Vectors::new();
    let adapter = Address::with_last_byte(0xca);
    let pre = word("converted note");
    let quote = v.quote("withdraw", v.usdc, "100", 6_000_000);
    let mut plain = submission("convert", &quote, v.relayer(), adapter);
    plain.submission.quote.operation = "convert".into();
    let Action::Transact(action) = &mut plain.submission.request.actions[0] else {
        panic!("Expected one transact");
    };
    action.conversion_precommitment = Some(pre);
    action.action_hash = keccak256(
        (
            keccak256("pq3.convert"),
            U256::from(CHAIN_ID),
            adapter,
            v.usdc_aave,
            pre,
        )
            .abi_encode(),
    );
    let ctx = action.context().unwrap();
    action.pv = transact_values(
        "convert",
        &ctx,
        None,
        Some((v.usdc, U256::from(500))),
        (CHAIN_ID, v.pool),
    );
    let deployment = Deployment {
        convert_adapter: Some(adapter),
        ..v.deployment()
    };
    let check = |plain: &Plain| {
        let frame = plain.frame();
        let unframed = relay::unframe(&frame).unwrap();
        relay::check(&unframed, &deployment, false).is_ok()
    };
    assert!(check(&plain));
    let Action::Transact(action) = &mut plain.submission.request.actions[0] else {
        panic!("Expected one transact");
    };
    action.conversion_precommitment = Some(word("another note"));
    assert!(!check(&plain));
}

/// Sponsored deposits through `DepositAdapter` and deposit addresses of
/// `SealDepositAddressFactory`: USDC into Aave, owned by the key `0x11…11`.
fn deposits(v: &Vectors, out: &mut BTreeMap<String, Value>) {
    use super::super::{
        domain::{deposit, deposit_address},
        storage::{deposit_addresses as watched, sponsored_deposits as jobs},
    };
    let adapter: Address = DEPOSIT_ADAPTER.parse().unwrap();
    let usdc: Address = USDC.parse().unwrap();
    let owner = Secp256k1Signer::from_slice(&[0x11; 32]).unwrap();
    let mut config = super::support::config();
    config.executor = v.relayer();
    config.deposit_adapter = Some(adapter);
    config.positions.push(crate::config::PoolPosition {
        id: position_word(v.usdc_aave),
        token: usdc,
        mode: "aave".into(),
        symbol: "USDC".into(),
        decimals: 6,
    });
    config.positions.push(crate::config::PoolPosition {
        id: position_word(v.usdc),
        token: usdc,
        mode: "idle".into(),
        symbol: "USDC".into(),
        decimals: 6,
    });
    let mut asset = config.assets.values().next().unwrap().clone();
    asset.underlying = usdc;
    config.assets.insert(usdc, asset);

    // The quote: what to sign.
    let gas = deposit::DEPOSIT_GAS;
    let price = 2_000_000_000u64;
    let execution = U256::from(gas) * U256::from(price);
    let mut network_cost = v.quote("withdraw", v.usdc, "250000", gas).network_cost;
    network_cost.fee_token_amount = Some("250000".into());
    network_cost.gas_source = Some("config".into());
    network_cost.execution_wei = execution.to_string();
    network_cost.total_wei = execution.to_string();
    network_cost.service_wei = (execution / U256::from(10)).to_string();
    network_cost.claim_wei = None;
    let mut quote = deposit::Quote {
        chain_id: CHAIN_ID.to_string(),
        adapter,
        executor: v.relayer(),
        owner: owner.address(),
        position: position_word(v.usdc_aave),
        amount: "100000000".into(),
        max_fee: "250000".into(),
        deadline: (NOW + TIMEOUT).to_string(),
        nonce: "0".into(),
        network_cost,
        signature: String::new(),
    };
    quote.signature = quote::sign(&QUOTE_KEY, &quote.signing_bytes().unwrap()).unwrap();
    let ask = deposit::QuoteRequest {
        owner: quote.owner,
        position: quote.position,
        amount: quote.amount.clone(),
    };
    out.insert(
        "deposit-quote".into(),
        http(
            "POST",
            "/relay/deposits/quote",
            Some(json!(ask)),
            200,
            json!(quote),
        ),
    );

    // The signed request, and the job it starts.
    let request = deposit::Request {
        owner: quote.owner,
        position: quote.position,
        amount: quote.amount.clone(),
        precommitment: B256::from_slice(&[1, 2, 3, 4].repeat(8)),
        min_shares: "99000000".into(),
        memo_hash: B256::repeat_byte(0xab),
        hint: B256::repeat_byte(0xcd),
        executor: quote.executor,
        max_fee: quote.max_fee.clone(),
        nonce: quote.nonce.clone(),
        deadline: quote.deadline.clone(),
    };
    let checked = request.checked(&config, NOW).unwrap();
    let id = deposit::digest(CHAIN_ID, adapter, &checked);
    let signature = alloy::signers::SignerSync::sign_hash_sync(&owner, &id).unwrap();
    let submission = deposit::Submission {
        request: request.clone(),
        signature: format!("0x{}", hex::encode(signature.as_bytes())),
        permit_signature: "0x".into(),
    };
    deposit::owner_signature(CHAIN_ID, adapter, &checked, &submission.signature).unwrap();
    let mut job = jobs::Job {
        id,
        submission: submission.clone(),
        fee: U256::from(180_000),
        state: jobs::State::Sent,
        deadline: NOW + TIMEOUT,
        next_check_at: NOW + 4,
        transaction_hash: Some(word("deposit:transaction")),
        sent_at: Some(NOW),
        reason: None,
    };
    out.insert(
        "deposit-submit".into(),
        http(
            "POST",
            "/relay/deposits",
            Some(json!(submission)),
            202,
            job.status(),
        ),
    );
    job.state = jobs::State::Confirmed;
    out.insert(
        "deposit-status".into(),
        http(
            "GET",
            &format!("/relay/deposits/{id}"),
            None,
            200,
            job.status(),
        ),
    );
    let mut forged = submission.clone();
    forged.request.owner = Address::repeat_byte(4);
    out.insert(
        "deposit-refused-signature".into(),
        http(
            "POST",
            "/relay/deposits",
            Some(json!(forged)),
            422,
            json!({"error": deposit::Refusal::BadSignature.code(), "message": deposit::Refusal::BadSignature.message()}),
        ),
    );
    let mut old = json!(submission);
    old["request"]["recoveryHash"] = json!(word("deposit:recovery"));
    old["request"]["position"] = json!(usdc);
    out.insert(
        "deposit-refused-recovery-hash".into(),
        http(
            "POST",
            "/relay/deposits",
            Some(old),
            400,
            error(relay::WireError::UnsupportedFormat),
        ),
    );
    out.insert(
        "deposit-quote-refused-wrong-endpoint".into(),
        http(
            "POST",
            "/relay/quote",
            Some(json!({"operation": "deposit", "feePosition": position_word(v.usdc)})),
            400,
            error(relay::WireError::UnsupportedFormat),
        ),
    );

    // A deposit address: idle USDC, a 2% fee capped at 3 USDC.
    let factory: Address = DEPOSIT_FACTORY.parse().unwrap();
    let terms = deposit_address::Terms {
        position: position_word(v.usdc),
        precommitment: B256::from_slice(&[1, 2, 3, 4].repeat(8)),
        hint: B256::repeat_byte(0xcd),
        max_fee: "3000000".into(),
        max_fee_bps: 200,
        rescuer: Address::repeat_byte(0x44),
    };
    assert_eq!(terms.token(&config), Ok(usdc));
    let address = deposit_address::address_of(factory, &terms.checked().unwrap());
    let limits = crate::config::DepositSweeps::default();
    let mut row = watched::Watched {
        address,
        terms: terms.clone(),
        state: deposit_address::State::Watching,
        expires_at: watched::expiry(NOW, watched::unfunded_seconds(&limits)),
        next_check_at: NOW,
        amount: None,
        fee: None,
        transaction_hash: None,
        sent_at: None,
        by_relayer: None,
        sweeps: 0,
        attempts: 0,
        reason: None,
        registered_at: NOW,
        funded_at: None,
        from_block: FROM_BLOCK,
    };
    out.insert(
        "deposit-address-register".into(),
        http(
            "POST",
            "/relay/deposit-addresses",
            Some(json!({"terms": terms})),
            200,
            row.status(),
        ),
    );
    row.state = deposit_address::State::Swept;
    row.amount = Some(U256::from(100_000_000));
    row.fee = Some(U256::from(2_000_000));
    row.funded_at = Some(NOW + 60);
    row.expires_at = watched::expiry(NOW + 60, watched::funded_seconds(&limits));
    row.transaction_hash = Some(word("deposit-address:sweep"));
    row.by_relayer = Some(true);
    row.sweeps = 1;
    out.insert(
        "deposit-address-status".into(),
        http(
            "GET",
            &format!("/relay/deposit-addresses/{address}"),
            None,
            200,
            row.status(),
        ),
    );
    let mut old = json!(terms);
    old["position"] = json!(usdc);
    old["recoveryHash"] = json!(word("deposit-address:recovery"));
    out.insert(
        "deposit-address-refused-recovery-hash".into(),
        http(
            "POST",
            "/relay/deposit-addresses",
            Some(json!({"terms": old})),
            400,
            error(relay::WireError::UnsupportedFormat),
        ),
    );
}

/// Private RFQ with the maker this relayer hosts (`domain::rfq`, `transport::rfq`): the taker
/// sells 10 USDC for idle ETH.
fn rfq_fixtures(v: &Vectors, out: &mut BTreeMap<String, Value>) {
    use crate::domain::rfq::{self, tests::canonical};
    let venue = rfq::Venue {
        chain_id: CHAIN_ID,
        pool: v.pool,
        adapter: RFQ_ADAPTER.parse().unwrap(),
    };
    let (sell, buy) = (v.usdc, v.eth);
    let desk = rfq::Desk {
        id: "desk".into(),
        pairs: vec![
            rfq::Pair {
                sell_position: rfq::position_word(sell),
                buy_position: rfq::position_word(buy),
            },
            rfq::Pair {
                sell_position: rfq::position_word(buy),
                buy_position: rfq::position_word(sell),
            },
        ],
        min_shares: "1000000".into(),
        max_shares: "10000000000".into(),
        quote_seconds: 20,
        deadline_seconds: 90,
    };
    out.insert(
        "rfq-makers".into(),
        http(
            "GET",
            "/relay/rfq/makers",
            None,
            200,
            serde_json::to_value(rfq::Makers { makers: vec![desk] }).unwrap(),
        ),
    );
    let request = rfq::QuoteRequest {
        sell_position: rfq::position_word(sell),
        buy_position: rfq::position_word(buy),
        sell_shares: "10000000".into(),
        taker_precommitment: canonical("rfq:taker-pre"),
    };
    let quote = rfq::Quote::new(
        &venue,
        rfq::QuoteTerms {
            quote_id: fixed_hex("rfq:quote"),
            maker: "desk".into(),
            sell_position: sell,
            buy_position: buy,
            sell_shares: 10_000_000,
            buy_shares: 3_120_000_000_000_000,
            maker_precommitment: canonical("rfq:maker-pre"),
            taker_precommitment: request.taker_precommitment,
            nonce: word("rfq:nonce"),
            deadline: NOW + 90,
            valid_until: NOW + 20,
        },
    )
    .unwrap();
    out.insert(
        "rfq-quote".into(),
        http(
            "POST",
            "/relay/rfq/quote",
            Some(serde_json::to_value(&request).unwrap()),
            200,
            serde_json::to_value(&quote).unwrap(),
        ),
    );
    let terms = quote.terms().unwrap();
    let mut taker = rfq::tests::leg(&venue, &terms, "rfq:taker", terms.maker_note, None);
    taker.proof = placeholder("rfq:taker", TRANSACT_PROOF_BYTES).into();
    rfq::check_taker_leg(&venue, &terms, &taker).unwrap();
    let mut maker = rfq::tests::leg(&venue, &terms, "rfq:maker", terms.taker_note, None);
    maker.proof = placeholder("rfq:maker", TRANSACT_PROOF_BYTES).into();
    rfq::check_maker_leg(&venue, &terms, &maker).unwrap();
    out.insert(
        "rfq-accept".into(),
        http(
            "POST",
            "/relay/rfq/accept",
            Some(
                serde_json::to_value(rfq::Accept {
                    quote_id: quote.quote_id.clone(),
                    leg: taker,
                })
                .unwrap(),
            ),
            202,
            serde_json::to_value(rfq::Trade {
                trade_hash: quote.trade_hash,
                state: rfq::State::Proving,
                reason: None,
                transaction_hash: None,
                maker_leg: None,
                terms: None,
            })
            .unwrap(),
        ),
    );
    let path = format!("/relay/rfq/trades/{}", quote.trade_hash);
    out.insert(
        "rfq-trade-settled".into(),
        http(
            "GET",
            &path,
            None,
            200,
            serde_json::to_value(rfq::Trade {
                trade_hash: quote.trade_hash,
                state: rfq::State::Settled,
                reason: None,
                transaction_hash: Some(word("rfq:settle-tx")),
                maker_leg: Some(maker),
                terms: Some(terms.wire()),
            })
            .unwrap(),
        ),
    );
    out.insert(
        "rfq-trade-refused".into(),
        http(
            "GET",
            &path,
            None,
            200,
            serde_json::to_value(rfq::Trade {
                trade_hash: quote.trade_hash,
                state: rfq::State::Refused,
                reason: Some("price_moved".into()),
                transaction_hash: None,
                maker_leg: None,
                terms: Some(terms.wire()),
            })
            .unwrap(),
        ),
    );
    out.insert(
        "rfq-accept-refused".into(),
        http(
            "POST",
            "/relay/rfq/accept",
            None,
            409,
            json!({"error": "price_moved",
                "message": "The price moved against this quote. Ask for a new one."}),
        ),
    );
    out.insert(
        "rfq-unavailable".into(),
        http(
            "GET",
            "/relay/rfq/makers",
            None,
            503,
            json!({"error": "rfq_unavailable", "message": "This relayer hosts no RFQ maker."}),
        ),
    );
    out.insert(
        "rfq-refused-mailbox".into(),
        http(
            "POST",
            "/relay/rfq/messages",
            None,
            410,
            error(relay::WireError::UnsupportedFormat),
        ),
    );
}

/// The intent book's routes (`transport::book`): an intent selling USDC for ETH, published,
/// listed, looked up open and filled, cancelled, and a market swap's quote.
fn intent_fixtures(v: &Vectors, out: &mut BTreeMap<String, Value>) {
    use super::super::{
        domain::{
            auction::{self, IntentTerms, tests::fabricated},
            solver::swap_terms,
        },
        storage::book::{Open, Saved},
        transport::book::{
            SwapQuote, SwapQuoteRequest, closed_body, listed_body, page_body, refusal, status_body,
        },
    };
    let adapter: Address = ADAPTER.parse().unwrap();
    let terms = IntentTerms {
        sellPosition: v.usdc,
        sellShares: 250_000_000,
        buyPosition: v.eth,
        startAmount: 100_000_000_000_000_000,
        endAmount: 99_500_000_000_000_000,
        auctionStart: NOW,
        auctionEnd: NOW + 60,
        expiresAt: NOW + 300,
        receivePrecommitment: word("intent:receive"),
        nonce: word("intent:nonce"),
    };
    // The proof is opaque on the wire; a short placeholder keeps these vectors small.
    let mut intent = fabricated(CHAIN_ID, v.pool, adapter, &terms, 0x1e);
    intent.proof = placeholder("intent:proof", INTENT_PROOF_BYTES).into();
    let checked = intent.check(CHAIN_ID, v.pool, adapter, NOW).unwrap();
    let id = checked.id;
    assert_eq!(id, auction::intent_hash(CHAIN_ID, adapter, &terms));
    let wire = serde_json::to_value(&intent).unwrap();
    out.insert(
        "intent-submit".into(),
        http(
            "POST",
            "/relay/intents",
            Some(wire.clone()),
            200,
            listed_body(id, checked.expires_at),
        ),
    );
    out.insert(
        "intent-submit-proof-invalid".into(),
        http(
            "POST",
            "/relay/intents",
            Some(wire.clone()),
            422,
            refusal("invalid_intent", "proof_invalid", json!({})),
        ),
    );
    // A proof with 71 signals and ECDSA cancellation terms is unsupported.
    let mut signed_terms = json!({"terms": wire["terms"].clone(),
        "proof": {"data": "0x00", "profile": "1", "signals": vec!["0"; 71]}});
    signed_terms["terms"]["cancelAuthority"] = json!(Address::repeat_byte(0x33));
    signed_terms["terms"]["recoveryHash"] = json!(word("intent:recovery"));
    out.insert(
        "intent-submit-refused-proof-signals".into(),
        http(
            "POST",
            "/relay/intents",
            Some(signed_terms.clone()),
            400,
            error(relay::WireError::UnsupportedFormat),
        ),
    );
    let open = Open {
        sequence: 1,
        id,
        intent: wire.clone(),
        expires_at: checked.expires_at as i64,
    };
    out.insert(
        "intent-book".into(),
        http(
            "GET",
            "/relay/intents?after=0&limit=200",
            None,
            200,
            page_body(CHAIN_ID, adapter, Some("https://relay.example"), &[open], 1),
        ),
    );
    let mut saved = Saved {
        status: "open".into(),
        intent: wire,
        expires_at: checked.expires_at as i64,
        fill: None,
    };
    out.insert(
        "intent-status-open".into(),
        http(
            "GET",
            "/relay/intents/{id}",
            None,
            200,
            status_body(id, "open", &saved),
        ),
    );
    let fill = auction::Fill {
        id,
        transaction_hash: word("intent:fill-tx"),
        credit: U256::from(99_800_000_000_000_000u128),
        shares: U256::from(99_800_000_000_000_000u128),
        commitment: word("intent:fill-cm"),
    };
    saved.status = "filled".into();
    saved.fill = Some(fill.wire());
    out.insert(
        "intent-status-filled".into(),
        http(
            "GET",
            "/relay/intents/{id}",
            None,
            200,
            status_body(id, "filled", &saved),
        ),
    );
    let cancel = json!({"id": id});
    out.insert(
        "intent-cancel".into(),
        http(
            "POST",
            "/relay/intents/cancel",
            Some(cancel.clone()),
            200,
            closed_body(id, "cancelled", None),
        ),
    );
    out.insert(
        "intent-cancel-open".into(),
        http(
            "POST",
            "/relay/intents/cancel",
            Some(cancel),
            409,
            refusal("intent_open", "spend_a_note", json!({})),
        ),
    );
    out.insert(
        "intent-cancel-refused-signed-terms".into(),
        http(
            "POST",
            "/relay/intents/cancel",
            Some(
                json!({"terms": signed_terms["terms"], "deadline": (NOW + 3600).to_string(),
                "signature": format!("0x{}", "ab".repeat(65))}),
            ),
            400,
            error(relay::WireError::UnsupportedFormat),
        ),
    );
    let request = SwapQuoteRequest {
        sell_position: position_word(v.usdc),
        buy_position: position_word(v.eth),
        sell_shares: "250000000".into(),
    };
    let (buy, cost, fee_bps) = (
        U256::from(100_000_000_000_000_000u128),
        U256::from(500_000_000_000_000u128),
        10,
    );
    let (start, end) = swap_terms(buy, cost, fee_bps, 50).unwrap().unwrap();
    let quote = SwapQuote {
        sell_amount: U256::from(250_000_000u64),
        buy_amount: buy,
        network_cost: cost,
        fee_bps,
        start_amount: start,
        end_amount: end,
        auction_start: NOW,
        adapter,
        solver: SOLVER.parse().unwrap(),
        block: FROM_BLOCK + 64,
    };
    out.insert(
        "intent-quote".into(),
        http(
            "POST",
            "/relay/intents/quote",
            Some(serde_json::to_value(&request).unwrap()),
            200,
            quote.body(&request, U256::from(250_000_000u64)),
        ),
    );
}

/// The first path where `served` differs from `saved`.
fn difference(saved: &Value, served: &Value, at: &str) -> Option<String> {
    match (saved, served) {
        (Value::Object(a), Value::Object(b)) => {
            for key in a.keys().chain(b.keys()) {
                let path = format!("{at}.{key}");
                match (a.get(key), b.get(key)) {
                    (Some(x), Some(y)) => {
                        if let Some(at) = difference(x, y, &path) {
                            return Some(at);
                        }
                    }
                    _ => return Some(path),
                }
            }
            None
        }
        (Value::Array(a), Value::Array(b)) if a.len() == b.len() => a
            .iter()
            .zip(b)
            .enumerate()
            .find_map(|(i, (x, y))| difference(x, y, &format!("{at}[{i}]"))),
        _ => (saved != served).then(|| at.to_owned()),
    }
}

#[test]
fn the_wire_contract_matches_its_vectors() {
    let fixtures = fixtures();
    let dir = fixture_dir();
    let saved_names = || -> Vec<String> {
        fs::read_dir(&dir)
            .map(|entries| {
                entries
                    .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
                    .filter_map(|name| name.strip_suffix(".json").map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default()
    };
    if env::var(UPDATE).as_deref() == Ok("1") {
        fs::create_dir_all(&dir).unwrap();
        for stale in saved_names()
            .into_iter()
            .filter(|name| !fixtures.contains_key(name) && name != "tsconfig")
        {
            fs::remove_file(dir.join(format!("{stale}.json"))).unwrap();
        }
        for (name, value) in &fixtures {
            let text = serde_json::to_string_pretty(value).unwrap() + "\n";
            fs::write(dir.join(format!("{name}.json")), text).unwrap();
        }
        return;
    }
    let mut problems = Vec::new();
    for (name, built) in &fixtures {
        match fs::read_to_string(dir.join(format!("{name}.json")))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        {
            Some(saved) => {
                if let Some(at) = difference(&saved, built, "") {
                    problems.push(format!("{name}.json differs at {at}"));
                }
            }
            None => problems.push(format!("{name}.json is missing or unreadable")),
        }
    }
    for stale in saved_names()
        .into_iter()
        .filter(|name| !fixtures.contains_key(name) && name != "tsconfig")
    {
        problems.push(format!("{stale}.json is no longer generated"));
    }
    assert!(
        problems.is_empty(),
        "{}\nRegenerate with {UPDATE}=1 after a deliberate change.",
        problems.join("\n")
    );
}

/// What the relayer refuses in a submission that is otherwise the withdrawal vector.
#[test]
fn the_relayer_refuses_what_the_contract_excludes() {
    let v = Vectors::new();
    let deployment = v.deployment();
    let withdraw = v.quote("withdraw", v.usdc, "250000", 4_500_000);
    let transfer = v.quote("transfer", v.usdc, "250000", 4_500_000);
    let recipient: Address = RECIPIENT.parse().unwrap();
    let base = submission("withdraw", &withdraw, v.relayer(), recipient);
    let checks = |plain: &Plain| -> anyhow::Result<()> {
        let frame = plain.frame();
        relay::check(&relay::unframe(&frame)?, &deployment, false).map(|_| ())
    };
    checks(&base).unwrap();

    let with = |change: &dyn Fn(&mut Plain)| {
        let mut plain = Plain {
            submission: base.submission.clone(),
            attachments: base.attachments.clone(),
        };
        change(&mut plain);
        checks(&plain)
    };
    fn transact(plain: &mut Plain) -> &mut relay::Transact {
        match &mut plain.submission.request.actions[0] {
            Action::Transact(t) => t,
            Action::Consolidate(_) => unreachable!(),
        }
    }
    // A context the proof does not bind.
    assert!(with(&|p| transact(p).recipient = Address::with_last_byte(9)).is_err());
    assert!(with(&|p| transact(p).fee = "1".into()).is_err());
    assert!(with(&|p| transact(p).hint = B256::with_last_byte(1)).is_err());
    // A memo that is not the bound one.
    assert!(with(&|p| p.attachments[1][5] ^= 1).is_err());
    // Another pool's scope.
    assert!(with(&|p| transact(p).pv[118] ^= 1).is_err());
    // A digest limb outside u16.
    assert!(with(&|p| transact(p).pv[3] = 1 << 16).is_err());
    // A noncanonical field value.
    assert!(with(&|p| transact(p).pv[110] = stark::P).is_err());
    // An attachment used twice.
    assert!(with(&|p| transact(p).memo = 0).is_err());
    // A quote for another relayer.
    assert!(
        relay::check(
            &relay::unframe(&base.frame()).unwrap(),
            &Deployment {
                relayer: Address::with_last_byte(1),
                ..v.deployment()
            },
            false
        )
        .is_err()
    );
    // A transfer whose output 2 is not the quote's fee note.
    let mut paid = submission("pending-payment", &transfer, v.relayer(), Address::ZERO);
    checks(&paid).unwrap();
    if let Action::Transact(t) = &mut paid.submission.request.actions[0] {
        t.pv[80] ^= 1;
    }
    assert!(checks(&paid).is_err());
    // A frame of the wrong class, or with nonzero padding.
    let mut frame = base.frame();
    *frame.last_mut().unwrap() = 1;
    assert!(relay::unframe(&frame).is_err());
    let json = serde_json::to_vec(&base.submission).unwrap();
    let parts: Vec<&[u8]> = base.attachments.iter().map(Vec::as_slice).collect();
    assert!(relay::unframe(&relay::frame(&json, &parts, relay::CLASS_BYTES[1]).unwrap()).is_err());
    // Unsupported envelope versions and operations.
    let envelope = Envelope {
        version: 3,
        suite: crate::xwing::SUITE,
        kem_ciphertext: String::new(),
        nonce: String::new(),
        ciphertext: String::new(),
    };
    assert_eq!(
        envelope
            .parts()
            .unwrap_err()
            .downcast::<relay::WireError>()
            .unwrap(),
        relay::WireError::UnsupportedFormat
    );
    for op in ["settle", "collection", "unwrap", "direct"] {
        assert_eq!(
            relay::operation(op),
            Err(relay::WireError::UnsupportedFormat)
        );
    }
    assert_eq!(
        relay::operation("swap"),
        Err(relay::WireError::UnsupportedOperation)
    );
    // The quote's signature covers every field.
    let mut forged = withdraw.clone();
    forged.fee = "1".into();
    assert!(forged.verify_signature(&QUOTE_KEY).is_err());
    withdraw.verify_signature(&QUOTE_KEY).unwrap();
}

/// At most q paths are open in each binary Merkle tree. If a_i nodes
/// contain queries at distance i from the leaves, a level needs
/// 2*a_(i+1) - a_i siblings. Sum this over the tree, use a_root = 1,
/// a_1 <= a_0, and bound the remaining levels by their widths and q.
/// This also covers repeated queries and every possible pruning pattern.
#[test]
fn direct_proof_limit_covers_both_public_relations() {
    use seal_core::{config::P100T, evm::Shape};

    for shape in [Shape::transact(&P100T), Shape::consolidate(&P100T)] {
        let siblings = |height: usize| {
            assert!(height >= 2);
            2 + (2..height)
                .map(|i| P100T.num_queries.min(1 << (height - i)))
                .sum::<usize>()
        };
        let mut height = shape.log_lde;
        let mut count = shape.batch_widths.len() * siblings(height);
        for log_arity in &shape.log_arities {
            height -= log_arity;
            count += siblings(height);
        }
        let bytes = shape.head().siblings + 32 * count;
        assert!(
            bytes <= relay::MAX_PROOF_BYTES,
            "direct proof can reach {bytes} bytes"
        );
    }
}

/// The two size classes hold the largest proofs with their memos and JSON, and their sealed
/// bodies fit the body limit and the Nginx limit.
#[test]
fn the_size_classes_hold_their_largest_submissions() {
    // A submission's JSON with its quote is about 5 KB for one proof.
    let one = 4 + 6_144 + relay::MAX_PROOF_BYTES + relay::MEMO_BYTES;
    assert!(one <= relay::CLASS_BYTES[0], "one proof");
    let pair = 4 + 8_192 + 2 * relay::MAX_PROOF_BYTES + 2 * relay::MEMO_BYTES;
    assert!(pair <= relay::CLASS_BYTES[1], "two proofs");
    let batch = 4 + relay::MAX_JSON_BYTES + relay::MAX_BATCH_PROOF_BYTES + relay::MEMO_BYTES;
    assert!(batch <= relay::CLASS_BYTES[1], "batch client");
    let largest_body = (relay::CLASS_BYTES[1] + 16).div_ceil(3) * 4 + 12_288;
    assert!(largest_body <= crate::transport::wire::MAX_BODY);
}
