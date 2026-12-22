//! The synchronous helpers of the SDK (docs/SPEC.md §1.2–§1.7): the account key, note secrets
//! and precommitments from the recovery words, commitments, nullifiers and the scope. Each is a
//! thin layer over `seal_core` with the encodings of the JSON witnesses: digests as `0x` hex
//! `bytes32`, field elements as canonical `u32`s, shares in decimal, the position as its
//! `bytes32` word. The browser prover exports them (`seal-wasm`), so a client computes these
//! values with the prover's own code.
//!
//! `vectors_json` writes `seal/crates/core/testdata/sdk-vectors.json` (`seal-stark gen-sdk-vectors`)
//! from `seal_core` directly; the tests here, `seal-core`'s `tests/hash.rs` (feature `hash`
//! alone) and the WASM test under Node check it.

use anyhow::{Context, Result, anyhow, bail};
use p3_field::PrimeField32;
use seal_air::params::{BLIND_LEN, SCOPE_LEN, SK_LEN};
use serde_json::{Value, json};

use crate::codec::{addr, digest, digest_hex, digest_of, digest_word, hex, unhex};
use crate::notes::{PendingOpening, Position};
use crate::words::pool_account;
use seal_core::F;
use seal_core::hash::Digest;
use seal_core::keys::{
    Account, DEPOSIT_NONCE_BYTES, Hint, Kind, Nonce, Op, PoolAccount, RFQ_DESKS,
};
use seal_core::note::{Owner, commitment, nullifier as note_nullifier, pk};
use seal_core::pending::{PendingNote, pending_nullifier as pend_nullifier};
use seal_core::statement::scope as pool_scope;

/// Output slots of a proof: three for transact, one for a consolidation.
const OUTPUT_SLOTS: u8 = 3;

/// `N` canonical field elements from `xs`.
fn elems<const N: usize>(xs: &[u32], key: &str) -> Result<[F; N]> {
    let xs: [u32; N] = xs
        .try_into()
        .map_err(|_| anyhow!("{key}: {N} field elements, not {}", xs.len()))?;
    if xs.iter().any(|&x| x >= F::ORDER_U32) {
        bail!("{key}: non-canonical element");
    }
    Ok(xs.map(F::new))
}

fn canonical<const N: usize>(xs: &[F; N]) -> [u32; N] {
    xs.map(|x| x.as_canonical_u32())
}

/// A 128-bit deposit or request nonce from 32 hex digits.
fn nonce16(s: &str) -> Result<[u8; DEPOSIT_NONCE_BYTES]> {
    unhex(s)?
        .try_into()
        .map_err(|_| anyhow!("a deposit or request nonce is 16 bytes: {s}"))
}

/// An action nonce: the action's first nullifier, exactly 32 bytes of hex.
fn action_nonce(s: &str) -> Result<Nonce> {
    let w: [u8; 32] = unhex(s)?
        .try_into()
        .map_err(|_| anyhow!("an action nonce is the 32-byte nf[0]: {s}"))?;
    Ok(Nonce::action(&digest_of(&w)?))
}

/// The kind of a note secret by its label (SPEC §1.2) and its nonce: 16 bytes for `deposit.rho`
/// and `request.rho`, the action's first nullifier `nf[0]` (`bytes32`) for the others.
fn kind_nonce(kind: &str, nonce: &str) -> Result<(Kind, Nonce)> {
    Ok(match kind {
        "deposit.rho" => (Kind::DepositRho, Nonce::Deposit(nonce16(nonce)?)),
        "request.rho" => (Kind::RequestRho, Nonce::Request(nonce16(nonce)?)),
        "output.rho" => (Kind::OutputRho, action_nonce(nonce)?),
        "payment.rho" => (Kind::PaymentRho, action_nonce(nonce)?),
        "credit.rho" => (Kind::CreditRho, action_nonce(nonce)?),
        _ => bail!("unknown note secret kind {kind}"),
    })
}

/// `pk` of the account of `words` (SPEC §1.2), as hex.
pub fn account_pk(words: &str) -> Result<String> {
    let a = Account::from_words(words).context("recovery words")?;
    Ok(digest_hex(&a.pk()))
}

/// `secret(kind, nonce, index, 7)` of the account of `words` on one pool (SPEC §1.2): the
/// `blind` of a precommitment, or for `payment.rho` the `rho` of a pending payment. `index` is
/// the output slot for `output.rho`, the RFQ desk (below `RFQ_DESKS`; 0 for an intent's or a
/// conversion's credit) for `credit.rho`, and 0 for every other kind.
pub fn note_secret(
    words: &str,
    chain_id: u64,
    pool: &str,
    kind: &str,
    nonce: &str,
    index: u8,
) -> Result<[u32; BLIND_LEN]> {
    let (k, n) = kind_nonce(kind, nonce)?;
    if k == Kind::OutputRho && index >= OUTPUT_SLOTS {
        bail!("an output slot is 0, 1 or 2");
    }
    if k == Kind::CreditRho && index >= RFQ_DESKS {
        bail!("the index of credit.rho is an RFQ desk, below {RFQ_DESKS}");
    }
    if k != Kind::OutputRho && k != Kind::CreditRho && index != 0 {
        bail!("the index of {kind} is 0");
    }
    let a = pool_account(words, chain_id, addr(pool)?)?;
    Ok(canonical(&a.domain.blind(k, n, index)?))
}

/// The precommitment a payment request hands to a payer (SPEC §1.2, `request.rho`):
/// `out(TAG_PRE ‖ pk ‖ secret(request.rho, q:<nonce>, 0, 7))`.
pub fn request_pre(words: &str, chain_id: u64, pool: &str, nonce: &str) -> Result<String> {
    let a = pool_account(words, chain_id, addr(pool)?)?;
    Ok(digest_hex(&a.request_owner(&nonce16(nonce)?)?.pre()))
}

/// `pre = out(TAG_PRE ‖ pk ‖ blind)` (SPEC §1.4).
pub fn precommitment(pk: &str, blind: &[u32]) -> Result<String> {
    let owner = Owner {
        pk: digest(pk)?,
        blind: elems(blind, "blind")?,
    };
    Ok(digest_hex(&owner.pre()))
}

/// `pendPre = out(TAG_PEND ‖ compress(recipientPk, refundPk) ‖ rho)` (SPEC §1.7).
pub fn pend_pre(recipient_pk: &str, refund_pk: &str, rho: &[u32]) -> Result<String> {
    let opening = PendingOpening {
        recipient_pk: digest(recipient_pk)?,
        refund_pk: digest(refund_pk)?,
        rho: elems(rho, "rho")?,
    };
    Ok(digest_hex(&opening.pre()))
}

/// `cm = compress(out(TAG_NOTE ‖ pre ‖ asset ‖ 0), shares)` of a position (`token | mode <<
/// 160`), decimal shares and a `pre` or `pendPre` (SPEC §1.3, §1.4).
pub fn note_commitment(position: &str, shares: &str, pre: &str) -> Result<String> {
    let asset = Position::parse(position)?.asset();
    let shares = shares.parse::<u128>().context("shares")?;
    Ok(digest_hex(&commitment(&digest(pre)?, &asset, shares)))
}

/// The nullifier of an ordinary note `cm` of key `sk` at leaf `index` under `scope` (SPEC §1.5).
pub fn nullifier(sk: &[u32], cm: &str, index: u32, scope: &[u32]) -> Result<String> {
    let sk = elems::<SK_LEN>(sk, "sk")?;
    let scope = elems::<SCOPE_LEN>(scope, "scope")?;
    Ok(digest_hex(&note_nullifier(
        &sk,
        &digest(cm)?,
        index,
        &scope,
    )))
}

/// The nullifier of the pending note with `pendPre` and `cm` at leaf `index` under `scope`
/// (SPEC §1.7): the same for a claim and a refund of that leaf, another for every other leaf.
pub fn pending_nullifier(pend_pre: &str, cm: &str, index: u32, scope: &[u32]) -> Result<String> {
    let scope = elems::<SCOPE_LEN>(scope, "scope")?;
    Ok(digest_hex(&pend_nullifier(
        &digest(pend_pre)?,
        &digest(cm)?,
        index,
        &scope,
    )))
}

/// A pool's scope (SPEC §1.6): five elements.
pub fn scope(chain_id: u64, pool: &str) -> Result<[u32; SCOPE_LEN]> {
    Ok(canonical(&pool_scope(chain_id, &addr(pool)?)))
}

// ------------------------------------------------------------------------------ vectors

/// The inputs of the vectors: the phrases, chain, pool, action nonce, output words and nonces of
/// `testdata/keys.json` (SPEC §1.2), and two more pools for the scope.
const CHAIN_ID: u64 = 31337;
const POOL: &str = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const PHRASES: [&str; 2] = [
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art",
    "absurd document sheriff demise dress october topic angry exact priority boat stay bleak divert boss raw option best history hunt unable toy exhaust face",
];
const NF0: &str = "0x123456780abcdef07effffff00000000000000017f0000002468ace013579bdf";
const CM_OUT: [&str; 3] = [
    "0x0000000100000002000000030000000400000005000000060000000700000008",
    "0x7f0000007effffff000000000a0b0c0d1122334455667700000000ff00ff00ff",
    "0x3a3a3a3a1b1b1b1b4c4c4c4c5d5d5d5d6e6e6e6e0f0f0f0f2121212132323232",
];
const DEPOSIT_NONCE: &str = "0x000102030405060708090a0b0c0d0e0f";
const REQUEST_NONCE: &str = "0xf0e0d0c0b0a090807060504030201000";
const SCOPES: [(u64, &str); 3] = [
    (1, "0x2222222222222222222222222222222222222222"),
    (8453, "0x2222222222222222222222222222222222222222"),
    (CHAIN_ID, POOL),
];
/// Positions: ETH idle, a token idle and in Aave (`token | mode << 160`).
const POSITIONS: [&str; 3] = [
    "0x0000000000000000000000000000000000000000000000000000000000000000",
    "0x000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "0x000000000000000000000001a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
];
const SHARES: [u128; 4] = [0, 1, 1_000_000_000_000_000_000_000, u128::MAX];
const INDICES: [u32; 3] = [0, 65_539, u32::MAX >> 1];

fn limbs(xs: &[F]) -> Value {
    json!(xs.iter().map(|x| x.as_canonical_u32()).collect::<Vec<_>>())
}

fn word_of(s: &str) -> [u8; 32] {
    crate::codec::word(s).expect("a vector word")
}

fn vector_digest(s: &str) -> Digest {
    digest(s).expect("a vector digest")
}

/// Every vector from `seal_core`, as the JSON text of `testdata/sdk-vectors.json`.
pub fn vectors_json() -> String {
    let pool: [u8; 20] = addr(POOL).expect("pool");
    let accounts: Vec<PoolAccount> = PHRASES
        .iter()
        .map(|w| PoolAccount::new(&Account::from_words(w).expect("phrase"), CHAIN_ID, pool))
        .collect();
    let nf0 = vector_digest(NF0);
    let deposit = nonce16(DEPOSIT_NONCE).expect("nonce");
    let request = nonce16(REQUEST_NONCE).expect("nonce");

    let account_json: Vec<Value> = PHRASES
        .iter()
        .zip(&accounts)
        .map(|(w, a)| json!({"words": w, "pk": digest_hex(&a.pk), "sk": limbs(&a.sk)}))
        .collect();

    // Every kind of note secret of each account; the ordinary ones with their `pre`.
    let kinds: [(&str, Kind, Nonce, &str, &[u8]); 5] = [
        (
            "deposit.rho",
            Kind::DepositRho,
            Nonce::Deposit(deposit),
            DEPOSIT_NONCE,
            &[0],
        ),
        (
            "output.rho",
            Kind::OutputRho,
            Nonce::action(&nf0),
            NF0,
            &[0, 1, 2],
        ),
        (
            "payment.rho",
            Kind::PaymentRho,
            Nonce::action(&nf0),
            NF0,
            &[0],
        ),
        (
            "credit.rho",
            Kind::CreditRho,
            Nonce::action(&nf0),
            NF0,
            &[0],
        ),
        (
            "request.rho",
            Kind::RequestRho,
            Nonce::Request(request),
            REQUEST_NONCE,
            &[0],
        ),
    ];
    let mut secrets = Vec::new();
    let mut pres = Vec::new();
    for (w, a) in PHRASES.iter().zip(&accounts) {
        for (label, kind, nonce, nonce_hex, indices) in kinds {
            for &i in indices {
                let s = a.domain.blind(kind, nonce, i).expect("secret");
                secrets.push(json!({
                    "words": w, "chainId": CHAIN_ID, "pool": POOL, "kind": label,
                    "nonce": nonce_hex, "index": i, "secret": limbs(&s),
                }));
                if kind != Kind::PaymentRho {
                    let pre = Owner { pk: a.pk, blind: s }.pre();
                    pres.push(json!({"pk": digest_hex(&a.pk), "blind": limbs(&s), "pre": digest_hex(&pre)}));
                }
            }
        }
    }
    let requests: Vec<Value> = PHRASES
        .iter()
        .zip(&accounts)
        .map(|(w, a)| {
            let pre = a.request_owner(&request).expect("request").pre();
            json!({"words": w, "chainId": CHAIN_ID, "pool": POOL, "nonce": REQUEST_NONCE, "pre": digest_hex(&pre)})
        })
        .collect();

    // A pending payment from account 0 to account 1, and one to a payment link.
    let link_pk = pk(&accounts[0].link_sk(&nf0).expect("link"));
    let pendings: Vec<PendingNote> = [accounts[1].pk, link_pk]
        .into_iter()
        .map(|recipient| {
            accounts[0]
                .payment(
                    &nf0,
                    recipient,
                    Position::parse(POSITIONS[1]).expect("position").asset(),
                    0,
                )
                .expect("payment")
        })
        .collect();
    let pend_json: Vec<Value> = pendings
        .iter()
        .map(|p| {
            json!({
                "recipientPk": digest_hex(&p.recipient_pk), "refundPk": digest_hex(&p.refund_pk),
                "rho": limbs(&p.rho), "pendPre": digest_hex(&p.pre()),
            })
        })
        .collect();

    // Commitments of every position and amount, to account 0's deposit `pre` and to the first
    // pending payment's `pendPre`.
    let own_pre = accounts[0].deposit_owner(&deposit).expect("owner").pre();
    let mut commitments = Vec::new();
    for pre in [own_pre, pendings[0].pre()] {
        for position in POSITIONS {
            let asset = Position::parse(position).expect("position").asset();
            for shares in SHARES {
                commitments.push(json!({
                    "position": position, "shares": shares.to_string(), "pre": digest_hex(&pre),
                    "cm": digest_hex(&commitment(&pre, &asset, shares)),
                }));
            }
        }
    }

    let scopes: Vec<_> = SCOPES
        .iter()
        .map(|&(c, p)| (c, p, pool_scope(c, &addr(p).expect("pool"))))
        .collect();
    let scope_json: Vec<Value> = scopes
        .iter()
        .map(|(c, p, s)| json!({"chainId": c, "pool": p, "scope": limbs(s)}))
        .collect();

    // Nullifiers of account 0's deposited note at several indices in every scope, and of the
    // pending payment.
    let asset = Position::parse(POSITIONS[1]).expect("position").asset();
    let cm = commitment(&own_pre, &asset, SHARES[2]);
    let mut nullifiers = Vec::new();
    let mut pending_nullifiers = Vec::new();
    let pending = PendingNote {
        shares: SHARES[2],
        ..pendings[0]
    };
    for (_, _, s) in &scopes {
        for index in INDICES {
            nullifiers.push(json!({
                "sk": limbs(&accounts[0].sk), "cm": digest_hex(&cm), "index": index,
                "scope": limbs(s), "nf": digest_hex(&note_nullifier(&accounts[0].sk, &cm, index, s)),
            }));
        }
        for index in INDICES {
            pending_nullifiers.push(json!({
                "pendPre": digest_hex(&pending.pre()), "cm": digest_hex(&pending.commitment()),
                "index": index, "scope": limbs(s), "nf": digest_hex(&pending.nullifier(s, index)),
            }));
        }
    }

    // Action hints (SPEC §4.13) of account 0 for every operation, for `clients/memo`.
    let outputs: Vec<[u8; 32]> = CM_OUT.iter().map(|w| word_of(w)).collect();
    let nf0_word = digest_word(&nf0);
    let hints: Vec<Value> = [
        (Op::Withdraw, 700, 0),
        (
            Op::Transfer,
            700_000_000_000_000_000_000,
            300_000_000_000_000_000_000,
        ),
        (Op::Direct, 1, 300),
        // 15 + 13 bytes do not fit: a direct payment's `b` is dropped.
        (Op::Direct, u128::MAX >> 8, 1 << 100),
        (Op::Split, 5, 0),
        (Op::Refund, 42, 0),
        (Op::Intent, 0, 0),
        (Op::Conversion, 9, 0),
        (Op::Rfq, 10, 11),
        (Op::Consolidate, 123_456_789, 0),
    ]
    .into_iter()
    .map(|(op, a, b)| {
        let hint = Hint { op, a, b };
        let sealed = accounts[0]
            .domain
            .action_hint(&nf0_word, &outputs, hint)
            .expect("hint");
        let opened = accounts[0]
            .domain
            .open_action_hint(&nf0_word, &outputs, &sealed)
            .expect("opens");
        json!({
            "words": PHRASES[0], "chainId": CHAIN_ID, "pool": POOL, "nf0": NF0, "outputs": CM_OUT,
            "op": op as u8, "a": a.to_string(), "b": b.to_string(), "hint": hex(&sealed),
            "opened": {"op": opened.op as u8, "a": opened.a.to_string(), "b": opened.b.to_string()},
        })
    })
    .collect();

    let v = json!({
        "about": "Vectors of the SDK helpers of seal-wasm and seal_core (docs/SPEC.md §1.2-§1.7, §4.13). Written by `seal-stark gen-sdk-vectors` (`make gen`); checked by seal-client's sdk tests, seal-core's tests/hash.rs, the WASM test under Node and clients/memo. Digests are bytes32 hex, field elements canonical u32, shares decimal.",
        "accounts": account_json,
        "noteSecret": secrets,
        "precommitment": pres,
        "requestPre": requests,
        "pendPre": pend_json,
        "noteCommitment": commitments,
        "scope": scope_json,
        "nullifier": nullifiers,
        "pendingNullifier": pending_nullifiers,
        "actionHint": hints,
    });
    let mut s = serde_json::to_string_pretty(&v).expect("JSON");
    s.push('\n');
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../seal-core/testdata/sdk-vectors.json"
    );

    fn file() -> Value {
        serde_json::from_str(&std::fs::read_to_string(VECTORS).expect("sdk-vectors.json"))
            .expect("JSON")
    }

    fn s(v: &Value) -> &str {
        v.as_str().expect("string")
    }

    fn u32s(v: &Value) -> Vec<u32> {
        serde_json::from_value(v.clone()).expect("u32 list")
    }

    fn cases<'a>(v: &'a Value, key: &str) -> &'a [Value] {
        let c = v[key].as_array().expect(key);
        assert!(!c.is_empty(), "{key}: no cases");
        c
    }

    /// Each kind takes the indices it has: output slots, RFQ desks for `credit.rho`, else 0.
    #[test]
    fn note_secret_indices() {
        let words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
        let pool = "0x00000000000000000000000000000000000000a1";
        let nf0 = format!("0x{}", "11".repeat(32));
        let secret = |kind: &str, index: u8| note_secret(words, 1, pool, kind, &nf0, index);
        let desks: Vec<_> = (0..RFQ_DESKS)
            .map(|i| secret("credit.rho", i).unwrap())
            .collect();
        assert!(
            desks
                .iter()
                .enumerate()
                .all(|(i, d)| desks[..i].iter().all(|e| e != d))
        );
        assert!(secret("credit.rho", RFQ_DESKS).is_err());
        assert!(secret("output.rho", OUTPUT_SLOTS - 1).is_ok());
        assert!(secret("output.rho", OUTPUT_SLOTS).is_err());
        assert!(secret("payment.rho", 1).is_err());
    }

    /// The committed file is what `seal-stark gen-sdk-vectors` writes.
    #[test]
    fn vectors_are_fresh() {
        let fresh: Value = serde_json::from_str(&vectors_json()).unwrap();
        assert_eq!(fresh, file(), "sdk-vectors.json is stale: run make gen");
    }

    /// The helpers the WASM exports reproduce every vector.
    #[test]
    fn helpers_reproduce_the_vectors() {
        let v = file();
        for c in cases(&v, "accounts") {
            assert_eq!(account_pk(s(&c["words"])).unwrap(), s(&c["pk"]));
        }
        for c in cases(&v, "noteSecret") {
            let got = note_secret(
                s(&c["words"]),
                c["chainId"].as_u64().unwrap(),
                s(&c["pool"]),
                s(&c["kind"]),
                s(&c["nonce"]),
                c["index"].as_u64().unwrap() as u8,
            )
            .unwrap();
            assert_eq!(got.to_vec(), u32s(&c["secret"]));
        }
        for c in cases(&v, "precommitment") {
            assert_eq!(
                precommitment(s(&c["pk"]), &u32s(&c["blind"])).unwrap(),
                s(&c["pre"])
            );
        }
        for c in cases(&v, "requestPre") {
            let got = request_pre(
                s(&c["words"]),
                c["chainId"].as_u64().unwrap(),
                s(&c["pool"]),
                s(&c["nonce"]),
            );
            assert_eq!(got.unwrap(), s(&c["pre"]));
        }
        for c in cases(&v, "pendPre") {
            let got = pend_pre(s(&c["recipientPk"]), s(&c["refundPk"]), &u32s(&c["rho"]));
            assert_eq!(got.unwrap(), s(&c["pendPre"]));
        }
        for c in cases(&v, "noteCommitment") {
            let got = note_commitment(s(&c["position"]), s(&c["shares"]), s(&c["pre"]));
            assert_eq!(got.unwrap(), s(&c["cm"]));
        }
        for c in cases(&v, "scope") {
            let got = scope(c["chainId"].as_u64().unwrap(), s(&c["pool"])).unwrap();
            assert_eq!(got.to_vec(), u32s(&c["scope"]));
        }
        for c in cases(&v, "nullifier") {
            let got = nullifier(
                &u32s(&c["sk"]),
                s(&c["cm"]),
                c["index"].as_u64().unwrap() as u32,
                &u32s(&c["scope"]),
            );
            assert_eq!(got.unwrap(), s(&c["nf"]));
        }
        for c in cases(&v, "pendingNullifier") {
            let index = c["index"].as_u64().unwrap() as u32;
            let got = pending_nullifier(s(&c["pendPre"]), s(&c["cm"]), index, &u32s(&c["scope"]));
            assert_eq!(got.unwrap(), s(&c["nf"]));
        }
    }

    /// The precommitments the words derive are the ones `rebuild` and the provers use: a request
    /// `pre` is `precommitment(pk, secret(request.rho))`, and the deposit `pre` of a nonce is
    /// `PoolAccount::deposit_owner`'s.
    #[test]
    fn derived_precommitments_agree() {
        let words = PHRASES[1];
        let blind = note_secret(words, CHAIN_ID, POOL, "request.rho", REQUEST_NONCE, 0).unwrap();
        assert_eq!(
            precommitment(&account_pk(words).unwrap(), &blind).unwrap(),
            request_pre(words, CHAIN_ID, POOL, REQUEST_NONCE).unwrap()
        );
        let a = pool_account(words, CHAIN_ID, addr(POOL).unwrap()).unwrap();
        let blind = note_secret(words, CHAIN_ID, POOL, "deposit.rho", DEPOSIT_NONCE, 0).unwrap();
        let owner = a.deposit_owner(&nonce16(DEPOSIT_NONCE).unwrap()).unwrap();
        assert_eq!(blind, canonical(&owner.blind));
    }

    #[test]
    fn bad_inputs_are_refused() {
        let w = PHRASES[0];
        assert!(note_secret(w, CHAIN_ID, POOL, "output.rho", NF0, 3).is_err());
        assert!(note_secret(w, CHAIN_ID, POOL, "credit.rho", NF0, RFQ_DESKS).is_err());
        assert!(note_secret(w, CHAIN_ID, POOL, "payment.rho", NF0, 1).is_err());
        assert!(note_secret(w, CHAIN_ID, POOL, "deposit.rho", NF0, 0).is_err());
        assert!(note_secret(w, CHAIN_ID, POOL, "output.rho", DEPOSIT_NONCE, 0).is_err());
        assert!(note_secret(w, CHAIN_ID, POOL, "blind", NF0, 0).is_err());
        assert!(account_pk("abandon").is_err());
        let pk = account_pk(w).unwrap();
        assert!(precommitment(&pk, &[1; 6]).is_err());
        assert!(precommitment(&pk, &[F::ORDER_U32; 7]).is_err());
        assert!(note_commitment(POSITIONS[1], "-1", NF0).is_err());
        assert!(note_commitment(&format!("0x02{}", &POSITIONS[1][4..]), "1", NF0).is_err());
        let not_canonical = format!("0x7f000001{}", &NF0[10..]);
        assert!(nullifier(&[0; 8], &not_canonical, 0, &[0; 5]).is_err());
        assert!(scope(1, "0x1234").is_err());
    }
}
