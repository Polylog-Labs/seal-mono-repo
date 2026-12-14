//! Generator of the direct-proof verifiers (docs/SPEC.md §0.9): for a [`Target`] AIR and a
//! profile, `<T>Verifier<P>.sol` (transcript, DEEP, FRI, Merkle), `<T>Constraints<P>.sol` (the
//! constraint fold at ζ, deployed by the verifier), the constants contract and the data
//! contract, from the templates in `templates/` and the AIR's shape.
//!
//! The arithmetic fragments (`field.yul`, `fri.yul`, `merkle.yul`) are fixed; what depends on
//! the shape (memory map, unrolled dot products, the FRI schedule, the decoded columns, the
//! periodic columns) and the constraint program are generated here.
//!
//! Data blob = 0x00 ‖ main section (seeds, root-of-unity tables) ‖ constraint section
//! (BLAKE3 constants, periodic coefficients, quotient constants). Each contract copies only
//! its section; offsets `D_*` are relative to the section.

use std::collections::HashMap;
use std::fmt::Write as _;

use p3_air::BaseAir;
use p3_field::{BasedVectorSpace, Field, PrimeCharacteristicRing, PrimeField32, TwoAdicField};
use p3_uni_stark::SymbolicExpression;
use seal_air::trace::blake3 as b3;
use sha3::{Digest, Keccak256};

use crate::config::{Profile, SALT};
use crate::consolidate::ConsolidateAir;
use crate::evm::constraints::{consolidate_constraints, transact_constraints};
use crate::evm::program::{Id, Leaf, Node, Program};
use crate::evm::shape::{EB, FB, Shape};
use crate::evm::sol::{
    EF_MUL_YUL, frobenius_rows, hex, periodic_coefficients, quotient_constants, wide_word,
};

use crate::transact::TransactAir;
use crate::{EF, F};

const FIELD: &str = include_str!("templates/field.yul");
const FRI: &str = include_str!("templates/fri.yul");
const MERKLE: &str = include_str!("templates/merkle.yul");
const VERIFIER: &str = include_str!("templates/Verifier.sol.tmpl");
const CONSTRAINTS: &str = include_str!("templates/Constraints.sol.tmpl");

const BLAKE3: &str = include_str!("templates/blake3.yul");

/// Periodic columns with at most this many nonzero rows are interpolated at ζ (Lagrange) instead
/// of evaluated from their n coefficients: ~2 extension multiplications per row instead of ~10k gas
/// per column.
const SPARSE_ROWS: usize = 4;

/// Largest number of constraints folded lazily against one set of weights: longer gated groups are
/// split into runs of this size under the same gate (acc·α^(m+m') + gate·(G·α^m' + G') is the
/// same fold), so the wide forms of -α^k are needed only for k ≤ GROUP_MAX. The same bound is used
/// by the lane-wise multiply-accumulate routines.
const GROUP_MAX: usize = 16;

/// Sparse periodic rows up to this many are unrolled (cheapest); more are evaluated by loops
/// over tables (SPT, LROW, PSC), which keeps the constraint contract under EIP-170.
const UNROLL_ROWS: usize = 16;

/// Baby steps of the dense periodic columns' evaluation (`per_dense`) at y = ζ^(n/b): y^i for
/// i < BABY, then Horner in y^BABY over b / BABY giant steps, so only BABY powers of y are built.
const BABY: usize = 16;

/// The AIRs with a direct verifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Target {
    /// `TransactAir<2, 3>` (docs/SPEC.md §2).
    Transact,
    /// `ConsolidateAir<8, 1>` (docs/SPEC.md §6).
    Consolidate,
}

impl Target {
    /// Contract name stem: `<stem>Verifier<P>`, `<stem>Constraints<P>`, `<stem><P>Constants`.
    pub fn stem(self) -> &'static str {
        match self {
            Self::Transact => "Transact",
            Self::Consolidate => "Consolidate",
        }
    }

    fn air(self) -> &'static str {
        match self {
            Self::Transact => "TransactAir<2, 3>",
            Self::Consolidate => "ConsolidateAir<8, 1>",
        }
    }

    fn command(self) -> &'static str {
        match self {
            Self::Transact => "gen-sol-transact",
            Self::Consolidate => "gen-sol-consolidate",
        }
    }

    fn statement(self) -> &'static str {
        match self {
            Self::Transact => {
                "transact statement for\n    ///         public values `pv` = root[8] ‖ nf[2][8] ‖ cmOut[2][8] ‖ pubAsset[6] ‖ publicOut[8] ‖\n    ///         ctx[8] (canonical KoalaBear, docs/SPEC.md §2.2)"
            }
            Self::Consolidate => {
                "consolidation\n    ///         statement for public values `pv` = root[8] ‖ nf[8][8] ‖ cmOut[8] ‖ ctx[8]\n    ///         (canonical KoalaBear, docs/SPEC.md §6.2)"
            }
        }
    }

    fn section(self) -> &'static str {
        match self {
            Self::Transact => "§2",
            Self::Consolidate => "§6",
        }
    }

    pub fn shape(self, profile: &Profile) -> Shape {
        match self {
            Self::Transact => Shape::transact(profile),
            Self::Consolidate => Shape::consolidate(profile),
        }
    }

    /// The symbolic constraints and the periodic columns.
    fn constraints(self) -> (Vec<SymbolicExpression<F>>, Vec<Vec<F>>) {
        match self {
            Self::Transact => {
                let air = TransactAir::<2, 3>::new();
                (
                    transact_constraints(&air),
                    air.periodic_columns().into_owned(),
                )
            }
            Self::Consolidate => {
                let air = ConsolidateAir::<8, 1>::new();
                (
                    consolidate_constraints(&air),
                    air.periodic_columns().into_owned(),
                )
            }
        }
    }
}

/// The generated contracts: `<T>Verifier<P>.sol`, `<T>Constraints<P>.sol`,
/// `generated/<T><P>Constants.sol`, `generated/<T><P>Data.sol`, and the data blob.
pub struct VerifierSol {
    pub files: Vec<(String, String)>,
    pub data: Vec<u8>,
}

/// How the verifier evaluates the periodic columns at ζ (n = trace height). The dense columns
/// share one period b (the shortest column length) and are evaluated at y = ζ^(n/b) from their
/// b coefficients. Columns of length n are sparse, Σ_r v_r·L_r(ζ) over their nonzero rows, when
/// b < n or when they have at most `SPARSE_ROWS` nonzero rows.
pub struct PeriodicPlan {
    /// Log2 of the dense period b.
    pub log_block: usize,
    /// Dense columns (length b).
    pub dense: Vec<usize>,
    /// Sparse columns (length n).
    pub sparse: Vec<usize>,
    /// The distinct nonzero rows of the sparse columns, ascending.
    pub rows: Vec<usize>,
}

impl PeriodicPlan {
    /// Expand the consolidation statement's shorter selectors to their equivalent
    /// sparse representation on the whole domain. Only the hash selectors are dense.
    pub fn for_air(periodic: &mut [Vec<F>], n: usize) -> Self {
        let selector_count = periodic.len() - b3::SELECTORS;
        for col in &mut periodic[..selector_count] {
            *col = col.repeat(n / col.len());
        }
        Self::new(periodic, n)
    }

    pub fn new(periodic: &[Vec<F>], n: usize) -> Self {
        let block = periodic
            .iter()
            .map(Vec::len)
            .min()
            .expect("periodic columns");
        assert!(block.is_power_of_two() && n.is_multiple_of(block) && block >= BABY);
        let mut dense = Vec::new();
        let mut sparse = Vec::new();
        for (c, col) in periodic.iter().enumerate() {
            let nonzero = col.iter().filter(|v| **v != F::ZERO).count();
            if col.len() == n && (block < n || nonzero <= SPARSE_ROWS) {
                sparse.push(c);
            } else {
                assert_eq!(
                    col.len(),
                    block,
                    "periodic column {c}: period {} is neither {block} nor {n}",
                    col.len()
                );
                dense.push(c);
            }
        }
        let mut rows: Vec<usize> = sparse
            .iter()
            .flat_map(|&c| (0..n).filter(move |&i| periodic[c][i] != F::ZERO))
            .collect();
        rows.sort_unstable();
        rows.dedup();
        Self {
            log_block: block.ilog2() as usize,
            dense,
            sparse,
            rows,
        }
    }

    /// The columns at ζ, computed the way the generated code does: dense columns by Horner at
    /// ζ^(n/b), sparse ones as `Z_H(ζ)/n · Σ_r v_r·g^r/(ζ − g^r)`. Equals
    /// `constraints::periodic_at` of the columns repeated to n rows.
    pub fn eval(&self, periodic: &[Vec<F>], log_n: usize, zeta: EF) -> Vec<EF> {
        let n = 1usize << log_n;
        let mut out = vec![EF::ZERO; periodic.len()];
        let y = zeta.exp_power_of_2(log_n - self.log_block);
        let dense_cols: Vec<Vec<F>> = self.dense.iter().map(|&c| periodic[c].clone()).collect();
        for (k, co) in periodic_coefficients(&dense_cols, self.log_block)
            .iter()
            .enumerate()
        {
            out[self.dense[k]] = co
                .iter()
                .rev()
                .fold(EF::ZERO, |acc, c| acc * y + EF::from(*c));
        }
        let g = F::two_adic_generator(log_n);
        let zhn = (zeta.exp_power_of_2(log_n) - EF::ONE) * EF::from(F::from_usize(n).inverse());
        for &c in &self.sparse {
            let s: EF = (0..n)
                .filter(|&i| periodic[c][i] != F::ZERO)
                .map(|i| {
                    (zeta - EF::from(g.exp_u64(i as u64))).inverse()
                        * EF::from(periodic[c][i] * g.exp_u64(i as u64))
                })
                .sum();
            out[c] = zhn * s;
        }
        out
    }
}

struct Blob {
    bytes: Vec<u8>,
    offsets: Vec<(String, usize, usize)>,
}

impl Blob {
    fn new() -> Self {
        Self {
            bytes: Vec::new(),
            offsets: Vec::new(),
        }
    }
    fn raw(&mut self, name: &str, b: &[u8]) {
        self.offsets.push((name.into(), self.bytes.len(), b.len()));
        self.bytes.extend_from_slice(b);
    }
    fn u32s(&mut self, name: &str, xs: impl IntoIterator<Item = F>) {
        let start = self.bytes.len();
        for x in xs {
            self.bytes
                .extend_from_slice(&x.as_canonical_u32().to_be_bytes());
        }
        self.offsets
            .push((name.into(), start, self.bytes.len() - start));
    }
}

/// A bump allocator of named memory regions (bytes), rendered as `uint256 internal constant`s.
struct Mem {
    next: usize,
    lines: Vec<(String, usize, String)>,
}

impl Mem {
    fn new(start: usize) -> Self {
        Self {
            next: start,
            lines: Vec::new(),
        }
    }
    fn alloc(&mut self, name: &str, bytes: usize, doc: &str) -> usize {
        let at = self.next;
        self.lines.push((name.into(), at, doc.into()));
        self.next = (at + bytes).div_ceil(32) * 32;
        at
    }
    /// A name for a fixed address (for regions sharing memory with another).
    fn at(&mut self, name: &str, at: usize, doc: &str) -> usize {
        self.lines.push((name.into(), at, doc.into()));
        at
    }
    fn render(&self) -> String {
        let mut s = String::new();
        for (n, a, d) in &self.lines {
            let _ = writeln!(
                s,
                "    uint256 internal constant {n} = {a:#x};{}",
                if d.is_empty() {
                    String::new()
                } else {
                    format!(" // {d}")
                }
            );
        }
        let _ = write!(s, "    // Memory in use ends at {:#x}.", self.next);
        s
    }
}

fn ood_off(b: &Blob, name: &str) -> usize {
    b.offsets.iter().find(|o| o.0 == name).unwrap().1
}

fn coeffs(e: &EF) -> Vec<F> {
    <EF as BasedVectorSpace<F>>::as_basis_coefficients_slice(e).to_vec()
}

/// A 256-bit word with `v` in every 51-bit lane (plus `lane0` in lane 0).
fn lanes_word(v: u128, lane0: u128) -> String {
    let mut w = [0u8; 32];
    for i in 0..5 {
        let x = if i == 0 { v + lane0 } else { v };
        assert!(x < 1 << 51);
        for bit in 0..51 {
            if (x >> bit) & 1 == 1 {
                let pos = 51 * i + bit;
                w[31 - pos / 8] |= 1 << (pos % 8);
            }
        }
    }
    format!("0x{}", hex(&w).trim_start_matches('0'))
}

/// Unrolled Σ_t v_t·w_t over `n` u32 values at calldata o + 4t (+ `gap` bytes after every
/// `group` values), weights at memory `w(t)` (two words each).
fn dot_fn(
    name: &str,
    doc: &str,
    n: usize,
    group: usize,
    gap: usize,
    w: impl Fn(usize) -> usize,
    with_init: bool,
) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "            // {doc} (generated, unrolled).");
    if with_init {
        let _ = writeln!(s, "            function {name}(o, A0, B0) -> A, B {{");
        let _ = writeln!(s, "                A := A0\n                B := B0");
    } else {
        let _ = writeln!(s, "            function {name}(o) -> A, B {{");
    }
    let _ = writeln!(s, "                let w := 0\n                let v := 0");
    // Byte offset of value t.
    let off = |t: usize| 4 * t + gap * (t / group);
    let mut t = 0;
    while t < n {
        // One calldataload covers the values whose bytes lie in [off(t), off(t) + 32).
        let base = off(t);
        let _ = writeln!(
            s,
            "                w := bswapw(calldataload({}))",
            if base == 0 {
                "o".to_string()
            } else {
                format!("add(o, {base})")
            }
        );
        while t < n && off(t) + 4 <= base + 32 {
            let sh = 224 - 8 * (off(t) - base);
            let ext = if sh == 224 {
                "shr(224, w)".to_string()
            } else if sh == 0 {
                "and(w, 0xffffffff)".to_string()
            } else {
                format!("and(shr({sh}, w), 0xffffffff)")
            };
            let _ = writeln!(s, "                v := {ext}");
            let (a, b) = (w(t), w(t) + 32);
            if !with_init && t == 0 {
                let _ = writeln!(
                    s,
                    "                A := mul(v, mload({a:#x}))\n                B := mul(v, mload({b:#x}))"
                );
            } else {
                let _ = writeln!(
                    s,
                    "                A := add(A, mul(v, mload({a:#x})))\n                B := add(B, mul(v, mload({b:#x})))"
                );
            }
            t += 1;
        }
    }
    let _ = writeln!(s, "            }}");
    s
}

/// Balance long sums so that the EVM stack can hold the intermediate values.
fn balanced_sum(values: &[String]) -> String {
    let n = values.len();
    if n == 1 {
        return values[0].clone();
    }
    format!(
        "add({}, {})",
        balanced_sum(&values[..n / 2]),
        balanced_sum(&values[n / 2..])
    )
}

/// Yul code of the constraint program (`air_constraints` body).
struct ProgramCode<'a> {
    prog: &'a Program,
    m: &'a HashMap<&'static str, usize>,
    slots: HashMap<Id, usize>,
    out: String,
}

impl ProgramCode<'_> {
    fn shared(&self, id: Id) -> bool {
        self.prog.uses[id] > 1 && matches!(self.prog.nodes[id], Node::Lin(..) | Node::Mul(..))
    }

    fn children(&self, id: Id) -> Vec<Id> {
        match &self.prog.nodes[id] {
            Node::Lin(t, _) => t.iter().map(|t| t.0).collect(),
            Node::Mul(x, y) => vec![*x, *y],
            _ => Vec::new(),
        }
    }

    /// Emits every shared node `id` depends on (and `id` itself if shared) into its slot.
    fn ensure(&mut self, id: Id) {
        if self.slots.contains_key(&id) {
            return;
        }
        for c in self.children(id) {
            self.ensure(c);
        }
        if self.shared(id) {
            let e = self.inline(id);
            let slot = self.m["M_TMP"] + 32 * self.slots.len();
            let _ = writeln!(self.out, "                mstore(@{slot}@, {e})");
            self.slots.insert(id, slot);
        }
    }

    fn expr(&self, id: Id) -> String {
        match self.slots.get(&id) {
            Some(s) => format!("mload(@{s}@)"),
            None => self.inline(id),
        }
    }

    fn inline(&self, id: Id) -> String {
        let p = F::ORDER_U32;
        match &self.prog.nodes[id] {
            Node::Leaf(l) => {
                let a = match *l {
                    Leaf::Loc(c) => self.m["M_LOC"] + 32 * c,
                    Leaf::Nxt(c) => self.m["M_NXT"] + 32 * c,
                    Leaf::Per(c) => self.m["M_PER"] + 32 * c,
                    Leaf::Pub(c) => self.m["M_PVM"] + 32 * c,
                    Leaf::First => self.m["M_SEL"],
                    Leaf::Last => self.m["M_SEL"] + 32,
                    Leaf::Trans => self.m["M_SEL"] + 64,
                };
                format!("mload(@{a}@)")
            }
            Node::Const(c) => format!("{c}"),
            Node::Mul(x, y) => {
                let (bx, by) = (self.prog.base[*x], self.prog.base[*y]);
                let (ex, ey) = (self.expr(*x), self.expr(*y));
                if bx && by {
                    format!("mulmod({ex}, {ey}, P)")
                } else if by {
                    format!("ef_mulb({ex}, {ey})")
                } else if bx {
                    format!("ef_mulb({ey}, {ex})")
                } else if x == y {
                    format!("ef_sqr({ex})")
                } else {
                    format!("ef_mul({ex}, {ey})")
                }
            }
            Node::Lin(terms, c) => {
                // Signed small coefficients: c > p/2 is −(p − c).
                let signed: Vec<(Id, bool, u32)> = terms
                    .iter()
                    .map(|&(k, a)| {
                        if a > p / 2 {
                            (k, true, p - a)
                        } else {
                            (k, false, a)
                        }
                    })
                    .collect();
                let with_c = |e: String| {
                    if *c == 0 {
                        e
                    } else {
                        format!("ef_add({e}, {c})")
                    }
                };
                match signed.as_slice() {
                    [(x, false, 1)] => return with_c(self.expr(*x)),
                    [(x, true, 1)] => return format!("ef_sub({c}, {})", self.expr(*x)),
                    [(x, false, 1), (y, true, 1)] => {
                        return with_c(format!("ef_sub({}, {})", self.expr(*x), self.expr(*y)));
                    }
                    [(x, true, 1), (y, false, 1)] => {
                        return with_c(format!("ef_sub({}, {})", self.expr(*y), self.expr(*x)));
                    }
                    [(x, false, 1), (y, false, 1)] => {
                        return with_c(format!("ef_add({}, {})", self.expr(*x), self.expr(*y)));
                    }
                    _ => {}
                }
                let total: u64 = signed.iter().map(|t| t.2 as u64).sum::<u64>() + 1;
                if total < 1 << 19 {
                    // Lane-parallel: every lane of Σ_pos c·x + K − Σ_neg |c|·y stays < 2^51 and
                    // ≥ 0 (K = c + N·P per lane, N = Σ_neg |c|); then one reduction per lane.
                    let term = |x: Id, a: u32| {
                        if a == 1 {
                            self.expr(x)
                        } else {
                            format!("mul({}, {a})", self.expr(x))
                        }
                    };
                    let n_neg: u128 = signed.iter().filter(|t| t.1).map(|t| t.2 as u128).sum();
                    let mut pos: Vec<_> = signed
                        .iter()
                        .filter(|t| !t.1)
                        .map(|&(x, _, a)| term(x, a))
                        .collect();
                    let neg: Vec<_> = signed
                        .iter()
                        .filter(|t| t.1)
                        .map(|&(x, _, a)| term(x, a))
                        .collect();
                    if n_neg > 0 || *c != 0 {
                        pos.push(lanes_word(n_neg * p as u128, *c as u128));
                    }
                    let mut e = balanced_sum(&pos);
                    if !neg.is_empty() {
                        e = format!("sub({e}, {})", balanced_sum(&neg));
                    }
                    format!("ef_red_wide({e})")
                } else {
                    let mut e = format!("{c}");
                    for &(x, _, _) in &signed {
                        let a = terms.iter().find(|t| t.0 == x).unwrap().1;
                        e = format!("ef_add({e}, ef_mulb({}, {a}))", self.expr(x));
                    }
                    e
                }
            }
        }
    }

    /// The program as small Yul functions (bounded stack depth under via-IR). A gated group is
    /// folded in runs of at most `GROUP_MAX` bodies under its gate: run k of m bodies is
    /// `c<k>()` = Σ_j body_j·(-α^(m-1-j)) (macw with the wide forms at M_NAW, one reduction),
    /// and enters the accumulator at M_ACC as acc·α^m + gate·G, G = -c<k>().
    fn generate(mut self) -> (String, String) {
        let prog = self.prog;
        let mut calls = String::new();
        let mut nf = 0;
        for (gi, g) in prog.groups.iter().enumerate() {
            let _ = writeln!(
                calls,
                "                // group {gi}: {} constraint(s)",
                g.bodies.len()
            );
            let gate = g
                .gate
                .iter()
                .map(|&k| self.expr(k))
                .reduce(|a, b| format!("ef_mul({a}, {b})"));
            let with_gate = |v: &str| match &gate {
                Some(gt) => format!("ef_mul({gt}, {v})"),
                None => v.to_string(),
            };
            for run in g.bodies.chunks(GROUP_MAX) {
                let m = run.len();
                if m == 1 {
                    self.ensure(run[0]);
                    let e = self.expr(run[0]);
                    let _ = writeln!(
                        calls,
                        "                mstore(M_ACC, ef_add(mulw(mload(M_ACC), M_ALW), {}))",
                        with_gate(&e)
                    );
                    continue;
                }
                let _ = writeln!(self.out, "            function c{nf}() -> A, B {{");
                for (j, &b) in run.iter().enumerate() {
                    self.ensure(b);
                    let e = self.expr(b);
                    let _ = writeln!(
                        self.out,
                        "                A, B := macw({e}, @{}@, A, B)",
                        self.m["M_NAW"] + 320 * (m - 1 - j)
                    );
                }
                let _ = writeln!(self.out, "            }}");
                let _ = writeln!(calls, "                A, B := c{nf}()");
                nf += 1;
                // acc·α^m + gate·G = -(acc·(-α^m) + gate·G'), G' = Σ_j body_j·(-α^(m-1-j)) = -G.
                let _ = writeln!(
                    calls,
                    "                mstore(M_ACC, ef_sub(0, ef_add(mulw(mload(M_ACC), {:#x}), {})))",
                    self.m["M_NAW"] + 320 * m,
                    with_gate("wide_red(A, B)")
                );
            }
        }
        (
            super::yul_runs::render(&self.out),
            super::yul_runs::render(&calls),
        )
    }
}

pub fn generate(target: Target, profile: &Profile) -> VerifierSol {
    let shape = target.shape(profile);
    let head = shape.head();
    let (cs, mut periodic) = target.constraints();
    // BLAKE3 is folded as loops. The generated straight-line part starts after
    // the last hash constraint and includes the entire statement.
    let hash_constraints = seal_air::constraints::blake3::num_constraints(shape.width);
    let prog = Program::compile(&cs[hash_constraints..]);
    let width = shape.width;
    let (w_random, w_trace, w_chunk) = (
        shape.point_widths[0],
        shape.point_widths[1],
        shape.point_widths[3],
    );
    let open_trace_next = w_random + w_trace;
    let open_chunks = open_trace_next + w_trace;
    let chunk_values = w_chunk * shape.chunks;
    assert_eq!(open_chunks + chunk_values, shape.num_opened());
    let opened_bytes = shape.num_opened() * EB;
    let num_public = shape.num_public();
    let ood_in_len = opened_bytes + 64 + 32 * num_public;
    let n = 1usize << shape.log_n;
    let selector_count = periodic.len() - b3::SELECTORS;
    let plan = PeriodicPlan::for_air(&mut periodic, n);
    let block = 1usize << plan.log_block;
    // Three windows keep the tables below EIP-170 even for the 2^24 domain.
    let g_lo_bits = shape.log_lde.div_ceil(3);
    assert!(shape.log_arities.iter().all(|&la| (1..=3).contains(&la)));
    assert_eq!(shape.chunks, 8);
    assert_eq!(profile.log_final_poly_len, 0);

    // ---- data blob
    let mut main = Blob::new();
    main.raw("SEED_STARK", &shape.seed_stark);
    main.raw("SEED_PCS", &shape.seed_pcs);
    main.raw("SEED_FRI", &shape.seed_fri);
    let g = F::two_adic_generator(shape.log_lde);
    main.u32s("GL", (0..1u64 << g_lo_bits).map(|k| g.exp_u64(k)));
    main.u32s(
        "GM",
        (0..1u64 << g_lo_bits).map(|k| g.exp_u64(k << g_lo_bits)),
    );
    main.u32s(
        "GH",
        (0..1u64 << (shape.log_lde - 2 * g_lo_bits)).map(|k| g.exp_u64(k << (2 * g_lo_bits))),
    );
    main.u32s(
        "TW8I",
        (0..4).map(|k| F::two_adic_generator(3).inverse().exp_u64(k)),
    );
    let mut ood = Blob::new();
    // IV words are unsigned 32-bit integers, not field elements.
    let iv = b3::IV
        .into_iter()
        .chain(b3::INITIAL_D)
        .flat_map(u32::to_be_bytes)
        .collect::<Vec<_>>();
    ood.raw("IV", &iv);
    ood.u32s("PERMUTE", b3::PERMUTE.map(F::from_usize));
    // Dense periodic columns: their b coefficients (PER), evaluated at ζ^(n/b). Sparse ones:
    // Lagrange interpolation at ζ over their nonzero rows.
    let dense_cols: Vec<Vec<F>> = plan.dense.iter().map(|&c| periodic[c].clone()).collect();
    ood.u32s(
        "PER",
        periodic_coefficients(&dense_cols, plan.log_block)
            .into_iter()
            .flatten(),
    );
    let (qs, qc) = quotient_constants(&shape);
    ood.u32s("QS", qs);
    ood.u32s("QC", qc);
    let gn = F::two_adic_generator(shape.log_n);
    let table_sparse = plan.rows.len() > UNROLL_ROWS;
    // Sparse terms (column, index of its row in `plan.rows`, v_r·g^r), summed by a loop.
    let pr = &periodic;
    let spt: Vec<[F; 2]> = plan
        .sparse
        .iter()
        .flat_map(|&c| {
            plan.rows
                .iter()
                .enumerate()
                .filter(move |(_, r)| pr[c][**r] != F::ZERO)
                .map(move |(ri, &r)| (c, ri, r))
        })
        .map(|(c, ri, r)| {
            [
                F::from_usize((c << 16) | ri),
                pr[c][r] * gn.exp_u64(r as u64),
            ]
        })
        .collect();
    if table_sparse {
        ood.u32s("SPT", spt.iter().flatten().copied());
        ood.u32s("LROW", plan.rows.iter().map(|&r| gn.exp_u64(r as u64)));
        ood.u32s("PSC", plan.sparse.iter().map(|&c| F::from_usize(c)));
    }
    let mut data = vec![0u8];
    data.extend_from_slice(&main.bytes);
    data.extend_from_slice(&ood.bytes);
    assert!(
        data.len() <= 24_576,
        "data blob {} bytes exceeds EIP-170",
        data.len()
    );

    // ---- constants
    let stem = target.stem();
    let consts = format!("{stem}{}Constants", profile.name);
    let verifier = format!("{stem}Verifier{}", profile.name);
    let constraints = format!("{stem}Constraints{}", profile.name);
    let data_name = format!("{stem}{}Data", profile.name);
    let mut c = String::new();
    let mut k = |nme: &str, v: String| {
        let _ = writeln!(c, "    uint256 internal constant {nme} = {v};");
    };
    let fe = |x: F| format!("{}", x.as_canonical_u32());
    k("P", format!("{}", F::ORDER_U32));
    let r = F::from_u64(1 << 32);
    k("R_MONTY", fe(r));
    k("RINV", fe(r.inverse()));
    k("GEN", fe(F::GENERATOR));
    let gn = F::two_adic_generator(shape.log_n);
    k("G_TRACE", fe(gn));
    k("G_TRACE_INV", fe(gn.inverse()));
    k("INV8", fe(F::from_u32(8).inverse()));
    k("INV4", fe(F::from_u32(4).inverse()));
    k("INV2", fe(F::from_u32(2).inverse()));
    k("NUM_QUERIES", format!("{}", profile.num_queries));
    k("LOG_LDE", format!("{}", shape.log_lde));
    k("LOG_TRACE", format!("{}", shape.log_n));
    k("TRACE_N", format!("{n}"));
    k("BABY", format!("{BABY}"));
    k("GIANT", format!("{}", block / BABY));
    k("LOG_GIANT", format!("{}", (block / BABY).ilog2()));
    k("TRACE_WIDTH", format!("{width}"));
    k("POW_BITS", format!("{}", profile.query_pow_bits));
    k("NUM_OPENED", format!("{}", shape.num_opened()));
    k("OPENED_BYTES", format!("{opened_bytes}"));
    k("NUM_PUBLIC", format!("{num_public}"));
    k("NUM_PERIODIC", format!("{}", periodic.len()));
    k("NUM_STATEMENT_PERIODIC", format!("{selector_count}"));
    for (name, v) in [
        ("B3_WIDTH", b3::WIDTH),
        ("B3_STATE", b3::STATE),
        ("B3_MIDDLE", b3::MIDDLE),
        ("B3_OUT", b3::OUT),
    ] {
        k(name, format!("{v}"));
    }
    if table_sparse {
        k("NUM_SPARSE", format!("{}", plan.sparse.len()));
        k("NUM_ROWS", format!("{}", plan.rows.len()));
        k("NUM_SPT", format!("{}", spt.len()));
    }
    k("KMAX", format!("{}", GROUP_MAX + 1));
    k("NINV_TRACE", fe(F::from_usize(n).inverse()));
    k("NUM_ROUNDS", format!("{}", shape.log_arities.len()));
    k("SALT_BYTES", format!("{}", SALT * FB));
    for (i, la) in shape.log_arities.iter().enumerate() {
        k(&format!("LOG_ARITY_{i}"), format!("{la}"));
    }
    k("CD_OPENED", format!("{}", head.opened));
    k("CD_FRI_COMMITS", format!("{}", head.fri_commits));
    k("CD_FINAL_POLY", format!("{}", head.final_poly));
    k("CD_POW", format!("{}", head.pow));
    k("CD_QUERIES", format!("{}", head.queries));
    k("CD_PER_QUERY", format!("{}", head.per_query));
    k("CD_SIBLINGS", format!("{}", head.siblings));
    for bi in 0..3 {
        k(
            &format!("LEAF_{bi}_BYTES"),
            format!("{}", shape.batch_leaf_bytes(bi)),
        );
    }
    for rr in 0..shape.log_arities.len() {
        k(
            &format!("FRI_Q_{rr}_BYTES"),
            format!("{}", shape.fri_query_bytes(rr)),
        );
    }
    // Opening-point layout (extension values): random, trace@ζ, trace@ζg, chunks.
    k("W_RANDOM", format!("{w_random}"));
    k("W_TRACE", format!("{w_trace}"));
    k("W_CHUNK", format!("{w_chunk}"));
    k("NUM_CHUNKS", format!("{}", shape.chunks));
    k("OPEN_TRACE_NEXT", format!("{open_trace_next}"));
    k("OPEN_CHUNKS", format!("{open_chunks}"));
    k("CHUNK_VALUES", format!("{chunk_values}"));
    k("OOD_IN_LEN", format!("{ood_in_len}"));
    k("G_LO_BITS", format!("{g_lo_bits}"));
    k("G_LO_MASK", format!("{}", (1 << g_lo_bits) - 1));
    let sel = &Keccak256::digest(b"VerifyFailed(uint256)")[..4];
    k("ERR_SELECTOR", format!("0x{}", hex(sel)));
    for (nme, off, len) in main.offsets.iter().chain(&ood.offsets) {
        k(&format!("D_{nme}"), format!("{off}"));
        k(&format!("D_{nme}_LEN"), format!("{len}"));
    }
    k("DATA_MAIN_LEN", format!("{}", main.bytes.len()));
    k("DATA_OOD_OFF", format!("{}", main.bytes.len()));
    k("DATA_OOD_LEN", format!("{}", ood.bytes.len()));
    k("DATA_LEN", format!("{}", data.len() - 1));
    k(
        "DATA_CODEHASH",
        format!("0x{}", hex(&Keccak256::digest(&data))),
    );
    for (i, row) in frobenius_rows().iter().enumerate() {
        let cf: Vec<u128> = coeffs(row)
            .iter()
            .map(|x| x.as_canonical_u32() as u128)
            .collect();
        let (a_hi, a_lo) = wide_word(&[cf[0], cf[1], cf[2]]);
        let (b_hi, b_lo) = wide_word(&[cf[3], cf[4]]);
        k(
            &format!("FROB_A{}", i + 1),
            format!("0x{a_hi:032x}{a_lo:032x}"),
        );
        k(
            &format!("FROB_B{}", i + 1),
            format!("0x{b_hi:032x}{b_lo:032x}"),
        );
    }
    // Packed-extension constants: lanes of 51 bits at 0, 51, 102, 153, 204.
    k(
        "EF_L1",
        "0x1000000000000200000000000040000000000008000000000001".into(),
    );
    k(
        "EF_K32",
        "0x80ffffff0000101fffffe0000203fffffc0000407fffff8000080ffffff".into(),
    );
    k(
        "EF_PL",
        "0x7f00000100000fe00000200001fc00000400003f800000800007f000001".into(),
    );
    k("EF_OFF", "0x1f8080007f0000008".into());
    k("P3", "0x17d000003".into());
    k(
        "EF_M204",
        "0xfffffffffffffffffffffffffffffffffffffffffffffffffff".into(),
    );
    let (cmd, air) = (target.command(), target.air());
    let constants_sol = format!(
        "// SPDX-License-Identifier: MIT\n// GENERATED by `seal-stark {cmd}` from seal-core (Plonky3 0.9.0-rc.2 shape of {air}, profile {}). Do not edit.\npragma solidity ^0.8.24;\n\n/// Constants of {verifier} and {constraints} (contract-scoped, so the verifiers' constants never clash).\nabstract contract {consts} {{\n{c}}}\n",
        profile.name
    );
    let data_sol = format!(
        "// SPDX-License-Identifier: MIT\n// GENERATED by `seal-stark {cmd}`. Do not edit.\npragma solidity ^0.8.24;\n\n\
/// Runtime code = 0x00 (STOP) followed by the tables of {verifier} and {constraints}.\n\
contract {data_name} {{\n    constructor() {{\n        bytes memory d = hex\"{}\";\n        assembly {{\n            return(add(d, 32), mload(d))\n        }}\n    }}\n}}\n",
        hex(&data)
    );

    // ---- constraint contract
    let mut om = Mem::new(0x80);
    let mut m: HashMap<&'static str, usize> = HashMap::new();
    om.alloc("M_ACC", 32, "returned: folded constraints, 1/Z_H, quotient");
    om.alloc("M_IZH", 32, "");
    om.alloc("M_QUOT", 32, "");
    om.alloc("M_ALPHA", 32, "");
    om.alloc("M_ZETA", 32, "");
    m.insert(
        "M_SEL",
        om.alloc("M_SEL", 96, "is_first, is_last, is_transition"),
    );
    om.alloc("M_GATE", 32, "selector in the BLAKE3 fold");
    om.alloc("M_U", 32 * 26, "quotient: u (8), prefix (9), suffix (9)");
    om.alloc("M_ALW", 320, "wide forms of α");
    om.alloc("M_ZTW", 320, "wide forms of ζ");
    om.alloc("M_ZBW", 320, "wide forms of y^BABY");
    m.insert(
        "M_PER",
        om.alloc("M_PER", 32 * periodic.len(), "periodic columns at ζ"),
    );
    om.alloc("M_CH", 32 * 5 * shape.chunks, "quotient chunk values");
    m.insert("M_PVM", om.alloc("M_PVM", 32 * num_public, "public values"));
    // Rows of the sparse periodic columns: ζ - g^r and their inverses (batch inversion).
    let rows = &plan.rows;
    let m_ld = om.alloc(
        "M_LD",
        32 * (rows.len() + 1),
        "ζ - g^r for the sparse periodic rows, then their inverses",
    );
    om.alloc("M_SBC", 96, "ζ - 1, ζ - g^-1, their product");
    let m_lp = om.alloc(
        "M_LP",
        32 * (rows.len() + 1),
        "prefix products of the batch inversion",
    );
    // Wide forms of -α^k, k < KMAX = GROUP_MAX + 1: the lazy weights inside a group and of the
    // full rounds' posts, and the step acc·α^m between groups.
    m.insert(
        "M_NAW",
        om.alloc(
            "M_NAW",
            320 * (GROUP_MAX + 1),
            "wide forms of -α^k, k < KMAX",
        ),
    );
    let n_tmp = prog
        .uses
        .iter()
        .zip(&prog.nodes)
        .filter(|(u, nd)| **u > 1 && matches!(nd, Node::Lin(..) | Node::Mul(..)))
        .count();
    m.insert(
        "M_TMP",
        om.alloc(
            "M_TMP",
            32 * n_tmp,
            "shared subexpressions of the constraint program",
        ),
    );
    om.alloc("M_ZW", 64 * BABY, "y^k, k < BABY, y = ζ^(n/b), wide");
    m.insert("M_LOC", om.alloc("M_LOC", 32 * width, "trace row at ζ"));
    m.insert(
        "M_NXT",
        om.alloc(
            "M_NXT",
            32 * width,
            "trace row at ζ·g (only the columns read)",
        ),
    );
    om.alloc("M_DATA", ood.bytes.len() + 32, "constraint tables");
    assert!(om.next < 1usize << 31);
    let (program_fns, program_calls) = ProgramCode {
        prog: &prog,
        m: &m,
        slots: HashMap::new(),
        out: String::new(),
    }
    .generate();
    // Decoding of the columns read at ζ·g, as runs of consecutive columns.
    let mut decode_next = String::new();
    let cols: Vec<_> = (0..shape.width).collect();
    let mut i = 0;
    while i < cols.len() {
        let mut j = i;
        while j + 1 < cols.len() && cols[j + 1] == cols[j] + 1 {
            j += 1;
        }
        let _ = writeln!(
            decode_next,
            "                for {{ let c := {} }} lt(c, {}) {{ c := add(c, 1) }} {{\n                    mstore(add(M_NXT, shl(5, c)), rd_ef(mul(20, add(OPEN_TRACE_NEXT, c))))\n                }}",
            cols[i],
            cols[j] + 1
        );
        i = j + 1;
    }
    let mut per = String::new();
    {
        let _ = writeln!(
            per,
            "                // Periodic columns: dense ones from their coefficients (degree < b)."
        );
        for (di, &col) in plan.dense.iter().enumerate() {
            let _ = writeln!(
                per,
                "                mstore({:#x}, per_dense(add(M_DATA, {})))",
                m["M_PER"] + 32 * col,
                ood_off(&ood, "PER") + 4 * block * di
            );
        }
        let _ = writeln!(
            per,
            "                // One batch inversion: e_0 = Z_H·(ζ - 1)·(ζ - g^-1) (selectors), e_i = ζ - g^(r_i)."
        );
        let _ = writeln!(
            per,
            "                let sb := ef_subb(zeta, 1)\n                let sc := ef_subb(zeta, G_TRACE_INV)\n                let bc := ef_mul(sb, sc)\n                mstore(M_SBC, sb)\n                mstore(add(M_SBC, 32), sc)\n                mstore(add(M_SBC, 64), bc)"
        );
        let _ = writeln!(
            per,
            "                let bq := ef_mul(zh, bc)\n                mstore({m_lp:#x}, bq)"
        );
        if table_sparse {
            let _ = writeln!(
                per,
                "                for {{ let i := 1 }} iszero(gt(i, NUM_ROWS)) {{ i := add(i, 1) }} {{\n                    let d := add(M_LD, shl(5, i))\n                    mstore(d, ef_subb(zeta, tab(D_LROW, sub(i, 1))))\n                    bq := ef_mul(bq, mload(d))\n                    mstore(add(M_LP, shl(5, i)), bq)\n                }}"
            );
        }
        for (i, &r) in rows.iter().enumerate().filter(|_| !table_sparse) {
            let (d, pp) = (m_ld + 32 * (i + 1), m_lp + 32 * (i + 1));
            let _ = writeln!(
                per,
                "                mstore({d:#x}, ef_subb(zeta, {}))",
                gn.exp_u64(r as u64).as_canonical_u32()
            );
            let _ = writeln!(
                per,
                "                bq := ef_mul(bq, mload({d:#x}))\n                mstore({pp:#x}, bq)"
            );
        }
        let _ = writeln!(per, "                let iv := ef_inv(bq)");
        let _ = writeln!(
            per,
            "                for {{ let i := {} }} i {{ i := sub(i, 1) }} {{\n                    let d := add({m_ld:#x}, shl(5, i))\n                    let t := mload(d)\n                    mstore(d, ef_mul(iv, mload(add({m_lp:#x}, shl(5, sub(i, 1))))))\n                    iv := ef_mul(iv, t)\n                }}",
            rows.len()
        );
        let _ = writeln!(per, "                ia := iv");
        let _ = writeln!(
            per,
            "                // Sparse columns: Σ_r v_r·L_r(ζ), L_r(ζ) = Z_H(ζ)/n · g^r/(ζ - g^r)."
        );
        if table_sparse {
            let _ = writeln!(
                per,
                "                for {{ let t := 0 }} lt(t, NUM_SPT) {{ t := add(t, 1) }} {{\n                    let e := mul(2, t)\n                    let pair := tab(D_SPT, e)\n                    let dst := add(M_PER, shl(5, shr(16, pair)))\n                    let src := add(M_LD, shl(5, add(1, and(pair, 0xffff))))\n                    mstore(dst, ef_add(mload(dst), ef_mulb(mload(src), tab(D_SPT, add(e, 1)))))\n                }}"
            );
            let _ = writeln!(per, "                let zhn := ef_mulb(zh, NINV_TRACE)");
            let _ = writeln!(
                per,
                "                for {{ let i := 0 }} lt(i, NUM_SPARSE) {{ i := add(i, 1) }} {{\n                    let dst := add(M_PER, shl(5, tab(D_PSC, i)))\n                    mstore(dst, ef_mul(zhn, mload(dst)))\n                }}"
            );
        } else {
            let _ = writeln!(per, "                let zhn := ef_mulb(zh, NINV_TRACE)");
        }
        for &col in plan.sparse.iter().filter(|_| !table_sparse) {
            let c = &periodic[col];
            let terms: Vec<String> = (0..n)
                .filter(|&i| c[i] != F::ZERO)
                .map(|i| {
                    let at = m_ld + 32 * (1 + rows.iter().position(|&r| r == i).unwrap());
                    let k = (c[i] * gn.exp_u64(i as u64)).as_canonical_u32();
                    format!("ef_mulb(mload({at:#x}), {k})")
                })
                .collect();
            // One nested sum per SPARSE_ROWS terms (bounded stack depth), added up in `s`.
            let sums: Vec<String> = terms
                .chunks(SPARSE_ROWS)
                .map(|ch| {
                    ch.iter()
                        .cloned()
                        .reduce(|a, b| format!("ef_add({a}, {b})"))
                        .unwrap()
                })
                .collect();
            let at = m["M_PER"] + 32 * col;
            match sums.as_slice() {
                [one] => {
                    let _ = writeln!(per, "                mstore({at:#x}, ef_mul(zhn, {one}))");
                }
                [first, rest @ ..] => {
                    // A function of its own, so the stack stays bounded under via-IR.
                    let _ = writeln!(
                        per,
                        "                function sparse{col}(z) {{\n                    let s := {first}"
                    );
                    for x in rest {
                        let _ = writeln!(per, "                    s := ef_add(s, {x})");
                    }
                    let _ = writeln!(
                        per,
                        "                    mstore({at:#x}, ef_mul(z, s))\n                }}\n                sparse{col}(zhn)"
                    );
                }
                [] => unreachable!("a sparse column has a nonzero row"),
            }
        }
    }
    let per_point =
        (plan.log_block..shape.log_n).fold("zeta".to_string(), |y, _| format!("ef_sqr({y})"));
    let constraints_sol = CONSTRAINTS
        .replace("{{BLAKE3}}", BLAKE3.trim_end())
        .replace("{{GENERATED_BY}}", &format!("`seal-stark {cmd}`"))
        .replace("{{AIR}}", air)
        .replace("{{NUM_CONSTRAINTS}}", &format!("{}", cs.len()))
        .replace("{{PER_POINT}}", &per_point)
        .replace("{{PERIODIC}}", per.trim_end())
        .replace("{{NAME}}", &constraints)
        .replace("{{CONSTS}}", &consts)
        .replace("{{VERIFIER}}", &verifier)
        .replace("{{NUM_PROGRAM}}", &format!("{}", prog.num_constraints))
        .replace("{{NUM_GROUPS}}", &format!("{}", prog.groups.len()))
        .replace("{{MEM}}", &om.render())
        .replace("{{FIELD}}", FIELD.trim_end())
        .replace("{{EF_MUL}}", EF_MUL_YUL.trim_end())
        .replace("{{PROGRAM_FNS}}", program_fns.trim_end())
        .replace("{{PROGRAM}}", program_calls.trim_end())
        .replace("{{DECODE_NEXT}}", decode_next.trim_end());

    // ---- verifier
    let mut vm = Mem::new(0x80);
    vm.alloc("M_CD", 32, "");
    vm.alloc("M_TL", 32, "transcript input length");
    vm.alloc("M_TD", 32, "transcript output digest");
    vm.alloc("M_TC", 32, "transcript u32s left in the digest");
    vm.alloc("M_ALPHA", 32, "");
    vm.alloc("M_ZETA", 32, "");
    vm.alloc("M_APCS", 32, "");
    vm.alloc("M_BETA", 32 * shape.log_arities.len(), "");
    vm.alloc(
        "M_ACC",
        32,
        "from the constraint stage: folded constraints, 1/Z_H, quotient",
    );
    vm.alloc("M_IZH", 32, "");
    vm.alloc("M_QUOT", 32, "");
    vm.alloc("M_ZNEXT", 32, "");
    vm.alloc("M_SZ1", 32, "");
    vm.alloc("M_SZ2", 32, "");
    vm.alloc("M_AT", 32, "α_pcs^W_TRACE");
    vm.alloc("M_FINAL", 32, "");
    vm.alloc("M_IDX", 32 * profile.num_queries, "");
    vm.alloc("M_CU", 32 * 10, "DEEP accumulators");
    vm.alloc("M_DATA", main.bytes.len() + 32, "verifier tables");
    // The transcript buffer is only live during the transcript: the DEEP weights share it.
    let max_seed = shape
        .seed_stark
        .len()
        .max(shape.seed_pcs.len())
        .max(shape.seed_fri.len());
    let tb_len = 32 + shape.seed_pcs.len() + ood_in_len;
    assert!(
        tb_len >= shape.seed_stark.len() + 32 + 4 * num_public
            && tb_len >= 32 + max_seed + 32 * 3 + 20 + 4
    );
    let n_w = open_trace_next + chunk_values;
    let tb = vm.alloc(
        "M_TB",
        tb_len.max(64 * n_w),
        "transcript buffer (and the constraint stage's input), then the DEEP weights",
    );
    let w_at = vm.at(
        "M_W",
        tb,
        "DEEP weights: (A, B) per opened value at ζ, then per chunk value",
    );
    vm.alloc("M_LIST", 64 * profile.num_queries, "Merkle frontier");
    vm.alloc(
        "M_DIG",
        32 * profile.num_queries * (3 + shape.log_arities.len()),
        "leaf digests",
    );
    vm.alloc("M_PERM", 32 * profile.num_queries, "sorted (idx << 8 | q)");
    vm.alloc("M_FL", 8 * EB + SALT * FB + 32, "FRI leaf preimage");
    vm.alloc(
        "M_LC",
        shape.batch_leaf_bytes(1).max(shape.batch_leaf_bytes(2)) + 32,
        "batch leaf preimage",
    );
    vm.alloc(
        "M_NUM",
        32 * profile.num_queries,
        "DEEP numerators, then ro",
    );
    vm.alloc("M_DEN", 32 * profile.num_queries, "DEEP denominators");
    vm.alloc("M_PRE", 32 * profile.num_queries, "prefix products");
    vm.alloc(
        "M_FW",
        960 * shape.log_arities.len(),
        "FRI β-power wide forms",
    );
    vm.alloc("M_AW", 320, "wide forms of α_pcs");
    assert!(
        4 * 32 * profile.num_queries <= 64 * n_w,
        "merkle3's frontier fits the DEEP weights"
    );
    let wt = |t: usize| w_at + 64 * t;
    let mut dots = String::new();
    dots.push_str(&dot_fn(
        "dot_other",
        "Σ_t v_t·w_t over the random-batch values of a query",
        w_random,
        usize::MAX,
        0,
        wt,
        true,
    ));
    dots.push_str(&dot_fn(
        "dot_chunks",
        "Σ over the quotient chunks (W_CHUNK values per chunk row, then its salt)",
        chunk_values,
        w_chunk,
        SALT * FB,
        |t| wt(open_trace_next + t),
        true,
    ));
    // A loop avoids unrolling several hundred columns into the verifier.
    dots.push_str(
        "            function dot_trace(o) -> A, B {
                let w := add(M_W, mul(64, W_RANDOM))
                for { let i := 0 } lt(i, W_TRACE) { i := add(i, 1) } {
                    let v := rd32(add(o, shl(2, i)))
                    A := add(A, mul(v, mload(w)))
                    B := add(B, mul(v, mload(add(w, 32))))
                    w := add(w, 64)
                }
            }
",
    );
    let mut merkle_fri = String::new();
    let mut shift = 0;
    let mut lh = shape.log_lde;
    for (rr, la) in shape.log_arities.iter().enumerate() {
        shift += la;
        lh -= la;
        let _ = writeln!(
            merkle_fri,
            "                sp := merkle({}, {shift}, {lh}, calldataload(add(cd, add(CD_FRI_COMMITS, {}))), sp)",
            3 + rr,
            32 * rr
        );
    }
    let mut log_arity = String::from("                switch r\n");
    let last = shape.log_arities.len() - 1;
    for r in 0..last {
        let _ = writeln!(
            log_arity,
            "                case {r} {{ la := LOG_ARITY_{r} }}"
        );
    }
    let _ = write!(
        log_arity,
        "                default {{ la := LOG_ARITY_{last} }}"
    );
    let merkle = MERKLE
        .replace("mul(list, 640)", "mul(list, shl(5, NUM_QUERIES))")
        .replace("add(dq, 640)", "add(dq, shl(5, NUM_QUERIES))")
        .replace("add(dq, 1280)", "add(dq, shl(6, NUM_QUERIES))");
    let verifier_sol = VERIFIER
        .replace("{{GENERATED_BY}}", &format!("`seal-stark {cmd}`"))
        .replace("{{STEM}}", stem)
        .replace("{{AIR}}", air)
        .replace("{{SECTION}}", target.section())
        .replace("{{STATEMENT}}", target.statement())
        .replace("{{LOG_ARITY}}", &log_arity)
        .replace("{{NAME}}", &verifier)
        .replace("{{CONSTS}}", &consts)
        .replace("{{OOD}}", &constraints)
        .replace("{{NUM_PUBLIC}}", &format!("{num_public}"))
        .replace("{{MEM}}", &vm.render())
        .replace("{{FIELD}}", FIELD.trim_end())
        .replace("{{EF_MUL}}", EF_MUL_YUL.trim_end())
        .replace("{{DOTS}}", dots.trim_end())
        .replace("{{FRI}}", FRI.trim_end())
        .replace("{{MERKLE}}", merkle.trim_end())
        .replace("{{MERKLE_FRI}}", merkle_fri.trim_end());

    VerifierSol {
        files: vec![
            (format!("{verifier}.sol"), verifier_sol),
            (format!("{constraints}.sol"), constraints_sol),
            (format!("generated/{consts}.sol"), constants_sol),
            (format!("generated/{data_name}.sol"), data_sol),
        ],
        data,
    }
}
