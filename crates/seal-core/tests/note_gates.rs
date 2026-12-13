//! Match the note-binding equations and their activation rows in Lean to the
//! symbolic AIRs that the direct Solidity compiler actually consumes.
#![cfg(feature = "prover")]

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use p3_air::BaseAir;
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use p3_uni_stark::{BaseEntry, BaseLeaf, SymbolicExpression, SymbolicVariable};
use seal_air::constraints::note::{NKP_INDEX_LANE, NKP_SCOPE_LANE};
use seal_air::params::{
    ASSET_LIMBS, DEPTH, DIGEST, SHARE_LIMBS, SK_LEN, TAG_NOTE, TAG_PEND, TAG_PK, TAG_PRE,
};
use seal_air::trace::poseidon::{COL_OUTPUT, P1W, W};
use seal_core::evm::{constraints, program::Program};
use seal_core::{F, consolidate, transact};

type Expr = SymbolicExpression<F>;

fn var(entry: BaseEntry, col: usize) -> Expr {
    SymbolicVariable::<F>::new(entry, col).into()
}

fn local(col: usize) -> Expr {
    var(BaseEntry::Main { offset: 0 }, col)
}

fn next(col: usize) -> Expr {
    var(BaseEntry::Main { offset: 1 }, col)
}

fn selector(col: usize) -> Expr {
    var(BaseEntry::Periodic, col)
}

// The first column outside the expression's local reads. Repeated partial
// rounds share subexpressions; cache by address while the AIR owns the DAG.
fn read_limit(expr: &Expr, limits: &mut HashMap<*const Expr, usize>) -> usize {
    use p3_uni_stark::SymbolicExpr as S;
    let key = std::ptr::from_ref(expr);
    if let Some(limit) = limits.get(&key) {
        return *limit;
    }
    let limit = match expr {
        S::Leaf(BaseLeaf::Constant(_)) => 0,
        S::Leaf(BaseLeaf::Variable(v)) if v.entry == (BaseEntry::Main { offset: 0 }) => v.index + 1,
        S::Leaf(other) => panic!("permutation reads nonlocal leaf {other:?}"),
        S::Add { x, y, .. } | S::Sub { x, y, .. } | S::Mul { x, y, .. } => {
            read_limit(x, limits).max(read_limit(y, limits))
        }
        S::Neg { x, .. } => read_limit(x, limits),
    };
    limits.insert(key, limit);
    limit
}

fn check_permutation_rows(assertions: &[Expr]) {
    use p3_uni_stark::SymbolicExpr as S;
    use seal_air::constraints::poseidon::NUM_CONSTRAINTS;
    assert_eq!((W, NUM_CONSTRAINTS, P1W, COL_OUTPUT), (16, 148, 164, 148));
    let mut limits = HashMap::new();
    for (i, expr) in assertions[..NUM_CONSTRAINTS].iter().enumerate() {
        let col = W + i;
        let S::Sub { x, y, .. } = expr else {
            panic!("expected a subtraction at permutation gate {i}");
        };
        let S::Leaf(BaseLeaf::Variable(dest)) = y.as_ref() else {
            panic!("expected a committed result at permutation gate {i}");
        };
        assert_eq!(
            (dest.entry, dest.index),
            (BaseEntry::Main { offset: 0 }, col)
        );
        assert!(
            read_limit(x, &mut limits) <= col,
            "forward read at permutation gate {i}"
        );
    }
}

struct Gates {
    emitted: Vec<Expr>,
    expected: Vec<(String, Expr)>,
}

impl Gates {
    fn require(&mut self, name: &str, col: usize, body: Expr) {
        self.expected.push((name.into(), selector(col) * body));
    }

    fn public_key(&mut self, pk: usize) {
        assert_eq!(
            (SK_LEN, DIGEST, TAG_PK, TAG_PRE, TAG_PEND),
            (8, 8, 0x504b3034, 0x50524534, 0x50454e35)
        );
        self.require("PK tag", pk, local(0) - Expr::from_u32(TAG_PK));
        for j in 1 + SK_LEN..16 {
            self.require("PK padding", pk, local(j));
        }
    }

    fn ordinary_nullifier_key(&mut self, nk: usize, dummy: usize, scope: usize) {
        use seal_air::constraints::note::NK_SCOPE_LANE;
        use seal_air::params::{SCOPE_LEN, TAG_NF, TAG_NF_DUMMY};

        assert_eq!(
            (TAG_NF, TAG_NF_DUMMY, NK_SCOPE_LANE, SCOPE_LEN),
            (0x4e463034, 0x4e464434, 11, 5)
        );
        let tag = Expr::from_u32(TAG_NF);
        self.require(
            "ordinary nullifier tag",
            nk,
            local(0) - (tag.clone() + local(dummy) * (Expr::from_u32(TAG_NF_DUMMY) - tag)),
        );
        for j in 0..SCOPE_LEN {
            self.require(
                "ordinary nullifier scope",
                nk,
                local(NK_SCOPE_LANE + j) - var(BaseEntry::Public, scope + j),
            );
        }
    }

    fn note(&mut self, cm1: usize, cm: usize, reg: usize, asset: usize) {
        self.require("note tag", cm1, local(0) - Expr::from_u32(TAG_NOTE));
        self.require("zero padding", cm1, local(15));
        for j in 0..ASSET_LIMBS {
            self.require("asset lane", cm1, local(9 + j) - local(asset + j));
            self.expected.push((
                "keep asset across rows".into(),
                Expr::Leaf(BaseLeaf::IsTransition) * (next(asset + j) - local(asset + j)),
            ));
        }
        for j in 0..DIGEST {
            self.require("first digest", cm1, next(j) - local(COL_OUTPUT + j));
            self.require("share lane", cm, local(8 + j) - local(reg + j));
        }
    }

    fn nonzero_commitment(&mut self, cmi: usize, dummy: usize, witness: usize) {
        self.require(
            "nonzero enabled commitment",
            cmi,
            commitment_body(dummy, witness),
        );
    }

    fn output(&mut self, cmo: usize, public: usize) {
        for j in 0..DIGEST {
            self.require(
                "public output",
                cmo,
                local(COL_OUTPUT + j) - var(BaseEntry::Public, public + j),
            );
        }
    }

    fn check(self) {
        // Compiling both sets into the same DAG gives a shared ID to identical
        // linear forms and products. Compare both the selector list and body.
        check_permutation_rows(&self.emitted);
        let mut all = self.emitted;
        let len = all.len();
        all.extend(self.expected.iter().map(|(_, eq)| eq.clone()));
        let program = Program::compile(&all);
        let ids: Vec<_> = program
            .groups
            .iter()
            .flat_map(|g| g.bodies.iter().map(|id| (&g.gate, id)))
            .collect();
        assert_eq!(ids.len(), all.len());
        for ((name, _), id) in self.expected.iter().zip(&ids[len..]) {
            assert!(
                ids[..len].contains(id),
                "missing symbolic note gate: {name}"
            );
        }
    }
}

fn active(columns: &[Vec<F>], col: usize, row: usize, value: F) {
    let period = &columns[col];
    assert_eq!(
        period[row % period.len()],
        value,
        "selector {col}, row {row}"
    );
}

struct PathColumns {
    bit: usize,
    dummy: usize,
    lo: usize,
    hi: usize,
    keep: usize,
    weight_lo: usize,
    weight_hi: usize,
    link: usize,
    root: usize,
    public_root: usize,
}

impl PathColumns {
    fn equations(&self, gates: &mut Gates) {
        let trans = Expr::Leaf(BaseLeaf::IsTransition);
        gates
            .expected
            .push(("path direction bit".into(), local(self.bit).bool_check()));
        gates.require(
            "keep input flag",
            self.keep,
            next(self.dummy) - local(self.dummy),
        );
        for (reg, weight) in [(self.lo, self.weight_lo), (self.hi, self.weight_hi)] {
            gates.expected.push((
                "index carry".into(),
                trans.clone()
                    * (selector(self.keep) * (next(reg) - local(reg))
                        + selector(weight) * next(self.bit)),
            ));
            gates.require("zero terminal index", self.root, local(reg));
        }
        for j in 0..DIGEST {
            let cur = local(COL_OUTPUT + j);
            let left = next(j) - cur.clone();
            let right = next(DIGEST + j) - cur.clone();
            gates.expected.push((
                "path transition".into(),
                trans.clone()
                    * (selector(self.link) * (left.clone() + next(self.bit) * (right - left))),
            ));
            gates.require(
                "public root",
                self.root,
                (Expr::ONE - local(self.dummy))
                    * (cur - var(BaseEntry::Public, self.public_root + j)),
            );
        }
    }

    fn nullifier_index(&self, gates: &mut Gates, selector: usize, start: usize) {
        gates.require(
            "nullifier index low word",
            selector,
            local(start) - local(self.lo),
        );
        gates.require(
            "nullifier index high word",
            selector,
            local(start + 1) - local(self.hi),
        );
    }

    fn input(
        &self,
        gates: &mut Gates,
        columns: &[Vec<F>],
        nf_gate: usize,
        start: usize,
        nf: usize,
        root: usize,
    ) {
        assert_eq!(root, nf + DEPTH);
        assert_eq!(DEPTH, 32);
        active(columns, nf_gate, nf, F::ONE);
        active(columns, self.root, root, F::ONE);
        for row in start..root {
            active(columns, self.keep, row, F::ONE);
            let level = row.checked_sub(nf);
            let bit = |offset| {
                F::from_u32(
                    level
                        .filter(|&k| (offset..offset + 16).contains(&k))
                        .map_or(0, |k| 1 << (k - offset)),
                )
            };
            active(columns, self.weight_lo, row, bit(0));
            active(columns, self.weight_hi, row, bit(16));
            if row > nf {
                active(columns, self.link, row, F::ONE);
            }
        }
        for j in 0..DIGEST {
            let left = next(j) - local(j);
            let right = next(DIGEST + j) - local(j);
            gates.require(
                "NF to first path row",
                nf_gate,
                left.clone() + next(self.bit) * (right - left),
            );
        }
    }
}

fn commitment_body(dummy: usize, witness: usize) -> Expr {
    let dot = (0..DIGEST).fold(Expr::ZERO, |sum, j| {
        sum + local(COL_OUTPUT + j) * local(witness + j)
    });
    dot + local(dummy) - Expr::ONE
}

// Export the actual expression, rather than the reference used to locate it.
fn expr_lean(expr: &Expr) -> String {
    use p3_uni_stark::SymbolicExpr as S;

    match expr {
        S::Leaf(BaseLeaf::Constant(value)) => value.as_canonical_u32().to_string(),
        S::Leaf(BaseLeaf::Variable(variable)) => {
            let source = match variable.entry {
                BaseEntry::Main { offset: 0 } => "traceRow",
                BaseEntry::Main { offset: 1 } => "nextRow",
                BaseEntry::Periodic => "periodic",
                BaseEntry::Public => "pv",
                ref entry => panic!("unexpected note gate source: {entry:?}"),
            };
            format!("{source} {}", variable.index)
        }
        S::Add { x, y, .. } => format!("({} + {})", expr_lean(x), expr_lean(y)),
        S::Sub { x, y, .. } => format!("({} - {})", expr_lean(x), expr_lean(y)),
        S::Mul { x, y, .. } => format!("({} * {})", expr_lean(x), expr_lean(y)),
        _ => panic!("unexpected note gate operator"),
    }
}

// Compile expected equations in the same namespace as the emitted AIR. Program
// groups consecutive equations by selector and preserves their order. Return
// the original expressions at their constraint indices, never the search keys.
fn exported<const N: usize>(
    mut expressions: Vec<Expr>,
    expected: [Expr; N],
) -> [(usize, String); N] {
    let count = expressions.len();
    expressions.extend(expected);
    let program = Program::compile(&expressions);
    let ids: Vec<_> = program
        .groups
        .iter()
        .flat_map(|group| group.bodies.iter().map(|body| (&group.gate, body)))
        .collect();
    assert_eq!(ids.len(), expressions.len());
    let (emitted, expected) = ids.split_at(count);
    std::array::from_fn(|i| {
        let mut matches = emitted
            .iter()
            .enumerate()
            .filter(|(_, id)| **id == expected[i]);
        let (index, _) = matches.next().expect("missing emitted note gate");
        assert!(matches.next().is_none(), "ambiguous emitted note gate");
        (index, expr_lean(&expressions[index]))
    })
}

fn root_lanes(
    expressions: Vec<Expr>,
    gate: usize,
    dummy: usize,
    public: usize,
) -> (Vec<usize>, String, String) {
    let expected = std::array::from_fn::<_, DIGEST, _>(|lane| {
        selector(gate)
            * ((Expr::ONE - local(dummy))
                * (local(COL_OUTPUT + lane) - var(BaseEntry::Public, public + lane)))
    });
    let matches = exported(expressions, expected);
    let lanes = render_lanes(&matches);
    let indices = matches.iter().map(|(index, _)| *index).collect();
    (indices, matches[0].1.clone(), lanes)
}

fn render_lanes(matches: &[(usize, String); DIGEST]) -> String {
    matches
        .iter()
        .enumerate()
        .map(|(lane, (_, expression))| {
            let pattern = if lane + 1 == DIGEST {
                "_".into()
            } else {
                lane.to_string()
            };
            format!("  | {pattern} => {expression}")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn selector_table(period: &[F]) -> String {
    period
        .chunks(16)
        .map(|chunk| {
            chunk
                .iter()
                .map(|value| value.as_canonical_u32().to_string())
                .collect::<Vec<_>>()
                .join(", ")
        })
        .collect::<Vec<_>>()
        .join(",\n  ")
}

fn check_note_export(name: &str, generated: &str) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../formal-verification/hash-based/arklib/SealStark")
        .join(name);
    if std::env::var_os("SEAL_REGENERATE_NOTE_GATES").as_deref() == Some("1".as_ref()) {
        fs::write(path, generated).unwrap();
    } else {
        assert_eq!(fs::read_to_string(path).unwrap(), generated);
    }
}

#[test]
fn transact_root_lane0_export() {
    use transact::*;

    let air = TransactAir::<2, 3>::new();
    let layout = &air.layout;
    let gate = layout.per.root;
    let public = layout.pv.root;
    let row = layout.inputs[0].root;
    let (indices, expr, lanes) =
        root_lanes(constraints::transact_constraints(&air), gate, D, public);
    let index = indices[0];
    let second_row = layout.inputs[1].root;
    let columns = air.periodic_columns();
    let period = &columns[gate];
    assert_eq!(period.len(), layout.rows);
    let table = selector_table(period);
    let generated = format!(
        r#"-- Generated by the seal-core transact_root_lane0_export test.
import CompPoly.Fields.KoalaBear.Basic

namespace SealStark.TransactRootLane0

abbrev F := KoalaBear.Field
abbrev rootRow : Nat := {row}
abbrev secondRootRow : Nat := {second_row}
abbrev selectorColumn : Nat := {gate}
abbrev dummyColumn : Nat := {D}
abbrev digestColumn : Nat := {COL_OUTPUT}
abbrev publicColumn : Nat := {public}
abbrev constraintIndex : Nat := {index}

def selectorRows : Array Nat := #[
  {table}]

def emitted (periodic traceRow pv : Nat → F) : F :=
  {expr}

def emittedLane (lane : Fin {DIGEST}) (periodic traceRow pv : Nat → F) : F :=
  match lane.val with
{lanes}

end SealStark.TransactRootLane0
"#
    );
    check_note_export("TransactRootLane0Data.lean", &generated);
}

#[test]
fn consolidate_root_lanes_export() {
    use consolidate::*;

    let air = ConsolidateAir::<8, 1>::new();
    let layout = &air.layout;
    let gate = layout.per.root;
    let public = layout.pv.root;
    let (indices, _, lanes) =
        root_lanes(constraints::consolidate_constraints(&air), gate, D, public);
    let slots = layout.n_in;
    let rows = layout.rows;
    let root_rows: Vec<_> = (0..slots).map(|slot| Layout::at(slot, row::ROOT)).collect();
    // The consolidation root selector repeats within each input block.
    // Reading the full trace as a single period would hide this distinction.
    let columns = air.periodic_columns();
    let period = &columns[gate];
    assert_eq!(period.len(), BLOCK);
    assert_eq!(rows, slots * BLOCK);
    let table = selector_table(period);
    let generated = format!(
        r#"-- Generated by the seal-core consolidate_root_lanes_export test.
import CompPoly.Fields.KoalaBear.Basic

namespace SealStark.ConsolidateRootData

abbrev F := KoalaBear.Field
abbrev traceRows : Nat := {rows}
abbrev selectorColumn : Nat := {gate}
abbrev dummyColumn : Nat := {D}
abbrev digestColumn : Nat := {COL_OUTPUT}
abbrev publicColumn : Nat := {public}
def constraintIndices : Vector Nat {DIGEST} := #v{indices:?}
def rootRows : Vector Nat {slots} := #v{root_rows:?}

def selectorRows : Array Nat := #[
  {table}]

def emittedLane (lane : Fin {DIGEST}) (periodic traceRow pv : Nat → F) : F :=
  match lane.val with
{lanes}

end SealStark.ConsolidateRootData
"#
    );
    check_note_export("ConsolidateRootData.lean", &generated);
}

#[path = "note_gates/input.rs"]
mod input;

#[test]
fn transact_commitment_gates() {
    use transact::*;
    let air = TransactAir::<2, 3>::new();
    let mut gates = Gates {
        emitted: constraints::transact_constraints(&air),
        expected: vec![],
    };
    let l = &air.layout;
    let p = &l.per;
    let columns = l.periodic_columns();
    let layout = include_str!(
        "../../../formal-verification/hash-based/arklib/SealStark/TransactLayout.lean"
    );
    assert_eq!(l.pv.nf, [l.pv.nf[0], l.pv.nf[0] + DIGEST]);
    assert_eq!(
        l.pv.cm_out,
        [
            l.pv.cm_out[0],
            l.pv.cm_out[0] + DIGEST,
            l.pv.cm_out[0] + 2 * DIGEST
        ]
    );
    for (name, offset) in [
        ("width", l.pv.len),
        ("root", l.pv.root),
        ("nullifiers", l.pv.nf[0]),
        ("commitments", l.pv.cm_out[0]),
        ("asset", l.pv.pub_asset),
        ("payout", l.pv.public_out),
        ("context", l.pv.ctx),
        ("scope", l.pv.scope),
        ("refund", l.pv.refund),
    ] {
        let declaration = format!("abbrev {name} : Nat := {offset}");
        assert!(
            layout.lines().any(|line| line == declaration),
            "{declaration}"
        );
    }
    let path = PathColumns {
        bit: BIT,
        dummy: D,
        lo: ALO,
        hi: AHI,
        keep: p.keep_in,
        weight_lo: p.wlo,
        weight_hi: p.whi,
        link: p.t,
        root: p.root,
        public_root: l.pv.root,
    };
    path.equations(&mut gates);
    path.nullifier_index(&mut gates, p.nk, 1 + SK_LEN);
    gates.require("boolean input flag", p.nk, local(D).bool_check());
    gates.public_key(p.pk);
    gates.ordinary_nullifier_key(p.nk, D, l.pv.scope);
    let refund = var(BaseEntry::Public, l.pv.refund);
    gates.expected.push((
        "public refund bit".into(),
        Expr::Leaf(BaseLeaf::IsFirstRow) * refund.clone().bool_check(),
    ));
    gates.require("pending bit", p.nk, local(K).bool_check());
    gates.require("carry pending bit", p.keep_in, next(K) - local(K));
    gates.require(
        "ordinary or pending PRE tag",
        p.pre,
        local(0)
            - (Expr::from_u32(TAG_PRE)
                + local(K) * (Expr::from_u32(TAG_PEND) - Expr::from_u32(TAG_PRE))),
    );
    use seal_air::params::{SCOPE_LEN, TAG_NF_PEND};
    assert_eq!(
        (TAG_NF_PEND, NKP_SCOPE_LANE, SCOPE_LEN, NKP_INDEX_LANE),
        (0x4e465035, 9, 5, 14)
    );
    gates.require(
        "pending nullifier tag",
        p.nkp,
        local(0) - Expr::from_u32(TAG_NF_PEND),
    );
    for j in 0..SCOPE_LEN {
        gates.require(
            "pending nullifier scope",
            p.nkp,
            local(NKP_SCOPE_LANE + j) - var(BaseEntry::Public, l.pv.scope + j),
        );
    }
    let refund_pending = local(K) * refund;
    for j in 0..DIGEST {
        let digest = local(COL_OUTPUT + j);
        gates.require(
            "pending nullifier key",
            p.nkp,
            local(K) * (local(C + j) - digest.clone()),
        );
        gates.require(
            "ordinary nullifier key to register",
            p.nk,
            (Expr::ONE - local(K)) * (local(C + j) - digest.clone()),
        );
        gates.require("keep nullifier key", p.keep_in, next(C + j) - local(C + j));
        for (i, &sel) in p.nf.iter().enumerate() {
            gates.require(
                "NF absorbs selected key",
                sel,
                local(DIGEST + j) - local(C + j),
            );
            gates.require(
                "publish input nullifier",
                sel,
                digest.clone() - var(BaseEntry::Public, l.pv.nf[i] + j),
            );
        }
        gates.require("NK secret to PK", p.nk, next(1 + j) - local(1 + j));
        gates.require(
            "ordinary or claim key",
            p.pk,
            (Expr::ONE - refund_pending.clone()) * (next(j) - digest.clone()),
        );
        gates.require(
            "pending refund key",
            p.pk,
            refund_pending.clone() * (next(DIGEST + j) - digest.clone()),
        );
        gates.require(
            "ordinary or pending owner",
            p.pair,
            next(1 + j) - (local(j) + local(K) * (digest.clone() - local(j))),
        );
        gates.require("PRE digest to NKP", p.pre, next(1 + j) - digest);
        gates.require(
            "NKP precommitment to CM1",
            p.nkp,
            next(1 + j) - local(1 + j),
        );
    }
    path.nullifier_index(&mut gates, p.nkp, NKP_INDEX_LANE);
    gates.note(p.cm1, p.sigma, R, ASSET);
    gates.nonzero_commitment(p.cmi, D, CM_NONZERO);
    for j in 0..DIGEST {
        gates.require(
            "input commitment to NF",
            p.cmi,
            (Expr::ONE - local(D)) * (next(j) - local(COL_OUTPUT + j)),
        );
        gates.require("dummy shares", p.cmi, local(D) * local(R + j));
    }
    for (i, r) in l.inputs.iter().enumerate() {
        active(&columns, p.nk, r.nk, F::ONE);
        active(&columns, p.nkp, r.nkp, F::ONE);
        assert_eq!(
            [r.nk + 1, r.pk + 1, r.pair + 1, r.pre + 1, r.nkp + 1],
            [r.pk, r.pair, r.pre, r.nkp, r.cm1]
        );
        for (col, row) in [(p.pk, r.pk), (p.pair, r.pair), (p.pre, r.pre)] {
            active(&columns, col, row, F::ONE);
        }
        path.input(&mut gates, &columns, p.nf[i], r.nk, r.nf, r.root);
        assert_eq!(r.cm1 + 1, r.cm);
        assert_eq!(r.cm + 1, r.nf);
        active(&columns, p.cm1, r.cm1, F::ONE);
        active(&columns, p.cmi, r.cm, F::ONE);
        active(&columns, p.sigma, r.cm, F::ONE);
    }
    for (i, r) in l.outputs.iter().enumerate() {
        assert_eq!(r.cm1 + 1, r.cm);
        active(&columns, p.cm1, r.cm1, F::ONE);
        active(&columns, p.sigma, r.cm, F::NEG_ONE);
        active(&columns, p.cmo[i], r.cm, F::ONE);
        gates.output(p.cmo[i], l.pv.cm_out[i]);
    }
    use seal_air::transact::{INV_LANE, Z_LANE};
    active(&columns, p.cons, l.cons, F::ONE);
    active(&columns, p.cons2, l.cons2, F::ONE);
    let paid = |k| var(BaseEntry::Public, l.pv.public_out + k);
    let sum = (0..SHARE_LIMBS).fold(Expr::ZERO, |sum, k| sum + paid(k));
    gates.require(
        "payout zero-test",
        p.cons2,
        sum.clone() * (Expr::ONE - local(Z_LANE)),
    );
    gates.require(
        "payout zero-test inverse",
        p.cons2,
        local(Z_LANE) - sum * local(INV_LANE),
    );
    for k in 0..SHARE_LIMBS {
        gates.require("public payout limb", p.cons, local(R + k) - paid(k));
    }
    for j in 0..ASSET_LIMBS {
        gates.require(
            "public payout asset",
            p.cons2,
            var(BaseEntry::Public, l.pv.pub_asset + j) - local(Z_LANE) * local(ASSET + j),
        );
    }
    gates.check();
}

#[test]
fn consolidate_commitment_gates() {
    use consolidate::*;
    let air = ConsolidateAir::<8, 1>::new();
    let l = &air.layout;
    let p = &l.per;
    let columns = l.periodic_columns();
    let mut gates = Gates {
        emitted: constraints::consolidate_constraints(&air),
        expected: vec![],
    };
    let path = PathColumns {
        bit: BIT,
        dummy: D,
        lo: ALO,
        hi: AHI,
        keep: p.keep_in,
        weight_lo: p.wlo,
        weight_hi: p.whi,
        link: p.t,
        root: p.root,
        public_root: l.pv.root,
    };
    path.equations(&mut gates);
    path.nullifier_index(&mut gates, p.nk, 1 + SK_LEN);
    gates.require("boolean input flag", p.nk, local(D).bool_check());
    gates.public_key(p.pk);
    gates.ordinary_nullifier_key(p.nk, D, l.pv.scope);
    gates.require(
        "ordinary PRE tag",
        p.pre,
        local(0) - Expr::from_u32(TAG_PRE),
    );
    for j in 0..DIGEST {
        gates.require("secret register to NK", p.nk, local(1 + j) - local(SK + j));
        gates.expected.push((
            "keep spending key".into(),
            Expr::Leaf(BaseLeaf::IsTransition) * (next(SK + j) - local(SK + j)),
        ));
        gates.require(
            "NK digest to NF key",
            p.nk,
            next(DIGEST + j) - local(COL_OUTPUT + j),
        );
        let selected = p
            .alpha
            .iter()
            .zip(&l.pv.nf)
            .fold(Expr::ZERO, |sum, (&a, &pv)| {
                sum + selector(a) * var(BaseEntry::Public, pv + j)
            });
        gates.require(
            "publish each consolidation nullifier",
            p.nf,
            local(COL_OUTPUT + j) - selected,
        );
        gates.require("secret register to PK", p.pk, local(1 + j) - local(SK + j));
        gates.require(
            "PK digest to PRE",
            p.pk,
            next(1 + j) - local(COL_OUTPUT + j),
        );
        gates.require(
            "PRE digest to CM1",
            p.pre,
            next(1 + j) - local(COL_OUTPUT + j),
        );
    }
    assert_eq!(
        (row::IN_PK + 1, row::IN_PRE + 1),
        (row::IN_PRE, row::IN_CM1)
    );
    gates.note(p.cm1, p.cm, R, ASSET);
    gates.nonzero_commitment(p.cmi, D, CM_NONZERO);
    for j in 0..DIGEST {
        gates.require(
            "input commitment to NK register",
            p.cmi,
            (Expr::ONE - local(D)) * (next(R + j) - local(COL_OUTPUT + j)),
        );
        gates.require("NK register to NF", p.nk, next(j) - local(R + j));
        gates.require("dummy shares", p.cmi, local(D) * local(R + j));
    }
    assert_eq!(
        (row::IN_CM1 + 1, row::IN_CM + 1, row::NK + 1),
        (row::IN_CM, row::NK, row::NF)
    );
    assert_eq!((p.alpha.len(), l.pv.nf.len()), (8, 8));
    for i in 0..8 {
        for (j, &coefficient) in p.alpha.iter().enumerate() {
            active(
                &columns,
                coefficient,
                Layout::at(i, row::NF),
                if i == j { F::ONE } else { F::ZERO },
            );
        }
        path.input(
            &mut gates,
            &columns,
            p.nf,
            Layout::at(i, row::IN_CM),
            Layout::at(i, row::NF),
            Layout::at(i, row::ROOT),
        );
        for (s, r) in [
            (p.pk, row::IN_PK),
            (p.pre, row::IN_PRE),
            (p.cm1, row::IN_CM1),
            (p.cmi, row::IN_CM),
            (p.cm, row::IN_CM),
            (p.nk, row::NK),
        ] {
            active(&columns, s, Layout::at(i, r), F::ONE);
        }
    }
    assert_eq!(row::OUT_CM1 + 1, row::OUT_CM);
    active(&columns, p.cm1, row::OUT_CM1, F::ONE);
    active(&columns, p.cm, row::OUT_CM, F::ONE);
    active(&columns, p.cmo[0], row::OUT_CM, F::ONE);
    gates.output(p.cmo[0], l.pv.cm_out[0]);
    gates.check();
}

// Express the textbook dense permutation using the AIR's committed columns.
// Full rounds expose all 16 post-MDS lanes. A partial round exposes only
// the cube of lane zero. Keep the other lanes symbolic between those cuts.
fn dense_permutation_gates() -> Vec<Expr> {
    use p3_koala_bear::{KOALABEAR_POSEIDON1_RC_16, MDSKoalaBearData};
    use p3_monty_31::MDSUtils;

    let mut state: [Expr; W] = core::array::from_fn(local);
    let mut gates = Vec::new();
    let col = MDSKoalaBearData::MATRIX_CIRC_MDS_16_COL;
    // Column whose inverse certificate is checked in SealStark.PoseidonRows.
    assert_eq!(
        col,
        [1, 3, 13, 22, 67, 2, 15, 63, 101, 1, 2, 17, 11, 1, 51, 1]
    );
    assert_eq!(KOALABEAR_POSEIDON1_RC_16.len(), 28);
    for (round, constants) in KOALABEAR_POSEIDON1_RC_16.iter().enumerate() {
        let partial = (4..24).contains(&round);
        for (lane, rc) in state.iter_mut().zip(constants) {
            *lane += Expr::from(*rc);
        }
        if partial {
            let post = local(W + gates.len());
            gates.push(state[0].cube() - post.clone());
            state[0] = post;
        } else {
            state = state.map(|lane| lane.cube());
        }
        state = core::array::from_fn(|i| {
            (0..W)
                .map(|j| Expr::from(F::from_i64(col[(W + i - j) % W])) * state[j].clone())
                .sum()
        });
        if !partial {
            for lane in &mut state {
                let post = local(W + gates.len());
                gates.push(lane.clone() - post.clone());
                *lane = post;
            }
        }
    }
    gates
}

#[test]
fn both_circuits_use_the_same_reference_permutation_gates() {
    use p3_air::AirLayout;
    use p3_uni_stark::get_symbolic_constraints;
    use seal_air::constraints::poseidon::{NUM_CONSTRAINTS, P1Air, poseidon1_constants};

    let (full, partial) = poseidon1_constants();
    let reference = P1Air::new(full, partial);
    let mut eqs = get_symbolic_constraints(&reference, AirLayout::from_air(&reference));
    assert_eq!(eqs.len(), NUM_CONSTRAINTS);
    for circuit in [
        constraints::transact_constraints(&transact::TransactAir::<2, 3>::new()),
        constraints::consolidate_constraints(&consolidate::ConsolidateAir::<8, 1>::new()),
    ] {
        eqs.extend(circuit.into_iter().take(NUM_CONSTRAINTS));
    }
    eqs.extend(dense_permutation_gates());
    let program = Program::compile(&eqs);
    let [group] = &program.groups[..] else {
        panic!("reference permutation assertions should have no selectors");
    };
    assert!(group.gate.is_empty());
    assert_eq!(group.bodies.len(), 4 * NUM_CONSTRAINTS);
    let (reference, circuits) = group.bodies.split_at(NUM_CONSTRAINTS);
    for emitted in circuits.chunks_exact(NUM_CONSTRAINTS) {
        for (i, (actual, expected)) in emitted.iter().zip(reference).enumerate() {
            assert_eq!(actual, expected, "permutation equation {i}");
        }
    }
}

#[test]
fn commitment_parameters_match_the_lane_model() {
    use seal_core::hash::{ZEROS, truncate};

    assert_eq!(ZEROS[0], [F::ZERO; DIGEST]);
    let state = core::array::from_fn(|i| F::from_u32(i as u32));
    assert_eq!(truncate(&state).as_slice(), &state[..DIGEST]);
    assert_eq!(
        (TAG_NOTE, DIGEST, SHARE_LIMBS, ASSET_LIMBS),
        (0x4e4f5434, 8, 8, 6)
    );
}
