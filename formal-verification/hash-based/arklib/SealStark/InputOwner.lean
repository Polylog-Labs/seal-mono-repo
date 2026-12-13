import SealStark.InputRouting
import SealStark.OwnerData

/-!
# Ownership of an input commitment

The authorization checks use the same trace, public data and pending
flag as publication of the nullifier. The secret is read from NK.
-/

namespace SealStark.PathSchedule.Schedule

open NoteCommitments
open ShareGates (F)
open DirectRootGate (Trace Words)
open PermutationRows (inputs)

variable {n : Nat} {d : Schedule n} {q : Publication d}

def ordinarySecret (d : Schedule n) (s : Fin n) (t : Trace) : Digest :=
  preimage (inputs (t (d.input.key s)))

structure Authorization (q : Publication d) where
  refund : Words → Bool
  checks : Fin n → Trace → Words → Prop

def Authorization.Correct (a : Authorization q) : Prop :=
  ∀ {s t v}, a.checks s t v →
    OwnerRows.Rows directHash (d.ordinarySecret s t) (a.refund v)
      (inputs (t (d.input.cm s - 1))) (q.pending s t)

namespace Authorization

/-- Each exported owner gate uses only one periodic column. -/
def selector (col : Nat) (period : Array Nat) (i : Nat) : Words :=
  fun j => if j = col then (InputCommitment.Selector.mk col period).read i else 0

/-- Both direct AIRs emit the same public key header and seven zero lanes.
The other eight lanes are connected to NK separately in each schedule. -/
theorem publicKey {q r : Words} {sk : Digest} (active : q 1 = 1)
    (tag : OwnerData.Transact.keyTag q r = 0)
    (pad : ∀ i, OwnerData.Transact.padding i q r = 0)
    (link : preimage (inputs r) = sk) :
    OwnerRows.PublicKeyRow (inputs r) sk where
  tag := by
    rw [OwnerData.Transact.keyTag, active, one_mul] at tag
    exact sub_eq_zero.mp tag
  secret := link
  pad := by
    have eq : ∀ i, OwnerData.Transact.padding i q r =
        q 1 * OwnerRows.blind (inputs r) i := by
      intro i; fin_cases i <;> rfl
    funext i
    have h := pad i
    rw [eq, active, one_mul] at h
    exact h

end Authorization

end SealStark.PathSchedule.Schedule
