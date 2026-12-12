//! Calldata encoding of a direct proof (docs/SPEC.md §0.8).
//!
//! Every field element is its Montgomery form `a·2^32 mod p` (in [0, p)) as a little-endian u32:
//! the byte form Plonky3's keccak leaf hash and Fiat-Shamir transcript consume
//! (`MontyField31::to_unique_u32`), so the verifier hashes calldata slices as they are.
//! Layout (offsets in `Shape::head`):
//!
//! ```text
//! trace_commit[32] quotient_commit[32] random_commit[32]
//! opened: per point (random@z, trace@z, trace@z', chunk_0..7@z): values ‖ hiding values  (EF each)
//! fri_commit[32] × rounds
//! final_poly (EF × final_poly_len)
//! query_pow_witness (u32)
//! per query:
//!     batch 0 leaf preimage: random row ‖ salt
//!     batch 1 leaf preimage: trace row ‖ salt
//!     batch 2 leaf preimage: (chunk row ‖ salt) × chunks
//!     per FRI round: arity-1 sibling values (EF) ‖ salt
//! Merkle siblings (32 bytes each) to the end: batches 0, 1, 2 interleaved (b0[k], b1[k], b2[k]),
//! then FRI round 0, 1, ...
//! ```
//!
//! Witnesses of zero-bit grinding steps are always zero and are not encoded.

use p3_field::{BasedVectorSpace, Field, PrimeCharacteristicRing, PrimeField32};

#[cfg(feature = "prover")]
use crate::evm::shape::Shape;
#[cfg(feature = "prover")]
use crate::prove::DirectProof;
use crate::{EF, F};

/// Montgomery form of `x`: the u32 Plonky3 hashes and observes.
pub fn monty(x: F) -> u32 {
    (x * F::from_u64(1 << 32)).as_canonical_u32()
}

/// The element whose Montgomery form is `m` (any u32; reduced first).
pub fn from_monty(m: u32) -> F {
    F::from_u64(m as u64) * F::from_u64(1 << 32).inverse()
}

pub fn put_f(out: &mut Vec<u8>, x: F) {
    out.extend_from_slice(&monty(x).to_le_bytes());
}

pub fn put_ef(out: &mut Vec<u8>, x: &EF) {
    for c in x.as_basis_coefficients_slice() {
        put_f(out, *c);
    }
}

/// Encode `proof` for the verifier of `shape`. Panics if the proof does not have the shape.
#[cfg(feature = "prover")]
pub fn encode_proof(shape: &Shape, proof: &DirectProof) -> Vec<u8> {
    let head = shape.head();
    let mut out = Vec::with_capacity(head.siblings + 64 * 1024);
    let c = &proof.commitments;
    for cap in [
        &c.trace,
        &c.quotient_chunks,
        c.random.as_ref().expect("ZK proof"),
    ] {
        assert_eq!(cap.roots().len(), 1, "cap height 0");
        out.extend_from_slice(&cap.roots()[0]);
    }

    // Claimed openings: the uni-stark values, each followed by the hiding values for that point.
    let ov = &proof.opened_values;
    let (rand_open, fri) = &proof.opening_proof;
    let stark_points: Vec<&Vec<EF>> = [
        ov.random.as_ref().unwrap(),
        &ov.trace_local,
        ov.trace_next.as_ref().unwrap(),
    ]
    .into_iter()
    .chain(ov.quotient_chunks.iter())
    .collect();
    let hiding_points: Vec<&Vec<EF>> = rand_open.iter().flatten().flatten().collect();
    assert_eq!(stark_points.len(), shape.num_points());
    assert_eq!(hiding_points.len(), shape.num_points());
    for ((s, h), &w) in stark_points
        .iter()
        .zip(&hiding_points)
        .zip(&shape.point_widths)
    {
        assert_eq!(s.len() + h.len(), w);
        s.iter().chain(h.iter()).for_each(|x| put_ef(&mut out, x));
    }
    assert_eq!(out.len(), head.fri_commits);

    assert_eq!(fri.commit_phase_commits.len(), shape.log_arities.len());
    for cap in &fri.commit_phase_commits {
        out.extend_from_slice(&cap.roots()[0]);
    }
    assert_eq!(fri.final_poly.len(), shape.final_poly_len());
    fri.final_poly.iter().for_each(|x| put_ef(&mut out, x));
    put_f(&mut out, fri.query_pow_witness);
    assert_eq!(out.len(), head.queries);
    assert!(fri.commit_pow_witnesses.iter().all(|w| *w == F::default()));
    assert_eq!(fri.batch_pow_witness, F::default());
    assert_eq!(proof.ood_pow_witness, F::default());

    let q = shape.profile.num_queries;
    assert_eq!(fri.input_openings.len(), 3);
    for query in 0..q {
        for (b, batch) in fri.input_openings.iter().enumerate() {
            let rows = &batch.opened_values[query];
            let salts = &batch.opening_proof.0[query];
            assert_eq!(rows.len(), shape.batch_widths[b].len());
            for ((row, salt), &w) in rows.iter().zip(salts).zip(&shape.batch_widths[b]) {
                assert_eq!(row.len(), w);
                row.iter()
                    .chain(salt.iter())
                    .for_each(|x| put_f(&mut out, *x));
            }
        }
        for (r, step) in fri.commit_phase_openings.iter().enumerate() {
            let sib = &step.sibling_values[query];
            assert_eq!(sib.len(), (1 << shape.log_arities[r]) - 1);
            sib.iter().for_each(|x| put_ef(&mut out, x));
            let salts = &step.opening_proof.0[query];
            assert_eq!(salts.len(), 1);
            salts[0].iter().for_each(|x| put_f(&mut out, *x));
        }
    }
    assert_eq!(out.len(), head.siblings);

    // The three input batches' trees share height and indices, so their pruned streams have
    // equal length: interleave them sibling by sibling (walked in lockstep by the verifier).
    let streams: Vec<_> = fri
        .input_openings
        .iter()
        .map(|b| &b.opening_proof.1.sibling_hashes)
        .collect();
    assert!(streams.iter().all(|s| s.len() == streams[0].len()));
    for k in 0..streams[0].len() {
        streams.iter().for_each(|s| out.extend_from_slice(&s[k]));
    }
    for step in &fri.commit_phase_openings {
        step.opening_proof
            .1
            .sibling_hashes
            .iter()
            .for_each(|d| out.extend_from_slice(d));
    }
    out
}
