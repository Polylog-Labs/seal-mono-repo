//! The lazy low-degree extension and pruned Merkle digest layers (vendor/PATCHES.md §5) commit
//! and open exactly as upstream: same commitments, opened values and proof bytes, for Poseidon
//! and Keccak trees, on natural and shifted domains, for matrices of several heights in one
//! commitment (so pruned layers include injected matrices), for quotient chunks that are
//! extended only when committed (also after a proof abandoned its chunks), and for an LDE tall
//! enough that the opening reduction and the tree build run in several chunks and blocks.

use p3_challenger::FieldChallenger;
use p3_commit::{OpeningRequest, Pcs, UnivariateStarkPcs};
use p3_field::coset::TwoAdicMultiplicativeCoset;
use p3_field::{Field, PrimeCharacteristicRing, TwoAdicField};
use p3_koala_bear::default_koalabear_poseidon1_16;
use p3_matrix::dense::RowMajorMatrix;
use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};
use seal_agg::cfg::{
    Chal, Compress, Dft, EF, F, FriP, Hash, KChMmcs, KChal, KCompress, KHash, KMmcs, PlainChMmcs,
    PlainMmcs, fri_params,
};

const P: FriP = FriP {
    log_blowup: 3,
    num_queries: 6,
    max_log_arity: 2,
    log_final_poly_len: 0,
    commit_pow_bits: 0,
    query_pow_bits: 0,
};

fn evaluations(rng: &mut StdRng) -> Vec<(TwoAdicMultiplicativeCoset<F>, RowMajorMatrix<F>)> {
    // Heights 2^13, 2^9, 2^7 and 2^4 (tree injection), widths that are not multiples of the
    // packing, two domains shifted. The 2^16-row LDE spans several reduction chunks.
    [
        (13, 7, F::GENERATOR),
        (9, 13, F::ONE),
        (7, 5, F::GENERATOR),
        (4, 3, F::ONE),
    ]
    .into_iter()
    .map(|(log_h, w, shift)| {
        let values = (0..(w << log_h)).map(|_| rng.random::<F>()).collect();
        (
            TwoAdicMultiplicativeCoset::new(shift, log_h).unwrap(),
            RowMajorMatrix::new(values, w),
        )
    })
    .collect()
}

/// Commit, then open every matrix at two points, under `pcs`; return everything serialized.
fn run<Pc, Ch>(pcs: &Pc, mut challenger: Ch, seed: u64) -> Vec<u8>
where
    Pc: Pcs<EF, Ch, Domain = TwoAdicMultiplicativeCoset<F>>,
    Pc::Commitment: serde::Serialize,
    Pc::Proof: serde::Serialize,
    Ch: FieldChallenger<F>,
{
    let mut rng = StdRng::seed_from_u64(seed);
    let evals = evaluations(&mut rng);
    let n = evals.len();
    let (commitment, data) = pcs.commit(evals).unwrap();
    let z: EF = challenger.sample_algebra_element();
    let points = (0..n)
        .map(|i| vec![z, z + EF::from_u32(i as u32 + 1)])
        .collect();
    let (values, proof) = pcs
        .open(
            vec![OpeningRequest {
                prover_data: &data,
                points,
            }],
            &mut challenger,
        )
        .unwrap();
    let mut out = postcard::to_allocvec(&commitment).unwrap();
    out.extend(postcard::to_allocvec(&values).unwrap());
    out.extend(postcard::to_allocvec(&proof).unwrap());
    out
}

#[test]
fn lazy_poseidon_commitment_and_opening_match_dense() {
    let perm = default_koalabear_poseidon1_16();
    let mmcs = PlainMmcs::new(Hash::new(perm.clone()), Compress::new(perm.clone()), 0);
    let fri = fri_params(&P, PlainChMmcs::new(mmcs.clone()));
    let dense = p3_fri::TwoAdicFriPcs::new(Dft::default(), mmcs.clone(), fri);
    // Threshold 0: every matrix lazy. 4 KiB: all but the smallest. Pruning 0, 3 or more layers
    // than the trees have.
    for min_bytes in [0, 4096] {
        for prune in [0, 3, 40] {
            let pruned = mmcs.clone().with_pruned_layers(prune);
            let fri = fri_params(&P, PlainChMmcs::new(pruned.clone()));
            let lazy =
                p3_fri::TwoAdicFriPcs::new(Dft::default(), pruned, fri).with_lazy_lde(min_bytes);
            for seed in 0..3 {
                let a = run(&dense, Chal::new(perm.clone()), seed);
                let b = run(&lazy, Chal::new(perm.clone()), seed);
                assert_eq!(a, b, "seed {seed}, threshold {min_bytes}, prune {prune}");
            }
        }
    }
}

#[test]
fn lazy_keccak_commitment_and_opening_match_dense() {
    let h = p3_keccak::Keccak256Hash {};
    let mmcs = KMmcs::new(KHash::new(h), KCompress::new(h), 0);
    let fri = fri_params(&P, KChMmcs::new(mmcs.clone()));
    let dense = p3_fri::TwoAdicFriPcs::new(Dft::default(), mmcs.clone(), fri);
    for prune in [0, 3] {
        let pruned = mmcs.clone().with_pruned_layers(prune);
        let fri = fri_params(&P, KChMmcs::new(pruned.clone()));
        let lazy = p3_fri::TwoAdicFriPcs::new(Dft::default(), pruned, fri).with_lazy_lde(0);
        for seed in 0..3 {
            let a = run(&dense, KChal::from_hasher(vec![], h), seed);
            let b = run(&lazy, KChal::from_hasher(vec![], h), seed);
            assert_eq!(a, b, "seed {seed}, prune {prune}");
        }
    }
}

#[test]
fn pruned_trees_drop_their_bottom_layers() {
    use p3_commit::Mmcs;
    let perm = default_koalabear_poseidon1_16();
    let mmcs =
        PlainMmcs::new(Hash::new(perm.clone()), Compress::new(perm), 0).with_pruned_layers(3);
    let mut rng = StdRng::seed_from_u64(9);
    let m = |h: usize, w: usize, rng: &mut StdRng| {
        RowMajorMatrix::new((0..h * w).map(|_| rng.random::<F>()).collect(), w)
    };
    let (_, tree) = mmcs.commit(vec![m(1 << 10, 4, &mut rng), m(1 << 8, 3, &mut rng)]);
    assert_eq!(tree.pruned_layers(), 3);
    // A height that is not a power of two is never pruned.
    let (_, tree) = mmcs.commit(vec![m(24, 4, &mut rng)]);
    assert_eq!(tree.pruned_layers(), 0);
}

/// Two chunks of a quotient domain of 2^11 points on `shift`, then a small matrix kept dense.
fn quotient_chunks(
    rng: &mut StdRng,
    shift: F,
) -> [(TwoAdicMultiplicativeCoset<F>, RowMajorMatrix<F>); 3] {
    [
        (shift, 10, 5),
        (shift * F::two_adic_generator(11), 10, 5),
        (shift, 3, 5),
    ]
    .map(|(s, log_h, w)| {
        let values = (0..(w << log_h)).map(|_| rng.random::<F>()).collect();
        (
            TwoAdicMultiplicativeCoset::new(s, log_h).unwrap(),
            RowMajorMatrix::new(values, w),
        )
    })
}

/// Quotient chunks as the batch prover commits them: `get_quotient_ldes`, then `commit_ldes`,
/// then an opening. A lazy PCS defers the chunks' extension to the commitment.
fn run_quotient<Pc, Ch>(pcs: &Pc, mut challenger: Ch, seed: u64) -> Vec<u8>
where
    Pc: UnivariateStarkPcs<EF, Ch, Domain = TwoAdicMultiplicativeCoset<F>>,
    Pc::Commitment: serde::Serialize,
    Pc::Proof: serde::Serialize,
    Ch: FieldChallenger<F>,
{
    let mut rng = StdRng::seed_from_u64(seed);
    let ldes = pcs
        .get_quotient_ldes(quotient_chunks(&mut rng, F::GENERATOR), 2)
        .unwrap();
    let (commitment, data) = pcs.commit_ldes(ldes).unwrap();
    let z: EF = challenger.sample_algebra_element();
    let points = (0..3).map(|_| vec![z]).collect();
    let (values, proof) = pcs
        .open(
            vec![OpeningRequest {
                prover_data: &data,
                points,
            }],
            &mut challenger,
        )
        .unwrap();
    let mut out = postcard::to_allocvec(&commitment).unwrap();
    out.extend(postcard::to_allocvec(&values).unwrap());
    out.extend(postcard::to_allocvec(&proof).unwrap());
    out
}

#[test]
fn lazy_quotient_chunks_match_dense() {
    let h = p3_keccak::Keccak256Hash {};
    let mmcs = KMmcs::new(KHash::new(h), KCompress::new(h), 0);
    let fri = fri_params(&P, KChMmcs::new(mmcs.clone()));
    let dense = p3_fri::TwoAdicFriPcs::new(Dft::default(), mmcs.clone(), fri);
    for min_bytes in [0, 4096] {
        let pruned = mmcs.clone().with_pruned_layers(3);
        let fri = fri_params(&P, KChMmcs::new(pruned.clone()));
        let lazy = p3_fri::TwoAdicFriPcs::new(Dft::default(), pruned, fri)
            .with_lazy_lde(min_bytes)
            .with_lazy_quotients(true);
        for seed in 0..3 {
            let a = run_quotient(&dense, KChal::from_hasher(vec![], h), seed);
            let b = run_quotient(&lazy, KChal::from_hasher(vec![], h), seed);
            assert_eq!(a, b, "seed {seed}, threshold {min_bytes}");
        }
    }
}

/// A proof that stops between `get_quotient_ldes` and `commit_ldes` leaves records of its
/// deferred chunks. The next proof's chunks, of the same sizes and so likely at the same
/// addresses, lie on other cosets; they still commit and open as upstream.
#[test]
fn abandoned_quotient_chunks_leave_later_commitments_unchanged() {
    let h = p3_keccak::Keccak256Hash {};
    let mmcs = KMmcs::new(KHash::new(h), KCompress::new(h), 0);
    let fri = fri_params(&P, KChMmcs::new(mmcs.clone()));
    let dense = p3_fri::TwoAdicFriPcs::new(Dft::default(), mmcs.clone(), fri);
    let fri = fri_params(&P, KChMmcs::new(mmcs.clone()));
    let lazy = p3_fri::TwoAdicFriPcs::new(Dft::default(), mmcs, fri)
        .with_lazy_lde(0)
        .with_lazy_quotients(true);
    for seed in 0..3 {
        let a = run_quotient(&dense, KChal::from_hasher(vec![], h), seed);
        let mut rng = StdRng::seed_from_u64(seed);
        let other = F::GENERATOR * F::two_adic_generator(13);
        let chunks = quotient_chunks(&mut rng, other);
        drop(UnivariateStarkPcs::<EF, KChal>::get_quotient_ldes(&lazy, chunks, 2).unwrap());
        let b = run_quotient(&lazy, KChal::from_hasher(vec![], h), seed);
        assert_eq!(a, b, "seed {seed}");
    }
}
