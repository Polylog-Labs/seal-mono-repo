import SealPool.ShareRows

/-!
# Reading the consolidation total as eight amounts and one output

The balance equations sum all 510 rows before the carry row. Select the
active rows by their role in the checked layout. This removes the idle rows
without assuming that their amount registers are zero.
-/

namespace SealPool.ShareRows

open ShareCarries (netValue)

private def selected (side : Role) (start : Nat) : List Role → List Nat
  | [] => []
  | s :: rest =>
    if s = side then start :: selected side (start+1) rest else selected side (start+1) rest

private theorem selected_value (side : Role) (r : Register) (start : Nat) (rows : List Role) :
    sideValue side r start rows =
      ((selected side start rows).map (fun i => netValue (r i) 0 8)).sum := by
  induction rows generalizing start with
  | nil => rfl
  | cons s rest ih =>
    by_cases hit : s = side <;> simp [selected, sideValue, hit, ih]

set_option maxRecDepth 4096 in
set_option maxHeartbeats 800000 in
private theorem input_rows :
    selected .input 0 consolidate.rows = consolidate.inputs.map Prod.fst := by decide

set_option maxRecDepth 4096 in
set_option maxHeartbeats 800000 in
private theorem output_rows : selected .output 0 consolidate.rows = [57] := by decide

theorem consolidated {r : Register}
    (balance : sideValue .input r 0 consolidate.rows = sideValue .output r 0 consolidate.rows) :
    ((consolidate.inputs.map Prod.fst).map (fun i => netValue (r i) 0 8)).sum =
      netValue (r 57) 0 8 := by
  rw [selected_value, selected_value, input_rows, output_rows] at balance
  simpa only [List.map_cons, List.map_nil, List.sum_cons, List.sum_nil, Int.add_zero] using balance

end SealPool.ShareRows
