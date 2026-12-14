#![cfg(test)]

//! TransactAir: honest proofs and one rejected tamper per constraint family (docs/SPEC.md §2.9).

use p3_air::check_all_constraints;
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use p3_matrix::dense::RowMajorMatrix;
use rand::SeedableRng;
use rand::rngs::StdRng;
use seal_air::params::DIGEST;
use seal_air::params::TAG_NF;
use seal_air::trace::blake3::{self, STEPS};
use seal_air::transact::{ALO, C, CM_NONZERO, Layout, QUOTIENT_CHUNKS, R, S, TransactAir, WIDTH};

use crate::F;
use crate::evm::constraints::transact_constraints;
use crate::hash::Digest;
use crate::note::{
    Asset, MODE_AAVE, Note, Owner, Sk, asset_id, pk, position_id, random_digest, random_sk,
    share_limbs,
};
use crate::statement::{Scope, scope};
use crate::trace::transact::{Input, Output, TransactWitness, generate_trace, public_values};
use crate::tree::Tree;

type Air23 = TransactAir<2, 3>;
type W23 = TransactWitness<2, 3>;

/// The tests' pool scope (SPEC §1.6).
pub(crate) fn test_scope() -> Scope {
    scope(1, &[0x77; 20])
}

pub(crate) const TOKEN: [u8; 20] = [0xa0; 20];

/// Alice owns notes of 100 and 50 shares, Bob one of 70; Alice also owns a note of another
/// token and one of the Aave position of the same token.
pub(crate) struct World {
    pub rng: StdRng,
    pub asset: Asset,
    pub alice: Sk,
    pub bob: Sk,
    pub tree: Tree,
    pub notes: Vec<Note>,
}

impl World {
    pub fn new() -> Self {
        let mut rng = StdRng::seed_from_u64(42);
        let asset = asset_id(&TOKEN);
        let (alice, bob) = (random_sk(&mut rng), random_sk(&mut rng));
        let (pa, pb) = (pk(&alice), pk(&bob));
        let notes = vec![
            Note {
                asset,
                shares: 100,
                owner: Owner::new(pa, &mut rng),
            },
            Note {
                asset,
                shares: 50,
                owner: Owner::new(pa, &mut rng),
            },
            Note {
                asset,
                shares: 70,
                owner: Owner::new(pb, &mut rng),
            },
            Note {
                asset: asset_id(&[0xb0; 20]),
                shares: 1000,
                owner: Owner::new(pa, &mut rng),
            },
            Note {
                asset: position_id(&TOKEN, MODE_AAVE),
                shares: 40,
                owner: Owner::new(pa, &mut rng),
            },
        ];
        let mut tree = Tree::new();
        // Some unrelated leaves first.
        for _ in 0..5 {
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

    pub fn spend(&self, note: usize, sk: Sk) -> Input {
        let index = 5 + note as u32;
        Input::Note {
            note: self.notes[note],
            sk,
            index,
            path: Box::new(self.tree.path(index)),
        }
    }

    pub fn dummy(&mut self) -> Input {
        Input::Dummy {
            sk: self.alice,
            rho: random_digest(&mut self.rng),
        }
    }

    pub fn to(&mut self, owner_pk: Digest, shares: u128) -> Output {
        Output {
            pre: Owner::new(owner_pk, &mut self.rng).pre(),
            shares,
        }
    }

    /// Two chosen outputs and a zero third (the unused relayer fee output, SPEC §2.1).
    pub fn witness(&self, inputs: [Input; 2], outputs: [Output; 2], public_out: u128) -> W23 {
        let zero = Output {
            pre: Owner {
                pk: pk(&self.alice),
                blind: [F::ONE; 7],
            }
            .pre(),
            shares: 0,
        };
        self.witness3(inputs, [outputs[0], outputs[1], zero], public_out)
    }

    pub fn witness3(&self, inputs: [Input; 2], outputs: [Output; 3], public_out: u128) -> W23 {
        let ctx = core::array::from_fn(|j| F::from_u32(j as u32 * 11 + 1));
        W23 {
            asset: self.asset,
            root: self.tree.root(),
            inputs,
            outputs,
            public_out,
            ctx,
            scope: test_scope(),
            refund: false,
        }
    }

    /// Alice sends 120 to Bob and keeps 30.
    pub fn transfer(&mut self) -> W23 {
        let (a, b) = (pk(&self.alice), pk(&self.bob));
        let outs = [self.to(b, 120), self.to(a, 30)];
        self.witness(
            [self.spend(0, self.alice), self.spend(1, self.alice)],
            outs,
            0,
        )
    }

    /// Alice withdraws 60 of her 100-share note through one input; the second is disabled.
    pub fn withdraw(&mut self) -> W23 {
        let a = pk(&self.alice);
        let outs = [self.to(a, 40), self.to(a, 0)];
        let d = self.dummy();
        self.witness([self.spend(0, self.alice), d], outs, 60)
    }
}

/// `(constraint index, row)` of every violation.
pub(crate) fn violations(trace: &RowMajorMatrix<F>, pv: &[F]) -> Vec<(usize, usize)> {
    let air = Air23::new();
    check_all_constraints(&air, trace, pv, None)
        .failures
        .iter()
        .map(|f| (f.constraint, f.row / STEPS))
        .collect()
}

fn check(w: &W23) -> Vec<(usize, usize)> {
    let air = Air23::new();
    violations(&generate_trace(&air, w, 0), &public_values(w))
}

#[test]
fn honest_witnesses_satisfy_the_constraints() {
    let mut world = World::new();
    let w = world.transfer();
    assert_eq!(check(&w), vec![]);
    let w = world.withdraw();
    assert_eq!(check(&w), vec![]);
}

#[test]
fn enabled_zero_share_input_requires_a_nonzero_commitment_witness() {
    let mut world = World::new();
    let mut note = world.notes[0];
    note.shares = 0;
    let index = world.tree.insert(note.commitment());
    let spend = Input::Note {
        note,
        sk: world.alice,
        index,
        path: Box::new(world.tree.path(index)),
    };
    let dummy = Input::Dummy {
        sk: world.alice,
        rho: [F::ZERO; DIGEST],
    };
    let outputs = core::array::from_fn(|_| world.to(pk(&world.alice), 0));
    let w = world.witness3([spend, dummy], outputs, 0);
    let (mut trace, pv) = trace_pv(&w);
    assert!(bad_rows(&trace, &pv).is_empty());
    let row = lay().inputs[0].cm;
    let start = ((row + 1) * STEPS - 1) * WIDTH;
    trace.values[start + CM_NONZERO..start + WIDTH].fill(F::ZERO);
    assert_eq!(bad_rows(&trace, &pv), vec![row]);
}

fn lay() -> Layout {
    Layout::new(2, 3)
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

/// Overwrite a note's limbs: its `CM` lanes, `R` (rotated along its range rows) and the range
/// bits (the low 16 bits of each limb's canonical form). Then recompute `S` and the
/// permutations.
fn set_limbs(t: &mut RowMajorMatrix<F>, cm: usize, range: usize, limbs: [F; 8]) {
    for m in 0..8 {
        let [lo, hi] = crate::hash::words(limbs[m]);
        *cell(t, cm, DIGEST + 2 * m) = lo;
        *cell(t, cm, DIGEST + 2 * m + 1) = hi;
    }
    for r in cm..range {
        for m in 0..8 {
            *cell(t, r, R + m) = limbs[m];
        }
    }
    for q in 0..=8 {
        for m in 0..8 {
            *cell(t, range + q, R + m) = limbs[(m + q) % 8];
        }
        if q < 8 {
            let v = limbs[q].as_canonical_u32();
            for b in 0..16 {
                *cell(t, range + q, b) = F::from_u32((v >> b) & 1);
            }
        }
    }
    regen_s(t);
    rebuild(t);
}

/// `S` from `R` and the `sigma` selector.
fn regen_s(t: &mut RowMajorMatrix<F>) {
    let l = lay();
    let sigma = &l.periodic_columns()[l.per.sigma];
    let mut s = [F::ZERO; 8];
    for r in 0..l.rows / STEPS {
        for m in 0..8 {
            *cell(t, r, S + m) = s[m];
        }
        for m in 0..8 {
            s[m] += sigma[r] * *cell(t, r, R + m);
        }
    }
}

/// Recompute the public `nf` and `cmOut` from the trace (an attacker controls them).
fn refresh_pv(t: &RowMajorMatrix<F>, pv: &mut [F]) {
    let l = lay();
    for (i, ir) in l.inputs.iter().enumerate() {
        pv[l.pv.nf[i]..l.pv.nf[i] + DIGEST].copy_from_slice(&output_of(t, ir.nf));
    }
    for (j, or) in l.outputs.iter().enumerate() {
        pv[l.pv.cm_out[j]..l.pv.cm_out[j] + DIGEST].copy_from_slice(&output_of(t, or.cm));
    }
}

/// Rows at which some constraint fails.
fn bad_rows(t: &RowMajorMatrix<F>, pv: &[F]) -> Vec<usize> {
    let mut rows: Vec<usize> = violations(t, pv).into_iter().map(|(_, r)| r).collect();
    rows.sort_unstable();
    rows.dedup();
    rows
}

fn trace_pv(w: &W23) -> (RowMajorMatrix<F>, Vec<F>) {
    (generate_trace(&Air23::new(), w, 0), public_values(w))
}

#[test]
fn honest_shapes_satisfy_the_constraints() {
    let mut world = World::new();
    let b = pk(&world.bob);
    // Bob spends his note with the second input disabled, the disabled one first.
    let out = [world.to(b, 70), world.to(b, 0)];
    let d = world.dummy();
    assert_eq!(
        check(&world.witness([d, world.spend(2, world.bob)], out, 0)),
        vec![]
    );
    // Both inputs disabled (outputs of zero value).
    let out = [world.to(b, 0), world.to(b, 0)];
    let (d0, d1) = (world.dummy(), world.dummy());
    assert_eq!(check(&world.witness([d0, d1], out, 0)), vec![]);
}

#[test]
fn carries_at_the_128_bit_edges() {
    let mut rng = StdRng::seed_from_u64(9);
    let asset = asset_id(&[1; 20]);
    let sk = random_sk(&mut rng);
    let max = u128::MAX;
    let notes = [
        Note {
            asset,
            shares: max,
            owner: Owner::new(pk(&sk), &mut rng),
        },
        Note {
            asset,
            shares: 1,
            owner: Owner::new(pk(&sk), &mut rng),
        },
    ];
    let mut tree = Tree::new();
    for n in &notes {
        tree.insert(n.commitment());
    }
    let input = |i: usize| Input::Note {
        note: notes[i],
        sk,
        index: i as u32,
        path: Box::new(tree.path(i as u32)),
    };
    let to = |x: u128, rng: &mut StdRng| Output {
        pre: Owner::new(pk(&sk), rng).pre(),
        shares: x,
    };
    let ctx = [F::ZERO; 8];
    // 2^128 in = 2^127 + (2^127 − 7) + 7.
    let outs = [
        to(1 << 127, &mut rng),
        to((1 << 127) - 7, &mut rng),
        to(0, &mut rng),
    ];
    let w = W23 {
        asset,
        root: tree.root(),
        inputs: [input(0), input(1)],
        outputs: outs,
        public_out: 7,
        ctx,
        scope: test_scope(),
        refund: false,
    };
    assert_eq!(check(&w), vec![]);
    // All of it leaves except one share; and the same minus one share (inflation by 1 fails).
    let outs = [to(1, &mut rng), to(0, &mut rng), to(0, &mut rng)];
    let w = W23 {
        asset,
        root: tree.root(),
        inputs: [input(0), input(1)],
        outputs: outs,
        public_out: max,
        ctx,
        scope: test_scope(),
        refund: false,
    };
    assert_eq!(check(&w), vec![]);
    let outs = [to(2, &mut rng), to(0, &mut rng), to(0, &mut rng)];
    let w = W23 {
        asset,
        root: tree.root(),
        inputs: [input(0), input(1)],
        outputs: outs,
        public_out: max,
        ctx,
        scope: test_scope(),
        refund: false,
    };
    assert_eq!(bad_rows(&trace_pv(&w).0, &trace_pv(&w).1), vec![lay().cons]);
}

#[test]
fn each_tamper_class_is_rejected() {
    let mut world = World::new();
    let l = lay();
    let (i0, i1) = (l.inputs[0], l.inputs[1]);
    let (o0, o1) = (l.outputs[0], l.outputs[1]);

    // Wrong root.
    let (t, mut pv) = trace_pv(&world.transfer());
    pv[l.pv.root] += F::ONE;
    assert_eq!(bad_rows(&t, &pv), vec![i0.root, i1.root], "root");

    // Wrong nullifier.
    let (t, mut pv) = trace_pv(&world.transfer());
    pv[l.pv.nf[1] + 3] += F::ONE;
    assert_eq!(bad_rows(&t, &pv), vec![i1.nf], "nullifier");

    // A value out of range: out0 = 50, out1 = −10 (p − 10) still balances in the field.
    let (mut t, mut pv) = trace_pv(&world.withdraw());
    let mut l50 = share_limbs(50);
    set_limbs(&mut t, o0.cm, o0.range, l50);
    l50 = [F::ZERO; 8];
    l50[0] = -F::from_u32(10);
    set_limbs(&mut t, o1.cm, o1.range, l50);
    refresh_pv(&t, &mut pv);
    assert_eq!(bad_rows(&t, &pv), vec![o1.range], "range");

    // Broken conservation: inflate an output by one share.
    let (mut t, mut pv) = trace_pv(&world.transfer());
    set_limbs(&mut t, o1.cm, o1.range, share_limbs(31));
    refresh_pv(&t, &mut pv);
    assert_eq!(bad_rows(&t, &pv), vec![l.cons], "conservation");
    // And publicOut by one (the attacker also fixes the publicOut range rows).
    let (mut t, mut pv) = trace_pv(&world.withdraw());
    pv[l.pv.public_out] += F::ONE;
    set_limbs(&mut t, l.gap, l.pub_range, share_limbs(61));
    for m in 0..8 {
        *cell(&mut t, l.gap, R + m) = F::ZERO;
    }
    assert_eq!(bad_rows(&t, &pv), vec![l.cons, l.cons2], "publicOut");

    // The same note twice: equal nullifiers.
    let a = pk(&world.alice);
    let outs = [world.to(a, 150), world.to(a, 50)];
    let w = world.witness(
        [world.spend(0, world.alice), world.spend(0, world.alice)],
        outs,
        0,
    );
    assert_eq!(
        bad_rows(&trace_pv(&w).0, &trace_pv(&w).1),
        vec![l.neq[0]],
        "duplicate"
    );

    // Wrong sk: its pk does not open the note's precommitment (the PK → PRE chain).
    let outs = [world.to(a, 100), world.to(a, 50)];
    let w = world.witness(
        [world.spend(0, world.bob), world.spend(1, world.alice)],
        outs,
        0,
    );
    assert_eq!(
        bad_rows(&trace_pv(&w).0, &trace_pv(&w).1),
        vec![i0.pk],
        "sk"
    );

    // Asset mismatch: an input of another asset (its commitment is not in the tree under
    // this asset), and an output whose CM1 row carries another asset.
    let outs = [world.to(a, 1000), world.to(a, 50)];
    let w = world.witness(
        [world.spend(3, world.alice), world.spend(1, world.alice)],
        outs,
        0,
    );
    assert_eq!(
        bad_rows(&trace_pv(&w).0, &trace_pv(&w).1),
        vec![i0.root],
        "input asset"
    );
    let (mut t, mut pv) = trace_pv(&world.transfer());
    let other = asset_id(&[0xb0; 20]);
    for m in 0..6 {
        let [lo, hi] = crate::hash::words(other[m]);
        *cell(&mut t, o0.cm1, 18 + 2 * m) = lo;
        *cell(&mut t, o0.cm1, 19 + 2 * m) = hi;
    }
    rebuild(&mut t);
    refresh_pv(&t, &mut pv);
    assert_eq!(bad_rows(&t, &pv), vec![o0.cm1], "output asset");

    // Position mode: an idle input and an Aave output of the same token. The output's CM1 row
    // carries the Aave position id; or the proof claims the Aave position for an idle input.
    let (mut t, mut pv) = trace_pv(&world.withdraw());
    let aave = position_id(&TOKEN, MODE_AAVE);
    for m in 0..6 {
        let [lo, hi] = crate::hash::words(aave[m]);
        *cell(&mut t, o0.cm1, 18 + 2 * m) = lo;
        *cell(&mut t, o0.cm1, 19 + 2 * m) = hi;
    }
    rebuild(&mut t);
    refresh_pv(&t, &mut pv);
    assert_eq!(bad_rows(&t, &pv), vec![o0.cm1], "idle in, Aave out");
    let outs = outs_of(&mut world, 100);
    let mut w = world.witness(
        [world.spend(0, world.alice), world.spend(4, world.alice)],
        outs,
        40,
    );
    assert_eq!(
        bad_rows(&trace_pv(&w).0, &trace_pv(&w).1),
        vec![i1.root],
        "idle and Aave inputs together"
    );
    w.asset = aave;
    assert_eq!(
        bad_rows(&trace_pv(&w).0, &trace_pv(&w).1),
        vec![i0.root],
        "idle input under the Aave id"
    );

    // A disabled input with shares.
    let (mut t, mut pv) = trace_pv(&world.withdraw());
    set_limbs(&mut t, i1.cm, i1.range, share_limbs(5));
    refresh_pv(&t, &mut pv);
    assert!(bad_rows(&t, &pv).contains(&i1.cm), "dummy shares");

    // A dummy dressed as note 0 (tag TAG_NF, key sk, index, X = cm) to reproduce its nullifier.
    let (mut t, mut pv) = trace_pv(&world.withdraw());
    let real_nf = pv[l.pv.nf[0]..l.pv.nf[0] + DIGEST].to_vec();
    let cm0 = world.notes[0].commitment();
    let tag = crate::note::tagged(TAG_NF);
    *cell(&mut t, i1.nk, 0) = tag[0];
    *cell(&mut t, i1.nk, 1) = tag[1];
    *cell(&mut t, i1.nk, 18) = F::from_u32(5);
    for m in 0..DIGEST {
        *cell(&mut t, i1.nf, m) = cm0[m];
    }
    rebuild(&mut t);
    let nk = output_of(&t, i1.nk);
    for m in 0..DIGEST {
        *cell(&mut t, i1.nf, DIGEST + m) = nk[m];
    }
    for r in i1.nk..i1.range + 8 {
        for m in 0..DIGEST {
            *cell(&mut t, r, C + m) = nk[m];
        }
        *cell(&mut t, r, ALO) = F::ZERO;
    }
    for r in i1.nk..i1.path {
        *cell(&mut t, r, ALO) = F::from_u32(5);
    }
    rebuild(&mut t);
    refresh_pv(&t, &mut pv);
    assert_eq!(
        &pv[l.pv.nf[1]..l.pv.nf[1] + DIGEST],
        &real_nf[..],
        "the forged dummy reproduces the nullifier"
    );
    let rows = bad_rows(&t, &pv);
    assert!(rows.contains(&i1.nk), "dummy as real: {rows:?}");
}

fn outs_of(world: &mut World, total: u128) -> [Output; 2] {
    let a = pk(&world.alice);
    [world.to(a, total), world.to(a, 0)]
}

#[test]
fn pub_asset_shows_the_asset_only_when_value_leaves() {
    let mut world = World::new();
    let l = lay();
    let pa = l.pv.pub_asset;
    // A private transfer shows pubAsset = 0; exposing the asset fails.
    let (t, mut pv) = trace_pv(&world.transfer());
    assert!(pv[pa..pa + 6].iter().all(|x| *x == F::ZERO));
    pv[pa..pa + 6].copy_from_slice(&world.asset);
    assert_eq!(
        bad_rows(&t, &pv),
        vec![l.cons2],
        "publicOut = 0 with the asset shown"
    );
    // A withdrawal shows the asset; another asset or zero fails.
    let (t, mut pv) = trace_pv(&world.withdraw());
    assert_eq!(&pv[pa..pa + 6], &world.asset[..]);
    pv[pa + 2] += F::ONE;
    assert_eq!(bad_rows(&t, &pv), vec![l.cons2], "wrong pubAsset");
    pv[pa..pa + 6].copy_from_slice(&[F::ZERO; 6]);
    assert_eq!(bad_rows(&t, &pv), vec![l.cons2], "hidden pubAsset");
}

#[test]
fn p100_security_of_transact_air() {
    use crate::config::P100;
    let air = Air23::new();
    let s = P100.security_of(&air, air.layout.rows);
    eprintln!("TransactAir<2,3> P100 {s:?}");
    assert_eq!(s.num_quotient_chunks, QUOTIENT_CHUNKS);
    assert!(
        s.proven_bits >= 100,
        "P100 proven {} bits for TransactAir",
        s.proven_bits
    );
}

/// P100T (SPEC §0.6, §5.6) keeps at least 100 proven bits on TransactAir<2, 3>.
#[test]
fn p100t_security_of_transact_air() {
    use crate::config::P100T;
    let air = Air23::new();
    let s = P100T.security_of(&air, air.layout.rows);
    eprintln!("TransactAir<2,3> P100T {s:?}");
    assert!(
        s.proven_bits >= 100,
        "P100T proven {} bits for TransactAir",
        s.proven_bits
    );
}

/// Real ZK proofs (OS randomness) for each operation, timed; tampered public values and
/// `ctx` are rejected.
#[test]
fn honest_proofs_verify() {
    use crate::config::P100;
    use crate::prove::{prove_transact, verify_transact};
    let mut world = World::new();
    let (a, b) = (pk(&world.alice), pk(&world.bob));
    let mut cases: Vec<(&str, W23)> = vec![
        ("transfer", world.transfer()),
        ("withdraw (one input disabled)", world.withdraw()),
    ];
    // Relayed transfer: publicOut = fee = 3.
    let outs = [world.to(b, 117), world.to(a, 30)];
    cases.push((
        "relayed transfer",
        world.witness(
            [world.spend(0, world.alice), world.spend(1, world.alice)],
            outs,
            3,
        ),
    ));
    // Bob withdraws 50 of his 70 through a relayer (fee inside publicOut), input 1 real.
    let outs = [world.to(b, 20), world.to(b, 0)];
    let d = world.dummy();
    cases.push((
        "relayed withdraw, input 0 disabled",
        world.witness([d, world.spend(2, world.bob)], outs, 50),
    ));
    let mut nfs = Vec::new();
    for (name, w) in &cases {
        let t = std::time::Instant::now();
        let (proof, pv) = prove_transact(&P100, w);
        let prove_ms = t.elapsed().as_millis();
        let t = std::time::Instant::now();
        assert!(verify_transact::<2, 3>(&P100, &proof, &pv), "{name}");
        let verify_ms = t.elapsed().as_millis();
        let bytes = postcard::to_allocvec(&proof).unwrap().len();
        eprintln!(
            "{name}: prove {prove_ms} ms, verify {verify_ms} ms, proof {bytes} bytes (postcard)"
        );
        let l = lay();
        nfs.extend(
            pv[l.pv.nf[0]..l.pv.nf[0] + 2 * DIGEST]
                .chunks(DIGEST)
                .map(|c| c.to_vec()),
        );
        for i in [
            l.pv.root,
            l.pv.nf[1] + 7,
            l.pv.cm_out[0],
            l.pv.cm_out[1] + 4,
            l.pv.pub_asset,
            l.pv.public_out,
            l.pv.ctx,
            l.pv.ctx + 7,
        ] {
            let mut bad = pv.clone();
            bad[i] += F::ONE;
            assert!(
                !verify_transact::<2, 3>(&P100, &proof, &bad),
                "{name}: accepted tampered pv[{i}]"
            );
        }
        if *name == "transfer" {
            assert!(
                pv[l.pv.pub_asset..l.pv.pub_asset + 6]
                    .iter()
                    .all(|x| *x == F::ZERO)
            );
        }
    }
    // A note has one nullifier whatever proof spends it (note 0 is spent in three cases, note 1
    // in two), and every other published nullifier, dummies included, is distinct.
    let mut uniq = nfs.clone();
    uniq.sort();
    uniq.dedup();
    assert_eq!(uniq.len(), nfs.len() - 3);
}

/// TransactAir<2, 3>'s constraint DAG, periodic columns and shape are pinned: the generated
/// TransactVerifier depends on the order and exact expressions of the symbolic constraints
/// (docs/SPEC.md §3).
#[test]
fn transact_constraint_dag_is_pinned() {
    use p3_air::BaseAir;
    use sha3::{Digest as _, Keccak256};
    struct Sink(Keccak256, usize);
    impl std::fmt::Write for Sink {
        fn write_str(&mut self, s: &str) -> std::fmt::Result {
            self.0.update(s.as_bytes());
            self.1 += s.len();
            Ok(())
        }
    }
    let air = Air23::new();
    let c = transact_constraints(&air);
    let mut sink = Sink(Keccak256::new(), 0);
    std::fmt::Write::write_fmt(&mut sink, format_args!("{c:?}")).unwrap();
    let h: String = sink
        .0
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let mut per = Keccak256::new();
    for col in BaseAir::<F>::periodic_columns(&air).iter() {
        per.update((col.len() as u32).to_le_bytes());
        for v in col {
            per.update(v.as_canonical_u32().to_le_bytes());
        }
    }
    let hp: String = per.finalize().iter().map(|b| format!("{b:02x}")).collect();
    println!(
        "constraints {} rendered {} bytes keccak {h}; periodic keccak {hp}",
        c.len(),
        sink.1
    );
    assert_eq!(
        (c.len(), WIDTH, BaseAir::<F>::num_public_values(&air)),
        (3064, 411, 124)
    );
    assert_eq!(
        h,
        "e7c939f2918a69c184eebee5137f0d13be1958597214345a7738073b0eed520b"
    );
    assert_eq!(
        hp,
        "ebcfe46e6d55827883a746dadab7b37345bfec2c4570c50f1517af3f0b1cf8a0"
    );
}
