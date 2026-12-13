import SealStark.AmountData
import SealStark.SlotProfile

/-!
# From the emitted range equations to the input amount

Transact holds the commitment's eight share limbs until the first range
row. Consolidation checks the range first, then holds the result from
the eighth rotation to the commitment. In both cases the bit lanes are
the first sixteen columns of the same trace as the commitment.
-/

namespace SealStark.PathSchedule.Schedule

open ShareGates (F)
open DirectRootGate (Trace Words)
open InputCommitment (Selector)

variable {n : Nat} {d : Schedule n} {p : Slot d}

structure Amount (p : Slot d) where
  start : Fin n → Nat
  rangeSel : Selector
  keepSel : Selector
  bitGate : Fin 16 → Words → Words → F
  limb : Words → Words → F
  rotate : Fin 8 → Words → Words → Words → F
  hold : Fin 8 → Words → Words → Words → F

namespace Amount

variable (a : Amount p) (s : Fin n)

def table (i c : Nat) : Nat :=
  if c = a.rangeSel.column then a.rangeSel.read i
  else if c = a.keepSel.column then a.keepSel.read i
  else 0

def periodic (i : Nat) : Words := fun c => a.table i c

/-- The interval of transitions on which the register does not rotate. -/
def beginHold := min (d.input.cm s) (a.start s + 8)
def endHold := max (d.input.cm s) (a.start s)

structure Correct : Prop where
  bounds : ∀ b, max (a.start b + 8) (a.endHold b) < d.input.rows
  order : ∀ b, d.input.cm b ≤ a.start b ∨ a.start b + 8 ≤ d.input.cm b
  rangeOn : ∀ b, ∀ i : Fin 8, a.table (a.start b + i.val) a.rangeSel.column = 1
  keepOn : ∀ b, ∀ i : Fin (a.endHold b - a.beginHold b),
    a.table (a.beginHold b + i.val) a.keepSel.column = 1
  bit : ∀ j q r, a.bitGate j q r = q a.rangeSel.column * (r j.val * (r j.val - 1))
  value : ∀ q r, a.limb q r =
    q a.rangeSel.column * (ShareGates.word r 16 - r p.registerColumn)
  rotation : ∀ k q r u, a.rotate k q r u = q a.rangeSel.column *
    (u (p.registerColumn + k.val) - r (p.registerColumn + (k.val + 1) % 8))
  copy : ∀ k q r u, a.hold k q r u = q a.keepSel.column *
    (u (p.registerColumn + k.val) - r (p.registerColumn + k.val))

/-- Only vanishing of the Rust expressions on the indicated rows. -/
structure Checks (t : Trace) : Prop where
  bit : ∀ i : Fin 8, ∀ j, let row := a.start s + i.val
    a.bitGate j (a.periodic row) (t row) = 0
  limb : ∀ i : Fin 8, let row := a.start s + i.val
    a.limb (a.periodic row) (t row) = 0
  rotate : ∀ i : Fin 8, ∀ k, let row := a.start s + i.val
    a.rotate k (a.periodic row) (t row) (t (row+1)) = 0
  hold : ∀ i, a.beginHold s ≤ i → i < a.endHold s → ∀ k,
    a.hold k (a.periodic i) (t i) (t (i+1)) = 0

variable {a s} {t : Trace}

private theorem range_active (ok : a.Correct) {i : Nat} (hi : i < 8) :
    a.periodic (a.start s + i) a.rangeSel.column = 1 := by
  rw [periodic, ok.rangeOn s ⟨i, hi⟩, Nat.cast_one]

private theorem held (ok : a.Correct) (h : a.Checks s t)
    {i : Nat} (lo : a.beginHold s ≤ i) (hi : i < a.endHold s) (k : Nat) (hk : k < 8) :
    p.registers t (i+1) k = p.registers t i k := by
  have active := ok.keepOn s ⟨i - a.beginHold s, by omega⟩
  simp only [Nat.add_sub_of_le lo] at active
  have eq := h.hold i lo hi ⟨k, hk⟩
  rw [ok.copy, periodic, active, Nat.cast_one, one_mul] at eq
  exact sub_eq_zero.mp eq

theorem Checks.gates (h : a.Checks s t) (ok : a.Correct) :
    ShareGates.AmountGates (p.registers t) t (d.input.cm s) (a.start s) where
  boolean i hi j hj := by
    have eq := h.bit ⟨i, hi⟩ ⟨j, hj⟩
    dsimp only at eq
    rw [ok.bit, range_active ok hi, one_mul] at eq
    exact eq
  first i hi := by
    have eq := h.limb ⟨i, hi⟩
    dsimp only at eq
    rw [ok.value, range_active ok hi, one_mul] at eq
    exact (sub_eq_zero.mp eq).symm
  rotate i hi k hk := by
    have eq := h.rotate ⟨i, hi⟩ ⟨k, hk⟩
    dsimp only at eq
    rw [ok.rotation, range_active ok hi, one_mul] at eq
    exact sub_eq_zero.mp eq
  keep := by
    rcases ok.order s with le | le
    · exact Or.inl ⟨le, fun i lo hi => held ok h
        (le_trans (min_le_left _ _) lo) (lt_of_lt_of_le hi (le_max_right _ _))⟩
    · exact Or.inr ⟨le, fun i lo hi => held ok h
        (le_trans (min_le_right _ _) lo) (lt_of_lt_of_le hi (le_max_left _ _))⟩

end Amount

private theorem expand_word (r : Words) :
    ShareGates.word r 16 = r 0 + r 1 * 2 + r 2 * 4 + r 3 * 8 +
      r 4 * 16 + r 5 * 32 + r 6 * 64 + r 7 * 128 +
      r 8 * 256 + r 9 * 512 + r 10 * 1024 + r 11 * 2048 +
      r 12 * 4096 + r 13 * 8192 + r 14 * 16384 + r 15 * 32768 := by
  simp only [ShareGates.word, Nat.reduceAdd]
  ring

open AmountData.Transact in
def transactAmount : Amount transactSlot where
  start := starts.get
  rangeSel := ⟨rangeSelector, rangePeriod⟩
  keepSel := ⟨keepSelector, keepPeriod⟩
  bitGate := bitGate
  limb := limb
  rotate := rotate
  hold := hold

set_option maxRecDepth 4096 in
theorem transactAmount_correct : transactAmount.Correct where
  bounds := by decide
  order := by decide
  rangeOn := by decide
  keepOn := by decide
  bit := by intro j q r; fin_cases j <;> rfl
  value := by intro q r; rw [expand_word]; rfl
  rotation := by intro k q r u; fin_cases k <;> rfl
  copy := by intro k q r u; fin_cases k <;> rfl

open AmountData.Consolidate in
def consolidateAmount : Amount consolidateSlot where
  start := starts.get
  rangeSel := ⟨rangeSelector, rangePeriod⟩
  keepSel := ⟨keepSelector, keepPeriod⟩
  bitGate := bitGate
  limb := limb
  rotate := rotate
  hold := hold

set_option maxRecDepth 4096 in
theorem consolidateAmount_correct : consolidateAmount.Correct where
  bounds := by decide
  order := by decide
  rangeOn := by decide
  keepOn := by decide
  bit := by intro j q r; fin_cases j <;> rfl
  value := by intro q r; rw [expand_word]; rfl
  rotation := by intro k q r u; fin_cases k <;> rfl
  copy := by intro k q r u; fin_cases k <;> rfl

end SealStark.PathSchedule.Schedule
