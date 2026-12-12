//! Vectors of the derivation from the recovery words (docs/SPEC.md §1.2): `testdata/keys.json`.
//! `write_vectors` (ignored) writes the file from its inputs; `vectors` recomputes every value
//! and also reproduces seal-pool-mono's own vectors for the parts this pool shares with it.

use super::*;
use crate::note::Owner;
use crate::pending::PendingNote;
use p3_field::PrimeCharacteristicRing;
use serde_json::{Value, json};

const VECTORS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/keys.json");

fn unhex(s: &str) -> Vec<u8> {
    let t = s.trim_start_matches("0x");
    (0..t.len() / 2)
        .map(|i| u8::from_str_radix(&t[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn arr<const N: usize>(s: &str) -> [u8; N] {
    unhex(s).try_into().unwrap()
}

fn x(b: &[u8]) -> String {
    format!("0x{}", hex(b))
}

fn limbs(xs: &[F]) -> Value {
    json!(xs.iter().map(|v| v.as_canonical_u32()).collect::<Vec<_>>())
}

fn digest_hex(d: &Digest) -> String {
    x(&digest_word(d))
}

fn kind_of(s: &str) -> Kind {
    [
        Kind::DepositRho,
        Kind::OutputRho,
        Kind::PaymentRho,
        Kind::CreditRho,
        Kind::RequestRho,
    ]
    .into_iter()
    .find(|k| k.label() == s)
    .unwrap()
}

fn nonce_of(s: &str) -> Nonce {
    let (tag, h) = s.split_once(':').unwrap();
    match tag {
        "a" => Nonce::Action(arr(h)),
        "d" => Nonce::Deposit(arr(h)),
        "q" => Nonce::Request(arr(h)),
        _ => panic!("nonce {s}"),
    }
}

/// The inputs of the vectors (SPEC §1.2): seal-pool-mono's two vector phrases, an Anvil chain
/// and pool, one action nonce and its output words.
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
const DEPOSIT_NONCE: &str = "000102030405060708090a0b0c0d0e0f";
const REQUEST_NONCE: &str = "f0e0d0c0b0a090807060504030201000";

fn domain(account: &Account) -> Domain {
    account.domain(CHAIN_ID, arr(POOL))
}

/// Every derived value of the vectors from their inputs.
fn compute() -> Value {
    let accounts: Vec<Account> = PHRASES
        .iter()
        .map(|p| Account::from_words(p).unwrap())
        .collect();
    let account_json: Vec<Value> = PHRASES
        .iter()
        .zip(&accounts)
        .map(|(p, a)| {
            let seed = bip39_seed(p).unwrap();
            let mut stream = [0u8; 64];
            hkdf(&seed, "seal.root", LABEL_SPEND, &mut stream);
            json!({
                "phrase": p,
                "seed": x(&seed),
                "spendStream64": x(&stream),
                "sk": limbs(&a.sk),
                "pk": digest_hex(&a.pk()),
                "recoveryKey": x(&a.recovery),
                "viewingSecret": x(&a.viewing),
                "linkKey": x(&a.link),
                "depositAddressKey": x(&a.deposit_address),
            })
        })
        .collect();
    // Note secrets of the second account, with the precommitment each makes.
    let acct = &accounts[1];
    let d = domain(acct);
    let nf0: [u8; 32] = arr(NF0);
    let link = link_sk(&acct.link, CHAIN_ID, &arr(POOL), &nf0).unwrap();
    let cases = [
        (Kind::DepositRho, format!("d:{DEPOSIT_NONCE}"), 0),
        (Kind::OutputRho, format!("a:{}", &NF0[2..]), 0),
        (Kind::OutputRho, format!("a:{}", &NF0[2..]), 1),
        (Kind::OutputRho, format!("a:{}", &NF0[2..]), 2),
        (Kind::PaymentRho, format!("a:{}", &NF0[2..]), 0),
        (Kind::CreditRho, format!("a:{}", &NF0[2..]), 0),
        (Kind::RequestRho, format!("q:{REQUEST_NONCE}"), 0),
    ];
    let secrets: Vec<Value> = cases
        .iter()
        .map(|(kind, nonce, index)| {
            let v = d.blind(*kind, nonce_of(nonce), *index).unwrap();
            let pre = if *kind == Kind::PaymentRho {
                PendingNote {
                    asset: [F::ZERO; 6],
                    shares: 0,
                    recipient_pk: pk(&link),
                    refund_pk: acct.pk(),
                    rho: v,
                }
                .pre()
            } else {
                Owner {
                    pk: acct.pk(),
                    blind: v,
                }
                .pre()
            };
            json!({
                "kind": kind.label(),
                "nonce": nonce,
                "index": index,
                "info": d.info(*kind, nonce_of(nonce), *index),
                "value": limbs(&v),
                "pre": digest_hex(&pre),
            })
        })
        .collect();
    let words: Vec<[u8; 32]> = CM_OUT.iter().map(|w| arr(w)).collect();
    let hints = [
        (Op::Withdraw, 999_000_000u128, 0u128, 3),
        (Op::Transfer, 12_345, 1_000_000_000_000_000_000, 3),
        (Op::Split, 300, 696, 3),
        (Op::Rfq, (1 << 120) - 1, (1 << 80) + 7, 3),
        (Op::Direct, (1 << 120) - 1, (1 << 100) + 1, 3),
        (Op::Consolidate, 1_000_000, 0, 1),
    ];
    let action_hints: Vec<Value> = hints
        .iter()
        .map(|&(op, a, b, n)| {
            let h = d.action_hint(&nf0, &words[..n], Hint { op, a, b }).unwrap();
            let opened = d.open_action_hint(&nf0, &words[..n], &h).unwrap();
            json!({
                "nullifier": NF0,
                "words": CM_OUT[..n],
                "op": op as u8,
                "a": a.to_string(),
                "b": b.to_string(),
                "hint": x(&h),
                "openedB": opened.b.to_string(),
            })
        })
        .collect();
    let deposit_hints: Vec<Value> = [DEPOSIT_NONCE, "ffeeddccbbaa99887766554433221100"]
        .iter()
        .map(|n| {
            let n: [u8; 16] = arr(n);
            let blind = d.blind(Kind::DepositRho, Nonce::Deposit(n), 0).unwrap();
            json!({
                "nonce": hex(&n),
                "hint": x(&d.deposit_hint(&n)),
                "blind": limbs(&blind),
                "pre": digest_hex(&Owner { pk: acct.pk(), blind }.pre()),
            })
        })
        .collect();
    let address = DepositAddress {
        chain_id: CHAIN_ID,
        factory: [0x42; 20],
        position: {
            let mut w = [0u8; 32];
            w[11] = 1;
            w[12..].copy_from_slice(&[0x11; 20]);
            w
        },
        max_fee: 2_000_000,
        max_fee_bps: 50,
        index: 3,
    };
    let n = address.nonce(&acct.deposit_address);
    json!({
        "about": "Keys and note secrets from the 24 recovery words (docs/SPEC.md §1.2, §4.13). Written by seal_core::keys::tests::write_vectors and checked by seal_core::keys::tests::vectors. sealPoolMono is a subset of seal-pool-mono@f5e718a seal-pool/packages/sdk/test/fixtures/keys-vectors.json (decimal values as hex).",
        "chainId": CHAIN_ID,
        "pool": POOL,
        "accounts": account_json,
        "secretsOfAccount": 1,
        "secrets": secrets,
        "links": [{
            "nullifier": NF0,
            "sk": limbs(&link),
            "pk": digest_hex(&pk(&link)),
            "viewingSecret": x(&link_viewing(&acct.link, CHAIN_ID, &arr(POOL), &nf0)),
        }],
        "depositHints": deposit_hints,
        "actionHints": action_hints,
        "depositAddresses": [{
            "factory": x(&address.factory),
            "position": x(&address.position),
            "maxFee": address.max_fee.to_string(),
            "maxFeeBps": address.max_fee_bps,
            "index": address.index,
            "nonce": hex(&n),
            "hint": x(&d.deposit_hint(&n)),
        }],
        "sampler": [
            { "stream": "0x7f000001ffffffff800000057f00000000000000", "n": 3, "elems": [5, 0x7f00_0000u32, 0] },
            { "stream": "0x7f000001ffffffff80000005", "n": 2, "elems": null },
        ],
    })
}

/// Writes `testdata/keys.json`, keeping its `sealPoolMono` section. Run when the inputs change:
/// `cargo test --release -p seal-core keys::tests::write_vectors -- --ignored`.
#[test]
#[ignore]
fn write_vectors() {
    let mut v = compute();
    if let Ok(old) = std::fs::read_to_string(VECTORS) {
        let old: Value = serde_json::from_str(&old).unwrap();
        v["sealPoolMono"] = old["sealPoolMono"].clone();
    }
    std::fs::write(VECTORS, serde_json::to_string_pretty(&v).unwrap() + "\n").unwrap();
}

fn vectors_file() -> Value {
    serde_json::from_str(&std::fs::read_to_string(VECTORS).unwrap()).unwrap()
}

/// Every value of `testdata/keys.json` recomputes, and so does the decoding of its secrets,
/// hints and sampler cases from their spelled inputs.
#[test]
fn vectors() {
    let v = vectors_file();
    let mut fresh = compute();
    fresh["sealPoolMono"] = v["sealPoolMono"].clone();
    assert_eq!(fresh, v, "testdata/keys.json is stale: run write_vectors");
    // Decoded from the file, not from the constants above.
    let acct = Account::from_words(v["accounts"][1]["phrase"].as_str().unwrap()).unwrap();
    let d = acct.domain(
        v["chainId"].as_u64().unwrap(),
        arr(v["pool"].as_str().unwrap()),
    );
    for s in v["secrets"].as_array().unwrap() {
        let nonce = nonce_of(s["nonce"].as_str().unwrap());
        let kind = kind_of(s["kind"].as_str().unwrap());
        let index = s["index"].as_u64().unwrap() as u8;
        assert_eq!(d.info(kind, nonce, index), s["info"].as_str().unwrap());
        assert_eq!(limbs(&d.blind(kind, nonce, index).unwrap()), s["value"]);
    }
    for h in v["actionHints"].as_array().unwrap() {
        let nf0: [u8; 32] = arr(h["nullifier"].as_str().unwrap());
        let words: Vec<[u8; 32]> = h["words"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| arr(w.as_str().unwrap()))
            .collect();
        let hint: [u8; 32] = arr(h["hint"].as_str().unwrap());
        let opened = d.open_action_hint(&nf0, &words, &hint).unwrap();
        assert_eq!(opened.op as u64, h["op"].as_u64().unwrap());
        assert_eq!(opened.a.to_string(), h["a"].as_str().unwrap());
        assert_eq!(opened.b.to_string(), h["openedB"].as_str().unwrap());
    }
    for s in v["sampler"].as_array().unwrap() {
        let stream = unhex(s["stream"].as_str().unwrap());
        let got = match s["n"].as_u64().unwrap() {
            2 => sample::<2>(&stream).map(|e| limbs(&e)),
            3 => sample::<3>(&stream).map(|e| limbs(&e)),
            n => panic!("sampler case n = {n}"),
        };
        assert_eq!(got.unwrap_or(Value::Null), s["elems"]);
    }
}

/// seal-pool-mono's vectors (the `sealPoolMono` section): the same words give the same seed,
/// `R`, viewing secret and link root; its deposit and action hints and link viewing secrets
/// reproduce byte for byte; and `K("seal.root|spend", 64)` is the prefix of this pool's `sk`
/// stream.
#[test]
fn seal_pool_mono_vectors() {
    let v = vectors_file();
    let spm = &v["sealPoolMono"];
    for (a, ours) in spm["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .zip(v["accounts"].as_array().unwrap())
    {
        let phrase = a["phrase"].as_str().unwrap();
        let seed = bip39_seed(phrase).unwrap();
        assert_eq!(x(&seed), a["seed"].as_str().unwrap());
        let acct = Account::from_words(phrase).unwrap();
        assert_eq!(x(&acct.recovery), a["recoveryKey"].as_str().unwrap());
        assert_eq!(x(&acct.viewing), a["viewingSecret"].as_str().unwrap());
        assert_eq!(x(&acct.link), a["linkKey"].as_str().unwrap());
        assert_eq!(ours["phrase"], a["phrase"]);
        // seal-pool-mono's spend key is this 64-byte prefix of our `sk` stream, reduced modulo its
        // scalar field.
        assert_eq!(ours["spendStream64"], a["spendStream64"]);
        let prefix = unhex(a["spendStream64"].as_str().unwrap());
        assert_eq!(
            reduce(&prefix, SPM_FIELD_ORDER),
            decimal(a["spendKey"].as_str().unwrap())
        );
    }
    let dom = &spm["domain"];
    let d = Domain {
        key: arr(dom["recoveryKey"].as_str().unwrap()),
        chain_id: dom["chainId"].as_u64().unwrap(),
        pool: arr(dom["pool"].as_str().unwrap()),
    };
    for h in spm["depositHints"].as_array().unwrap() {
        let n: [u8; 16] = arr(h["nonce"].as_str().unwrap());
        let hint: [u8; 32] = arr(h["hint"].as_str().unwrap());
        assert_eq!(x(&d.deposit_hint(&n)), h["hint"].as_str().unwrap());
        assert_eq!(d.read_deposit_hint(&hint), Some(n));
    }
    for h in spm["actionHints"].as_array().unwrap() {
        let nf0: [u8; 32] = arr(h["nullifier"].as_str().unwrap());
        let words: Vec<[u8; 32]> = h["words"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| arr(w.as_str().unwrap()))
            .collect();
        let hint = Hint {
            op: Op::from_code(h["op"].as_u64().unwrap() as u8).unwrap(),
            a: h["a"].as_str().unwrap().parse().unwrap(),
            b: h["b"].as_str().unwrap().parse().unwrap(),
        };
        let sealed = d.action_hint(&nf0, &words, hint).unwrap();
        assert_eq!(x(&sealed), h["hint"].as_str().unwrap());
        assert_eq!(d.open_action_hint(&nf0, &words, &sealed), Some(hint));
    }
    for l in spm["links"].as_array().unwrap() {
        let nf0: [u8; 32] = arr(l["nullifier"].as_str().unwrap());
        let key: [u8; 32] = arr(l["linkKey"].as_str().unwrap());
        assert_eq!(
            x(&link_viewing(&key, d.chain_id, &d.pool, &nf0)),
            l["viewingSecret"].as_str().unwrap()
        );
    }
}

/// seal-pool-mono's scalar field order, big-endian 64-bit limbs.
const SPM_FIELD_ORDER: [u64; 4] = [
    0x3064_4e72_e131_a029,
    0xb850_45b6_8181_585d,
    0x2833_e848_79b9_7091,
    0x43e1_f593_f000_0001,
];

/// `int(bytes) mod m` for a 256-bit modulus, byte by byte (little-endian limbs, one spare).
fn reduce(bytes: &[u8], m: [u64; 4]) -> [u64; 5] {
    let m = [m[3], m[2], m[1], m[0], 0];
    let ge = |a: &[u64; 5]| {
        (0..5)
            .rev()
            .find(|&i| a[i] != m[i])
            .is_none_or(|i| a[i] > m[i])
    };
    let mut acc = [0u64; 5];
    for &byte in bytes {
        let mut carry = u64::from(byte);
        for limb in acc.iter_mut() {
            let wide = (u128::from(*limb) << 8) | u128::from(carry);
            *limb = wide as u64;
            carry = (wide >> 64) as u64;
        }
        while ge(&acc) {
            let mut borrow = 0u64;
            for i in 0..5 {
                let (d, b1) = acc[i].overflowing_sub(m[i]);
                let (d, b2) = d.overflowing_sub(borrow);
                acc[i] = d;
                borrow = u64::from(b1 || b2);
            }
        }
    }
    acc
}

/// A decimal below 2^320 as little-endian limbs.
fn decimal(s: &str) -> [u64; 5] {
    let mut acc = [0u64; 5];
    for c in s.bytes() {
        let mut carry = u128::from(c - b'0');
        for limb in acc.iter_mut() {
            let wide = u128::from(*limb) * 10 + carry;
            *limb = wide as u64;
            carry = wide >> 64;
        }
    }
    acc
}

/// The word list is the canonical BIP-39 English list.
#[test]
fn wordlist_is_canonical() {
    assert_eq!(wordlist().len(), 2048);
    assert!(wordlist().windows(2).all(|w| w[0] < w[1]));
    assert_eq!(
        hex(&Sha256::digest(WORDLIST.as_bytes())),
        "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda"
    );
}

/// Phrases read back from a numbered printout, in any case; a wrong word, order or count is
/// refused; entropy round-trips.
#[test]
fn phrases() {
    let p = PHRASES[1];
    let numbered: String = p
        .split(' ')
        .enumerate()
        .map(|(i, w)| format!("{}. {}\n", i + 1, w.to_uppercase()))
        .collect();
    assert_eq!(normalize_phrase(&numbered).unwrap(), p);
    let swapped = p.replacen("absurd document", "document absurd", 1);
    assert!(normalize_phrase(&swapped).is_err());
    assert!(normalize_phrase(&p.replacen("absurd", "absurdx", 1)).is_err());
    assert!(normalize_phrase(&p[..p.rfind(' ').unwrap()]).is_err());
    let e = phrase_entropy(p).unwrap();
    assert_eq!(phrase_from_entropy(&e), p);
}

/// The sampler keeps exactly the values below p and continues past the first 64 bytes when it
/// must; `elems` agrees with sampling the whole stream.
#[test]
fn sampler() {
    // 15 rejected words, then one kept: 16 words, too few for 2 values in 64 bytes.
    let mut stream = [0xffu8; 128];
    stream[60..64].copy_from_slice(&9u32.to_be_bytes());
    stream[64..68].copy_from_slice(&0x8000_000au32.to_be_bytes());
    assert!(sample::<2>(&stream[..64]).is_none());
    assert_eq!(sample::<2>(&stream).unwrap(), [F::new(9), F::new(10)]);
    let mut whole = vec![0u8; STREAM_BYTES];
    hkdf(b"ikm", "salt", "info", &mut whole);
    assert_eq!(
        elems::<8>(b"ikm", "salt", "info").unwrap(),
        sample::<8>(&whole).unwrap()
    );
}

/// A hint opens only with its own key, nullifier, words and chain; values that do not fit are
/// refused, except a direct payment's optional `b`.
#[test]
fn hints_bind_their_action() {
    let acct = Account::from_words(PHRASES[1]).unwrap();
    let other = Account::from_words(PHRASES[0]).unwrap();
    let d = domain(&acct);
    let nf0: [u8; 32] = arr(NF0);
    let words: Vec<[u8; 32]> = CM_OUT.iter().map(|w| arr(w)).collect();
    let hint = Hint {
        op: Op::Transfer,
        a: 5,
        b: 7,
    };
    let h = d.action_hint(&nf0, &words, hint).unwrap();
    assert_eq!(d.open_action_hint(&nf0, &words, &h), Some(hint));
    assert_eq!(domain(&other).open_action_hint(&nf0, &words, &h), None);
    let mut nf1 = nf0;
    nf1[31] ^= 1;
    assert_eq!(d.open_action_hint(&nf1, &words, &h), None);
    assert_eq!(d.open_action_hint(&nf0, &words[..2], &h), None);
    let other_chain = acct.domain(1, arr(POOL));
    assert_eq!(other_chain.open_action_hint(&nf0, &words, &h), None);
    let big = Hint {
        op: Op::Transfer,
        a: 1 << 120,
        b: 0,
    };
    assert!(d.action_hint(&nf0, &words, big).is_err());
    let both = Hint {
        op: Op::Transfer,
        a: (1 << 120) - 1,
        b: 1 << 100,
    };
    assert!(d.action_hint(&nf0, &words, both).is_err());
    let direct = Hint {
        op: Op::Direct,
        ..both
    };
    let h = d.action_hint(&nf0, &words, direct).unwrap();
    assert_eq!(
        d.open_action_hint(&nf0, &words, &h),
        Some(Hint { b: 0, ..direct })
    );
    // Deposit hints: only the owner reads them.
    let n = [7u8; 16];
    let dh = d.deposit_hint(&n);
    assert_eq!(d.read_deposit_hint(&dh), Some(n));
    assert_eq!(domain(&other).read_deposit_hint(&dh), None);
}
