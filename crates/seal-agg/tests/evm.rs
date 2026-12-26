//! The flat root verifier (the Solidity root verifier's specification) against Plonky3's batch
//! verifier, on a small-parameter batch: honest acceptance, statement binding, and rejection of
//! mutations in every calldata region, of length changes and of non-canonical words.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use p3_field::{PrimeCharacteristicRing, PrimeField32};
use rand::SeedableRng;
use rand::rngs::StdRng;
use seal_agg::batch::{Aggregator, Batch, P100_BATCH, TEST_BATCH};
use seal_agg::child::{Child, Transact};
use seal_agg::evm::compile::{OP_LIN, compile, fill_v, run};
use seal_agg::evm::encode::{EB, FB, RowOffset};
use seal_agg::evm::key::Node;
use seal_agg::evm::verify::ef_any;
use seal_agg::evm::{Layout, RootKey, Verifier, VerifyError, encode_root};
use seal_core::F;
use seal_core::demo::transact_demo;
use seal_core::evm::transcript::P;

/// The committed P100 batch fixture (`seal-stark batch-fixture-transact --slots 16`).
fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../seal-pool/packages/contracts/test/fixtures/seal/batch")
}

/// The fixture's root key, calldata and digest limbs.
fn fixture() -> (RootKey, Vec<u8>, Vec<F>) {
    let dir = fixture_dir();
    let key = RootKey::from_bytes(&std::fs::read(dir.join("root16.key")).unwrap()).unwrap();
    let cd = std::fs::read(dir.join("root.calldata")).unwrap();
    let j = std::fs::read_to_string(dir.join("batch.json")).unwrap();
    let s = &j[j.find("\"digestLimbs\": [").unwrap() + 16..];
    let digest: Vec<F> = s[..s.find(']').unwrap()]
        .split(',')
        .map(|x| F::new(x.trim().parse().unwrap()))
        .collect();
    (key, cd, digest)
}

fn setup() -> (Aggregator, Batch, RootKey) {
    let pad = Transact::padding_proof(&TEST_BATCH);
    let demo = transact_demo(&mut StdRng::seed_from_u64(3));
    let cs = vec![
        Transact::prove_client(&TEST_BATCH, &demo.transfer),
        Transact::prove_client(&TEST_BATCH, &demo.withdraw),
        Transact::padding_proof(&TEST_BATCH),
    ];
    let mut agg = Aggregator::new(TEST_BATCH, 4, pad).expect("owners");
    let (b, _) = agg.aggregate(&cs).expect("aggregate");
    agg.verify(&b).expect("native verifier accepts");
    let key = RootKey::new(&agg.root_verifier(), &TEST_BATCH.root);
    (agg, b, key)
}

fn region(l: &Layout, cd_len: usize) -> Vec<(&'static str, usize, usize)> {
    vec![
        ("main commit", 0, 32),
        ("perm commit", 32, 64),
        ("quotient commit", 64, 96),
        ("terminals", l.terminals, l.opened),
        ("opened", l.opened, l.fri_commits),
        ("fri commits", l.fri_commits, l.final_poly),
        ("final poly", l.final_poly, l.pow),
        ("format marker", l.pow + 4, l.shared),
        ("shared input rows", l.shared, l.queries),
        ("query rows", l.queries, l.queries + l.fri_rows[0]),
        (
            "fri siblings",
            l.queries + l.fri_rows[0],
            l.queries + l.per_query,
        ),
        ("merkle siblings", l.siblings, cd_len),
    ]
}

#[test]
fn root_calldata_verifies_and_rejects_mutations() {
    let (agg, b, key) = setup();
    let key = RootKey::from_bytes(&key.to_bytes()).expect("key round trip");
    for (i, t) in key.tables.iter().enumerate() {
        eprintln!(
            "table {i} {}: log_n {} main {} next {} prep {} next {} lookups {} chunks {} nodes {} constraints {}",
            t.name,
            t.log_n,
            t.main,
            t.main_next,
            t.prep,
            t.prep_next,
            t.lookups(),
            t.chunks(),
            t.program.nodes.len(),
            t.program.roots.len()
        );
    }
    let v = Verifier::new(key);
    let cd = encode_root(&v.key, &b.proof);
    eprintln!(
        "calldata {} bytes; schedule {:?}; seeds {}/{}/{}",
        cd.len(),
        v.key.log_arities,
        v.key.seed_batch.len(),
        v.key.seed_pcs.len(),
        v.key.seed_fri.len()
    );
    let tr = v
        .verify(&cd, &b.digest)
        .expect("flat verifier accepts the honest proof");
    assert_eq!(tr.indices.len(), TEST_BATCH.root.num_queries);

    // Statement binding: every limb.
    for i in 0..b.digest.len() {
        let mut d = b.digest.clone();
        d[i] += F::ONE;
        assert!(v.verify(&cd, &d).is_err(), "digest limb {i}");
        assert!(agg.root_verifier().verify(&b.proof, &d).is_err());
    }
    assert_eq!(
        v.verify(&cd, &b.digest[..15]).unwrap_err(),
        VerifyError::PublicValues
    );

    // Every region: flip bytes at the start, middle and end.
    let l = &v.layout;
    for (name, lo, hi) in region(l, cd.len()) {
        assert!(hi > lo, "{name} is empty");
        for pos in [lo, (lo + hi) / 2, hi - 1] {
            let mut bad = cd.clone();
            bad[pos] ^= 0x01;
            let r = v.verify(&bad, &b.digest);
            assert!(r.is_err(), "{name}: byte {pos} flipped, accepted");
        }
    }

    // Length: truncated, extended by a sibling, by a byte.
    assert_eq!(
        v.verify(&cd[..cd.len() - 32], &b.digest).unwrap_err(),
        VerifyError::Length
    );
    let mut long = cd.clone();
    long.extend_from_slice(&[0u8; 32]);
    assert_eq!(v.verify(&long, &b.digest).unwrap_err(), VerifyError::Length);
    long.truncate(cd.len() + 1);
    assert_eq!(v.verify(&long, &b.digest).unwrap_err(), VerifyError::Length);
    assert_eq!(
        v.verify(&cd[..l.siblings - 1], &b.digest).unwrap_err(),
        VerifyError::Length
    );

    // Non-canonical words in transcript-observed values (value + p keeps the residue).
    for off in [
        l.terminals,
        l.opened,
        l.opened + 20 * (l.n_opened - 1),
        l.final_poly,
        l.pow,
    ] {
        let mut bad = cd.clone();
        let w = u32::from_le_bytes(bad[off..off + 4].try_into().unwrap());
        if let Some(w2) = w.checked_add(0x7f00_0001) {
            bad[off..off + 4].copy_from_slice(&w2.to_le_bytes());
            assert_eq!(
                v.verify(&bad, &b.digest).unwrap_err(),
                VerifyError::NonCanonical,
                "offset {off}"
            );
        }
    }
    // A Merkle-opened word + p: same residue, different bytes.
    let off = l.queries;
    let mut bad = cd.clone();
    let w = u32::from_le_bytes(bad[off..off + 4].try_into().unwrap());
    bad[off..off + 4].copy_from_slice(&(w + 0x7f00_0001).to_le_bytes());
    assert!(v.verify(&bad, &b.digest).is_err());

    // A later opening that disagrees with the shared row must not be silently discarded.
    let mut inconsistent = b.proof;
    let (r, m) = l
        .rounds
        .iter()
        .enumerate()
        .find_map(|(r, round)| {
            round
                .iter()
                .position(|m| m.log_h == v.key.fri.log_blowup)
                .map(|m| (r, m))
        })
        .expect("fixture has shared rows");
    inconsistent.proof.opening_proof.input_openings[r].opened_values[1][m][0] += F::ONE;
    assert!(std::panic::catch_unwind(|| encode_root(&v.key, &inconsistent)).is_err());
}

/// The P100 fixture (`seal-stark batch-fixture-transact`): the stored key and calldata verify
/// against the stored digest, and not against another.
#[test]
fn p100_fixture_calldata_verifies() {
    let (key, cd, digest) = fixture();
    assert_eq!(key.fri, P100_BATCH.root);
    let v = Verifier::new(key);
    for (i, t) in v.key.tables.iter().enumerate() {
        eprintln!(
            "table {i} {}: log_n {} main {} prep {} lookups {} chunks {} nodes {} constraints {}",
            t.name,
            t.log_n,
            t.main,
            t.prep,
            t.lookups(),
            t.chunks(),
            t.program.nodes.len(),
            t.program.roots.len()
        );
    }
    eprintln!(
        "calldata {} bytes, schedule {:?}",
        cd.len(),
        v.key.log_arities
    );
    v.verify(&cd, &digest).expect("P100 root calldata verifies");
    let mut d = digest.clone();
    d[0] += F::ONE;
    assert!(v.verify(&cd, &d).is_err());
}

/// Words of the P100 fixture, each replaced by its alias `v + p` (the same residue in other
/// bytes), get the root verifier's verdict (SPEC §A.6, §A.9). Terminals, opened values, the
/// final polynomial and the PoW witness must be canonical (`VerifyFailed(2)`). A Merkle
/// commitment binds the bytes of every other word: the input rows, and the FRI siblings hashed
/// with the verifier's own folded value in its canonical form. An alias there changes a digest:
/// its tree's root no longer matches (8), or, first, the digest of another query that opens the
/// same row (9). Every FRI sibling word of the first and last query is aliased, and one word per
/// round of every other query. A case changes one word, so one tree: the contract compares the
/// duplicate openings of every tree before any root and this verifier goes tree by tree, so
/// with several trees wrong the two can report different codes (both reject).
#[test]
fn p100_fixture_aliases_get_the_root_verifier_verdict() {
    let (key, cd, digest) = fixture();
    let v = Verifier::new(key);
    let indices = v.verify(&cd, &digest).expect("fixture verifies").indices;
    let l = &v.layout;
    let log_max = v.key.log_max_height();
    let n = indices.len();
    // A changed row of query `q` in a tree whose rows are keyed by `index >> shift`.
    let changed = |q: usize, shift: usize| {
        let key = indices[q] >> shift;
        if (0..n).any(|o| o != q && indices[o] >> shift == key) {
            VerifyError::Duplicate
        } else {
            VerifyError::Merkle
        }
    };
    let mut aliases: Vec<(String, usize, VerifyError)> = Vec::new();
    for (what, start, end) in [
        ("terminal", l.terminals, l.opened),
        ("opened value", l.opened, l.fri_commits),
        ("final polynomial", l.final_poly, l.pow),
        ("PoW witness", l.pow, l.pow + FB),
    ] {
        for at in (start..end).step_by(FB) {
            aliases.push((format!("{what} at {at}"), at, VerifyError::NonCanonical));
        }
    }
    // Shared rows: every query hashes the same bytes, so no two digests disagree.
    for &(h, row, bytes) in l.groups.iter().flatten() {
        if let RowOffset::Shared(_) = row {
            let start = row.absolute(l.shared, l.queries);
            for at in [start, start + bytes - FB] {
                let what = format!("shared row of height {h} at {at}");
                aliases.push((what, at, VerifyError::Merkle));
            }
        }
    }
    for q in 0..n {
        let qb = l.queries + q * l.per_query;
        for &(h, row, bytes) in l.groups.iter().flatten() {
            if let RowOffset::Query(_) = row {
                let start = row.absolute(l.shared, qb);
                for at in [start, start + bytes - FB] {
                    let what = format!("query {q} row of height {h} at {at}");
                    aliases.push((what, at, changed(q, log_max - h)));
                }
            }
        }
        let mut shift = 0;
        for (r, &la) in v.key.log_arities.iter().enumerate() {
            shift += la;
            let start = qb + l.fri_rows[r];
            let words: Vec<usize> = (start..start + ((1 << la) - 1) * EB).step_by(FB).collect();
            let chosen = if q == 0 || q == n - 1 {
                words
            } else {
                vec![words[q % words.len()]]
            };
            for at in chosen {
                let what = format!("query {q} FRI round {r} at {at}");
                aliases.push((what, at, changed(q, shift)));
            }
        }
    }
    let mut bad = cd.clone();
    for (what, at, verdict) in &aliases {
        let word = *at..*at + FB;
        let w = u32::from_le_bytes(cd[word.clone()].try_into().unwrap());
        assert!(w < P, "{what}: not canonical");
        bad[word.clone()].copy_from_slice(&(w + P).to_le_bytes());
        assert_eq!(v.verify(&bad, &digest).err(), Some(*verdict), "{what}");
        bad[word.clone()].copy_from_slice(&cd[word]);
    }
    let duplicates = aliases
        .iter()
        .filter(|a| a.2 == VerifyError::Duplicate)
        .count();
    eprintln!(
        "{} aliases, {duplicates} of them in a row another query opens",
        aliases.len()
    );
}

#[test]
#[ignore]
fn p100_program_stats() {
    let (key, _, _) = fixture();
    for t in &key.tables {
        let mut c = BTreeMap::<&str, usize>::new();
        let mut mulc = 0;
        for n in &t.program.nodes {
            let k = match n {
                Node::Main { .. } => "main",
                Node::Prep { .. } => "prep",
                Node::Perm { .. } => "perm",
                Node::Public(_) => "public",
                Node::Challenge(_) => "chal",
                Node::PermValue(_) => "pv",
                Node::IsFirst | Node::IsLast | Node::IsTransition => "sel",
                Node::Const(_) => "const",
                Node::ExtConst(_) => "extconst",
                Node::Add(..) => "add",
                Node::Sub(..) => "sub",
                Node::Mul(a, b) => {
                    if matches!(t.program.nodes[*a as usize], Node::Const(_))
                        || matches!(t.program.nodes[*b as usize], Node::Const(_))
                    {
                        mulc += 1;
                    }
                    "mul"
                }
                Node::Neg(_) => "neg",
            };
            *c.entry(k).or_default() += 1;
        }
        eprintln!("{}: {:?} mul-by-const {}", t.name, c, mulc);
    }
}

/// An isolated constant root must survive, even when a different constant
/// occurs only as a coefficient. Use small synthetic programs in the real layout.
#[test]
fn constant_pool_keeps_folded_leaves_and_omits_weights() {
    use seal_agg::cfg::EF;
    let (mut key, _, _) = fixture();
    for table in &mut key.tables {
        table.program.nodes = vec![
            Node::Const(17),
            Node::Const(7),
            Node::Const(3),
            Node::Mul(1, 2),
        ];
        table.program.roots = vec![0, 3];
    }
    let compiled = compile(&key);
    let v = &compiled.v;
    assert_eq!(v.pool, [17, 7]);
    assert_eq!(v.coef, [3]);
    let mut registers = vec![EF::ZERO; v.len];
    registers[v.apow] = EF::ONE;
    registers[v.apow + 1] = EF::from(F::new(2));
    for (i, &x) in v.pool.iter().enumerate() {
        registers[v.consts + i] = EF::from(F::new(x));
    }
    for program in &compiled.programs {
        let folded = run(program, &mut registers, &v.coef);
        assert_eq!(folded, EF::from(F::new(17 * 2 + 7 * 3)));
    }
}

/// The interpreter programs (register-allocated, leaves in fixed slots) fold every table's
/// constraints to the flat verifier's values.
#[test]
fn p100_compiled_programs_match() {
    let (key, cd, digest) = fixture();
    let v = Verifier::new(key);
    let tr = v.verify(&cd, &digest).unwrap();
    let l = &v.layout;
    let opened: Vec<_> = (0..l.n_opened)
        .map(|i| ef_any(&cd, l.opened + 20 * i))
        .collect();
    let terms: Vec<_> = (0..l.n_terminals)
        .map(|i| ef_any(&cd, l.terminals + 20 * i))
        .collect();
    let c = compile(&v.key);
    let mut vv = fill_v(
        &v.key,
        &c,
        &opened,
        &terms,
        &digest,
        tr.lookup_alpha,
        tr.lookup_beta,
        tr.alpha,
        tr.zeta,
    );
    for (i, p) in c.programs.iter().enumerate() {
        assert_eq!(run(p, &mut vv, &c.v.coef), tr.folded[i], "table {i}");
    }
    let n: usize = c.programs.iter().map(Vec::len).sum();
    eprintln!(
        "V {} words (tmp {}), pool {}, coefficients {}, instructions {} ({} bytes)",
        c.v.len,
        c.v.n_tmp,
        c.v.pool.len(),
        c.v.coef.len(),
        n,
        8 * n
    );
    // Every allocated constant must be read by an emitted instruction. Check the
    // encoded slots, including pairs that refer to the separate coefficient table.
    let mut read = vec![false; c.v.len];
    for (i, p) in c.programs.iter().enumerate() {
        let (mut ops, mut terms, mut pc) = ([0usize; 10], 0usize, 0usize);
        while pc < p.len() {
            let op = (p[pc] >> 56) as usize;
            ops[op] += 1;
            pc += 1;
            if op == OP_LIN as usize {
                let n = ((p[pc - 1] >> 24) & 0xffff) as usize;
                if n == 2 {
                    // Read both weights from the encoded program, independently of the compiler.
                    let a = c.v.coef[((p[pc] >> 32) & 0xffff) as usize];
                    let b = c.v.coef[(p[pc] & 0xffff) as usize];
                    assert!(
                        a != 1 || (b != 1 && b != F::ORDER_U32 - 1),
                        "table {i}: ordinary add/sub encoded as LIN at word {}",
                        pc - 1
                    );
                }
                for term in 0..n {
                    let shift = if term % 2 == 0 { 48 } else { 16 };
                    read[((p[pc + term / 2] >> shift) & 0xffff) as usize] = true;
                }
                terms += n;
                pc += n.div_ceil(2);
            } else {
                for shift in [24, 8] {
                    read[((p[pc - 1] >> shift) & 0xffff) as usize] = true;
                }
            }
        }
        eprintln!(
            "table {} {}: add {} sub {} mul {} neg {} fold {} lin {} ({} terms)",
            i, v.key.tables[i].name, ops[1], ops[2], ops[3], ops[4], ops[6], ops[9], terms
        );
    }
    assert!(read[c.v.consts..c.v.tmp].iter().all(|&used| used));
}
