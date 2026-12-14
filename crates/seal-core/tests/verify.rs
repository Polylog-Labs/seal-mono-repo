//! The native verifier for a relayer (`seal_core::verify`, docs/SPEC.md §5.7) on the committed
//! forge fixtures of the direct verifiers: it accepts what `TransactVerifierP100T` and
//! `ConsolidateVerifierP100T` accept and rejects their rejections. Runs with the verifier alone:
//! `cargo test --release -p seal-core --no-default-features --features verifier --test verify`.

use std::path::{Path, PathBuf};
use std::time::Instant;

use seal_core::evm::{Verifier, VerifyError};
use seal_core::verify::{PROFILE, WORD, public_values, verify_consolidate, verify_transact};
use serde_json::Value;

/// KoalaBear's modulus, the bound of a canonical public value.
const P: u32 = 0x7f00_0001;
/// Verifications per fixture in `verify_time_per_proof`.
const TIMED_RUNS: u32 = 20;

type Verify = fn(&[u8], &[u32]) -> Result<(), VerifyError>;

struct Fixture {
    name: &'static str,
    proof: Vec<u8>,
    pv: Vec<u32>,
}

fn testdata() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../seal-pool/packages/contracts/test/fixtures/seal")
}

/// `calldata` (the proof bytes) and `pv` of a fixture written by `seal-stark fixture-transact` /
/// `seal-stark fixture-consolidate`.
fn fixture(name: &'static str) -> Fixture {
    let json: Value =
        serde_json::from_str(&std::fs::read_to_string(testdata().join(name)).unwrap()).unwrap();
    let hex = json["calldata"].as_str().unwrap().trim_start_matches("0x");
    let proof = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect();
    let pv = json["pv"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| u32::try_from(x.as_u64().unwrap()).unwrap())
        .collect();
    Fixture { name, proof, pv }
}

fn transacts() -> [Fixture; 2] {
    [
        fixture("transact-transfer-p100t.json"),
        fixture("transact-withdraw-p100t.json"),
    ]
}

fn consolidates() -> [Fixture; 2] {
    [
        fixture("consolidate-eight-p100t.json"),
        fixture("consolidate-three-p100t.json"),
    ]
}

/// Every fixture verifies; a changed public value, a non-canonical one, a changed proof byte, a
/// truncated proof and the other relation's statement are rejected.
fn check(verify: Verify, fixtures: &[Fixture], other: &Fixture, num_public: usize) {
    for f in fixtures {
        assert_eq!(f.pv.len(), num_public, "{}", f.name);
        assert_eq!(verify(&f.proof, &f.pv), Ok(()), "{} rejected", f.name);

        let mut pv = f.pv.clone();
        pv[0] = (pv[0] + 1) % P;
        assert!(verify(&f.proof, &pv).is_err(), "{}: changed root", f.name);
        let mut pv = f.pv.clone();
        pv[num_public - 1] = P;
        assert_eq!(
            verify(&f.proof, &pv),
            Err(VerifyError::PublicValues),
            "{}: pv >= p",
            f.name
        );
        assert_eq!(
            verify(&f.proof, &f.pv[..num_public - 1]),
            Err(VerifyError::PublicValues),
            "{}: missing public value",
            f.name
        );

        let mut proof = f.proof.clone();
        let mid = proof.len() / 2;
        proof[mid] ^= 1;
        assert!(verify(&proof, &f.pv).is_err(), "{}: changed byte", f.name);
        assert_eq!(
            verify(&f.proof[..f.proof.len() - 1], &f.pv),
            Err(VerifyError::Length),
            "{}: truncated",
            f.name
        );
    }
    assert!(verify(&other.proof, &other.pv).is_err(), "{}", other.name);
}

#[test]
fn transact_fixtures() {
    check(verify_transact, &transacts(), &consolidates()[0], 124);
}

#[test]
fn consolidate_fixtures() {
    check(verify_consolidate, &consolidates(), &transacts()[0], 173);
}

/// `public_values` reads `abi.encode(uint256[N])` words: big-endian, at most 32 bits each.
#[test]
fn public_values_from_abi_words() {
    let f = &transacts()[0];
    let words: Vec<u8> =
        f.pv.iter()
            .flat_map(|&x| {
                let mut w = [0u8; WORD];
                w[WORD - 4..].copy_from_slice(&x.to_be_bytes());
                w
            })
            .collect();
    assert_eq!(public_values(&words), Ok(f.pv.clone()));
    assert_eq!(
        public_values(&words[..words.len() - 1]),
        Err(VerifyError::PublicValues)
    );
    let mut wide = words.clone();
    wide[WORD - 5] = 1;
    assert_eq!(public_values(&wide), Err(VerifyError::PublicValues));
}

/// One verifier serves every thread of a relayer.
#[test]
fn verifies_across_threads() {
    let (t, c) = (transacts(), consolidates());
    std::thread::scope(|s| {
        for k in 0..4 {
            let (t, c) = (&t[k % 2], &c[k % 2]);
            s.spawn(move || {
                assert_eq!(verify_transact(&t.proof, &t.pv), Ok(()));
                assert_eq!(verify_consolidate(&c.proof, &c.pv), Ok(()));
            });
        }
    });
}

/// Time to build each verifier (once per process) and per verification, one thread. Printed
/// with `--nocapture`; SPEC §5.7 records the numbers.
#[test]
fn verify_time_per_proof() {
    let t = Instant::now();
    Verifier::transact(&PROFILE);
    let transact_build = t.elapsed();
    let t = Instant::now();
    Verifier::consolidate(&PROFILE);
    let consolidate_build = t.elapsed();
    println!(
        "build: transact verifier {:.1} ms, consolidate verifier {:.1} ms",
        transact_build.as_secs_f64() * 1e3,
        consolidate_build.as_secs_f64() * 1e3
    );
    let cases: [(Verify, [Fixture; 2]); 2] = [
        (verify_transact, transacts()),
        (verify_consolidate, consolidates()),
    ];
    for (verify, fixtures) in &cases {
        for f in fixtures {
            assert_eq!(verify(&f.proof, &f.pv), Ok(()));
            let t = Instant::now();
            for _ in 0..TIMED_RUNS {
                assert_eq!(verify(&f.proof, &f.pv), Ok(()));
            }
            let each = t.elapsed() / TIMED_RUNS;
            println!(
                "{}: {} bytes, {:.2} ms per proof",
                f.name,
                f.proof.len(),
                each.as_secs_f64() * 1e3
            );
        }
    }
}
