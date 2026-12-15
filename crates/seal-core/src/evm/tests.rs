#![cfg(test)]

//! Shared helpers of the flat-verifier tests (`tests_transact`, `tests_consolidate`) and the
//! checks that do not depend on one AIR: FRI folding, inversion, periodic columns, canonical
//! openings, and the committed forge fixtures.

use std::path::Path;
use std::sync::{Arc, Mutex};

use p3_air::BaseAir;
use p3_challenger::{
    ByteGrindingChallenger, CanObserve, CanSample, HashChallenger, SerializingChallenger32,
};
use p3_field::{BasedVectorSpace, Field, PrimeCharacteristicRing};
use p3_uni_stark::StarkConfig;
use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};

use super::*;
use crate::config::{ByteHash, P100, P100T, Pcs};
use crate::evm::tests_transact::transact_fixture;
use crate::evm::transcript::{Event, P};
use crate::transact::TransactAir;
use crate::{EF, F};

/// Hash challenger that logs every byte it absorbs and emits.
#[derive(Clone)]
pub(super) struct LogChallenger {
    pub(super) inner: HashChallenger<u8, ByteHash, 32>,
    pub(super) log: Arc<Mutex<Vec<Event>>>,
}

impl CanObserve<u8> for LogChallenger {
    fn observe(&mut self, value: u8) {
        self.log.lock().unwrap().push(Event::Observe(value));
        self.inner.observe(value);
    }
}

impl CanSample<u8> for LogChallenger {
    fn sample(&mut self) -> u8 {
        let v = self.inner.sample();
        self.log.lock().unwrap().push(Event::Sample(v));
        v
    }
}

impl ByteGrindingChallenger for LogChallenger {}

pub(super) type LogConfig = StarkConfig<Pcs, EF, SerializingChallenger32<F, LogChallenger>>;

fn random_ef(rng: &mut StdRng) -> EF {
    EF::from_basis_coefficients_fn(|_| F::from_u32(rng.random::<u32>() % P))
}

#[test]
fn idft_fold_equals_lagrange_fold() {
    let mut rng = StdRng::seed_from_u64(5);
    for (log_h, la) in [(13usize, 3usize), (10, 3), (9, 1), (4, 2)] {
        for idx in [0usize, 1, 5, (1 << log_h) - 1] {
            let evals: Vec<EF> = (0..1 << la).map(|_| random_ef(&mut rng)).collect();
            let beta = random_ef(&mut rng);
            assert_eq!(
                verify::fold_row_idft(idx, log_h, la, beta, &evals),
                verify::fold_row_pub(idx, log_h, la, beta, &evals)
            );
        }
    }
}

#[test]
fn norm_inversion_and_periodic_coefficients() {
    let mut rng = StdRng::seed_from_u64(8);
    for _ in 0..5 {
        let a = random_ef(&mut rng);
        assert_eq!(sol::inverse_via_norm(a), a.inverse());
    }
    let air = TransactAir::<2, 3>::new();
    let cols = air.periodic_columns().into_owned();
    let log_n = air.layout.rows.ilog2() as usize;
    let coeffs = sol::periodic_coefficients(&cols, log_n);
    let plan = verifier_sol::PeriodicPlan::new(&cols, 1 << log_n);
    let points = [
        EF::ZERO,
        EF::from_basis_coefficients_fn(|i| F::from_u32(1000 + i as u32)),
        EF::from_basis_coefficients_fn(|_| -F::ONE),
    ];
    for z in points
        .into_iter()
        .chain((0..5).map(|_| random_ef(&mut rng)))
    {
        let direct = constraints::periodic_at(&cols, log_n, z);
        assert_eq!(plan.eval(&cols, log_n, z), direct);
        for (c, d) in coeffs.iter().zip(&direct) {
            let v = c.iter().rev().fold(EF::ZERO, |acc, x| acc * z + *x);
            assert_eq!(v, *d);
        }
    }
}

#[test]
fn non_canonical_openings_are_rejected() {
    let (proof, pv) = transact_fixture(&P100, 0, 19);
    let v = Verifier::transact(&P100);
    let mut cd = encode_proof(&v.shape, &proof);
    let off = v.shape.head().opened;
    let x = u32::from_le_bytes(cd[off..off + 4].try_into().unwrap());
    let y = x as u64 + P as u64;
    if y < (1 << 32) {
        cd[off..off + 4].copy_from_slice(&(y as u32).to_le_bytes());
        assert_eq!(v.verify(&cd, &pv).unwrap_err(), VerifyError::NonCanonical);
    }
}

/// `"key": "0x…"` or `"key": [n, …]` from a fixture file (flat JSON, no nesting needed).
fn fixture_field<'a>(json: &'a str, key: &str) -> &'a str {
    let at = json
        .find(&format!("\"{key}\":"))
        .unwrap_or_else(|| panic!("no {key}"))
        + key.len()
        + 3;
    let rest = json[at..].trim_start();
    let end = if rest.starts_with('[') {
        rest.find(']').unwrap() + 1
    } else {
        rest[1..].find('"').unwrap() + 2
    };
    &rest[..end]
}

/// The committed forge fixtures of the direct verifiers still verify under the flat verifier
/// (the Solidity verifiers' mirror), and not against a changed root.
#[test]
fn committed_fixtures_verify() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../seal-pool/packages/contracts/test/fixtures/seal");
    let cases = [
        (
            Verifier::transact(&P100T),
            [
                "transact-transfer-p100t.json",
                "transact-withdraw-p100t.json",
            ],
        ),
        (
            Verifier::consolidate(&P100T),
            [
                "consolidate-eight-p100t.json",
                "consolidate-three-p100t.json",
            ],
        ),
    ];
    for (v, files) in &cases {
        for file in files {
            let json = std::fs::read_to_string(dir.join(file)).unwrap();
            let hexs = fixture_field(&json, "calldata")
                .trim_matches('"')
                .trim_start_matches("0x");
            let cd: Vec<u8> = (0..hexs.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hexs[i..i + 2], 16).unwrap())
                .collect();
            let pv: Vec<F> = fixture_field(&json, "pv")
                .trim_matches(|c| c == '[' || c == ']')
                .split(',')
                .map(|s| F::from_u32(s.trim().parse().unwrap()))
                .collect();
            assert_eq!(pv.len(), v.shape.num_public());
            assert!(v.verify(&cd, &pv).is_ok(), "{file} rejected");
            let mut bad = pv.clone();
            bad[0] += F::ONE;
            assert!(
                v.verify(&cd, &bad).is_err(),
                "{file} accepted a tampered root"
            );
        }
    }
}
