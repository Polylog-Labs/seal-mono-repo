import SealStark.SlotData
import SealStark.InputOpening

/-!
# Commitment opening and nullifier key gates on the direct rows

The same selectors apply to multiple rows. In particular the transact
share gate uses a signed selector. Check it is one at each input CM row.
Use the key selector and the CM-to-leaf gates from InputCommitmentData.
-/

namespace SealStark.PathSchedule.Schedule

open ShareGates (F)
open DirectRootGate (Trace Words)
open InputCommitment (Selector)
open NoteCommitments (Asset)

variable {n : Nat} {d : Schedule n}

structure Slot (d : Schedule n) where
  first : Selector
  second : Selector
  assetColumn : Nat
  registerColumn : Nat
  scopeColumn : Nat
  noteTag : Words → Words → F
  pad : Words → Words → F
  keyTag : Words → Words → F
  assetLane : Fin 6 → Words → Words → F
  chain : Fin 8 → Words → Words → Words → F
  shareLane : Fin 8 → Words → Words → F
  scopeLane : Fin 5 → Words → Words → Words → F
  forwarding : Fin n → Trace → Prop

namespace Slot

variable (p : Slot d) (s : Fin n)

def registers (t : Trace) : Trace := fun i k => t i (p.registerColumn + k)
def asset (s : Fin n) (t : Trace) : Asset :=
  fun i => t (d.input.cm s - 1) (p.assetColumn + i.val)
def scope (v : Words) : Fin 5 → F := fun i => v (p.scopeColumn + i.val)

def table (i c : Nat) : Nat :=
  if c = p.first.column then p.first.read i
  else if c = p.second.column then p.second.read i
  else 0

def periodic (i : Nat) : Words := fun c => p.table i c

/-- The shape of each emitted gate is checked for every argument, including
rows on which its selector would be zero. Only input rows use activation. -/
structure Correct : Prop where
  firstOn : ∀ a, p.table (d.input.cm a - 1) p.first.column = 1
  secondOn : ∀ a, p.table (d.input.cm a) p.second.column = 1
  tag : ∀ a r, p.noteTag a r = a p.first.column * (r 0 - 0x4e4f5434)
  zero : ∀ a r, p.pad a r = a p.first.column * r 15
  key : ∀ a r, p.keyTag a r =
    a d.input.keySelect.column * (r 0 - (0x4e463034 + r d.input.root.dummy * 0x1400))
  asset : ∀ i a r, p.assetLane i a r =
    a p.first.column * (r (9 + i.val) - r (p.assetColumn + i.val))
  chain : ∀ i a r u, p.chain i a r u =
    a p.first.column * (u i.val - r (148 + i.val))
  share : ∀ i a r, p.shareLane i a r =
    a p.second.column * (r (8 + i.val) - r (p.registerColumn + i.val))
  scope : ∀ i a r v, p.scopeLane i a r v =
    a d.input.keySelect.column * (r (11 + i.val) - v (p.scopeColumn + i.val))
  link : ∀ {j t}, d.input.Checks j t → p.forwarding j t →
    InputCommitment.Link d.input j t (p.registers t (d.input.cm j)) (leaf (t (d.nf j)))

/-- Test the emitted constraints on the same trace and public words as
the path. CM1 uses the next row of the trace, including the copy gate. -/
structure Checks (t : Trace) (v : Words) : Prop where
  note : p.noteTag (p.periodic (d.input.cm s - 1)) (t (d.input.cm s - 1)) = 0
  pad : p.pad (p.periodic (d.input.cm s - 1)) (t (d.input.cm s - 1)) = 0
  asset : ∀ i, p.assetLane i (p.periodic (d.input.cm s - 1)) (t (d.input.cm s - 1)) = 0
  chain : ∀ i, p.chain i (p.periodic (d.input.cm s - 1)) (t (d.input.cm s - 1))
    (t (d.input.cm s - 1 + 1)) = 0
  shares : ∀ i, p.shareLane i (p.periodic (d.input.cm s)) (t (d.input.cm s)) = 0
  key : p.keyTag (d.input.periodic (d.input.key s)) (t (d.input.key s)) = 0
  scope : ∀ i, p.scopeLane i (d.input.periodic (d.input.key s)) (t (d.input.key s)) v = 0
  forward : p.forwarding s t

end Slot

open SlotData.Transact InputCommitmentData.Transact in
def transactSlot : Slot transact where
  first := ⟨firstSelector, firstPeriod⟩
  second := ⟨secondSelector, secondPeriod⟩
  assetColumn := assetColumn
  registerColumn := registerColumn
  scopeColumn := scopeColumn
  noteTag := noteTag
  pad := pad
  keyTag := keyTag
  assetLane := assetLane
  chain := chain
  shareLane := shareLane
  scopeLane := scopeLane
  forwarding := fun j t =>
    let p := transact.input
    (∀ k, dummyShare k (p.periodic (p.cm j)) (t (p.cm j)) = 0) ∧
    (∀ k, forward k (p.periodic (p.cm j)) (t (p.cm j)) (t (p.cm j + 1)) = 0)

set_option maxRecDepth 4096 in
theorem transactSlot_correct : transactSlot.Correct where
  firstOn := by decide
  secondOn := by decide
  tag := by intros; rfl
  zero := by intros; rfl
  key := by intros; rfl
  asset := by intro i a r; fin_cases i <;> rfl
  chain := by intro i a r u; fin_cases i <;> rfl
  share := by intro i a r; fin_cases i <;> rfl
  scope := by intro i a r v; fin_cases i <;> rfl
  link h gates := InputCommitment.transact_link h gates.1 gates.2

open SlotData.Consolidate InputCommitmentData.Consolidate in
def consolidateSlot : Slot consolidate where
  first := ⟨firstSelector, firstPeriod⟩
  second := ⟨secondSelector, secondPeriod⟩
  assetColumn := assetColumn
  registerColumn := registerColumn
  scopeColumn := scopeColumn
  noteTag := noteTag
  pad := pad
  keyTag := keyTag
  assetLane := assetLane
  chain := chain
  shareLane := shareLane
  scopeLane := scopeLane
  forwarding := fun j t =>
    let p := consolidate.input
    (∀ k, dummyShare k (p.periodic (p.cm j)) (t (p.cm j)) = 0) ∧
    (∀ k, forward k (p.periodic (p.cm j)) (t (p.cm j)) (t (p.cm j + 1)) = 0) ∧
    (∀ k, registerToLeaf k (p.periodic (p.key j)) (t (p.key j)) (t (p.key j + 1)) = 0)

set_option maxRecDepth 4096 in
theorem consolidateSlot_correct : consolidateSlot.Correct where
  firstOn := by decide
  secondOn := by decide
  tag := by intros; rfl
  zero := by intros; rfl
  key := by intros; rfl
  asset := by intro i a r; fin_cases i <;> rfl
  chain := by intro i a r u; fin_cases i <;> rfl
  share := by intro i a r; fin_cases i <;> rfl
  scope := by intro i a r v; fin_cases i <;> rfl
  link h gates := InputCommitment.consolidate_link h gates.1 gates.2.1 gates.2.2

end SealStark.PathSchedule.Schedule
