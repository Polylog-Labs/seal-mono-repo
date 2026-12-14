import SealStark.AmountProfile
import SealStark.BalanceData
import SealStark.TransactStatement

/-!
# Share conservation from the emitted balance gates

All reads are from one trace. The range argument applies to output notes
and the public payout too. The accumulator uses the transition polynomial,
including on idle rows. The final 21 bits straddle two rows.
-/

namespace SealStark.PathSchedule.Schedule.Balance

open SealPool.ShareRows (AmountLayout sideValue)
open DirectRootGate (Trace Words)
open InputCommitment (Selector)
open ShareGates (F rep carryLane signed)

variable {n : Nat} {d : Schedule n} {p : Slot d}
    {a : Amount p} {l : AmountLayout}

structure Profile (a : Amount p) (l : AmountLayout) where
  accumulator : Nat
  cons : Selector
  weights : Nat → Words
  paid : Words → Words
  initial : Fin 8 → F → Words → F
  step : Fin 8 → F → Words → Words → Words → F
  bit : Fin 21 → Words → Words → Words → F
  gate : Fin 8 → Words → Words → Words → Words → F
  payout : Fin 8 → Words → Words → Words → F

namespace Profile

variable (b : Profile a l)

def running (t : Trace) : Trace := fun i k => t i (b.accumulator + k)

def finalRow : Words := fun c =>
  if c = b.cons.column then b.cons.read l.carryRow else 0

/-- At the first subgroup point the first-row selector equals the unnormalized size. -/
def first (rows : Nat) : F := ∑ j ∈ Finset.range rows, (1 : F) ^ j

/-- Only equations on the indicated rows. No balance, range or carry
property is required as a premise. -/
structure Checks (t : Trace) (v : Words) : Prop where
  range : ∀ r ∈ l.inputs ++ l.outputs, a.RowChecks r.1 r.2 t
  publicRange : ∀ start, l.publicRange = some start → a.RowChecks l.carryRow start t
  initial : ∀ k, b.initial k (first d.input.rows) (t 0) = 0
  step : ∀ i < l.carryRow, ∀ k,
    b.step k (d.transition i) (b.weights i) (t i) (t (i+1)) = 0
  bit : ∀ j, b.bit j b.finalRow (t l.carryRow) (t (l.carryRow+1)) = 0
  gate : ∀ k, b.gate k b.finalRow (t l.carryRow) (t (l.carryRow+1)) v = 0
  payout : ∀ k, b.payout k b.finalRow (t l.carryRow) v = 0

/-- A profile check is independent of the supplied trace and statement. -/
structure Correct : Prop where
  shape : l = SealPool.ShareRows.transact ∨ l = SealPool.ShareRows.consolidate
  domain : d.Correct
  amount : a.Correct
  ranges : ∀ r ∈ l.inputs ++ l.outputs, a.Active r.1 r.2
  publicRange : ∀ start, l.publicRange = some start → a.Active l.carryRow start
  bounds : l.carryRow + 1 < d.input.rows
  on : b.cons.read l.carryRow = 1
  first_ne : first d.input.rows ≠ 0
  initial : ∀ k f r, b.initial k f r = f * r (b.accumulator + k.val)
  step : ∀ i : Fin l.carryRow, ∀ k f r u,
    b.step k f (b.weights i.val) r u =
      f * (u (b.accumulator + k.val) -
        (r (b.accumulator + k.val) + signed (l.role i.val) (r (p.registerColumn + k.val))))
  bit : ∀ (i : Fin 7) (j : Fin 3) q (t : Trace),
    let x := carryLane l t i.val j.val
    b.bit ⟨3*i.val + j.val, by omega⟩ q (t l.carryRow) (t (l.carryRow+1)) =
      q b.cons.column * (x * (x - 1))
  gate : ∀ (k : Fin 8) q (t : Trace) v,
    b.gate k q (t l.carryRow) (t (l.carryRow+1)) v =
      q b.cons.column * ((b.running t l.carryRow k.val - b.paid v k.val + ShareGates.carry l t k.val)
        - 65536 * ShareGates.carry l t (k.val+1))
  payout : ∀ k q r v, q b.cons.column = 1 → b.payout k q r v = 0 →
    b.paid v k.val = if l.publicRange.isSome then r (p.registerColumn + k.val) else 0

variable {b} {t : Trace} {v : Words}

theorem Correct.active (ok : b.Correct) : b.finalRow b.cons.column = 1 := by
  simp [finalRow, ok.on]

theorem Checks.paid (h : b.Checks t v) (ok : b.Correct) {k : Nat} (hk : k < 8) :
    b.paid v k = if l.publicRange.isSome then p.registers t l.carryRow k else 0 :=
  ok.payout ⟨k, hk⟩ _ _ _ ok.active (h.payout _)

theorem Checks.zero (h : b.Checks t v) (ok : b.Correct) :
    ∀ k < 8, b.running t 0 k = 0 := by
  intro k hk
  have eq := h.initial ⟨k,hk⟩
  rw [ok.initial] at eq
  exact (mul_eq_zero.mp eq).resolve_left ok.first_ne

theorem Checks.accumulate (h : b.Checks t v) (ok : b.Correct) :
    ∀ i < l.carryRow, ∀ k < 8, b.running t (i+1) k =
      b.running t i k + signed (l.role i) (p.registers t i k) := by
  intro i hi k hk
  have eq := h.step i hi ⟨k,hk⟩
  rw [ok.step ⟨i,hi⟩] at eq
  exact sub_eq_zero.mp ((mul_eq_zero.mp eq).resolve_left
    (d.transition_ne ok.domain (lt_trans (Nat.succ_lt_succ hi) ok.bounds)))

theorem Checks.carryBits (h : b.Checks t v) (ok : b.Correct) :
    ∀ i < 7, ∀ j < 3, carryLane l t i j * (carryLane l t i j - 1) = 0 := by
  intro i hi j hj
  have eq := h.bit ⟨3*i+j, by omega⟩
  rw [ok.bit ⟨i,hi⟩ ⟨j,hj⟩, ok.active, one_mul] at eq
  exact eq

theorem Checks.finalCarry (h : b.Checks t v) (ok : b.Correct) :
    ∀ k < 8, b.running t l.carryRow k - b.paid v k + ShareGates.carry l t k =
      65536 * ShareGates.carry l t (k+1) := by
  intro k hk
  have eq := h.gate ⟨k,hk⟩
  rw [ok.gate, ok.active, one_mul] at eq
  exact sub_eq_zero.mp eq

/-- This is an equality over the integers, with no wraparound in the sum
of the inputs or outputs. It concerns register values, before binding to
the committed notes and the ledger. -/
theorem Checks.conservation (h : b.Checks t v) (ok : b.Correct) :
    sideValue .input (fun i k => rep (p.registers t i k)) 0 l.rows =
      sideValue .output (fun i k => rep (p.registers t i k)) 0 l.rows +
        (NoteCommitments.amount (b.paid v) : Int) := by
  rw [← NoteCommitments.netValue_eq]
  refine ShareGates.conservation l ok.shape (p.registers t) (b.running t) t (b.paid v)
    (fun r s mem => (h.range (r,s) mem).extract ok.amount (ok.ranges _ mem))
    (fun _ hk => h.paid ok hk)
    (fun s hs => (h.publicRange s hs).extract ok.amount (ok.publicRange s hs))
    (h.zero ok) (h.accumulate ok) (h.carryBits ok) (h.finalCarry ok)

end Profile

end SealStark.PathSchedule.Schedule.Balance
