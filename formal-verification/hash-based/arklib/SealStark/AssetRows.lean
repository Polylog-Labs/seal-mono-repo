import SealStark.AssetData
import SealStark.BalanceStatement
import SealStark.SpendOpening

/-!
# One asset per trace

Tie the asset read by each note opening to the constant columns of
the same trace. Only transitions up to the final row are needed.
At row 136, use the public payout to decide whether to reveal it.
-/

namespace SealStark.PathSchedule.Schedule.AssetRows

open DirectRootGate (Trace Words)
open ShareGates (F)
open NoteCommitments (Asset)
open InputCommitment (Selector)

variable {n : Nat} {d : Schedule n} {p : Slot d}
    {t : Trace} {v : Words} {pv : TransactStatement.Slot}

def atRow (p : Slot d) (t : Trace) (r : Nat) : Asset :=
  fun i => t r (p.assetColumn + i.val)

abbrev Keep := Fin 6 → F → Words → Words → F

def Stable (d : Schedule n) (keep : Keep) (t : Trace) : Prop :=
  ∀ r, r+1 < d.input.rows → ∀ i, keep i (d.transition r) (t r) (t (r+1)) = 0

def Matches (p : Slot d) (keep : Keep) : Prop :=
  ∀ i f a b, keep i f a b =
    f * (b (p.assetColumn + i.val) - a (p.assetColumn + i.val))

theorem Stable.same {keep : Keep} (h : Stable d keep t)
    (domain : d.Correct) (eq : Matches p keep)
    (r : Nat) (bound : r < d.input.rows) : atRow p t r = atRow p t 0 := by
  induction r with
  | zero => rfl
  | succ r ih =>
    rw [← ih (by omega)]
    funext i
    have step := h r bound i
    rw [eq] at step
    exact sub_eq_zero.mp ((mul_eq_zero.mp step).resolve_left (d.transition_ne domain bound))

theorem tx_match : Matches transactSlot AssetData.Transact.keep := by
  intro i f a b
  fin_cases i <;> rfl

theorem cons_match : Matches consolidateSlot AssetData.Consolidate.keep := by
  intro i f a b
  fin_cases i <;> rfl

theorem transact_input (h : Stable transact AssetData.Transact.keep t) (s : Fin 2) :
    transactSlot.asset s t = atRow transactSlot t 0 :=
  h.same transact_correct tx_match (transact.input.cm s - 1) (by fin_cases s <;> decide)

theorem consolidate_input (h : Stable consolidate AssetData.Consolidate.keep t) (s : Fin 8) :
    consolidateSlot.asset s t = atRow consolidateSlot t 0 :=
  h.same consolidate_correct cons_match (consolidate.input.cm s - 1) (by fin_cases s <;> decide)

open AssetData.Transact in
def column : Selector := ⟨selector, period⟩

def weights : Words := fun i => if i = column.column then column.read 136 else 0

open AssetData.Transact in
structure Checks (t : Trace) (v : Words) : Prop where
  stable : Stable transact keep t
  test : AssetData.Transact.test weights (t 136) v = 0
  witness : AssetData.Transact.witness weights (t 136) v = 0
  publish : ∀ i, AssetData.Transact.publish i weights (t 136) v = 0

end SealStark.PathSchedule.Schedule.AssetRows
