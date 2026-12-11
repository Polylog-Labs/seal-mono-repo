import SealStark.TransactRootLane0Data
import Mathlib.Tactic.FinCases

namespace SealStark.TransactRootLane0

/-- The release selector's evaluation on the trace domain for this constraint. -/
def periodicAt (column row : Nat) : F :=
  if column = selectorColumn then (selectorRows[row % selectorRows.size]?.getD 0 : Nat) else 0

set_option maxRecDepth 2048 in
theorem selector_active : periodicAt selectorColumn rootRow = 1 := by
  have entry : selectorRows[rootRow % selectorRows.size]?.getD 0 = 1 := by decide
  simp [periodicAt, entry]

/-- On the first input's root row, the emitted lane-zero equation binds the
digest to the public root when the witness's dummy register is zero. -/
theorem enabled_lane0 (trace : Nat → Nat → F) (pv : Nat → F)
    (enabled : trace rootRow dummyColumn = 0)
    (vanishes : emitted (fun column => periodicAt column rootRow) (trace rootRow) pv = 0) :
    trace rootRow digestColumn = pv publicColumn := by
  apply sub_eq_zero.mp
  have active := selector_active
  unfold selectorColumn at active
  unfold dummyColumn at enabled
  simpa [emitted, active, enabled, digestColumn, publicColumn] using vanishes

/-- Both input paths finish on a row selected by the emitted root column. -/
def inputRootRow (slot : Fin 2) : Nat := if slot.val = 0 then rootRow else secondRootRow

set_option maxRecDepth 2048 in
theorem input_selector_active (slot : Fin 2) : periodicAt selectorColumn (inputRootRow slot) = 1 := by
  have entry : selectorRows[inputRootRow slot % selectorRows.size]?.getD 0 = 1 := by
    fin_cases slot <;> decide
  simp [periodicAt, entry]

/-- The vanishing production gate identifies every lane with its public root word for either enabled input. -/
theorem enabled_root_lane (slot : Fin 2) (lane : Fin 8) (trace : Nat → Nat → F) (pv : Nat → F)
    (enabled : trace (inputRootRow slot) dummyColumn = 0)
    (vanishes : emittedLane lane (fun column => periodicAt column (inputRootRow slot))
      (trace (inputRootRow slot)) pv = 0) :
    trace (inputRootRow slot) (digestColumn + lane.val) = pv (publicColumn + lane.val) := by
  have equation : ∀ (periodic row publicWords : Nat → F),
      emittedLane lane periodic row publicWords = periodic selectorColumn *
        ((1 - row dummyColumn) * (row (digestColumn + lane.val) - publicWords (publicColumn + lane.val))) := by
    intro periodic row publicWords
    fin_cases lane <;> rfl
  rw [equation, input_selector_active, enabled] at vanishes
  exact sub_eq_zero.mp (by simpa using vanishes)

end SealStark.TransactRootLane0
