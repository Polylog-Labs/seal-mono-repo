//! The X-Wing vectors of `clients/memo/vectors/xwing-vectors.json` (a subset of seal-pool-mono's
//! frozen vectors, docs/hash-based/SPEC.md §4.13).

use serde_json::Value;

use super::*;
use crate::memo;

pub(crate) fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../clients/memo/vectors/xwing-vectors.json"
    ))
    .unwrap()
}

pub(crate) fn raw(value: &Value) -> Vec<u8> {
    hex::decode(value.as_str().unwrap().trim_start_matches("0x")).unwrap()
}

fn raw_n<const N: usize>(value: &Value) -> [u8; N] {
    raw(value).try_into().unwrap()
}

#[test]
fn suite_parameters() {
    let suite = &vectors()["suite"];
    assert_eq!(suite["id"], SUITE);
    assert_eq!(suite["ekBytes"], EK_BYTES);
    assert_eq!(suite["ctBytes"], CT_BYTES);
    assert_eq!(suite["hybridEnvelopeBytes"], memo::MEMO_BYTES);
    assert_eq!(suite["plaintextBytes"], memo::PLAINTEXT_BYTES);
}

#[test]
fn xwing_vectors() {
    for case in vectors()["xwing"]["vectors"].as_array().unwrap() {
        let key = SecretKey::from_seed(&raw_n(&case["seed"]));
        assert_eq!(key.public().as_bytes().to_vec(), raw(&case["pk"]));
        let shared = PublicKey::parse(&raw(&case["pk"]))
            .unwrap()
            .encapsulate_with(&raw_n(&case["eseed"]));
        assert_eq!(shared.ct(), raw(&case["ct"]));
        assert_eq!(*shared.ss, raw_n(&case["ss"]));
        let opened = key.decapsulate(&raw_n(&case["ct"])).unwrap();
        assert_eq!(*opened.ss, *shared.ss);
    }
}

#[test]
fn every_encapsulation_is_fresh() {
    let key = SecretKey::derive(&[1; 32], Use::Viewing);
    let (first, second) = (key.public().encapsulate(), key.public().encapsulate());
    assert_ne!(first.ct(), second.ct());
    assert_ne!(*first.ss, *second.ss);
}

/// The account's viewing key derives from the words' viewing secret, as `clients/memo` derives it.
#[test]
fn viewing_key_of_the_words() {
    let v = vectors();
    let keys = &v["keys"];
    let account = seal_core::keys::Account::from_words(keys["phrase"].as_str().unwrap()).unwrap();
    assert_eq!(account.viewing.to_vec(), raw(&keys["account"]["secret"]));
    let key = memo::viewing_key(&account.viewing);
    assert_eq!(
        key.public().as_bytes().to_vec(),
        raw(&keys["account"]["ek"])
    );
}

/// Every rejected envelope of the vectors fails to open as a note of this pool, whatever the
/// reason (format, non-match, AEAD, role or field).
#[test]
fn rejected_envelopes_do_not_open_as_notes() {
    for case in vectors()["envelopes"]["rejected"].as_array().unwrap() {
        let secret: [u8; 32] = raw_n(&case["viewingSecret"]);
        let key = memo::viewing_key(&secret);
        let note = memo::open(&key, &raw(&case["envelope"])).and_then(|p| memo::read_note(&p));
        assert!(note.is_none(), "{}", case["name"]);
    }
}
