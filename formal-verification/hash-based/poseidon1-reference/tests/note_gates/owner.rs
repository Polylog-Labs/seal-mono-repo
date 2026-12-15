//! Locate the emitted secret, public key and precommitment equations.
//! InputCommitmentData already supplies NK, CM and the input hold selectors.
use super::*;
use std::fmt::Write;

fn period(name: &str, column: usize, columns: &[Vec<F>]) -> String {
    let table = selector_table(&columns[column]);
    format!(
        "abbrev {name}Selector : Nat := {column}\ndef {name}Period : Array Nat := #[\n  {table}]\n"
    )
}

fn header(pk: usize, pre: usize, columns: &[Vec<F>], gates: &[Expr]) -> String {
    let key_rows = period("pk", pk, columns);
    let pre_rows = period("pre", pre, columns);
    let [(index, tag)] = exported(
        gates.to_vec(),
        [selector(pk) * (local(0) - Expr::from_u32(TAG_PK))],
    );
    let padding = lane_gate::<7>(gates, "padding", "periodic traceRow", |i| {
        selector(pk) * local(1 + SK_LEN + i)
    });
    format!(
        r#"{key_rows}
{pre_rows}
-- Constraint {index}
def keyTag (periodic traceRow : Nat → F) : F :=
  {tag}

{padding}"#
    )
}

fn transact_owner() -> String {
    use transact::*;
    let air = TransactAir::<2, 3>::new();
    let p = &air.layout.per;
    let cols = air.periodic_columns();
    let gates = constraints::transact_constraints(&air);
    let mut out = header(p.pk, p.pre, &cols, &gates);
    out.push_str(&period("pair", p.pair, &cols));
    out.push_str(&period("nkp", p.nkp, &cols));
    let refund = air.layout.pv.refund;
    writeln!(&mut out, "abbrev refundColumn : Nat := {refund}").unwrap();
    let public = var(BaseEntry::Public, refund);
    let pay_back = local(K) * public.clone();
    let args = "periodic traceRow nextRow";
    let with_public = "periodic traceRow nextRow pv";
    out.push_str(&lane_gate::<DIGEST>(&gates, "secret", args, |i| {
        selector(p.nk) * (next(1 + i) - local(1 + i))
    }));
    out.push_str(&lane_gate::<DIGEST>(
        &gates,
        "recipient",
        with_public,
        |i| selector(p.pk) * ((Expr::ONE - pay_back.clone()) * (next(i) - local(COL_OUTPUT + i))),
    ));
    out.push_str(&lane_gate::<DIGEST>(
        &gates,
        "refundKey",
        with_public,
        |i| selector(p.pk) * (pay_back.clone() * (next(DIGEST + i) - local(COL_OUTPUT + i))),
    ));
    out.push_str(&lane_gate::<DIGEST>(&gates, "selectOwner", args, |i| {
        selector(p.pair)
            * (next(1 + i) - (local(i) + local(K) * (local(COL_OUTPUT + i) - local(i))))
    }));
    out.push_str(&lane_gate::<DIGEST>(&gates, "toNkp", args, |i| {
        selector(p.pre) * (next(1 + i) - local(COL_OUTPUT + i))
    }));
    out.push_str(&lane_gate::<DIGEST>(&gates, "toCm", args, |i| {
        selector(p.nkp) * (next(1 + i) - local(1 + i))
    }));
    let tag = Expr::from_u32(TAG_PRE);
    let [(a, bit), (b, carry), (c, header), (d, refund_bit)] = exported(
        gates,
        [
            selector(p.nk) * local(K).bool_check(),
            selector(p.keep_in) * (next(K) - local(K)),
            selector(p.pre)
                * (local(0) - (tag.clone() + local(K) * (Expr::from_u32(TAG_PEND) - tag))),
            Expr::Leaf(BaseLeaf::IsFirstRow) * public.bool_check(),
        ],
    );
    format!(
        r#"namespace Transact

{out}
-- Constraint {a}
def pendingBit (periodic traceRow : Nat → F) : F :=
  {bit}

-- Constraint {b}
def pendingCopy (periodic traceRow nextRow : Nat → F) : F :=
  {carry}

-- Constraint {c}
def preTag (periodic traceRow : Nat → F) : F :=
  {header}

-- Constraint {d}
def refundBit (first : F) (pv : Nat → F) : F :=
  {refund_bit}

end Transact"#
    )
}

fn consolidate_owner() -> String {
    use consolidate::*;
    let air = ConsolidateAir::<8, 1>::new();
    let p = &air.layout.per;
    let gates = constraints::consolidate_constraints(&air);
    let mut out = header(p.pk, p.pre, &air.periodic_columns(), &gates);
    writeln!(&mut out, "abbrev secretColumn : Nat := {SK}").unwrap();
    for (name, column) in [("secretKey", p.pk), ("secretNk", p.nk)] {
        out.push_str(&lane_gate::<DIGEST>(
            &gates,
            name,
            "periodic traceRow",
            |i| selector(column) * (local(1 + i) - local(SK + i)),
        ));
    }
    out.push_str(&typed_lane_gate::<DIGEST>(
        &gates,
        "secretCopy",
        "(transition : F) (traceRow nextRow : Nat → F)",
        |i| Expr::Leaf(BaseLeaf::IsTransition) * (next(SK + i) - local(SK + i)),
    ));
    for (name, column) in [("toPre", p.pk), ("toCm", p.pre)] {
        out.push_str(&lane_gate::<DIGEST>(
            &gates,
            name,
            "periodic traceRow nextRow",
            |i| selector(column) * (next(1 + i) - local(COL_OUTPUT + i)),
        ));
    }
    let [(index, tag)] = exported(
        gates,
        [selector(p.pre) * (local(0) - Expr::from_u32(TAG_PRE))],
    );
    format!(
        r#"namespace Consolidate

{out}
-- Constraint {index}
def preTag (periodic traceRow : Nat → F) : F :=
  {tag}

end Consolidate"#
    )
}

#[test]
fn owner_rows_export() {
    let transact = transact_owner();
    let consolidate = consolidate_owner();
    let generated = format!(
        r#"-- Generated by the seal-core owner_rows_export test.
import CompPoly.Fields.KoalaBear.Basic

namespace SealStark.OwnerData

abbrev F := KoalaBear.Field

{transact}

{consolidate}

end SealStark.OwnerData
"#
    );
    check_note_export("OwnerData.lean", &generated);
}

#[test]
#[should_panic(expected = "missing emitted note gate")]
fn consolidate_must_copy_each_spending_key_limb() {
    let air = consolidate::ConsolidateAir::<8, 1>::new();
    let last = consolidate::SK + SK_LEN - 1;
    let wrong = Expr::Leaf(BaseLeaf::IsTransition) * (next(last) - local(last - 1));
    exported(constraints::consolidate_constraints(&air), [wrong]);
}
