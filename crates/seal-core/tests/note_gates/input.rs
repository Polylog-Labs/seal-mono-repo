//! Export input flags, nonzero commitments and the wiring into the Merkle path.
//! The key and commitment rows occur in opposite orders in the two schedules.
//! The first eight lanes of the nullifier input start the Merkle path.

use super::*;

enum Route {
    Direct,
    ViaRegister,
}

fn lane_gate(expressions: &[Expr], name: &str, args: &str, body: impl Fn(usize) -> Expr) -> String {
    let matched = exported(expressions.to_vec(), std::array::from_fn(body));
    let lanes = render_lanes(&matched);
    let indices = matched.map(|(index, _)| index);
    format!(
        r#"-- Constraints {indices:?}
def {name} (lane : Fin {DIGEST}) ({args} : Nat → F) : F :=
  match lane.val with
{lanes}
"#
    )
}

struct Columns {
    route: Route,
    register: usize,
    dummy: usize,
    witness: usize,
    key: usize,
    commitment: usize,
    keep: usize,
}

impl Columns {
    fn export(
        &self,
        name: &str,
        expressions: Vec<Expr>,
        columns: &[Vec<F>],
        rows: usize,
        slots: &[(usize, usize, usize)],
    ) -> String {
        let Self {
            ref route,
            register,
            dummy,
            witness,
            key,
            commitment,
            keep,
        } = *self;
        let zero = lane_gate(&expressions, "dummyShare", "periodic traceRow", |j| {
            selector(commitment) * (local(dummy) * local(register + j))
        });
        let args = "periodic traceRow nextRow";
        let (target, bridge) = match route {
            Route::Direct => (0, String::new()),
            Route::ViaRegister => (
                register,
                lane_gate(&expressions, "registerToLeaf", args, |j| {
                    selector(key) * (next(j) - local(register + j))
                }),
            ),
        };
        let forward = lane_gate(&expressions, "forward", args, |j| {
            selector(commitment)
                * ((Expr::ONE - local(dummy)) * (next(target + j) - local(COL_OUTPUT + j)))
        });
        let [
            (bit_index, bit),
            (nonzero_index, nonzero),
            (copy_index, copy),
        ] = exported(
            expressions,
            [
                selector(key) * local(dummy).bool_check(),
                selector(commitment) * commitment_body(dummy, witness),
                selector(keep) * (next(dummy) - local(dummy)),
            ],
        );
        let key_rows: Vec<_> = slots.iter().map(|r| r.0).collect();
        let cm_rows: Vec<_> = slots.iter().map(|r| r.1).collect();
        let nf_rows: Vec<_> = slots.iter().map(|r| r.2).collect();
        let n = slots.len();
        let key_table = selector_table(&columns[key]);
        let cm_table = selector_table(&columns[commitment]);
        let keep_table = selector_table(&columns[keep]);
        format!(
            r#"namespace {name}

abbrev traceRows : Nat := {rows}
abbrev dummyColumn : Nat := {dummy}
abbrev digestColumn : Nat := {COL_OUTPUT}
abbrev registerColumn : Nat := {register}
abbrev witnessColumn : Nat := {witness}
abbrev keySelector : Nat := {key}
abbrev cmSelector : Nat := {commitment}
abbrev keepSelector : Nat := {keep}

def keyRows : Vector Nat {n} := #v{key_rows:?}
def cmRows : Vector Nat {n} := #v{cm_rows:?}
def nfRows : Vector Nat {n} := #v{nf_rows:?}

def keyPeriod : Array Nat := #[
  {key_table}]

def cmPeriod : Array Nat := #[
  {cm_table}]

def keepPeriod : Array Nat := #[
  {keep_table}]

-- Constraint {bit_index}
def boolean (periodic traceRow : Nat → F) : F :=
  {bit}

-- Constraint {nonzero_index}
def nonzero (periodic traceRow : Nat → F) : F :=
  {nonzero}

-- Constraint {copy_index}
def copy (periodic traceRow nextRow : Nat → F) : F :=
  {copy}

{zero}
{forward}
{bridge}end {name}
"#
        )
    }
}

fn transact_data() -> String {
    use transact::*;
    let air = TransactAir::<2, 3>::new();
    let p = &air.layout.per;
    let slots: Vec<_> = air
        .layout
        .inputs
        .iter()
        .map(|r| (r.nk, r.cm, r.nf))
        .collect();
    Columns {
        route: Route::Direct,
        register: R,
        dummy: D,
        witness: CM_NONZERO,
        key: p.nk,
        commitment: p.cmi,
        keep: p.keep_in,
    }
    .export(
        "Transact",
        constraints::transact_constraints(&air),
        &air.periodic_columns(),
        air.layout.rows,
        &slots,
    )
}

fn consolidate_data() -> String {
    use consolidate::*;
    let air = ConsolidateAir::<8, 1>::new();
    let p = &air.layout.per;
    let slots: Vec<_> = (0..air.layout.n_in)
        .map(|i| {
            (
                Layout::at(i, row::NK),
                Layout::at(i, row::IN_CM),
                Layout::at(i, row::NF),
            )
        })
        .collect();
    Columns {
        route: Route::ViaRegister,
        register: R,
        dummy: D,
        witness: CM_NONZERO,
        key: p.nk,
        commitment: p.cmi,
        keep: p.keep_in,
    }
    .export(
        "Consolidate",
        constraints::consolidate_constraints(&air),
        &air.periodic_columns(),
        air.layout.rows,
        &slots,
    )
}

#[test]
fn input_commitment_export() {
    let generated = format!(
        r#"-- Generated by the seal-core input_commitment_export test.
import CompPoly.Fields.KoalaBear.Basic

namespace SealStark.InputCommitmentData

abbrev F := KoalaBear.Field

{}
{}
end SealStark.InputCommitmentData
"#,
        transact_data(),
        consolidate_data()
    );
    check_note_export("InputCommitmentData.lean", &generated);
}

#[test]
#[should_panic(expected = "missing emitted note gate")]
fn missing_copy_gate_is_rejected() {
    let expected = selector(1) * (next(2) - local(2));
    let another_column = selector(1) * (next(3) - local(2));
    exported(vec![another_column], [expected]);
}

#[test]
#[should_panic(expected = "ambiguous emitted note gate")]
fn duplicate_copy_gate_is_rejected() {
    let gate = selector(1) * (next(2) - local(2));
    exported(vec![gate.clone(), gate.clone()], [gate]);
}
