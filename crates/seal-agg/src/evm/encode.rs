//! Calldata encoding of a batch root proof (docs/SPEC.md §A.6).
//!
//! As for the direct proof, every field element is its Montgomery form as a little-endian u32,
//! the bytes Plonky3's keccak leaf hash and transcript consume, so the verifier hashes calldata
//! slices as they are. Layout (offsets in [`Layout`]):
//!
//! ```text
//! main_commit[32] perm_commit[32] quotient_commit[32]
//! terminals: EF per table with lookups, in table order
//! opened: the PCS claim in round (main, quotient, preprocessed, permutation), matrix, point
//!         order: EF values (the transcript absorbs this slice as is)
//! fri_commit[32] × rounds
//! final_poly: EF × final_poly_len
//! query_pow_witness: u32
//! format marker, then the height-one input rows once in round and tree order
//! per query:
//!     per input round, the remaining opened rows in tree order (height descending, then matrix order),
//!     so each height group's leaf preimage is one contiguous slice
//!     per FRI round: arity-1 sibling values (EF)
//! Merkle siblings (32 bytes each) to the end: the four input trees interleaved
//! (t0[k], t1[k], t2[k], t3[k]; equal heights and indices, walked in lockstep), then FRI rounds.
//! ```
//!
//! Zero-bit grinding witnesses (lookup, out of domain, batch, commit phase) are always zero and
//! are not encoded. The preprocessed commitment and the degree bits are constants of the key.

use p3_field::{BasedVectorSpace, PrimeField32};

use crate::batch::RootProof;
use crate::cfg::{EF, F};
use crate::evm::key::{Mat, RootKey};

pub const FB: usize = 4;
pub const EB: usize = 20;
pub const DB: usize = 32;
pub const MAIN: usize = 0;
pub const PERM: usize = 32;
pub const QUOT: usize = 64;

/// Montgomery form `a·2^32 mod p` of `x`.
pub fn monty(x: F) -> u32 {
    ((x.as_canonical_u32() as u64) << 32).rem_euclid(0x7f00_0001) as u32
}

pub fn put_f(out: &mut Vec<u8>, x: F) {
    out.extend_from_slice(&monty(x).to_le_bytes());
}

pub fn put_ef(out: &mut Vec<u8>, x: &EF) {
    for c in x.as_basis_coefficients_slice() {
        put_f(out, *c);
    }
}

/// Version the EVM wire encoding independently of the native proof and Fiat–Shamir transcript.
pub const ROOT_FORMAT: [u8; 4] = *b"SR02";

#[derive(Clone, Copy, Debug)]
pub enum RowOffset {
    Shared(usize),
    Query(usize),
}

impl RowOffset {
    pub fn absolute(self, shared: usize, query: usize) -> usize {
        match self {
            Self::Shared(off) => shared + off,
            Self::Query(off) => query + off,
        }
    }
}

/// Byte layout of the calldata for one key.
#[derive(Clone, Debug)]
pub struct Layout {
    pub rounds: Vec<Vec<Mat>>,
    pub terminals: usize,
    pub n_terminals: usize,
    pub opened: usize,
    pub n_opened: usize,
    /// EF index (within `opened`) of the first value of each (round, matrix, point).
    pub claim: Vec<Vec<Vec<usize>>>,
    pub fri_commits: usize,
    pub final_poly: usize,
    pub final_len: usize,
    pub pow: usize,
    pub shared: usize,
    pub queries: usize,
    pub per_query: usize,
    /// Source block and byte offset of each (round, matrix) row.
    pub rows: Vec<Vec<RowOffset>>,
    /// Per round, the Merkle height groups in tree order: (log height, offset, bytes).
    pub groups: Vec<Vec<(usize, RowOffset, usize)>>,
    /// Byte offset within a query block of each FRI round's sibling values.
    pub fri_rows: Vec<usize>,
    pub siblings: usize,
}

/// Matrices of a round in tree order: stably by height, tallest first.
pub fn tree_order(r: &[Mat]) -> Vec<usize> {
    let mut o: Vec<usize> = (0..r.len()).collect();
    o.sort_by_key(|&m| core::cmp::Reverse(r[m].log_h));
    o
}

impl Layout {
    pub fn new(key: &RootKey) -> Self {
        let rounds = key.rounds();
        let n_terminals = key.lookup_tables().len();
        let terminals = 3 * DB;
        let opened = terminals + n_terminals * EB;
        let mut claim = Vec::new();
        let mut n = 0;
        for r in &rounds {
            let mut rc = Vec::new();
            for m in r {
                let mut mc = Vec::new();
                for _ in &m.points {
                    mc.push(n);
                    n += m.width;
                }
                rc.push(mc);
            }
            claim.push(rc);
        }
        let fri_commits = opened + n * EB;
        let final_len = 1 << key.fri.log_final_poly_len;
        let final_poly = fri_commits + key.log_arities.len() * DB;
        let pow = final_poly + final_len * EB;
        let shared = pow + FB + ROOT_FORMAT.len();
        let mut shared_len = 0;
        let mut rows = Vec::new();
        let mut groups = Vec::new();
        let mut off = 0;
        for r in &rounds {
            let mut ro = vec![RowOffset::Query(0); r.len()];
            let mut gs: Vec<(usize, RowOffset, usize)> = Vec::new();
            for m in tree_order(r) {
                let bytes = r[m].width * FB;
                // Non-hiding root traces of height one interpolate to constants.
                let row = if r[m].log_h == key.fri.log_blowup {
                    let row = RowOffset::Shared(shared_len);
                    shared_len += bytes;
                    row
                } else {
                    let row = RowOffset::Query(off);
                    off += bytes;
                    row
                };
                ro[m] = row;
                match gs.last_mut() {
                    Some(g) if g.0 == r[m].log_h => g.2 += bytes,
                    _ => gs.push((r[m].log_h, row, bytes)),
                }
            }
            rows.push(ro);
            groups.push(gs);
        }
        let mut fri_rows = Vec::new();
        for &la in &key.log_arities {
            fri_rows.push(off);
            off += ((1 << la) - 1) * EB;
        }
        let per_query = off;
        let queries = shared + shared_len;
        let siblings = queries + key.fri.num_queries * per_query;
        Self {
            rounds,
            terminals,
            n_terminals,
            opened,
            n_opened: n,
            claim,
            fri_commits,
            final_poly,
            final_len,
            pow,
            shared,
            queries,
            per_query,
            rows,
            groups,
            fri_rows,
            siblings,
        }
    }
}

/// Encode `proof` for `key`. Panics if the proof does not have the key's shape.
pub fn encode_root(key: &RootKey, proof: &RootProof) -> Vec<u8> {
    let l = Layout::new(key);
    let p = &proof.proof;
    let mut out = Vec::with_capacity(l.siblings + 64 * 1024);
    let c = &p.commitments;
    assert!(c.random.is_none());
    for cap in [
        &c.main,
        c.permutation.as_ref().expect("lookups"),
        &c.quotient_chunks,
    ] {
        assert_eq!(cap.roots().len(), 1, "cap height 0");
        out.extend_from_slice(&cap.roots()[0]);
    }
    assert_eq!(
        p.degree_bits,
        key.tables.iter().map(|t| t.log_n).collect::<Vec<_>>(),
        "degree bits"
    );
    assert_eq!(p.lookup_pow_witness, Some(F::default()));
    assert_eq!(p.ood_pow_witness, F::default());
    for (i, t) in p.lookup_terminals.iter().enumerate() {
        assert_eq!(t.is_some(), !key.tables[i].buses.is_empty());
        if let Some(t) = t {
            put_ef(&mut out, &t.0);
        }
    }
    assert_eq!(out.len(), l.opened);

    // The claim, in the PCS order.
    let inst = &p.opened_values.instances;
    let mut chunk_of = vec![0usize; key.tables.len()];
    for (r, round) in l.rounds.iter().enumerate() {
        for m in round {
            let ov = &inst[m.table];
            let b = &ov.base_opened_values;
            let vals: Vec<&Vec<EF>> = match r {
                0 => {
                    let mut v = vec![&b.trace_local];
                    if m.points.len() == 2 {
                        v.push(b.trace_next.as_ref().expect("next row"));
                    } else {
                        assert!(b.trace_next.is_none());
                    }
                    v
                }
                1 => {
                    let k = chunk_of[m.table];
                    chunk_of[m.table] += 1;
                    vec![&b.quotient_chunks[k]]
                }
                2 => {
                    let pre = b.preprocessed.as_ref().expect("preprocessed");
                    let mut v = vec![&pre.local];
                    if m.points.len() == 2 {
                        v.push(pre.next.as_ref().expect("preprocessed next"));
                    } else {
                        assert!(pre.next.is_none());
                    }
                    v
                }
                _ => vec![&ov.permutation_local, &ov.permutation_next],
            };
            for v in vals {
                assert_eq!(v.len(), m.width, "round {r} table {} width", m.table);
                v.iter().for_each(|x| put_ef(&mut out, x));
            }
        }
    }
    for (t, ov) in inst.iter().enumerate() {
        assert_eq!(chunk_of[t], ov.base_opened_values.quotient_chunks.len());
    }
    assert_eq!(out.len(), l.fri_commits);

    let fri = &p.opening_proof;
    assert_eq!(fri.commit_phase_commits.len(), key.log_arities.len());
    for cap in &fri.commit_phase_commits {
        assert_eq!(cap.roots().len(), 1);
        out.extend_from_slice(&cap.roots()[0]);
    }
    assert_eq!(fri.final_poly.len(), l.final_len);
    fri.final_poly.iter().for_each(|x| put_ef(&mut out, x));
    put_f(&mut out, fri.query_pow_witness);
    out.extend_from_slice(&ROOT_FORMAT);
    assert_eq!(out.len(), l.shared);
    assert!(fri.commit_pow_witnesses.iter().all(|w| *w == F::default()));
    assert_eq!(fri.batch_pow_witness, F::default());

    assert_eq!(fri.input_openings.len(), 4);
    for (r, round) in l.rounds.iter().enumerate() {
        for m in tree_order(round) {
            if let RowOffset::Shared(off) = l.rows[r][m] {
                let row = &fri.input_openings[r].opened_values[0][m];
                assert_eq!(row.len(), round[m].width);
                assert_eq!(out.len(), l.shared + off);
                row.iter().for_each(|x| put_f(&mut out, *x));
            }
        }
    }
    assert_eq!(out.len(), l.queries);
    for q in 0..key.fri.num_queries {
        let base = out.len();
        for (r, round) in l.rounds.iter().enumerate() {
            let rows = &fri.input_openings[r].opened_values[q];
            assert_eq!(rows.len(), round.len());
            for m in tree_order(round) {
                let RowOffset::Query(off) = l.rows[r][m] else {
                    assert_eq!(rows[m], fri.input_openings[r].opened_values[0][m]);
                    continue;
                };
                assert_eq!(out.len() - base, off);
                assert_eq!(rows[m].len(), round[m].width);
                rows[m].iter().for_each(|x| put_f(&mut out, *x));
            }
        }
        for (r, step) in fri.commit_phase_openings.iter().enumerate() {
            assert_eq!(out.len() - base, l.fri_rows[r]);
            let sib = &step.sibling_values[q];
            assert_eq!(sib.len(), (1 << key.log_arities[r]) - 1);
            sib.iter().for_each(|x| put_ef(&mut out, x));
        }
        assert_eq!(out.len() - base, l.per_query);
    }
    assert_eq!(out.len(), l.siblings);

    let streams: Vec<_> = fri
        .input_openings
        .iter()
        .map(|b| &b.opening_proof.sibling_hashes)
        .collect();
    assert!(
        streams.iter().all(|s| s.len() == streams[0].len()),
        "input trees walk in lockstep"
    );
    for k in 0..streams[0].len() {
        streams.iter().for_each(|s| out.extend_from_slice(&s[k]));
    }
    for step in &fri.commit_phase_openings {
        step.opening_proof
            .sibling_hashes
            .iter()
            .for_each(|d| out.extend_from_slice(d));
    }
    out
}
