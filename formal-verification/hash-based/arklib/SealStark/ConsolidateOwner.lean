import SealStark.InputOwner
import SealStark.ConsolidateRoute

/-!
# The consolidation owner

PK precedes NK by four rows. Use all four transition constraints to
identify their secret words, then follow the two hashes PK → PRE → CM1.
-/

namespace SealStark.PathSchedule.Schedule

open ShareGates (F)
open DirectRootGate (Trace Words)
open NoteCommitments (Digest preimage)
open PermutationRows (digest inputs)
open SparseRounds.Direct (profile)
open OwnerData.Consolidate

namespace ConsolidateOwner

def pk (s : Fin 8) := consolidate.input.cm s - 3

def atPk (r : Nat) := Authorization.selector pkSelector pkPeriod r
def atPre (r : Nat) := Authorization.selector preSelector prePeriod (r + 1)
def atNk (s : Fin 8) := consolidate.input.periodic (consolidate.input.key s)

def read (r : Words) : Digest := fun j => r (secretColumn + j.val)

/-- Both an input and the output have a PK → PRE → CM1 chain. -/
structure KeyChecks (r : Nat) (t : Trace) : Prop where
  rows : ∀ i : Fin 2, profile.Checks (t (r + i.val))
  tag : keyTag (atPk r) (t r) = 0
  pad : ∀ j, padding j (atPk r) (t r) = 0
  key : ∀ j, secretKey j (atPk r) (t r) = 0
  chain : ∀ j, toPre j (atPk r) (t r) (t (r + 1)) = 0
  pre : preTag (atPre r) (t (r + 1)) = 0
  cm : ∀ j, toCm j (atPre r) (t (r + 1)) (t (r + 2)) = 0

structure Checks (s : Fin 8) (t : Trace) : Prop extends KeyChecks (pk s) t where
  nk : ∀ j, secretNk j (atNk s) (t (consolidate.input.key s)) = 0
  hold : ∀ i : Fin 4, ∀ j, let row := pk s + i.val
    secretCopy j (consolidate.transition row) (t row) (t (row + 1)) = 0

variable {s : Fin 8} {t : Trace}

theorem copied {r : Nat} (room : r + 1 < consolidate.input.rows)
    (hold : ∀ j, secretCopy j (consolidate.transition r) (t r) (t (r + 1)) = 0) :
    read (t (r + 1)) = read (t r) := by
  have copy : ∀ j w r u, secretCopy j w r u = w * (read u j - read r j) := by
    intro j w r u; fin_cases j <;> rfl
  funext j
  have gate := hold j
  rw [copy] at gate
  exact sub_eq_zero.mp ((mul_eq_zero.mp gate).resolve_left (transition_ne consolidate_correct room))

private theorem same (g : Checks s t) :
    read (t (pk s)) = read (t (consolidate.input.key s)) := by
  have layout : ∀ i, pk i + 4 = consolidate.input.key i := by decide
  have room : ∀ i, pk i + 4 < consolidate.input.rows := by decide
  have bound := room s
  have chain (i : Nat) (le : i ≤ 4) : read (t (pk s)) = read (t (pk s + i)) := by
    induction i with
    | zero => rfl
    | succ i ih =>
      rw [ih (by omega)]
      exact (copied (by omega) (g.hold ⟨i, by omega⟩)).symm
  rw [← layout]
  exact chain 4 (by decide)

theorem ordinary (g : Checks s t) :
    consolidate.ordinarySecret s t = read (t (consolidate.input.key s)) := by
  have fromNk : ∀ j q r, secretNk j q r =
      q consolidate.input.keySelect.column * (preimage (inputs r) j - read r j) := by
    intro j q r; fin_cases j <;> rfl
  have nkOn : atNk s consolidate.input.keySelect.column = 1 := by
    rw [atNk, InputCommitment.Profile.periodic, consolidate_correct.profile.keyOn, Nat.cast_one]
  funext j
  have b := g.nk j
  rw [fromNk, nkOn, one_mul] at b
  exact sub_eq_zero.mp b

theorem keyRows {r : Nat} (g : KeyChecks r t)
    (pk_active : atPk r pkSelector = 1) (pre_active : atPre r preSelector = 1) :
    OwnerRows.Rows directHash (read (t r)) false (inputs (t (r + 2))) 0 := by
  have fromPk : ∀ j q r, secretKey j q r =
      q pkSelector * (preimage (inputs r) j - read r j) := by
    intro j q r; fin_cases j <;> rfl
  have linked : preimage (inputs (t r)) = read (t r) := by
    funext j
    have a := g.key j
    rw [fromPk, pk_active, one_mul] at a
    exact sub_eq_zero.mp a
  have preimageKey : ∀ j q r u, toPre j q r u =
      q pkSelector * (preimage (inputs u) j - digest r j) := by
    intro j q r u; fin_cases j <;> rfl
  have preimageCm : ∀ j q r u, toCm j q r u =
      q preSelector * (preimage (inputs u) j - digest r j) := by
    intro j q r u; fin_cases j <;> rfl
  refine .consolidate (inputs (t r)) (inputs (t (r + 1)))
    (Authorization.publicKey pk_active g.tag g.pad linked) ?_ ?_ ?_
  · have hash : digest (t r) = directHash (inputs (t r)) :=
      SparseRounds.Direct.digest (g.rows 0)
    rw [← hash]
    funext j
    have eq := g.chain j
    rw [preimageKey, pk_active, one_mul] at eq
    exact sub_eq_zero.mp eq
  · have eq := g.pre
    rw [preTag, pre_active, one_mul] at eq
    exact sub_eq_zero.mp eq
  · have hash : digest (t (r + 1)) = directHash (inputs (t (r + 1))) :=
      SparseRounds.Direct.digest (g.rows 1)
    rw [← hash]
    funext j
    have eq := g.cm j
    rw [preimageCm, pre_active, one_mul] at eq
    exact sub_eq_zero.mp eq

end ConsolidateOwner

def consolidateOwner : Authorization consolidatePublication where
  refund := fun _ => false
  checks := fun s t _ => ConsolidateOwner.Checks s t

namespace ConsolidateOwner

theorem correct : consolidateOwner.Correct := by
  intro s t v g
  change Checks s t at g
  have commitment : ∀ i, consolidate.input.cm i - 1 = pk i + 2 := by decide
  have pk_active : ∀ i, atPk (pk i) pkSelector = 1 := by decide
  have pre_active : ∀ i, atPre (pk i) preSelector = 1 := by decide
  rw [commitment, ordinary g, ← same g]
  exact keyRows g.toKeyChecks (pk_active s) (pre_active s)

end ConsolidateOwner

end SealStark.PathSchedule.Schedule
