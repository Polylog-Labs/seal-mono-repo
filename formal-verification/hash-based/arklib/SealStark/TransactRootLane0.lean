import SealStark.TransactRootLane0Data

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

end SealStark.TransactRootLane0
