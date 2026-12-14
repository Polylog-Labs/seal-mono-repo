#![cfg(test)]

//! Zero knowledge of the direct proofs (docs/ZK.md): the parameters the argument assumes, read
//! off live proofs; fresh masks and salts per proof; and what the public values reveal
//! (docs/SPEC.md §1.5, §2.2, §6.2).

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::slice;

use p3_air::BaseAir;
use p3_field::{BasedVectorSpace, PrimeCharacteristicRing, PrimeField32};
use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};
use seal_air::consolidate::{ConsolidateAir, Layout as ConsolidateLayout};
use seal_air::params::{DOMAIN_LIMBS, TAG_NF, TAG_NF_DUMMY};
use seal_air::transact::{Layout as TransactLayout, QUOTIENT_CHUNKS, TransactAir};

use crate::config::{EXT_DEGREE, NUM_RANDOM_CODEWORDS, P100, P100T, Profile, SALT};
use crate::demo::{DEMO_TOKEN, consolidate_demo, transact_demo};
use crate::hash::{Digest, compress};
use crate::note::{
    Note, Owner, Sk, asset_id, commitment, nk_input, nullifier, nullifier_dummy, out, pk,
    random_digest, random_sk,
};
use crate::prove::{
    DirectProof, prove_consolidate, prove_transact, verify_consolidate, verify_transact,
};
use crate::tests_transact::test_scope;
use crate::trace::consolidate::{self as cons, ConsolidateWitness};
use crate::trace::transact::{self as tr, Input, TransactWitness};
use crate::{EF, F};

type W23 = TransactWitness<2, 3>;
type W81 = ConsolidateWitness<8, 1>;

fn repo_file(rel: &str) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel);
    fs::read_to_string(&path).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

/// The `zk-params` block of docs/ZK.md §6: the counts the argument assumes.
fn doc_params() -> BTreeMap<String, usize> {
    let doc = repo_file("docs/hash-based/ZK.md");
    let block = doc
        .split("```zk-params\n")
        .nth(1)
        .and_then(|rest| rest.split("```").next())
        .expect("docs/hash-based/ZK.md has a zk-params block");
    block
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let (k, v) = l.split_once('=').expect("key = value");
            (k.trim().to_string(), v.trim().parse().expect("a number"))
        })
        .collect()
}

/// The hiding structure of one proof, read off the proof.
#[derive(Debug)]
struct Hiding {
    /// Random-codeword values per (round, matrix, point) (`opening_proof.0`).
    random_codewords: Vec<usize>,
    /// Columns of the randomizer: its AIR-facing values plus its random codewords.
    randomizer_columns: usize,
    /// Salt length of every opened row, input trees and FRI rounds.
    salts: Vec<usize>,
    quotient_chunks: usize,
    trace_points: usize,
    degree_bits: usize,
    queries: usize,
}

fn hiding(proof: &DirectProof) -> Hiding {
    let (random, fri) = &proof.opening_proof;
    let random_codewords = random.iter().flatten().flatten().map(Vec::len).collect();
    let randomizer = proof.opened_values.random.as_ref().expect("ZK proof");
    let mut salts: Vec<usize> = fri
        .input_openings
        .iter()
        .flat_map(|b| b.opening_proof.0.iter().flatten().map(Vec::len))
        .collect();
    salts.extend(
        fri.commit_phase_openings
            .iter()
            .flat_map(|s| s.opening_proof.0.iter().flatten().map(Vec::len)),
    );
    Hiding {
        random_codewords,
        randomizer_columns: randomizer.len() + random[0][0][0].len(),
        salts,
        quotient_chunks: proof.opened_values.quotient_chunks.len(),
        trace_points: random[1][0].len(),
        degree_bits: proof.degree_bits,
        queries: fri.input_openings[0].opened_values.len(),
    }
}

/// The conditions of docs/ZK.md §5 for one AIR of `rows` rows under `p` (C1–C3), and Plonky3's
/// own hiding budget `N ≥ 2·(q + D·points)` (`HidingFriPcs::check_hiding_budget`).
fn assert_conditions(d: &BTreeMap<String, usize>, p: &Profile, rows: usize) {
    let (e, q, pts) = (d["extension_degree"], p.num_queries, d["trace_points"]);
    assert!(2 * e + 2 * q <= rows, "C1 at {} rows {rows}", p.name);
    assert!(e + q <= rows, "C2 at {} rows {rows}", p.name);
    assert!(q + e < 2 * rows, "C3 at {} rows {rows}", p.name);
    assert!(2 * (q + e * pts) <= rows, "trace budget at {}", p.name);
    assert!(2 * (q + e) <= rows, "chunk budget at {}", p.name);
}

/// A live proof (masks and salts from `Profile::config`) has the structure docs/ZK.md assumes.
fn assert_matches_doc(d: &BTreeMap<String, usize>, p: &Profile, rows: usize, h: &Hiding) {
    assert!(
        h.random_codewords
            .iter()
            .all(|&n| n == d["random_codewords"]),
        "{h:?}"
    );
    assert_eq!(h.randomizer_columns, d["randomizer_columns"]);
    assert!(h.salts.iter().all(|&n| n == d["salt_elements"]), "{h:?}");
    assert_eq!(h.quotient_chunks, d["quotient_chunks"]);
    assert_eq!(h.trace_points, d["trace_points"]);
    assert_eq!(
        h.degree_bits,
        rows.ilog2() as usize + 1,
        "trace extended by N rows"
    );
    assert_eq!(h.queries, p.num_queries);
    assert_conditions(d, p, rows);
}

#[test]
fn doc_parameters_match_the_live_configuration() {
    let d = doc_params();
    assert_eq!(d["extension_degree"], EXT_DEGREE);
    assert_eq!(
        d["extension_degree"],
        <EF as BasedVectorSpace<F>>::DIMENSION
    );
    assert_eq!(d["random_codewords"], NUM_RANDOM_CODEWORDS);
    assert_eq!(d["randomizer_columns"], EXT_DEGREE + NUM_RANDOM_CODEWORDS);
    assert_eq!(d["salt_elements"], SALT);
    assert_eq!(d["quotient_chunks"], QUOTIENT_CHUNKS);
    for p in [P100T, P100] {
        assert_eq!(d[&format!("{}.log_blowup", p.name)], p.log_blowup);
        assert_eq!(d[&format!("{}.queries", p.name)], p.num_queries);
    }
    assert_eq!(d["transact_rows"], TransactLayout::new(2, 3).rows);
    assert_eq!(d["consolidate_rows"], ConsolidateLayout::new(8, 1).rows);
    // Count the five field-sampling tapes in ProverCoins.prover, including
    // salts for every committed matrix, even when several share one leaf.
    let batch = Profile {
        log_blowup: d["batch_client_log_blowup"],
        num_queries: d["batch_client_queries"],
        ..P100
    };
    for (label, profile, rows, width) in [
        (
            "transact_draws",
            P100T,
            d["transact_rows"],
            seal_air::transact::WIDTH,
        ),
        (
            "consolidate_draws",
            P100T,
            d["consolidate_rows"],
            seal_air::consolidate::WIDTH,
        ),
        (
            "batch_client_draws",
            batch,
            d["transact_rows"],
            seal_air::transact::WIDTH,
        ),
    ] {
        let doubled = 2 * rows;
        let lde = doubled << profile.log_blowup;
        let trace = rows * (width + 2 * NUM_RANDOM_CODEWORDS);
        let quotient = rows
            * (QUOTIENT_CHUNKS * NUM_RANDOM_CODEWORDS
                + (QUOTIENT_CHUNKS - 1) * (EXT_DEGREE + NUM_RANDOM_CODEWORDS));
        let randomizer = doubled * (EXT_DEGREE + NUM_RANDOM_CODEWORDS);
        let input_salts = lde * (QUOTIENT_CHUNKS + 2) * SALT;
        let mut fri_rows = lde;
        let mut fri_salts = 0;
        for log_arity in profile.log_arities_for(rows) {
            fri_rows >>= log_arity;
            fri_salts += fri_rows * SALT;
        }
        let total = trace + quotient + randomizer + input_salts + fri_salts;
        assert_eq!(total, d[label]);
        assert!(total <= 1 << 28, "BLAKE3 draw budget, ZK §2");
    }
    // The batch client proof (P100, transact) is checked live by seal-agg's tests/zk.rs.
    assert_conditions(&d, &batch, d["transact_rows"]);

    let demo = transact_demo(&mut StdRng::seed_from_u64(45));
    let (proof, pv) = prove_transact(&P100T, &demo.transfer);
    assert!(verify_transact::<2, 3>(&P100T, &proof, &pv));
    assert_matches_doc(&d, &P100T, d["transact_rows"], &hiding(&proof));

    let demo = consolidate_demo(&mut StdRng::seed_from_u64(45));
    let (proof, pv) = prove_consolidate(&P100T, &demo.three);
    assert!(verify_consolidate::<8, 1>(&P100T, &proof, &pv));
    assert_matches_doc(&d, &P100T, d["consolidate_rows"], &hiding(&proof));
}

/// Two proofs of one witness under the live configuration: the same statement, and every
/// commitment, the randomizer's openings and the first salt differ.
fn assert_fresh(a: &DirectProof, b: &DirectProof) {
    assert_ne!(a.commitments.trace, b.commitments.trace);
    assert_ne!(a.commitments.quotient_chunks, b.commitments.quotient_chunks);
    assert_ne!(a.commitments.random, b.commitments.random);
    assert_ne!(a.opened_values.random, b.opened_values.random);
    let salt = |p: &DirectProof| p.opening_proof.1.input_openings[1].opening_proof.0[0][0].clone();
    assert_ne!(salt(a), salt(b));
}

#[test]
fn transact_proofs_of_one_witness_differ() {
    let w = transact_demo(&mut StdRng::seed_from_u64(46)).withdraw;
    let (a, pa) = prove_transact(&P100T, &w);
    let (b, pb) = prove_transact(&P100T, &w);
    assert_eq!(pa, pb);
    assert_fresh(&a, &b);
    assert!(verify_transact::<2, 3>(&P100T, &a, &pa));
    assert!(verify_transact::<2, 3>(&P100T, &b, &pb));
}

#[test]
fn consolidation_proofs_of_one_witness_differ() {
    let w = consolidate_demo(&mut StdRng::seed_from_u64(46)).three;
    let (a, pa) = prove_consolidate(&P100T, &w);
    let (b, pb) = prove_consolidate(&P100T, &w);
    assert_eq!(pa, pb);
    assert_fresh(&a, &b);
    assert!(verify_consolidate::<8, 1>(&P100T, &a, &pa));
    assert!(verify_consolidate::<8, 1>(&P100T, &b, &pb));
}

// ---- What the public values reveal (docs/ZK.md §10) ----

/// `(offset, name, length)` of every row of the public-value table under `heading` in
/// docs/SPEC.md: `| 8 | `nf[2][8]` | … |` gives `(8, "nf", 16)`.
fn spec_pv_table(heading: &str) -> Vec<(usize, String, usize)> {
    let spec = repo_file("docs/hash-based/SPEC.md");
    let section = spec
        .split(heading)
        .nth(1)
        .and_then(|rest| rest.split("\n### ").next())
        .unwrap_or_else(|| panic!("SPEC has {heading}"));
    section
        .lines()
        .filter_map(|l| {
            let cells: Vec<&str> = l.split('|').map(str::trim).collect();
            let offset = cells.get(1)?.parse().ok()?;
            let name = cells[2].trim_matches('`');
            let (base, len) = match name.split_once('[') {
                Some((base, dims)) => (
                    base,
                    dims.trim_end_matches(']')
                        .split("][")
                        .map(|n| n.parse::<usize>().expect("dimension"))
                        .product(),
                ),
                None => (name, 1),
            };
            Some((offset, base.to_string(), len))
        })
        .collect()
}

/// The table is contiguous and covers exactly `len` values.
fn assert_contiguous(table: &[(usize, String, usize)], len: usize) {
    let end = table.iter().fold(0, |at, (offset, name, n)| {
        assert_eq!(*offset, at, "{name} starts where the previous block ends");
        at + n
    });
    assert_eq!(end, len);
}

#[test]
fn public_value_layout_matches_the_spec_tables() {
    let l = TransactLayout::new(2, 3).pv;
    let table = spec_pv_table("### 2.2 Public values");
    let named = |o: usize, n: &str, k: usize| (o, n.to_string(), k);
    assert_eq!(
        table,
        vec![
            named(l.root, "root", 16),
            named(l.nf[0], "nf", 32),
            named(l.cm_out[0], "cmOut", 48),
            named(l.pub_asset, "pubAsset", 6),
            named(l.public_out, "publicOut", 8),
            named(l.ctx, "ctx", 8),
            named(l.scope, "scope", 5),
            named(l.refund, "refund", 1),
        ]
    );
    assert_contiguous(&table, l.len);
    assert_eq!(
        l.len,
        BaseAir::<F>::num_public_values(&TransactAir::<2, 3>::new())
    );

    let l = ConsolidateLayout::new(8, 1).pv;
    let table = spec_pv_table("### 6.2 Public values");
    assert_eq!(
        table,
        vec![
            named(l.root, "root", 16),
            named(l.nf[0], "nf", 128),
            named(l.cm_out[0], "cmOut", 16),
            named(l.ctx, "ctx", 8),
            named(l.scope, "scope", 5),
        ]
    );
    assert_contiguous(&table, l.len);
    assert_eq!(
        l.len,
        BaseAir::<F>::num_public_values(&ConsolidateAir::<8, 1>::new())
    );
}

/// Named blocks `(name, offset, length)` of the transact public values: one per digest.
fn transact_blocks() -> Vec<(String, usize, usize)> {
    let l = TransactLayout::new(2, 3).pv;
    let mut b = vec![("root".to_string(), l.root, 16)];
    b.extend(
        l.nf.iter()
            .enumerate()
            .map(|(i, &o)| (format!("nf{i}"), o, 16)),
    );
    b.extend(
        l.cm_out
            .iter()
            .enumerate()
            .map(|(j, &o)| (format!("cmOut{j}"), o, 16)),
    );
    b.extend([
        ("pubAsset".to_string(), l.pub_asset, 6),
        ("publicOut".to_string(), l.public_out, 8),
        ("ctx".to_string(), l.ctx, 8),
        ("scope".to_string(), l.scope, 5),
        ("refund".to_string(), l.refund, 1),
    ]);
    b
}

fn consolidate_blocks() -> Vec<(String, usize, usize)> {
    let l = ConsolidateLayout::new(8, 1).pv;
    let mut b = vec![("root".to_string(), l.root, 16)];
    b.extend(
        l.nf.iter()
            .enumerate()
            .map(|(i, &o)| (format!("nf{i}"), o, 16)),
    );
    b.extend(
        l.cm_out
            .iter()
            .enumerate()
            .map(|(j, &o)| (format!("cmOut{j}"), o, 16)),
    );
    b.extend([
        ("ctx".to_string(), l.ctx, 8),
        ("scope".to_string(), l.scope, 5),
    ]);
    b
}

/// The blocks whose values differ between `a` and `b`.
fn changed(blocks: &[(String, usize, usize)], a: &[F], b: &[F]) -> Vec<String> {
    blocks
        .iter()
        .filter(|(_, o, n)| a[*o..o + n] != b[*o..o + n])
        .map(|(name, _, _)| name.clone())
        .collect()
}

fn block<'a>(blocks: &[(String, usize, usize)], pv: &'a [F], name: &str) -> &'a [F] {
    let (_, o, n) = blocks.iter().find(|(b, _, _)| b == name).expect(name);
    &pv[*o..o + n]
}

fn bump(x: &mut F) {
    *x += F::ONE;
}

/// Apply `edit` to a copy of `w` and return its public values and the copy.
fn edited(w: &W23, edit: impl FnOnce(&mut W23)) -> (Vec<F>, W23) {
    let mut w2 = w.clone();
    edit(&mut w2);
    (tr::public_values(&w2), w2)
}

fn note_input(w: &W23, i: usize) -> (Note, Sk, u32) {
    match &w.inputs[i] {
        Input::Note {
            note, sk, index, ..
        } => (*note, *sk, *index),
        other => panic!("input {i} is a note: {other:?}"),
    }
}

fn dummy_input(w: &W23, i: usize) -> (Sk, Digest) {
    match &w.inputs[i] {
        Input::Dummy { sk, rho } => (*sk, *rho),
        other => panic!("input {i} is a dummy: {other:?}"),
    }
}

/// Changing one secret of a transact witness (a key, a blinding, a dummy's `rho`, a leaf
/// index, an output's precommitment) changes only the public block the SPEC routes it
/// through, and that block is the specified hash of the changed input (SPEC §1.4, §1.5, §2.2).
#[test]
fn transact_public_values_see_secrets_only_through_their_hashes() {
    let w = transact_demo(&mut StdRng::seed_from_u64(47)).withdraw;
    let blocks = transact_blocks();
    let pv = tr::public_values(&w);
    let sc = w.scope;
    let note_nf = |w: &W23| {
        let (note, sk, index) = note_input(w, 0);
        nullifier(&sk, &note.commitment(), index, &sc)
    };
    let dummy_nf = |w: &W23| {
        let (sk, rho) = dummy_input(w, 1);
        nullifier_dummy(&sk, &rho, 0, &sc)
    };
    assert_eq!(block(&blocks, &pv, "nf0"), note_nf(&w));
    assert_eq!(block(&blocks, &pv, "nf1"), dummy_nf(&w));

    type Edit = fn(&mut W23);
    let note_edits: [(&str, Edit); 3] = [
        ("spending key", |w| match &mut w.inputs[0] {
            Input::Note { sk, .. } => bump(&mut sk[3]),
            _ => unreachable!(),
        }),
        ("leaf index", |w| match &mut w.inputs[0] {
            Input::Note { index, .. } => *index += 1,
            _ => unreachable!(),
        }),
        ("blinding", |w| match &mut w.inputs[0] {
            Input::Note { note, .. } => bump(&mut note.owner.blind[2]),
            _ => unreachable!(),
        }),
    ];
    for (what, edit) in note_edits {
        let (pv2, w2) = edited(&w, edit);
        assert_eq!(changed(&blocks, &pv, &pv2), ["nf0"], "{what}");
        assert_eq!(block(&blocks, &pv2, "nf0"), note_nf(&w2), "{what}");
    }
    let dummy_edits: [(&str, Edit); 2] = [
        ("dummy key", |w| match &mut w.inputs[1] {
            Input::Dummy { sk, .. } => bump(&mut sk[0]),
            _ => unreachable!(),
        }),
        ("dummy rho", |w| match &mut w.inputs[1] {
            Input::Dummy { rho, .. } => bump(&mut rho[7]),
            _ => unreachable!(),
        }),
    ];
    for (what, edit) in dummy_edits {
        let (pv2, w2) = edited(&w, edit);
        assert_eq!(changed(&blocks, &pv, &pv2), ["nf1"], "{what}");
        assert_eq!(block(&blocks, &pv2, "nf1"), dummy_nf(&w2), "{what}");
    }
    for j in 0..3 {
        let (pv2, w2) = edited(&w, |w| bump(&mut w.outputs[j].pre[1]));
        let name = format!("cmOut{j}");
        assert_eq!(changed(&blocks, &pv, &pv2), slice::from_ref(&name));
        let o = w2.outputs[j];
        assert_eq!(
            block(&blocks, &pv2, &name),
            commitment(&o.pre, &w2.asset, o.shares)
        );
    }

    // No secret limb is copied into the public values.
    for w in [w, transact_demo(&mut StdRng::seed_from_u64(48)).transfer] {
        let pv = tr::public_values(&w);
        let mut secrets: Vec<F> = Vec::new();
        for input in &w.inputs {
            match input {
                Input::Note { note, sk, .. } => {
                    secrets.extend(sk);
                    secrets.extend(note.owner.blind);
                }
                Input::Dummy { sk, rho } => {
                    secrets.extend(sk);
                    secrets.extend(rho);
                }
                Input::Pending { .. } => unreachable!("the demo has no pending input"),
            }
        }
        assert!(secrets.iter().all(|s| !pv.contains(s)));
    }
}

/// The same for a consolidation: the one key enters every nullifier and the output (through
/// `pk` in its precommitment), each dummy's `rho` and each leaf index only their nullifier.
#[test]
fn consolidation_public_values_see_secrets_only_through_their_hashes() {
    let w = consolidate_demo(&mut StdRng::seed_from_u64(47)).three;
    let blocks = consolidate_blocks();
    let pv = cons::public_values(&w);
    let sc = w.scope;
    let nf = |w: &W81, i: usize| match &w.inputs[i] {
        cons::Input::Note { note, index, .. } => nullifier(&w.sk, &note.commitment(), *index, &sc),
        cons::Input::Dummy { rho } => nullifier_dummy(&w.sk, rho, 0, &sc),
    };
    let cm_out = |w: &W81| {
        let o = w.outputs[0];
        let owner = Owner {
            pk: pk(&w.sk),
            blind: o.blind,
        };
        commitment(&owner.pre(), &w.asset, o.shares)
    };
    let all_nf: Vec<String> = (0..8).map(|i| format!("nf{i}")).collect();

    let mut w2 = w.clone();
    bump(&mut w2.sk[5]);
    let pv2 = cons::public_values(&w2);
    let mut expected = all_nf.clone();
    expected.push("cmOut0".into());
    assert_eq!(changed(&blocks, &pv, &pv2), expected);
    for i in 0..8 {
        assert_eq!(block(&blocks, &pv2, &all_nf[i]), nf(&w2, i));
    }
    assert_eq!(block(&blocks, &pv2, "cmOut0"), cm_out(&w2));

    for i in 0..8 {
        let mut w2 = w.clone();
        match &mut w2.inputs[i] {
            cons::Input::Note { index, .. } => *index += 1,
            cons::Input::Dummy { rho } => bump(&mut rho[4]),
        }
        let pv2 = cons::public_values(&w2);
        assert_eq!(changed(&blocks, &pv, &pv2), [all_nf[i].clone()]);
        assert_eq!(block(&blocks, &pv2, &all_nf[i]), nf(&w2, i));
    }

    let mut w2 = w.clone();
    bump(&mut w2.outputs[0].blind[6]);
    let pv2 = cons::public_values(&w2);
    assert_eq!(changed(&blocks, &pv, &pv2), ["cmOut0"]);
    assert_eq!(block(&blocks, &pv2, "cmOut0"), cm_out(&w2));

    let mut secrets: Vec<F> = w.sk.to_vec();
    secrets.extend(w.outputs[0].blind);
    for input in &w.inputs {
        match input {
            cons::Input::Note { note, .. } => secrets.extend(note.owner.blind),
            cons::Input::Dummy { rho } => secrets.extend(rho),
        }
    }
    assert!(secrets.iter().all(|s| !pv.contains(s)));
}

/// A real and a dummy nullifier are one function, `compress(X, out(tag ‖ key ‖ index lanes ‖
/// scope))`: the two key inputs differ only in the four-byte domain tag (and the index lanes, 0 for a
/// dummy). The witness APIs of both AIRs produce exactly these (SPEC §1.5).
#[test]
fn real_and_dummy_nullifiers_have_one_shape() {
    let mut rng = StdRng::seed_from_u64(0x2045);
    let sc = test_scope();
    let asset = asset_id(&DEMO_TOKEN);
    for _ in 0..16 {
        let (sk, x) = (random_sk(&mut rng), random_digest(&mut rng));
        let index: u32 = rng.random();
        let real = nk_input(TAG_NF, &sk, index, &sc);
        let dummy = nk_input(TAG_NF_DUMMY, &sk, 0, &sc);
        let real_at_0 = nk_input(TAG_NF, &sk, 0, &sc);
        assert_ne!(real_at_0[..DOMAIN_LIMBS], dummy[..DOMAIN_LIMBS]);
        assert_eq!(real_at_0[DOMAIN_LIMBS..], dummy[DOMAIN_LIMBS..]);
        assert_eq!(nullifier(&sk, &x, index, &sc), compress(&x, &out(real)));
        assert_eq!(nullifier_dummy(&sk, &x, 0, &sc), compress(&x, &out(dummy)));

        let d = Input::Dummy { sk, rho: x };
        assert_eq!(
            tr::input_nullifier(&d, &asset, &sc),
            compress(&x, &out(dummy))
        );
        let d = cons::Input::Dummy { rho: x };
        assert_eq!(
            cons::input_nullifier(&d, &sk, &asset, &sc),
            compress(&x, &out(dummy))
        );
    }
}

/// KoalaBear's modulus.
const DIGEST_RADIX: f64 = 65_536.0;

/// Kolmogorov–Smirnov distance between two sorted samples.
fn ks_two(a: &[u32], b: &[u32]) -> f64 {
    let (mut i, mut j, mut d) = (0, 0, 0f64);
    while i < a.len() && j < b.len() {
        let x = a[i].min(b[j]);
        while i < a.len() && a[i] == x {
            i += 1;
        }
        while j < b.len() && b[j] == x {
            j += 1;
        }
        d = d.max((i as f64 / a.len() as f64 - j as f64 / b.len() as f64).abs());
    }
    d
}

/// Kolmogorov–Smirnov distance between a sorted sample and the uniform distribution on [0, p).
fn ks_uniform(a: &[u32]) -> f64 {
    let n = a.len() as f64;
    a.iter()
        .enumerate()
        .map(|(i, &v)| {
            let f = v as f64 / DIGEST_RADIX;
            (f - i as f64 / n).abs().max(((i + 1) as f64 / n - f).abs())
        })
        .fold(0.0, f64::max)
}

/// Real nullifiers (random keys, notes and indices) and dummies (random keys and `rho`) look
/// alike limb by limb: a two-sample test between them and a test of each against the
/// uniform distribution on the field, all at significance 10^-6 (critical value
/// c = sqrt(ln(2/α)/2) ≈ 2.693). Seeded, so the outcome is fixed.
#[test]
fn real_and_dummy_nullifiers_are_statistically_alike() {
    const N: usize = 2000;
    const C: f64 = 2.693;
    let mut rng = StdRng::seed_from_u64(0x2046);
    let sc = test_scope();
    let asset = asset_id(&DEMO_TOKEN);
    let real: Vec<Digest> = (0..N)
        .map(|_| {
            let sk = random_sk(&mut rng);
            let note = Note {
                asset,
                shares: rng.random::<u64>() as u128,
                owner: Owner::new(pk(&sk), &mut rng),
            };
            nullifier(&sk, &note.commitment(), rng.random_range(0..1 << 24), &sc)
        })
        .collect();
    let dummy: Vec<Digest> = (0..N)
        .map(|_| nullifier_dummy(&random_sk(&mut rng), &random_digest(&mut rng), 0, &sc))
        .collect();
    let mut all: Vec<[u32; 16]> = real
        .iter()
        .chain(&dummy)
        .map(|d| d.map(|x| x.as_canonical_u32()))
        .collect();
    all.sort_unstable();
    all.dedup();
    assert_eq!(all.len(), 2 * N, "all distinct");

    let two = C * (2.0 / N as f64).sqrt();
    let one = C / (N as f64).sqrt();
    for limb in 0..16 {
        let sorted = |v: &[Digest]| {
            let mut s: Vec<u32> = v.iter().map(|d| d[limb].as_canonical_u32()).collect();
            s.sort_unstable();
            s
        };
        let (a, b) = (sorted(&real), sorted(&dummy));
        assert!(ks_two(&a, &b) < two, "limb {limb}: real vs dummy");
        assert!(ks_uniform(&a) < one, "limb {limb}: real vs uniform");
        assert!(ks_uniform(&b) < one, "limb {limb}: dummy vs uniform");
    }
}
