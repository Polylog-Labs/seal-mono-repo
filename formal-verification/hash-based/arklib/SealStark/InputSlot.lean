import SealStark.AmountProfile
import SealStark.OwnerSchedule

/-!
# Ordinary inputs in the two direct AIRs

Use the key input itself as the secret and derive its tag from the
same enabled flag that protects the nonzero commitment. This theorem
uses the emitted gates for the opening and reads the scope from the
same public words as the root. The owner and range gates operate on
that same trace. The snapshot and creation remain explicit premises.
-/

namespace SealStark.PathSchedule.Schedule

open SealPool NoteCommitments
open DirectRootGate (Trace Words)
open PermutationRows (inputs)
open ShareGates (F)

variable {n : Nat} {d : Schedule n} {s : Fin n} {t : Trace}

namespace Slot

variable {p : Slot d} {v : Words}

theorem Checks.opening (g : p.Checks s t v) (proof : p.Correct) :
    d.Opening s t (p.registers t (d.input.cm s)) (p.asset s t) where
  tag := by
    have eq := g.note
    rw [proof.tag, periodic, proof.firstOn, Nat.cast_one, one_mul] at eq
    exact eq
  assetLane i := by
    have eq := g.asset i
    rw [proof.asset, periodic, proof.firstOn, Nat.cast_one, one_mul] at eq
    exact eq
  pad := by
    have eq := g.pad
    rw [proof.zero, periodic, proof.firstOn, Nat.cast_one, one_mul] at eq
    exact eq
  chain i := by
    have eq := g.chain i
    rw [proof.chain, periodic, proof.firstOn, Nat.cast_one, one_mul] at eq
    exact eq
  shares i := by
    have eq := g.shares i
    rw [proof.share, periodic, proof.secondOn, Nat.cast_one, one_mul] at eq
    exact eq

theorem Checks.key_tag (g : p.Checks s t v) (proof : p.Correct)
    (ok : d.Correct) (input : d.input.Checks s t) :
    t (d.input.key s) 0 = 0x4e463034 + d.input.root.flag s t * 0x1400 := by
  have eq := g.key
  rw [proof.key, InputCommitment.Profile.periodic, ok.profile.keyOn, Nat.cast_one, one_mul,
    (InputCommitment.Profile.flag_eq ok.profile input).1] at eq
  exact sub_eq_zero.mp eq

theorem Checks.enabled (g : p.Checks s t v) (proof : p.Correct)
    (ok : d.Correct) (input : d.input.Checks s t) (real : d.input.root.flag s t ≠ 1) :
    t (d.input.key s) 0 = 0x4e463034 := by
  have bit := (InputCommitment.Profile.binary ok.profile input).resolve_right real
  rw [g.key_tag proof ok input, bit, zero_mul, add_zero]

theorem Checks.context (g : p.Checks s t v) (proof : p.Correct) (ok : d.Correct) (i : Fin 5) :
    t (d.input.key s) (11 + i.val) = p.scope v i := by
  have eq := g.scope i
  rw [proof.scope, InputCommitment.Profile.periodic, ok.profile.keyOn, Nat.cast_one, one_mul] at eq
  exact sub_eq_zero.mp eq

end Slot

/-- The statement uses no independent CM1 input, secret, digest function,
permutation outputs, amount bits, refund flag, published nullifier or
path direction witness. The ordinary-nullifier certificate retains
the explicit collision alternatives. -/
def OpensOrdinary (p : Slot d) (a : Amount p) (q : Publication d)
    (auth : Authorization q) (ok : d.Correct) : Prop :=
  ∀ {s : Fin n} {t : Trace} {v : Words} (H : Hash Digest) (notes : List Note)
    (recipient : Digest) (blind : OwnerRows.Blind) (h : d.Checks s t),
    d.input.Checks s t → d.SparseChecks s t → d.input.root.checks s t v →
    p.Checks s t v → a.Checks s t → q.checks s t v → auth.checks s t v →
    d.input.root.flag s t ≠ 1 →
    (∀ x y, H.out (.node x y) = directHash (pair x y)) → H.zero = 0 →
    d.input.root.root v = rootOf H (notes.map (commit directHash)) →
    (∀ m, notes[d.position s t]? = some m →
      m.pre = directHash (OwnerRows.block directHash (.ordinary recipient) blind)) →
    OrdinaryNullifier.Certified directHash (p.scope v) notes (d.position s t) (q.value s v)
      (d.ordinarySecret s t) recipient blind ∨
      NoteAuthentication.SnapshotCollision H directHash (notes.map (commit directHash))
        (directHash (inputs (t (d.input.cm s)))) (d.position s t)
        ((List.ofFn (lower ok h) ++ List.ofFn (upper ok h)).map NotePath.sibling)

theorem ordinary_from_sparse {p : Slot d} (proof : p.Correct)
    {a : Amount p} (layout : a.Correct)
    {q : Publication d} (pub : q.Correct) {auth : Authorization q} (policy : auth.Correct)
    (ok : d.Correct) (separate : d.DisjointInputs) : OpensOrdinary p a q auth ok := by
  intro s t v H notes recipient blind h input rows roots gates amount publication owner real
    node zero snapshot created
  exact ordinary ok h input H notes node zero roots snapshot real (rows.path ok) (amount.gates layout)
    (rows.note separate (gates.opening proof)) (rows.commitment ok)
    (proof.link input gates.forward) (policy owner)
    (gates.enabled proof ok input real) rfl (gates.context proof ok)
    (rows.route (pub publication)) recipient blind created

/-- Both applications fix all layouts and activation proofs. -/
theorem transact_ordinary :
    OpensOrdinary transactSlot transactAmount transactPublication transactOwner transact_correct :=
  ordinary_from_sparse transactSlot_correct transactAmount_correct transactPublication_correct
    TransactOwner.correct transact_correct transact_disjoint

theorem consolidate_ordinary :
    OpensOrdinary consolidateSlot consolidateAmount consolidatePublication consolidateOwner
      consolidate_correct :=
  ordinary_from_sparse consolidateSlot_correct consolidateAmount_correct ConsolidateRoute.correct
    ConsolidateOwner.correct consolidate_correct consolidate_disjoint

end SealStark.PathSchedule.Schedule
