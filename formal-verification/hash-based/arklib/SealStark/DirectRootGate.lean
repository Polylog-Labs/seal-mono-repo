import SealStark.NotePath
import SealStark.TransactRootLane0
import SealStark.ConsolidateRootData

/-!
# Public roots of both direct AIRs

The exporter reads the production symbolic expressions and periodic columns.
This links each final path row to the public root. It does not extract the
remaining path or the trace from a verifier accepting a proof.
-/

namespace SealStark.DirectRootGate

open SealPool NoteCommitments
open ShareGates (F)
open NotePath (PathRows InputRows)

abbrev Trace := Nat → Nat → F
abbrev Words := Nat → F

/-- Each concrete instance below proves activation from its generated schedule
and proves the expression shape by reduction on all eight emitted lanes. -/
structure Layout (n : Nat) where
  row : Fin n → Nat
  selector : Nat
  dummy : Nat
  digest : Nat
  publicStart : Nat
  periodic : Nat → Nat → F
  gate : Fin 8 → Words → Words → Words → F
  active : ∀ slot, periodic selector (row slot) = 1
  separate : ∀ k : Fin 8, digest + k.val ≠ dummy
  equation : ∀ k p t v, gate k p t v =
    p selector * ((1 - t dummy) * (t (digest + k.val) - v (publicStart + k.val)))

open TransactRootLane0 in
def transact : Layout 2 where
  row := inputRootRow
  selector := selectorColumn
  dummy := dummyColumn
  digest := digestColumn
  publicStart := publicColumn
  periodic := periodicAt
  gate := emittedLane
  active := input_selector_active
  separate := by decide
  equation := by intro k p t v; fin_cases k <;> rfl

namespace Consolidate
open ConsolidateRootData

def row (slot : Fin 8) : Nat := rootRows.get slot

def periodic (column atRow : Nat) : ShareGates.F :=
  if column = selectorColumn then (selectorRows[atRow % selectorRows.size]?.getD 0 : Nat)
  else 0

theorem in_trace (slot : Fin 8) : row slot < traceRows := by
  fin_cases slot <;> decide

set_option maxRecDepth 4096 in
/-- The only nonzero value of the entire exported period is a one at offset 45. -/
theorem column (i : Nat) : selectorRows[i % selectorRows.size]?.getD 0 =
    if i % 64 = 45 then 1 else 0 := by
  have period : ∀ j : Fin 64, selectorRows[j.val]?.getD 0 =
      if j.val = 45 then 1 else 0 := by decide
  exact period ⟨i % 64, Nat.mod_lt _ (by decide)⟩

/-- No other row in the 512-row trace activates the exported root column. -/
theorem schedule (i : Fin traceRows) :
    selectorRows[i.val % selectorRows.size]?.getD 0 = 1 ↔ ∃ s, row s = i.val := by
  have offsets : ∀ s : Fin 8, row s = 64*s.val + 45 := by decide
  have h : selectorRows[i.val % selectorRows.size]?.getD 0 = 1 ↔ i.val % 64 = 45 := by
    rw [column]
    split <;> simp [*]
  rw [h]
  constructor
  · intro selected
    have bound : i.val < 512 := i.isLt
    refine ⟨⟨i.val / 64, by omega⟩, ?_⟩
    rw [offsets]
    dsimp
    omega
  · rintro ⟨s, hs⟩
    rw [offsets] at hs
    omega

theorem active (slot : Fin 8) : periodic selectorColumn (row slot) = 1 := by
  have selected : selectorRows[row slot % selectorRows.size]?.getD 0 = 1 :=
    (schedule ⟨row slot, in_trace slot⟩).mpr ⟨slot, rfl⟩
  simp [periodic, selected]

end Consolidate

open ConsolidateRootData in
def consolidate : Layout 8 where
  row := Consolidate.row
  selector := selectorColumn
  dummy := dummyColumn
  digest := digestColumn
  publicStart := publicColumn
  periodic := Consolidate.periodic
  gate := emittedLane
  active := Consolidate.active
  separate := by decide
  equation := by intro k p t v; fin_cases k <;> rfl

namespace Layout

variable {n : Nat} (l : Layout n) (s : Fin n) (t : Trace) (v : Words)

def value : Digest := fun k => t (l.row s) (l.digest + k.val)
def root : Digest := fun k => v (l.publicStart + k.val)
def flag : F := t (l.row s) l.dummy

def checks : Prop := ∀ k, l.gate k (fun c => l.periodic c (l.row s)) (t (l.row s)) v = 0

theorem lane (k : Fin 8) :
    l.gate k (fun c => l.periodic c (l.row s)) (t (l.row s)) v =
    (1 - l.flag s t) * (l.value s t k - l.root v k) := by
  rw [l.equation, l.active, one_mul]
  rfl

/-- A disagreeing lane is possible exactly for a dummy input. -/
theorem checks_iff : l.checks s t v ↔ l.flag s t = 1 ∨ l.value s t = l.root v := by
  simp only [checks, lane, mul_eq_zero, sub_eq_zero, eq_comm (a := (1 : F))]
  constructor
  · intro h
    by_cases dummy : l.flag s t = 1
    · exact .inl dummy
    · exact .inr (funext fun k => (h k).resolve_left dummy)
  · rintro (h | h) k
    · exact .inl h
    · exact .inr (congrFun h k)

theorem reject_changed_lane (enabled : l.flag s t = 0) (k : Fin 8)
    (different : l.value s t k ≠ l.root v k) : ¬l.checks s t v := by
  rw [l.checks_iff, enabled]
  simp [show l.value s t ≠ l.root v from fun e => different (congrFun e k)]

/-- Satisfiability of the exported gates for every public word array, including
nonconstant roots, at every enabled slot simultaneously. -/
theorem witness : ∃ t : Trace, ∀ s, l.flag s t = 0 ∧ l.checks s t v := by
  let t : Trace := fun _ c => if c = l.dummy then 0 else v (l.publicStart + (c - l.digest))
  refine ⟨t, fun s => ⟨by simp [flag, t], (l.checks_iff s t v).mpr (.inr ?_)⟩⟩
  funext k
  simp [value, root, t, l.separate k]

/-- Attach the exported root gate to a path that has no public-root premise. -/
def bind {hash cm r} (path : PathRows hash cm r)
    (dummy : path.dummy = l.flag s t) (last : path.digest = l.value s t)
    (vanish : l.checks s t v) : InputRows hash cm r (l.root v) where
  toPathRows := path
  publicGate := by
    intro k
    rw [dummy, last, ← l.lane]
    exact vanish k

theorem member {hash cm r} (path : PathRows hash cm r)
    (dummy : path.dummy = l.flag s t) (last : path.digest = l.value s t)
    (vanish : l.checks s t v)
    (H : Hash Digest) (node : ∀ a b, H.out (.node a b) = hash (pair a b))
    (enabled : l.flag s t = 0) :
    MemberPath H (l.root v) cm (path.lo.val + 65536*path.hi.val)
      ((path.low ++ path.high).map NotePath.sibling) := by
  apply (l.bind s t v path dummy last vanish).member H node
  change path.dummy ≠ 1
  simp [dummy, enabled]

end Layout

end SealStark.DirectRootGate
