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

def atPk (s : Fin 8) := Authorization.selector pkSelector pkPeriod (pk s)
def atPre (s : Fin 8) := Authorization.selector preSelector prePeriod (pk s + 1)
def atNk (s : Fin 8) := consolidate.input.periodic (consolidate.input.key s)

structure Checks (s : Fin 8) (t : Trace) : Prop where
  rows : ∀ i : Fin 2, profile.Checks (t (pk s + i.val))
  tag : keyTag (atPk s) (t (pk s)) = 0
  pad : ∀ j, padding j (atPk s) (t (pk s)) = 0
  key : ∀ j, secretKey j (atPk s) (t (pk s)) = 0
  nk : ∀ j, secretNk j (atNk s) (t (consolidate.input.key s)) = 0
  hold : ∀ i : Fin 4, ∀ j, let row := pk s + i.val
    secretCopy j (consolidate.transition row) (t row) (t (row + 1)) = 0
  chain : ∀ j, toPre j (atPk s) (t (pk s)) (t (pk s + 1)) = 0
  pre : preTag (atPre s) (t (pk s + 1)) = 0
  cm : ∀ j, toCm j (atPre s) (t (pk s + 1)) (t (pk s + 2)) = 0

variable {s : Fin 8} {t : Trace}

private theorem pk_active : ∀ i, atPk i pkSelector = 1 := by decide
private theorem pre_active : ∀ i, atPre i preSelector = 1 := by decide

def read (r : Words) : Digest := fun j => r (secretColumn + j.val)

private theorem same (g : Checks s t) :
    read (t (pk s)) = read (t (consolidate.input.key s)) := by
  have copy : ∀ j w r u, secretCopy j w r u = w * (read u j - read r j) := by
    intro j w r u; fin_cases j <;> rfl
  have layout : ∀ i, pk i + 4 = consolidate.input.key i := by decide
  have room : ∀ i, pk i + 4 < consolidate.input.rows := by decide
  have bound := room s
  have chain (i : Nat) (le : i ≤ 4) : read (t (pk s)) = read (t (pk s + i)) := by
    induction i with
    | zero => rfl
    | succ i ih =>
      rw [ih (by omega)]
      funext j
      have gate := g.hold ⟨i, by omega⟩ j
      dsimp only at gate
      rw [copy] at gate
      have nz := transition_ne consolidate_correct
        (show pk s + i + 1 < consolidate.input.rows by omega)
      exact (sub_eq_zero.mp ((mul_eq_zero.mp gate).resolve_left nz)).symm
  rw [← layout]
  exact chain 4 (by decide)

private theorem linked (g : Checks s t) :
    preimage (inputs (t (pk s))) = consolidate.ordinarySecret s t := by
  have fromPk : ∀ j q r, secretKey j q r =
      q pkSelector * (preimage (inputs r) j - read r j) := by
    intro j q r; fin_cases j <;> rfl
  have fromNk : ∀ j q r, secretNk j q r =
      q consolidate.input.keySelect.column * (preimage (inputs r) j - read r j) := by
    intro j q r; fin_cases j <;> rfl
  have nkOn : atNk s consolidate.input.keySelect.column = 1 := by
    rw [atNk, InputCommitment.Profile.periodic, consolidate_correct.profile.keyOn, Nat.cast_one]
  funext j
  have a := g.key j
  have b := g.nk j
  rw [fromPk, pk_active, one_mul, same g] at a
  rw [fromNk, nkOn, one_mul] at b
  exact (sub_eq_zero.mp a).trans (sub_eq_zero.mp b).symm

end ConsolidateOwner

def consolidateOwner : Authorization consolidatePublication where
  refund := fun _ => false
  checks := fun s t _ => ConsolidateOwner.Checks s t

namespace ConsolidateOwner

theorem correct : consolidateOwner.Correct := by
  intro s t v g
  change Checks s t at g
  have commitment : ∀ i, consolidate.input.cm i - 1 = pk i + 2 := by decide
  have preimageKey : ∀ j q r u, toPre j q r u =
      q pkSelector * (preimage (inputs u) j - digest r j) := by
    intro j q r u; fin_cases j <;> rfl
  have preimageCm : ∀ j q r u, toCm j q r u =
      q preSelector * (preimage (inputs u) j - digest r j) := by
    intro j q r u; fin_cases j <;> rfl
  rw [commitment]
  refine .consolidate (inputs (t (pk s))) (inputs (t (pk s + 1)))
    (Authorization.publicKey (pk_active s) g.tag g.pad (linked g)) ?_ ?_ ?_
  · have hash : digest (t (pk s)) = directHash (inputs (t (pk s))) :=
      SparseRounds.Direct.digest (g.rows 0)
    rw [← hash]
    funext j
    have eq := g.chain j
    rw [preimageKey, pk_active, one_mul] at eq
    exact sub_eq_zero.mp eq
  · have eq := g.pre
    rw [preTag, pre_active, one_mul] at eq
    exact sub_eq_zero.mp eq
  · have hash : digest (t (pk s + 1)) = directHash (inputs (t (pk s + 1))) :=
      SparseRounds.Direct.digest (g.rows 1)
    rw [← hash]
    funext j
    have eq := g.cm j
    rw [preimageCm, pre_active, one_mul] at eq
    exact sub_eq_zero.mp eq

end ConsolidateOwner

end SealStark.PathSchedule.Schedule
