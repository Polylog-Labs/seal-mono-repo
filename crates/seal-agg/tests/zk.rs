//! Check the hiding structure of batch client proofs (docs/ZK.md §2, §6 and SPEC §A.1).
//! A proof made on the live path (`prove_client`, masks and salts from
//! `InnerCfg::new_os`) carries the random codewords, randomizer and salts that docs/ZK.md
//! assumes. Those counts are seal-core's constants, which `seal_core::tests_zk` pins to the
//! document. Two proofs of one witness differ.

use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use seal_agg::batch::{ClientProof, P100_BATCH};
use seal_agg::child::{Child, Transact};
use seal_air::transact::{Layout, QUOTIENT_CHUNKS};
use seal_core::config::{EXT_DEGREE, NUM_RANDOM_CODEWORDS, P100, SALT};

// Reference for ProverSampling.sample: Plonky3 accepts high 31-bit Montgomery
// residues. Use raw u32s here so this replay is independent of its field sampler.
fn sample_field(rng: &mut StdRng) -> seal_agg::cfg::F {
    use p3_field::{PrimeCharacteristicRing, PrimeField32};
    use seal_agg::cfg::F;

    loop {
        let residue = rng.next_u32() >> 1;
        if residue < F::ORDER_U32 {
            return F::from_u32(residue) * F::from_u32(1_057_030_144);
        }
    }
}

/// The hiding structure docs/ZK.md §2 describes, read off a batch client proof.
fn assert_hiding(c: &ClientProof) {
    let p = &c.proof;
    let (random, fri) = &p.opening_proof;
    assert!(
        random
            .iter()
            .flatten()
            .flatten()
            .all(|v| v.len() == NUM_RANDOM_CODEWORDS),
        "random codewords per opening point"
    );
    let randomizer = p.opened_values.random.as_ref().expect("ZK proof");
    assert_eq!(
        randomizer.len() + random[0][0][0].len(),
        EXT_DEGREE + NUM_RANDOM_CODEWORDS
    );
    assert_eq!(random[1][0].len(), 2, "trace opened at ζ and g·ζ");
    assert_eq!(p.opened_values.quotient_chunks.len(), QUOTIENT_CHUNKS);
    assert_eq!(
        p.degree_bits,
        Layout::new(2, 3).rows.ilog2() as usize + 1,
        "trace extended by N rows"
    );
    assert_eq!(
        fri.input_openings[0].opened_values.len(),
        P100_BATCH.inner.num_queries
    );
    let input_salts = fri
        .input_openings
        .iter()
        .flat_map(|b| b.opening_proof.0.iter().flatten());
    let fri_salts = fri
        .commit_phase_openings
        .iter()
        .flat_map(|s| s.opening_proof.0.iter().flatten());
    assert!(input_salts.chain(fri_salts).all(|s| s.len() == SALT));
}

#[test]
fn batch_client_proofs_are_hiding_and_fresh() {
    let docs = include_str!("../../../docs/hash-based/ZK.md");
    assert!(
        docs.lines()
            .any(|line| line == format!("batch_client_queries = {}", P100_BATCH.inner.num_queries))
    );
    assert_eq!(P100_BATCH.inner.log_blowup, P100.log_blowup);
    let w = Transact::padding_witness(&mut StdRng::seed_from_u64(45));
    let a = Transact::prove_client(&P100_BATCH, &w);
    let b = Transact::prove_client(&P100_BATCH, &w);
    assert_eq!(a.pv, b.pv);
    for c in [&a, &b] {
        assert!(Transact::verify_client(&P100_BATCH, c));
        assert_hiding(c);
    }
    let (pa, pb) = (&a.proof, &b.proof);
    assert_ne!(pa.commitments.trace, pb.commitments.trace);
    assert_ne!(
        pa.commitments.quotient_chunks,
        pb.commitments.quotient_chunks
    );
    assert_ne!(pa.commitments.random, pb.commitments.random);
    assert_ne!(pa.opened_values.random, pb.opened_values.random);
}

/// Read the committed trace back on the doubled subgroup and compare every lane
/// with the raw field draws in the row layout used by TraceRows.interpolate_trace.
#[test]
fn hiding_pcs_interleaves_trace_and_sampled_rows() {
    use p3_commit::{Pcs, UnivariateStarkPcs};
    use p3_matrix::{Matrix, dense::RowMajorMatrix};
    use p3_uni_stark::StarkGenericConfig;
    use seal_agg::cfg::{Chal, EF, F, InnerCfg, InnerPcs};

    const WIDTH: usize = 2;
    let height = Layout::new(2, 3).rows;
    let masks = || StdRng::seed_from_u64(43);
    let cfg = InnerCfg::with_rngs(P100_BATCH.inner, masks(), StdRng::seed_from_u64(44));
    let mut draws = StdRng::from_rng(&mut masks());
    let original: Vec<F> = (0..height * WIDTH).map(|i| F::new(i as u32)).collect();
    let pcs = cfg.pcs();
    let domain = <InnerPcs as Pcs<EF, Chal>>::natural_domain_for_degree(pcs, 2 * height);
    let (_, data) = <InnerPcs as Pcs<EF, Chal>>::commit(
        pcs,
        [(domain, RowMajorMatrix::new(original.clone(), WIDTH))],
    )
    .unwrap();
    let rows = <InnerPcs as UnivariateStarkPcs<EF, Chal>>::get_evaluations_on_domain_no_random(
        pcs, &data, 0, domain,
    );
    assert_eq!(
        (rows.height(), rows.width()),
        (2 * height, WIDTH + NUM_RANDOM_CODEWORDS)
    );
    for (i, witness) in original.chunks_exact(WIDTH).enumerate() {
        let mut even = witness.to_vec();
        even.extend((0..NUM_RANDOM_CODEWORDS).map(|_| sample_field(&mut draws)));
        let odd: Vec<F> = (0..rows.width())
            .map(|_| sample_field(&mut draws))
            .collect();
        assert_eq!(&*rows.row_slice(2 * i).unwrap(), even);
        assert_eq!(&*rows.row_slice(2 * i + 1).unwrap(), odd);
    }
}

/// Check each chunk against its sampled mask, then reconstruct the full quotient,
/// both on each chunk coset and at additional bit-reversed LDE positions.
#[test]
fn hiding_pcs_recomposes_all_masked_chunks() {
    use p3_commit::{Pcs, PolynomialSpace, UnivariateStarkPcs};
    use p3_field::{Field, PrimeCharacteristicRing, TwoAdicField};
    use p3_matrix::{Matrix, dense::RowMajorMatrix};
    use p3_uni_stark::StarkGenericConfig;
    use p3_util::reverse_bits_len;
    use seal_agg::cfg::{Chal, EF, F, InnerCfg, InnerPcs};

    let n = Layout::new(2, 3).rows;
    let masks = || StdRng::seed_from_u64(51);
    let cfg = InnerCfg::with_rngs(P100_BATCH.inner, masks(), StdRng::seed_from_u64(52));
    let mut draws = StdRng::from_rng(&mut masks());
    let pcs = cfg.pcs();
    let trace = <InnerPcs as Pcs<EF, Chal>>::natural_domain_for_degree(pcs, 2 * n);
    let domain = trace.create_disjoint_domain(n * QUOTIENT_CHUNKS);
    let parts = domain.split_domains(QUOTIENT_CHUNKS);
    let quotient = |x: F, lane: usize| {
        x.exp_u64((3 * n + 1) as u64) + F::new(lane as u32 + 1) * x.exp_u64(n as u64) + x
    };
    let matrices = parts.iter().map(|part| {
        let values = part
            .iter()
            .flat_map(|x| (0..EXT_DEGREE).map(move |j| quotient(x, j)))
            .collect();
        (*part, RowMajorMatrix::new(values, EXT_DEGREE))
    });
    let masked = <InnerPcs as UnivariateStarkPcs<EF, Chal>>::get_quotient_ldes(
        pcs,
        matrices,
        QUOTIENT_CHUNKS,
    )
    .unwrap();
    let nodes: Vec<_> = parts
        .iter()
        .map(|part| part.shift().exp_u64(n as u64))
        .collect();
    // The private stream first supplies the extra columns on each input coset,
    // then the coefficients in chunk, degree, column order.
    for _ in 0..parts.len() * n * NUM_RANDOM_CODEWORDS {
        let _: F = sample_field(&mut draws);
    }
    let width = EXT_DEGREE + NUM_RANDOM_CODEWORDS;
    let free: Vec<Vec<F>> = (0..parts.len() - 1)
        .map(|_| (0..n * width).map(|_| sample_field(&mut draws)).collect())
        .collect();
    let normalizers: Vec<F> = nodes
        .iter()
        .enumerate()
        .map(|(i, &a)| {
            nodes
                .iter()
                .enumerate()
                .filter(|(j, _)| *j != i)
                .map(|(_, &b)| a / b - F::ONE)
                .product::<F>()
                .inverse()
        })
        .collect();
    assert_eq!(masked.len(), QUOTIENT_CHUNKS);
    let height = (2 * n) << P100.log_blowup;
    assert!(
        masked
            .iter()
            .all(|m| m.height() == height && m.width() == EXT_DEGREE + NUM_RANDOM_CODEWORDS)
    );
    let log = height.ilog2() as usize;
    let chunk_starts = (0..QUOTIENT_CHUNKS).map(|i| i * (height / domain.size()));
    for exponent in chunk_starts.chain([1, 17, height - 1]) {
        let x = F::GENERATOR * F::two_adic_generator(log).exp_u64(exponent as u64);
        let x_n = x.exp_u64(n as u64);
        let row = reverse_bits_len(exponent, log);
        let mut sum = [F::ZERO; EXT_DEGREE];
        for (i, chunk) in masked.iter().enumerate() {
            let selector: F = nodes
                .iter()
                .enumerate()
                .filter(|(j, _)| *j != i)
                .map(|(_, &other)| (x_n - other) / (nodes[i] - other))
                .product();
            for (j, v) in sum.iter_mut().enumerate() {
                let eval_mask = |coeffs: &[F]| {
                    coeffs
                        .chunks_exact(width)
                        .rev()
                        .fold(F::ZERO, |acc, coeff| acc * x + coeff[j])
                };
                let mask = if let Some(coeffs) = free.get(i) {
                    eval_mask(coeffs)
                } else {
                    -free
                        .iter()
                        .zip(&normalizers)
                        .map(|(coeffs, &c)| c * eval_mask(coeffs))
                        .sum::<F>()
                        / normalizers[i]
                };
                // Reduce the known quotient modulo X^n - nodes[i] to obtain
                // the degree-<n interpolant on this chunk's coset.
                let a = nodes[i];
                let plain = (a.cube() + F::ONE) * x + F::new(j as u32 + 1) * a;
                let actual = chunk.get(row, j).unwrap();
                assert_eq!(
                    actual,
                    plain + (x_n / a - F::ONE) * mask,
                    "chunk {i}, lane {j}, exponent {exponent}"
                );
                *v += selector * actual;
            }
        }
        assert_eq!(
            sum,
            std::array::from_fn(|j| quotient(x, j)),
            "exponent {exponent}"
        );
    }
}

/// The initial FRI randomizer has five data columns and five additional hiding
/// columns sampled on the same doubled subgroup used in TraceRows.toSamples.
#[test]
fn hiding_pcs_randomizer_rows_match_the_sampled_fields() {
    use p3_commit::{Pcs, UnivariateStarkPcs};
    use p3_matrix::Matrix;
    use p3_uni_stark::StarkGenericConfig;
    use seal_agg::cfg::{Chal, EF, F, InnerCfg, InnerPcs};

    let masks = || StdRng::seed_from_u64(53);
    let cfg = InnerCfg::with_rngs(P100_BATCH.inner, masks(), StdRng::seed_from_u64(54));
    let pcs = cfg.pcs();
    let height = 2 * Layout::new(2, 3).rows;
    let width = EXT_DEGREE + NUM_RANDOM_CODEWORDS;
    let domain = <InnerPcs as Pcs<EF, Chal>>::natural_domain_for_degree(pcs, height);
    let (_, data) =
        <InnerPcs as UnivariateStarkPcs<EF, Chal>>::get_opt_randomization_poly_commitment(
            pcs,
            [domain],
        )
        .unwrap()
        .expect("hiding PCS provides the FRI randomizer");
    let rows = <InnerPcs as UnivariateStarkPcs<EF, Chal>>::get_evaluations_on_domain_no_random(
        pcs, &data, 0, domain,
    );
    assert_eq!((rows.height(), rows.width()), (height, width));
    let mut draws = masks();
    for i in 0..height {
        let expected: Vec<F> = (0..width).map(|_| sample_field(&mut draws)).collect();
        assert_eq!(&*rows.row_slice(i).unwrap(), expected);
    }
}

#[test]
fn merkle_salts_follow_parent_and_fork_streams() {
    use p3_commit::Mmcs;
    use p3_field::PrimeCharacteristicRing;
    use p3_koala_bear::default_koalabear_poseidon1_16;
    use p3_matrix::dense::RowMajorMatrix;
    use seal_agg::cfg::{Compress, F, Hash, HidingMmcs};

    let seeded = || StdRng::seed_from_u64(55);
    let mut parent_rng = seeded();
    let perm = default_koalabear_poseidon1_16();
    let parent = HidingMmcs::new(Hash::new(perm.clone()), Compress::new(perm), 0, seeded());
    let fork = parent.clone();
    let mut fork_rng = StdRng::from_rng(&mut parent_rng);
    // Alternate trees and reuse each generator to check that opening rows
    // does not advance the generator and independent commitments do.
    for _ in 0..2 {
        for (tree, rng) in [(&parent, &mut parent_rng), (&fork, &mut fork_rng)] {
            let matrices = vec![RowMajorMatrix::new(vec![F::ZERO; 16], 1); 2];
            let (_, data) = tree.commit(matrices);
            let opened: Vec<_> = (0..16)
                .map(|row| tree.open_batch(row, &data).unpack().1.0)
                .collect();
            for matrix in 0..2 {
                for salts in &opened {
                    let expected: Vec<_> = (0..SALT).map(|_| sample_field(rng)).collect();
                    assert_eq!(salts[matrix], expected);
                }
            }
        }
    }
}
