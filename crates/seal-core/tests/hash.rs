//! The hashes a relayer recomputes (`seal_core::{hash, note, pending, statement}`, feature
//! `hash`, docs/SPEC.md §1.4–§1.7) against `testdata/sdk-vectors.json`: precommitments,
//! `pendPre`, commitments (a fee note's `cmOut[2]`), nullifiers and scopes. Runs with the
//! feature alone: `cargo test --release -p seal-core --no-default-features --features hash
//! --test hash`.

use seal_core::F;
use seal_core::hash::{Digest, digest_word, word_digest};
use seal_core::note::{Owner, commitment, nullifier, position_id};
use seal_core::pending::{PendingNote, pending_nullifier};
use seal_core::statement::scope;
use serde_json::Value;

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/sdk-vectors.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("sdk-vectors.json")).expect("JSON")
}

fn bytes<const N: usize>(v: &Value) -> [u8; N] {
    let t = v.as_str().expect("hex").trim_start_matches("0x");
    let b: Vec<u8> = (0..t.len() / 2)
        .map(|i| u8::from_str_radix(&t[2 * i..2 * i + 2], 16).expect("hex"))
        .collect();
    b.try_into().expect("length")
}

fn digest(v: &Value) -> Digest {
    word_digest(&bytes(v)).expect("canonical digest")
}

fn hex(d: &Digest) -> String {
    digest_word(d)
        .iter()
        .fold("0x".into(), |s, b| format!("{s}{b:02x}"))
}

fn elems<const N: usize>(v: &Value) -> [F; N] {
    let xs: Vec<u32> = serde_json::from_value(v.clone()).expect("u32 list");
    let xs: [u32; N] = xs.try_into().expect("length");
    xs.map(F::new)
}

fn cases<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    let c = v[key].as_array().expect(key);
    assert!(!c.is_empty(), "{key}: no cases");
    c
}

#[test]
fn hashes_reproduce_the_sdk_vectors() {
    let v = vectors();
    for c in cases(&v, "precommitment") {
        let owner = Owner {
            pk: digest(&c["pk"]),
            blind: elems(&c["blind"]),
        };
        assert_eq!(hex(&owner.pre()), c["pre"]);
    }
    for c in cases(&v, "pendPre") {
        let note = PendingNote {
            asset: [F::new(0); 6],
            shares: 0,
            recipient_pk: digest(&c["recipientPk"]),
            refund_pk: digest(&c["refundPk"]),
            rho: elems(&c["rho"]),
        };
        assert_eq!(hex(&note.pre()), c["pendPre"]);
    }
    for c in cases(&v, "noteCommitment") {
        // The position word: `token | mode << 160`.
        let w: [u8; 32] = bytes(&c["position"]);
        let asset = position_id(&w[12..].try_into().unwrap(), w[11]);
        let shares: u128 = c["shares"].as_str().unwrap().parse().unwrap();
        assert_eq!(
            hex(&commitment(&digest(&c["pre"]), &asset, shares)),
            c["cm"]
        );
    }
    for c in cases(&v, "scope") {
        let s = scope(c["chainId"].as_u64().unwrap(), &bytes(&c["pool"]));
        assert_eq!(s, elems(&c["scope"]));
    }
    for c in cases(&v, "nullifier") {
        let index = c["index"].as_u64().unwrap() as u32;
        let nf = nullifier(
            &elems(&c["sk"]),
            &digest(&c["cm"]),
            index,
            &elems(&c["scope"]),
        );
        assert_eq!(hex(&nf), c["nf"]);
    }
    for c in cases(&v, "pendingNullifier") {
        let nf = pending_nullifier(
            &digest(&c["pendPre"]),
            &digest(&c["cm"]),
            c["index"].as_u64().unwrap() as u32,
            &elems(&c["scope"]),
        );
        assert_eq!(hex(&nf), c["nf"]);
    }
}
