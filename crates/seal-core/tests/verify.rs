//! The native verifier for a relayer (`seal_core::verify`, docs/SPEC.md §5.7) on the committed
//! forge fixtures of the direct verifiers: it accepts what `TransactVerifierP100T` and
//! `ConsolidateVerifierP100T` accept and rejects their rejections, non-canonical encodings of
//! every field word included. Runs with the verifier alone:
//! `cargo test --release -p seal-core --no-default-features --features verifier --test verify`.

use std::path::{Path, PathBuf};
use std::time::Instant;

use p3_field::PrimeCharacteristicRing;
use seal_core::F;
use seal_core::config::{EXT_DEGREE, SALT};
use seal_core::evm::shape::FB;
use seal_core::evm::{Shape, Verifier, VerifyError};
use seal_core::verify::{PROFILE, WORD, public_values, verify_consolidate, verify_transact};
use serde_json::Value;

/// KoalaBear's modulus, the bound of a canonical public value and of a canonical proof word.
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
    check(verify_transact, &transacts(), &consolidates()[0], 76);
}

#[test]
fn consolidate_fixtures() {
    check(verify_consolidate, &consolidates(), &transacts()[0], 93);
}

/// Field words of a proof, each replaced by its alias `v + p`: the same residue in other bytes.
struct Alias {
    what: String,
    words: Vec<usize>,
    /// The deployed verifier's verdict (SPEC §0.9): `NonCanonical` is `VerifyFailed(2)`,
    /// `Merkle` is 8 and `Duplicate` is 9.
    verdict: VerifyError,
}

/// Aliases in every region of a direct proof of `shape` whose queries open `indices`.
///
/// The transcript observes the opened values, the final polynomial and the PoW witness, and
/// requires them canonical. A Merkle commitment binds the bytes of every other word: the input
/// leaves and, per FRI round, the siblings and the salt, hashed with the verifier's own folded
/// value in its canonical form (SPEC §0.8, §0.9). An alias there changes the leaf: its tree's
/// root no longer matches, or, first, the digest of another query that opens the same leaf.
/// Every FRI word is aliased alone, and every query's siblings together; of each input row, the
/// first and last value and salt words.
fn aliases(shape: &Shape, indices: &[usize]) -> Vec<Alias> {
    let head = shape.head();
    let observed = [
        ("opened value", head.opened, shape.num_opened() * EXT_DEGREE),
        (
            "final polynomial",
            head.final_poly,
            shape.final_poly_len() * EXT_DEGREE,
        ),
        ("PoW witness", head.pow, 1),
    ];
    let mut out: Vec<Alias> = observed
        .into_iter()
        .flat_map(|(what, start, words)| {
            (0..words).map(move |k| Alias {
                what: format!("{what} word {k}"),
                words: vec![start + FB * k],
                verdict: VerifyError::NonCanonical,
            })
        })
        .collect();
    // A changed leaf of query `q` in a tree whose leaves are keyed by `index >> shift`.
    let changed_leaf = |q: usize, shift: usize| {
        let key = indices[q] >> shift;
        let shared = (0..indices.len()).any(|o| o != q && indices[o] >> shift == key);
        if shared {
            VerifyError::Duplicate
        } else {
            VerifyError::Merkle
        }
    };
    for q in 0..indices.len() {
        let mut at = head.queries + q * head.per_query;
        for (b, widths) in shape.batch_widths.iter().enumerate() {
            for (m, &w) in widths.iter().enumerate() {
                for k in [0, w - 1, w, w + SALT - 1] {
                    out.push(Alias {
                        what: format!("query {q} batch {b} row {m} word {k}"),
                        words: vec![at + FB * k],
                        verdict: changed_leaf(q, 0),
                    });
                }
                at += (w + SALT) * FB;
            }
        }
        let mut siblings = Vec::new();
        let mut shift = 0;
        for (r, &la) in shape.log_arities.iter().enumerate() {
            shift += la;
            let values = ((1 << la) - 1) * EXT_DEGREE;
            siblings.extend((0..values).map(|k| at + FB * k));
            for k in 0..values + SALT {
                out.push(Alias {
                    what: format!("query {q} FRI round {r} word {k}"),
                    words: vec![at + FB * k],
                    verdict: changed_leaf(q, shift),
                });
            }
            at += shape.fri_query_bytes(r);
        }
        // The first FRI tree checked is round 0's.
        out.push(Alias {
            what: format!("query {q} every FRI sibling word"),
            words: siblings,
            verdict: changed_leaf(q, shape.log_arities[0]),
        });
    }
    out
}

/// Each alias of `f`'s proof gets the deployed verifier's verdict from `verify`.
fn check_aliases(verify: Verify, verifier: &Verifier, f: &Fixture) {
    let pv: Vec<F> = f.pv.iter().map(|&x| F::from_u32(x)).collect();
    let indices = verifier
        .verify(&f.proof, &pv)
        .expect("fixture verifies")
        .indices;
    let mut proof = f.proof.clone();
    for alias in aliases(&verifier.shape, &indices) {
        for &at in &alias.words {
            let word = u32::from_le_bytes(f.proof[at..at + FB].try_into().unwrap());
            assert!(word < P, "{}: {} is not canonical", f.name, alias.what);
            proof[at..at + FB].copy_from_slice(&(word + P).to_le_bytes());
        }
        assert_eq!(
            verify(&proof, &f.pv),
            Err(alias.verdict),
            "{}: {}",
            f.name,
            alias.what
        );
        for &at in &alias.words {
            proof[at..at + FB].copy_from_slice(&f.proof[at..at + FB]);
        }
    }
}

/// `TransactVerifierP100T`'s verdict on a non-canonical word anywhere in a transact proof.
#[test]
fn transact_aliases_get_the_on_chain_verdict() {
    let verifier = Verifier::transact(&PROFILE);
    for f in &transacts() {
        check_aliases(verify_transact, &verifier, f);
    }
}

/// `ConsolidateVerifierP100T`'s verdict on a non-canonical word anywhere in a consolidation
/// proof.
#[test]
fn consolidate_aliases_get_the_on_chain_verdict() {
    let verifier = Verifier::consolidate(&PROFILE);
    for f in &consolidates() {
        check_aliases(verify_consolidate, &verifier, f);
    }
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
