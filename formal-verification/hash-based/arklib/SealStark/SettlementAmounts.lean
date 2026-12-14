import SealStark.OutputStatement

/-!
# Build the amount witness used by the settlement theorem

Use one trace and one public statement. The commitment equations apply
to both input rows, even if a slot is dummy. Neither an enabled flag nor
a pre-existing opening for an output is needed to build AmountRows.
-/

namespace SealStark.PathSchedule.Schedule.OutputRows

open DirectRootGate (Trace Words)
open PermutationRows (inputs)
open TransactSettlement (outputRow AmountRows)
open NoteCommitments (Rows)
open SealPool.ShareRows (AmountLayout)

variable {t : Trace} {v : Words} {pv : TransactStatement.Slot}

/-- All input commitment rows, independently of whether the note is spent. -/
structure InputChecks (t : Trace) (v : Words) : Prop where
  sparse : ∀ i, transact.SparseChecks i t
  slot : ∀ i, transactSlot.Checks i t v

structure Checks (t : Trace) (v : Words) : Prop where
  input : InputChecks t v
  output : All t v
  asset : AssetRows.Checks t v
  balance : Balance.tx.Checks t v

private theorem active {r : Nat} (on : SealPool.ShareRows.transact.role r ≠ .idle) :
    (∃ i, r = transact.input.cm i) ∨ (∃ j, r = outputRow j) := by
  have mem : r = 6 ∨ r = 54 ∨ r = 97 ∨ r = 107 ∨ r = 117 := by
    by_contra bad
    simp only [not_or] at bad
    exact on (by simp [AmountLayout.role, SealPool.ShareRows.transact, bad.1, bad.2.1,
      bad.2.2.1, bad.2.2.2.1, bad.2.2.2.2])
  rcases mem with h|h|h|h|h
  · exact Or.inl ⟨0,h⟩
  · exact Or.inl ⟨1,h⟩
  · exact Or.inr ⟨0,h⟩
  · exact Or.inr ⟨1,h⟩
  · exact Or.inr ⟨2,h⟩

theorem Checks.commitments (g : Checks t v) {r : Nat}
    (on : SealPool.ShareRows.transact.role r ≠ .idle) :
    Rows directHash (inputs (t (r-1))) (inputs (t r))
      (transactSlot.registers t r) (AssetRows.atRow transactSlot t 0) := by
  rcases active on with ⟨i, rfl⟩|⟨j, rfl⟩
  · rw [← AssetRows.transact_input g.asset.stable i]
    exact (g.input.sparse i).note transact_disjoint
      ((g.input.slot i).opening transactSlot_correct)
  · have atRow := g.asset.stable.same transact_correct AssetRows.tx_match
      (outputRow j-1) (by have := (tx_correct j).bound; omega)
    rw [← atRow]
    exact (g.output j).rows (tx_correct j) transactSlot_correct

/-- Replace the settlement model's separate amount and commitment premises
with vanishing equations on a single trace. -/
def Checks.amounts (g : Checks t v) (words : TransactPending.Reads v pv) :
    AmountRows directHash pv where
  shares := transactSlot.registers t
  accumulator := Balance.tx.running t
  bits := t
  cm1 r := inputs (t (r-1))
  cm r := inputs (t r)
  asset := AssetRows.atRow transactSlot t 0
  range r s mem := (g.balance.range (r,s) mem).extract Balance.tx_correct.amount
    (Balance.tx_correct.ranges _ mem)
  commitments _ on := g.commitments on
  publicCommitment j := by
    rw [(g.output j).published (tx_correct j)]
    funext i
    exact words ⟨TransactLayout.commitments+8*j.val+i.val,
      by change 24 + 8*j.val + i.val < 76; omega⟩
  payout k hk := by
    rw [← Balance.paid_lane words hk]
    exact g.balance.paid Balance.tx_correct hk
  payoutRange := (g.balance.publicRange 127 rfl).extract Balance.tx_correct.amount
    (Balance.tx_correct.publicRange 127 rfl)
  payoutFlag := t 136 14
  payoutInverse := t 136 15
  flagTest := (AssetRows.gates g.asset words).test
  flagWitness := (AssetRows.gates g.asset words).witness
  assetGate := (AssetRows.gates g.asset words).asset
  initial := g.balance.zero Balance.tx_correct
  accumulate := g.balance.accumulate Balance.tx_correct
  carryBits := g.balance.carryBits Balance.tx_correct
  carry k hk := by
    rw [← Balance.paid_lane words hk]
    exact g.balance.finalCarry Balance.tx_correct k hk

theorem Checks.settled (g : Checks t v) (words : TransactPending.Reads v pv) (j : Fin 3) :
    let a := g.amounts words
    (a.outputs (outputRow j)).asset = AssetRows.atRow transactSlot t 0 ∧
      NoteCommitments.commit directHash (a.outputs (outputRow j)) =
        TransactStatement.commitment pv j :=
  (g.amounts words).outputs_settled j

end SealStark.PathSchedule.Schedule.OutputRows
