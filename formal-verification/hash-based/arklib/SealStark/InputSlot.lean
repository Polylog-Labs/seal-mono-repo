import SealStark.AmountProfile
import SealStark.TransactRoute
import SealStark.ConsolidateRoute

/-!
# Ordinary inputs in the two direct AIRs

Use the key input itself as the secret and derive its tag from the
same enabled flag that protects the nonzero commitment. This theorem
uses the emitted gates for the opening and reads the scope from the
same public words as the root. The range gates operate on that same trace.
The snapshot, owner gates and creation remain explicit premises.
-/

namespace SealStark.PathSchedule.Schedule

open SealPool NoteCommitments
open DirectRootGate (Trace Words)
open PermutationRows (inputs)
open ShareGates (F)

variable {n : Nat} {d : Schedule n} {s : Fin n} {t : Trace}

def ordinarySecret (d : Schedule n) (s : Fin n) (t : Trace) : Digest :=
  preimage (inputs (t (d.input.key s)))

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

theorem Checks.enabled (g : p.Checks s t v) (proof : p.Correct)
    (ok : d.Correct) (input : d.input.Checks s t) (real : d.input.root.flag s t ≠ 1) :
    t (d.input.key s) 0 = 0x4e463034 := by
  have bit := (InputCommitment.Profile.binary ok.profile input).resolve_right real
  have eq := g.key
  rw [proof.key, InputCommitment.Profile.periodic, ok.profile.keyOn, Nat.cast_one, one_mul,
    (InputCommitment.Profile.flag_eq ok.profile input).1, bit, zero_mul, add_zero] at eq
  exact sub_eq_zero.mp eq

theorem Checks.context (g : p.Checks s t v) (proof : p.Correct) (ok : d.Correct) (i : Fin 5) :
    t (d.input.key s) (11 + i.val) = p.scope v i := by
  have eq := g.scope i
  rw [proof.scope, InputCommitment.Profile.periodic, ok.profile.keyOn, Nat.cast_one, one_mul] at eq
  exact sub_eq_zero.mp eq

end Slot

/-- The statement uses no independent CM1 input, secret, digest function,
permutation outputs, amount bits, published nullifier or path direction witness.
It keeps the explicit collision alternatives from the ordinary-nullifier
certificate. -/
theorem ordinary_from_sparse {p : Slot d} (proof : p.Correct)
    {q : Publication d} (pub : q.Correct)
    (ok : d.Correct) (separate : d.DisjointInputs)
    (h : d.Checks s t) (input : d.input.Checks s t) (rows : d.SparseChecks s t)
    (H : Hash Digest) (notes : List Note)
    (node : ∀ a b, H.out (.node a b) = directHash (pair a b)) (zero : H.zero = 0)
    {v : Words} (roots : d.input.root.checks s t v)
    (snapshot : d.input.root.root v = rootOf H (notes.map (commit directHash)))
    (real : d.input.root.flag s t ≠ 1)
    (gates : p.Checks s t v)
    {a : Amount p} (layout : a.Correct) (amount : a.Checks s t)
    (publication : q.checks s t v) {refund : Bool}
    (owner : OwnerRows.Rows directHash (d.ordinarySecret s t) refund
      (inputs (t (d.input.cm s - 1))) (q.pending s t))
    (recipient : Digest) (blind : OwnerRows.Blind)
    (created : ∀ m, notes[d.position s t]? = some m →
      m.pre = directHash (OwnerRows.block directHash (.ordinary recipient) blind)) :
    OrdinaryNullifier.Certified directHash (p.scope v) notes (d.position s t) (q.value s v)
      (d.ordinarySecret s t) recipient blind ∨
      NoteAuthentication.SnapshotCollision H directHash (notes.map (commit directHash))
        (directHash (inputs (t (d.input.cm s)))) (d.position s t)
        ((List.ofFn (lower ok h) ++ List.ofFn (upper ok h)).map NotePath.sibling) :=
  ordinary ok h input H notes node zero roots snapshot real (rows.path ok) (amount.gates layout)
    (rows.note separate (gates.opening proof)) (rows.commitment ok)
    (proof.link input gates.forward) owner
    (gates.enabled proof ok input real) rfl (gates.context proof ok)
    (rows.route (pub publication)) recipient blind created

end SealStark.PathSchedule.Schedule
