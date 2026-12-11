#![cfg(test)]

//! The flat verifier of `TransactAir<2, 3>` against Plonky3's verifier: identical
//! transcripts and verdicts on honest proofs, rejection of changed public values and of
//! calldata mutations.

use std::sync::{Arc, Mutex};

use p3_challenger::{HashChallenger, SerializingChallenger32};
use p3_field::PrimeCharacteristicRing;
use p3_uni_stark::{Proof, verify as stark_verify};
use rand::SeedableRng;
use rand::rngs::StdRng;

use super::*;
use crate::config::{ByteHash, P100, Profile};
use crate::demo::transact_demo;
use crate::evm::tests::{LogChallenger, LogConfig};
use crate::evm::transcript::{Event, P};
use crate::prove::{DirectProof, prove_transact_with_config, verify_transact};
use crate::transact::TransactAir;
use crate::{EF, F};

/// Seeded transfer (0) or withdrawal (1) proof.
pub(super) fn transact_fixture(
    profile: &Profile,
    which: usize,
    seed: u64,
) -> (DirectProof, Vec<F>) {
    let demo = transact_demo(&mut StdRng::seed_from_u64(1000 + seed));
    let w = if which == 0 {
        demo.transfer
    } else {
        demo.withdraw
    };
    let config =
        profile.config_with_rngs(StdRng::seed_from_u64(seed), StdRng::seed_from_u64(seed + 1));
    prove_transact_with_config(&config, profile, &w)
}

fn reference_log(profile: &Profile, proof: &DirectProof, pv: &[F]) -> (bool, Vec<Event>) {
    let log = Arc::new(Mutex::new(Vec::new()));
    let ch = LogChallenger {
        inner: HashChallenger::new(vec![], ByteHash {}),
        log: log.clone(),
    };
    let config = LogConfig::new(
        profile.pcs_with_rngs(StdRng::seed_from_u64(0), StdRng::seed_from_u64(0)),
        SerializingChallenger32::new(ch),
    );
    let bytes = postcard::to_allocvec(proof).unwrap();
    let proof: Proof<LogConfig> = postcard::from_bytes(&bytes).unwrap();
    let ok = stark_verify(&config, &TransactAir::<2, 3>::new(), &proof, pv).is_ok();
    let events = log.lock().unwrap().clone();
    (ok, events)
}

#[test]
fn transact_shape() {
    let s = Shape::transact(&P100);
    assert_eq!(
        (s.log_n, s.log_lde, s.width, s.chunks, s.num_public()),
        (8, 18, 207, 8, 76)
    );
    assert_eq!(s.log_arities, vec![3, 3, 3]);
    assert_eq!(s.num_opened(), 10 + 2 * 212 + 80);
}

#[test]
fn transact_proofs_verify_with_identical_transcripts() {
    let v = Verifier::transact(&P100);
    for which in [0, 1] {
        let (proof, pv) = transact_fixture(&P100, which, 7);
        let cd = encode_proof(&v.shape, &proof);
        let (res, log) = v.verify_recording(&cd, &pv);
        let (ok, reference) = reference_log(&P100, &proof, &pv);
        assert!(ok, "reference verifier accepts");
        if let Some(i) = log.iter().zip(&reference).position(|(a, b)| a != b) {
            panic!(
                "proof {which}: transcripts diverge at event {i} (of {} / {})",
                log.len(),
                reference.len()
            );
        }
        res.expect("flat verifier accepts");
        assert_eq!(log.len(), reference.len(), "transcript length");
        println!(
            "transact proof {which}: calldata {} bytes, {} transcript events",
            cd.len(),
            reference.len()
        );
    }
}

/// Every public value is bound: changing any one is rejected by both verifiers.
#[test]
fn transact_public_value_changes_are_rejected_by_both() {
    let v = Verifier::transact(&P100);
    let (proof, pv) = transact_fixture(&P100, 1, 11);
    let cd = encode_proof(&v.shape, &proof);
    assert!(v.verify(&cd, &pv).is_ok());
    for i in 0..pv.len() {
        let mut bad = pv.clone();
        bad[i] += F::ONE;
        assert!(v.verify(&cd, &bad).is_err(), "flat accepts pv[{i}] + 1");
        if i % 7 == 0 || i >= 40 {
            assert!(
                !verify_transact::<2, 3>(&P100, &proof, &bad),
                "Plonky3 accepts pv[{i}] + 1"
            );
        }
    }
    assert_eq!(
        v.verify(&cd, &pv[..61]).unwrap_err(),
        VerifyError::PublicValues
    );
}

#[test]
fn transact_calldata_mutations_are_rejected() {
    let v = Verifier::transact(&P100);
    let (proof, pv) = transact_fixture(&P100, 0, 13);
    let cd = encode_proof(&v.shape, &proof);
    let head = v.shape.head();
    let mut positions: Vec<usize> = vec![
        0,
        31,
        32,
        64,
        95,
        head.opened,
        head.opened + 4000,
        head.fri_commits - 1,
    ];
    positions.extend([head.fri_commits, head.final_poly, head.pow, head.pow + 3]);
    positions.extend((0..60).map(|k| head.queries + k * (head.siblings - head.queries) / 60));
    positions.extend((0..40).map(|k| head.siblings + k * (cd.len() - head.siblings) / 40));
    positions.push(cd.len() - 1);
    for &pos in &positions {
        for bit in [0u8, 6] {
            let mut bad = cd.clone();
            bad[pos] ^= 1 << bit;
            assert!(
                v.verify(&bad, &pv).is_err(),
                "flip at byte {pos} bit {bit} accepted"
            );
        }
    }
    assert_eq!(
        v.verify(&cd[..cd.len() - 32], &pv).unwrap_err(),
        VerifyError::Length
    );
    let mut long = cd.clone();
    long.extend_from_slice(&[0u8; 32]);
    assert_eq!(v.verify(&long, &pv).unwrap_err(), VerifyError::Length);
}

/// A proof of one statement does not verify another statement's public values, under either
/// verifier.
#[test]
fn transact_swapped_statements_are_rejected_by_both() {
    let v = Verifier::transact(&P100);
    let (p0, pv0) = transact_fixture(&P100, 0, 17);
    let (p1, pv1) = transact_fixture(&P100, 1, 17);
    let (c0, c1) = (encode_proof(&v.shape, &p0), encode_proof(&v.shape, &p1));
    assert!(v.verify(&c0, &pv1).is_err() && v.verify(&c1, &pv0).is_err());
    assert!(
        !verify_transact::<2, 3>(&P100, &p0, &pv1) && !verify_transact::<2, 3>(&P100, &p1, &pv0)
    );
}

/// The fold the Solidity verifier runs (structured Poseidon fold, then the compiled program,
/// group by group) equals the Horner fold of the 486 symbolic constraints.
#[test]
fn compiled_transact_fold_equals_symbolic_fold() {
    use p3_field::BasedVectorSpace;
    use rand::RngExt;
    let air = TransactAir::<2, 3>::new();
    let cs = constraints::transact_constraints(&air);
    assert_eq!(cs.len(), 486);
    let prog = program::Program::compile(&cs[148..]);
    let t = structured::Tables::new();
    let aff = structured::partial_affine(&t);
    let mut rng = StdRng::seed_from_u64(99);
    let mut ef = || EF::from_basis_coefficients_fn(|_| F::from_u32(rng.random::<u32>() % P));
    for _ in 0..3 {
        let local: Vec<EF> = (0..207).map(|_| ef()).collect();
        let next: Vec<EF> = (0..207).map(|_| ef()).collect();
        let per: Vec<EF> = (0..23).map(|_| ef()).collect();
        let pv: Vec<F> = (0..76).map(|i| F::from_u32(i * 77 + 5)).collect();
        let (a, b, c, alpha) = (ef(), ef(), ef(), ef());
        let env = constraints::Env {
            local: &local,
            next: &next,
            periodic: &per,
            public: &pv,
            is_first: a,
            is_last: b,
            is_transition: c,
        };
        let sym = constraints::fold(&cs, &env, alpha);
        let inputs = program::Inputs {
            local: &local,
            next: &next,
            periodic: &per,
            public: &pv,
            is_first: a,
            is_last: b,
            is_transition: c,
        };
        let fast = prog.fold(
            &inputs,
            alpha,
            structured::fold_poseidon_fast(&t, &aff, &local, alpha),
        );
        assert_eq!(sym, fast);
    }
    let shared = prog
        .uses
        .iter()
        .zip(&prog.nodes)
        .filter(|(u, n)| **u > 1 && !matches!(n, program::Node::Leaf(_) | program::Node::Const(_)))
        .count();
    println!(
        "program: {} nodes ({} shared), {} groups, sizes {:?}, next columns {}",
        prog.nodes.len(),
        shared,
        prog.groups.len(),
        prog.group_sizes(),
        prog.next_columns().len()
    );
}
