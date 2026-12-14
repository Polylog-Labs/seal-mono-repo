#![cfg(test)]

//! ConsolidateAir: honest proofs, compatibility with TransactAir's notes and nullifiers, and
//! one rejected tamper per constraint family (docs/SPEC.md §6.8).

use p3_air::check_all_constraints;
use p3_field::PrimeCharacteristicRing;
use p3_matrix::dense::RowMajorMatrix;
use rand::SeedableRng;
use rand::rngs::StdRng;
use seal_air::consolidate::{
    ALO, CM_NONZERO, ConsolidateAir, Layout, QUOTIENT_CHUNKS, R, WIDTH, row,
};
use seal_air::params::DIGEST;
use seal_air::params::TAG_NF;
use seal_air::trace::blake3::{self, STEPS};
use seal_air::transact::TransactAir;

use crate::tests_transact::test_scope;

use crate::F;
use crate::hash::Digest;
use crate::note::{
    Asset, MODE_AAVE, Note, Owner, Sk, asset_id, pk, position_id, random_digest, random_sk,
};
use crate::trace::consolidate::{ConsolidateWitness, Input, Output, generate_trace, public_values};
use crate::tree::Tree;

type Air81 = ConsolidateAir<8, 1>;
type W81 = ConsolidateWitness<8, 1>;

const TOKEN: [u8; 20] = [0xa0; 20];
/// Unrelated leaves before Alice's notes.
const OFFSET: u32 = 3;

/// Alice owns ten notes of the token (100, 110, …, 190 shares), one of another token and one of
/// the token's Aave position; Bob owns one note of the token.
struct World {
    rng: StdRng,
    asset: Asset,
    alice: Sk,
    bob: Sk,
    tree: Tree,
    notes: Vec<Note>,
}

const OTHER_TOKEN: usize = 10;
const AAVE: usize = 11;
const BOBS: usize = 12;

impl World {
    fn new() -> Self {
        let mut rng = StdRng::seed_from_u64(7);
        let asset = asset_id(&TOKEN);
        let (alice, bob) = (random_sk(&mut rng), random_sk(&mut rng));
        let (pa, pb) = (pk(&alice), pk(&bob));
        let mut notes: Vec<Note> = (0..10)
            .map(|i| Note {
                asset,
                shares: 100 + 10 * i as u128,
                owner: Owner::new(pa, &mut rng),
            })
            .collect();
        notes.push(Note {
            asset: asset_id(&[0xb0; 20]),
            shares: 1000,
            owner: Owner::new(pa, &mut rng),
        });
        notes.push(Note {
            asset: position_id(&TOKEN, MODE_AAVE),
            shares: 40,
            owner: Owner::new(pa, &mut rng),
        });
        notes.push(Note {
            asset,
            shares: 70,
            owner: Owner::new(pb, &mut rng),
        });
        let mut tree = Tree::new();
        for _ in 0..OFFSET {
            tree.insert(random_digest(&mut rng));
        }
        for n in &notes {
            tree.insert(n.commitment());
        }
        Self {
            rng,
            asset,
            alice,
            bob,
            tree,
            notes,
        }
    }

    fn spend(&self, note: usize) -> Input {
        let index = OFFSET + note as u32;
        Input::Note {
            note: self.notes[note],
            index,
            path: Box::new(self.tree.path(index)),
        }
    }

    fn dummy(&mut self) -> Input {
        Input::Dummy {
            rho: random_digest(&mut self.rng),
        }
    }

    fn out(&mut self, shares: u128) -> Output {
        Output {
            blind: core::array::from_fn(|_| random_digest(&mut self.rng)[0]),
            shares,
        }
    }

    fn witness(&mut self, inputs: [Input; 8], shares: u128) -> W81 {
        let ctx = core::array::from_fn(|j| F::from_u32(j as u32 * 13 + 5));
        let outputs = [self.out(shares)];
        W81 {
            asset: self.asset,
            root: self.tree.root(),
            sk: self.alice,
            inputs,
            outputs,
            ctx,
            scope: test_scope(),
        }
    }

    /// Notes 0..7 (100 + … + 170 = 1080) into one.
    fn eight(&mut self) -> W81 {
        let inputs = core::array::from_fn(|i| self.spend(i));
        self.witness(inputs, 1080)
    }

    /// Notes 2, 5 and 9 (120 + 150 + 190 = 460) and five dummies, interleaved.
    fn three(&mut self) -> W81 {
        let inputs = [
            self.dummy(),
            self.spend(2),
            self.dummy(),
            self.dummy(),
            self.spend(5),
            self.dummy(),
            self.spend(9),
            self.dummy(),
        ];
        self.witness(inputs, 460)
    }
}

fn lay() -> Layout {
    Layout::new(8, 1)
}

fn trace_pv(w: &W81) -> (RowMajorMatrix<F>, Vec<F>) {
    (generate_trace(&Air81::new(), w, 0), public_values(w))
}

/// Rows at which some constraint fails.
fn bad_rows(t: &RowMajorMatrix<F>, pv: &[F]) -> Vec<usize> {
    let mut rows: Vec<usize> = check_all_constraints(&Air81::new(), t, pv, None)
        .failures
        .iter()
        .map(|f| f.row / STEPS)
        .collect();
    rows.sort_unstable();
    rows.dedup();
    rows
}

fn check(w: &W81) -> Vec<usize> {
    let (t, pv) = trace_pv(w);
    bad_rows(&t, &pv)
}

fn at(b: usize, o: usize) -> usize {
    Layout::at(b, o)
}

/// The statement constraints read the final row of each BLAKE3 block.
fn cell(t: &mut RowMajorMatrix<F>, block: usize, col: usize) -> &mut F {
    &mut t.values[((block + 1) * STEPS - 1) * WIDTH + col]
}

fn output_of(t: &RowMajorMatrix<F>, block: usize) -> Digest {
    let start = ((block + 1) * STEPS - 1) * WIDTH;
    blake3::output(&t.values[start..start + WIDTH])
}

/// Rebuild all compression rows after changing a statement input.
fn rebuild(t: &mut RowMajorMatrix<F>) {
    for rows in t.values.chunks_exact_mut(STEPS * WIDTH) {
        let last = &rows[(STEPS - 1) * WIDTH..];
        let input = blake3::input(last);
        let aux = core::array::from_fn(|i| last[blake3::AUX + i]);
        let extra = last[blake3::WIDTH..].to_vec();
        blake3::write_block(rows, WIDTH, &input, &aux, &extra);
    }
}

#[test]
fn honest_witnesses_satisfy_the_constraints() {
    let mut world = World::new();
    assert_eq!(check(&world.eight()), Vec::<usize>::new());
    assert_eq!(check(&world.three()), Vec::<usize>::new());
    // Every input disabled: a zero-share output.
    let inputs = core::array::from_fn(|_| world.dummy());
    assert_eq!(check(&world.witness(inputs, 0)), Vec::<usize>::new());
    // One real input (a re-randomisation of a note).
    let mut inputs: [Input; 8] = core::array::from_fn(|_| world.dummy());
    inputs[7] = world.spend(9);
    assert_eq!(check(&world.witness(inputs, 190)), Vec::<usize>::new());
}

#[test]
fn enabled_zero_share_input_requires_a_nonzero_commitment_witness() {
    let mut world = World::new();
    let mut note = world.notes[0];
    note.shares = 0;
    let index = world.tree.insert(note.commitment());
    let mut inputs = core::array::from_fn(|_| world.dummy());
    inputs[0] = Input::Note {
        note,
        index,
        path: Box::new(world.tree.path(index)),
    };
    inputs[1] = Input::Dummy {
        rho: [F::ZERO; DIGEST],
    };
    let w = world.witness(inputs, 0);
    let (mut trace, pv) = trace_pv(&w);
    assert!(bad_rows(&trace, &pv).is_empty());
    let row = at(0, row::IN_CM);
    let start = ((row + 1) * STEPS - 1) * WIDTH;
    trace.values[start + CM_NONZERO..start + WIDTH].fill(F::ZERO);
    assert_eq!(bad_rows(&trace, &pv), vec![row]);
}

#[test]
fn maximal_carries() {
    // Eight notes whose sum is exactly 2^128 − 1: every limb boundary carries.
    let mut rng = StdRng::seed_from_u64(9);
    let asset = asset_id(&[1; 20]);
    let sk = random_sk(&mut rng);
    let big = u128::MAX / 8;
    let shares: [u128; 8] = core::array::from_fn(|i| if i < 7 { big } else { u128::MAX - 7 * big });
    let notes: Vec<Note> = shares
        .iter()
        .map(|&s| Note {
            asset,
            shares: s,
            owner: Owner::new(pk(&sk), &mut rng),
        })
        .collect();
    let mut tree = Tree::new();
    for n in &notes {
        tree.insert(n.commitment());
    }
    let inputs = core::array::from_fn(|i| Input::Note {
        note: notes[i],
        index: i as u32,
        path: Box::new(tree.path(i as u32)),
    });
    let mut w = W81 {
        asset,
        root: tree.root(),
        sk,
        inputs,
        outputs: [Output {
            blind: [F::ONE; 7],
            shares: u128::MAX,
        }],
        ctx: [F::ZERO; 8],
        scope: test_scope(),
    };
    assert_eq!(check(&w), Vec::<usize>::new());
    w.outputs[0].shares = u128::MAX - 1;
    assert_eq!(check(&w), vec![lay().cons], "deflation by one");
}

#[test]
fn other_shapes() {
    // ConsolidateAir<2, 1> and <4, 2> (signed carries): the layout and trace are generic.
    let mut world = World::new();
    let w = ConsolidateWitness::<2, 1> {
        asset: world.asset,
        root: world.tree.root(),
        sk: world.alice,
        inputs: [world.spend(0), world.spend(3)],
        outputs: [world.out(230)],
        ctx: [F::ZERO; 8],
        scope: test_scope(),
    };
    let air = ConsolidateAir::<2, 1>::new();
    assert!(
        check_all_constraints(&air, &generate_trace(&air, &w, 0), &public_values(&w), None)
            .failures
            .is_empty()
    );
    let w = ConsolidateWitness::<4, 2> {
        asset: world.asset,
        root: world.tree.root(),
        sk: world.alice,
        inputs: [
            world.spend(0),
            world.spend(1),
            world.dummy(),
            world.spend(4),
        ],
        outputs: [world.out(0xffff), world.out(351)],
        ctx: [F::ZERO; 8],
        scope: test_scope(),
    };
    let air = ConsolidateAir::<4, 2>::new();
    let (t, pv) = (generate_trace(&air, &w, 0), public_values(&w));
    // 100 + 110 + 140 = 350 ≠ 0xffff + 351: unbalanced, rejected at the CONS row only.
    let rows: Vec<usize> = check_all_constraints(&air, &t, &pv, None)
        .failures
        .iter()
        .map(|f| f.row / STEPS)
        .collect();
    assert!(
        !rows.is_empty() && rows.iter().all(|&r| r == air.layout.cons),
        "{rows:?}"
    );
    let w = ConsolidateWitness::<4, 2> {
        outputs: [world.out(300), world.out(50)],
        ..w
    };
    assert!(
        check_all_constraints(&air, &generate_trace(&air, &w, 0), &public_values(&w), None)
            .failures
            .is_empty()
    );
}

/// Notes, nullifiers and the tree are TransactAir's: a consolidated note is spent by a
/// transact proof, and a note's nullifier is the same whichever circuit spends it.
#[test]
fn shares_one_pool_with_transact() {
    use crate::trace::transact as tx;
    let mut world = World::new();
    let w = world.three();
    let pv = public_values(&w);
    let l = lay();
    // Note 5 (input 4) has the same nullifier under TransactAir.
    let spend5 = tx::Input::Note {
        note: world.notes[5],
        sk: world.alice,
        index: OFFSET + 5,
        path: Box::new(world.tree.path(OFFSET + 5)),
    };
    assert_eq!(
        tx::input_nullifier(&spend5, &world.asset, &test_scope())[..],
        pv[l.pv.nf[4]..l.pv.nf[4] + DIGEST]
    );
    // The output note, inserted into the tree, is spent by a TransactAir<2, 3> withdrawal.
    let out = w.outputs[0].note(&world.alice, &world.asset);
    let cm: Digest = core::array::from_fn(|j| pv[l.pv.cm_out[0] + j]);
    assert_eq!(cm, out.commitment());
    let i = world.tree.insert(cm);
    let a = pk(&world.alice);
    let tw = tx::TransactWitness::<2, 3> {
        asset: world.asset,
        root: world.tree.root(),
        inputs: [
            tx::Input::Note {
                note: out,
                sk: world.alice,
                index: i,
                path: Box::new(world.tree.path(i)),
            },
            tx::Input::Dummy {
                sk: world.alice,
                rho: random_digest(&mut world.rng),
            },
        ],
        outputs: [
            tx::Output {
                pre: Owner::new(a, &mut world.rng).pre(),
                shares: 400,
            },
            tx::Output {
                pre: Owner::new(a, &mut world.rng).pre(),
                shares: 0,
            },
            tx::Output {
                pre: Owner::new(a, &mut world.rng).pre(),
                shares: 0,
            },
        ],
        public_out: 60,
        ctx: [F::ZERO; 8],
        scope: test_scope(),
        refund: false,
    };
    let air = TransactAir::<2, 3>::new();
    assert!(
        check_all_constraints(
            &air,
            &tx::generate_trace(&air, &tw, 0),
            &tx::public_values(&tw),
            None
        )
        .failures
        .is_empty()
    );
}

#[test]
fn each_tamper_class_is_rejected() {
    let mut world = World::new();
    let l = lay();

    // Wrong root: every enabled input's root row.
    let (t, mut pv) = trace_pv(&world.three());
    pv[l.pv.root + 3] += F::ONE;
    assert_eq!(
        bad_rows(&t, &pv),
        vec![at(1, row::ROOT), at(4, row::ROOT), at(6, row::ROOT)],
        "root"
    );

    // Inflation by one share.
    let mut w = world.eight();
    w.outputs[0].shares += 1;
    assert_eq!(check(&w), vec![l.cons], "inflation");

    // Mixed positions: another token's note, or the token's Aave position, among idle notes.
    // Its commitment under the proof's asset is not in the tree.
    for (k, name) in [(OTHER_TOKEN, "another token"), (AAVE, "Aave and idle")] {
        let mut inputs: [Input; 8] = core::array::from_fn(|i| world.spend(i));
        inputs[3] = world.spend(k);
        let total = 1080 - 130 + world.notes[k].shares;
        assert_eq!(
            check(&world.witness(inputs, total)),
            vec![at(3, row::ROOT)],
            "{name}"
        );
    }
    // The output under another position: its CM1 row carries another asset.
    let (mut t, mut pv) = trace_pv(&world.eight());
    let aave = position_id(&TOKEN, MODE_AAVE);
    for m in 0..6 {
        let [lo, hi] = crate::hash::words(aave[m]);
        *cell(&mut t, at(0, row::OUT_CM1), 18 + 2 * m) = lo;
        *cell(&mut t, at(0, row::OUT_CM1), 19 + 2 * m) = hi;
    }
    rebuild(&mut t);
    pv[l.pv.cm_out[0]..l.pv.cm_out[0] + DIGEST].copy_from_slice(&output_of(&t, at(0, row::OUT_CM)));
    assert_eq!(
        bad_rows(&t, &pv),
        vec![at(0, row::OUT_CM1)],
        "output position"
    );

    // The same note twice: equal nullifiers, caught on the NEQ rows of that pair (input 2 and
    // input 6: one NEQ row).
    let mut inputs: [Input; 8] = core::array::from_fn(|i| world.spend(i));
    inputs[6] = world.spend(2);
    let w = world.witness(inputs, 1080 - 160 + 120);
    let q = l.neq_pairs.iter().position(|&p| p == (2, 6)).unwrap();
    assert_eq!(check(&w), vec![Layout::neq_row(q)], "duplicate");
    // Two dummies with the same rho collide too.
    let rho = random_digest(&mut world.rng);
    let mut inputs: [Input; 8] = core::array::from_fn(|i| world.spend(i));
    inputs[0] = Input::Dummy { rho };
    inputs[1] = Input::Dummy { rho };
    let w = world.witness(inputs, 1080 - 210);
    let rows = check(&w);
    assert!(
        !rows.is_empty()
            && rows.iter().all(|&r| l
                .neq_pairs
                .iter()
                .enumerate()
                .any(|(q, &p)| p == (0, 1) && Layout::neq_row(q) == r)),
        "{rows:?}"
    );

    // Wrong key: Bob's note in Alice's proof (pk(sk) does not open its precommitment), and
    // Alice's notes in a proof under Bob's key.
    let mut inputs: [Input; 8] = core::array::from_fn(|i| world.spend(i));
    inputs[5] = world.spend(BOBS);
    let w = world.witness(inputs, 1080 - 150 + 70);
    assert_eq!(check(&w), vec![at(5, row::IN_PK)], "Bob's note");
    let mut w = world.three();
    w.sk = world.bob;
    assert_eq!(
        check(&w),
        vec![at(1, row::IN_PK), at(4, row::IN_PK), at(6, row::IN_PK)],
        "Bob's key"
    );

    // A dummy with shares.
    let (mut t, pv) = trace_pv(&world.three());
    for r in at(0, row::IN_PK)..=at(0, row::IN_CM) {
        *cell(&mut t, r, R) = F::ONE;
    }
    *cell(&mut t, at(0, row::IN_CM), DIGEST) = F::ONE;
    rebuild(&mut t);
    assert!(
        bad_rows(&t, &pv).contains(&at(0, row::IN_CM)),
        "dummy shares"
    );

    // A dummy dressed as note 2 (tag TAG_NF, its index, X = its commitment) to reproduce its
    // nullifier and so block it: input 0 is a dummy, note 2 is spent by input 1.
    let (mut t, mut pv) = trace_pv(&world.three());
    let real: Vec<F> = pv[l.pv.nf[1]..l.pv.nf[1] + DIGEST].to_vec();
    let cm2 = world.notes[2].commitment();
    let (nk_r, nf_r) = (at(0, row::NK), at(0, row::NF));
    let tag = crate::note::tagged(TAG_NF);
    *cell(&mut t, nk_r, 0) = tag[0];
    *cell(&mut t, nk_r, 1) = tag[1];
    *cell(&mut t, nk_r, 18) = F::from_u32(OFFSET + 2);
    for m in 0..DIGEST {
        *cell(&mut t, nk_r, R + m) = cm2[m];
        *cell(&mut t, nf_r, m) = cm2[m];
    }
    for r in at(0, row::IN_CM)..at(0, row::PATH) {
        *cell(&mut t, r, ALO) = F::from_u32(OFFSET + 2);
    }
    rebuild(&mut t);
    let nk = output_of(&t, nk_r);
    for m in 0..DIGEST {
        *cell(&mut t, nf_r, DIGEST + m) = nk[m];
    }
    rebuild(&mut t);
    pv[l.pv.nf[0]..l.pv.nf[0] + DIGEST].copy_from_slice(&output_of(&t, nf_r));
    assert_eq!(
        &pv[l.pv.nf[0]..l.pv.nf[0] + DIGEST],
        &real[..],
        "the forged dummy reproduces the nullifier"
    );
    let rows = bad_rows(&t, &pv);
    assert!(rows.contains(&nk_r), "dummy as real: {rows:?}");

    // A public nullifier or output commitment that is not the trace's.
    let (t, mut pv) = trace_pv(&world.eight());
    pv[l.pv.nf[6] + 1] += F::ONE;
    assert_eq!(bad_rows(&t, &pv), vec![at(6, row::NF)], "nullifier");
    let (t, mut pv) = trace_pv(&world.eight());
    pv[l.pv.cm_out[0] + 7] += F::ONE;
    assert_eq!(bad_rows(&t, &pv), vec![at(0, row::OUT_CM)], "cmOut");
    // A nullifier published in another input's slot.
    let (t, mut pv) = trace_pv(&world.eight());
    let (a, b) = (l.pv.nf[1], l.pv.nf[2]);
    let nf1: Vec<F> = pv[a..a + DIGEST].to_vec();
    pv.copy_within(b..b + DIGEST, a);
    pv[b..b + DIGEST].copy_from_slice(&nf1);
    let rows = bad_rows(&t, &pv);
    assert!(
        rows.contains(&at(1, row::NF)) && rows.contains(&at(2, row::NF)),
        "swapped nullifiers: {rows:?}"
    );
}

#[test]
fn p100_security_of_consolidate_air() {
    use crate::config::P100;
    let air = Air81::new();
    let s = P100.security_of(&air, air.layout.rows);
    eprintln!("ConsolidateAir<8,1> P100 {s:?}");
    assert_eq!(s.num_quotient_chunks, QUOTIENT_CHUNKS);
    assert!(
        s.proven_bits >= 100,
        "P100 proven {} bits for ConsolidateAir",
        s.proven_bits
    );
}

/// The profile of direct proofs keeps at least 100 proven bits (docs/SPEC.md §0.6).
#[test]
fn p100t_security_of_consolidate_air() {
    use crate::config::P100T;
    let air = Air81::new();
    let s = P100T.security_of(&air, air.layout.rows);
    eprintln!("ConsolidateAir<8,1> P100T {s:?}");
    assert!(
        s.proven_bits >= 100,
        "P100T proven {} bits for ConsolidateAir",
        s.proven_bits
    );
}

/// Real ZK proofs (OS randomness), timed: 8 → 1 and 3 real + 5 dummies → 1. Every class of
/// public value is bound: a changed root, nullifier, output commitment or ctx is rejected.
#[test]
fn honest_proofs_verify() {
    use crate::config::P100;
    use crate::prove::{prove_consolidate, verify_consolidate};
    let mut world = World::new();
    let l = lay();
    let cases = [
        ("8 -> 1", world.eight()),
        ("3 real + 5 dummies -> 1", world.three()),
    ];
    let mut nfs = Vec::new();
    for (name, w) in &cases {
        let t = std::time::Instant::now();
        let (proof, pv) = prove_consolidate(&P100, w);
        let prove_ms = t.elapsed().as_millis();
        let t = std::time::Instant::now();
        assert!(verify_consolidate::<8, 1>(&P100, &proof, &pv), "{name}");
        let verify_ms = t.elapsed().as_millis();
        let bytes = postcard::to_allocvec(&proof).unwrap().len();
        eprintln!(
            "{name}: prove {prove_ms} ms, verify {verify_ms} ms, proof {bytes} bytes (postcard)"
        );
        nfs.extend(pv[l.pv.nf[0]..l.pv.cm_out[0]].chunks(8).map(|c| c.to_vec()));
        for i in [
            l.pv.root,
            l.pv.nf[0],
            l.pv.nf[3] + 5,
            l.pv.nf[7] + 7,
            l.pv.cm_out[0],
            l.pv.cm_out[0] + 7,
            l.pv.ctx,
            l.pv.ctx + 7,
        ] {
            let mut bad = pv.clone();
            bad[i] += F::ONE;
            assert!(
                !verify_consolidate::<8, 1>(&P100, &proof, &bad),
                "{name}: accepted tampered pv[{i}]"
            );
        }
    }
    // Notes 2 and 5 are spent in both proofs and publish the same nullifier; every other
    // published nullifier, dummies included, is distinct.
    let mut uniq = nfs.clone();
    uniq.sort();
    uniq.dedup();
    assert_eq!(uniq.len(), nfs.len() - 2);
}

/// The flat Rust mirror of the EVM verifier (`evm::Verifier`, used read-only here) accepts a
/// consolidation proof given only `Shape::of` (512 rows, 8 chunks), the symbolic constraints
/// and the periodic columns repeated to the trace height: what a generated
/// ConsolidateVerifier needs (docs/SPEC.md §6.9). Also gives the calldata size.
#[test]
fn flat_evm_mirror_verifies() {
    use crate::config::P100;
    use crate::evm::{Verifier, encode_proof};
    use crate::prove::prove_consolidate;
    let mut world = World::new();
    let flat = Verifier::consolidate(&P100);
    let (proof, pv) = prove_consolidate(&P100, &world.three());
    let cd = encode_proof(&flat.shape, &proof);
    eprintln!(
        "ConsolidateAir<8,1> calldata {} bytes, FRI arities {:?}",
        cd.len(),
        flat.shape.log_arities
    );
    assert!(flat.verify(&cd, &pv).is_ok());
    let mut bad = pv.clone();
    bad[lay().pv.ctx + 3] += F::ONE;
    assert!(flat.verify(&cd, &bad).is_err());
}
