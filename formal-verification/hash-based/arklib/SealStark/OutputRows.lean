import SealStark.OutputData
import SealStark.AssetStatement
import SealStark.TransactSettlement

/-!
# The two commitment rows of an output

Check the shape of the first Poseidon input, the copy into the second,
the second input's share limbs and the public digest. The selector for
the share limbs on transact outputs is negative one in KoalaBear.
The proof needs only that it is nonzero.
-/

namespace SealStark.PathSchedule.Schedule.OutputRows

open DirectRootGate (Trace Words)
open ShareGates (F rep)
open InputCommitment (Selector)
open NoteCommitments (Asset Note Digest commit)
open PermutationRows (digest inputs)
open SparseRounds.Direct (profile)

variable {n : Nat} {d : Schedule n} {p : Slot d}
  {t : Trace} {v : Words} {row start offset : Nat}

structure Binding where
  selector : Selector
  gate : Fin 8 → Words → Words → Words → F

namespace Binding

variable (b : Binding)

def periodic (r : Nat) : Words := fun c =>
  if c = b.selector.column then b.selector.read r else 0

structure Correct (p : Slot d) (r base : Nat) : Prop where
  positive : 1 ≤ r
  bound : r < d.input.rows
  first : p.table (r-1) p.first.column = 1
  shares : (p.table r p.second.column : F) ≠ 0
  active : b.selector.read r = 1
  publish : ∀ i q a v, b.gate i q a v =
    q b.selector.column * (a (148+i.val) - v (base+i.val))

structure Checks (p : Slot d) (r : Nat) (t : Trace) (v : Words) : Prop where
  first : profile.Checks (t (r-1))
  second : profile.Checks (t r)
  tag : p.noteTag (p.periodic (r-1)) (t (r-1)) = 0
  pad : p.pad (p.periodic (r-1)) (t (r-1)) = 0
  asset : ∀ i, p.assetLane i (p.periodic (r-1)) (t (r-1)) = 0
  chain : ∀ i, p.chain i (p.periodic (r-1)) (t (r-1)) (t (r-1+1)) = 0
  shares : ∀ i, p.shareLane i (p.periodic r) (t r) = 0
  publish : ∀ i, b.gate i (b.periodic r) (t r) v = 0

variable {b}

theorem Checks.rows (g : b.Checks p row t v) (on : b.Correct p row offset)
    (ok : p.Correct) :
    NoteCommitments.Rows directHash (inputs (t (row-1))) (inputs (t row))
      (p.registers t row) (AssetRows.atRow p t (row-1)) where
  tag := by
    have eq := g.tag
    rw [ok.tag, Slot.periodic, on.first, Nat.cast_one, one_mul] at eq
    exact sub_eq_zero.mp eq
  assetLane i := by
    have eq := g.asset i
    rw [ok.asset, Slot.periodic, on.first, Nat.cast_one, one_mul] at eq
    exact sub_eq_zero.mp eq
  pad := by
    have eq := g.pad
    rw [ok.zero, Slot.periodic, on.first, Nat.cast_one, one_mul] at eq
    exact eq
  chain := by
    have hash : digest (t (row-1)) = directHash (inputs (t (row-1))) :=
      SparseRounds.Direct.digest g.first
    rw [← hash]
    funext i
    have eq := g.chain i
    rw [ok.chain, Slot.periodic, on.first, Nat.cast_one, one_mul,
      Nat.sub_add_cancel on.positive] at eq
    exact sub_eq_zero.mp eq
  amountLane := by
    funext i
    have eq := g.shares i
    rw [ok.share, Slot.periodic] at eq
    exact sub_eq_zero.mp ((mul_eq_zero.mp eq).resolve_left on.shares)

theorem Checks.published (g : b.Checks p row t v) (on : b.Correct p row offset) :
    directHash (inputs (t row)) = fun i => v (offset+i.val) := by
  have hash : digest (t row) = directHash (inputs (t row)) :=
    SparseRounds.Direct.digest g.second
  rw [← hash]
  funext i
  have eq := g.publish i
  have active : b.periodic row b.selector.column = 1 := by simp [periodic, on.active]
  rw [on.publish, active, one_mul] at eq
  exact sub_eq_zero.mp eq

/-- The public digest opens to the exact integer used at this output row. -/
def Opens (p : Slot d) (r : Nat) (t : Trace) (cm : Digest) : Prop :=
  ∃ x : Note, x.asset = AssetRows.atRow p t 0 ∧
    x.pre = NoteCommitments.preimage (inputs (t (r-1))) ∧
    (x.shares.val : Int) = SealPool.ShareCarries.netValue (fun k => rep (p.registers t r k)) 0 8 ∧
    commit directHash x = cm

theorem Checks.opens (g : b.Checks p row t v) (on : b.Correct p row offset)
    (ok : p.Correct) (domain : d.Correct) {keep : AssetRows.Keep}
    (stable : AssetRows.Stable d keep t) (eq : AssetRows.Matches p keep)
    (range : ShareGates.AmountGates (p.registers t) t row start) :
    Opens p row t (fun i => v (offset+i.val)) := by
  obtain ⟨x, asset, pre, shares, _, cm⟩ := NoteCommitments.opens range (g.rows on ok)
  exact ⟨x, asset.trans (stable.same domain eq (row-1) (by have := on.bound; omega)),
    pre, shares, cm.trans (g.published on)⟩

end Binding

open OutputData.Transact0 in
def first : Binding := ⟨⟨selector, period⟩, publish⟩
open OutputData.Transact1 in
def second : Binding := ⟨⟨selector, period⟩, publish⟩
open OutputData.Transact2 in
def third : Binding := ⟨⟨selector, period⟩, publish⟩
open OutputData.Consolidate in
def cons : Binding := ⟨⟨selector, period⟩, publish⟩

def tx (j : Fin 3) : Binding := ![first, second, third] j

set_option maxRecDepth 4096 in
theorem tx_correct (j : Fin 3) :
    (tx j).Correct transactSlot (TransactSettlement.outputRow j)
      (TransactLayout.commitments+8*j.val) where
  positive := by unfold TransactSettlement.outputRow; omega
  bound := by fin_cases j <;> decide
  first := by fin_cases j <;> decide
  shares := by fin_cases j <;> decide
  active := by fin_cases j <;> decide
  publish := by intro i q a v; fin_cases j <;> fin_cases i <;> rfl

set_option maxRecDepth 4096 in
theorem cons_correct : cons.Correct consolidateSlot 57 72 where
  positive := by decide
  bound := by decide
  first := by decide
  shares := by decide
  active := by decide
  publish := by intro i q a v; fin_cases i <;> rfl

end SealStark.PathSchedule.Schedule.OutputRows
