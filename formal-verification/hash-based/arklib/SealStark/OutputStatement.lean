import SealStark.OutputRows
import SealStark.AcceptedStatements

/-!
# Output commitments in the canonical statement

Every declared output, including a zero-share note, has a commitment
to the common asset and the share amount used by the balance equations.
A packed batch reads exactly the same public words as a direct spend.
-/

namespace SealStark.PathSchedule.Schedule.OutputRows

open DirectRootGate (Trace Words)
open TransactSettlement (outputRow)
open Binding (Opens)
open NoteCommitments (Digest Note commit)
open CalldataField (Byte)
open PackedSettlementDecode (read)

variable {t : Trace} {v : Words} {pv : TransactStatement.Slot}

def All (t : Trace) (v : Words) : Prop :=
  ∀ j : Fin 3, (tx j).Checks transactSlot (outputRow j) t v

/-- The output share gates belong to the same layout checked by the running sum. -/
theorem direct (j : Fin 3) (g : (tx j).Checks transactSlot (outputRow j) t v)
    (stable : AssetRows.Stable transact AssetData.Transact.keep t)
    (bal : Balance.tx.Checks t v) (words : TransactPending.Reads v pv) :
    Opens transactSlot (outputRow j) t (TransactStatement.commitment pv j) := by
  let r := outputRow j
  have member : (r, r+1) ∈ SealPool.ShareRows.transact.inputs ++
      SealPool.ShareRows.transact.outputs := by
    unfold r
    fin_cases j <;> decide
  have range := (bal.range _ member).extract Balance.tx_correct.amount
    (Balance.tx_correct.ranges _ member)
  have cm : TransactStatement.commitment pv j =
      fun i => v (TransactLayout.commitments+8*j.val+i.val) := by
    funext i
    exact (words ⟨TransactLayout.commitments+8*j.val+i.val,
      by change 24 + 8*j.val + i.val < 76; omega⟩).symm
  rw [cm]
  exact g.opens (tx_correct j) transactSlot_correct transact_correct
    stable AssetRows.tx_match range

def Bound (t : Trace) (pv : TransactStatement.Slot) : Prop :=
  Balance.TransactBalance t pv ∧
  TransactStatement.publicAsset pv =
    (if TransactStatement.publicOut pv = 0 then 0 else AssetRows.atRow transactSlot t 0) ∧
  ∀ j, Opens transactSlot (outputRow j) t (TransactStatement.commitment pv j)

theorem bound (g : All t v) (asset : AssetRows.Checks t v) (bal : Balance.tx.Checks t v)
    (words : TransactPending.Reads v pv) : Bound t pv :=
  ⟨Balance.direct bal words, AssetRows.published asset bal words,
    fun j => direct j (g j) asset.stable bal words⟩

theorem packed {n : Nat} (raw : Fin (304 * n) → Byte) (suffix : List Byte)
    (row : Fin n) (limit : n ≤ 16)
    (checked : ∀ (r : Fin n) g j,
      (read (List.ofFn raw ++ suffix) r g j).toNat < KoalaBear.fieldSize)
    (loaded : ∀ j : Fin 76, v j.val = TransactPending.packedWord (List.ofFn raw ++ suffix) row j)
    (g : All t v) (asset : AssetRows.Checks t v) (bal : Balance.tx.Checks t v) :
    BatchStatement.encode (BatchStatement.decode raw) = List.ofFn raw ∧
    Bound t (BatchStatement.decode raw row) := by
  obtain ⟨original, words⟩ := TransactPending.packed_reads raw suffix row limit checked loaded
  exact ⟨original, bound g asset bal words⟩

/-- Consolidation publishes only one output, after its eight nullifiers. -/
theorem consolidation (g : cons.Checks consolidateSlot 57 t v)
    (stable : AssetRows.Stable consolidate AssetData.Consolidate.keep t)
    (bal : Balance.cons.Checks t v) :
    Opens consolidateSlot 57 t (fun i => v (72+i.val)) := by
  have member : (57,46) ∈ SealPool.ShareRows.consolidate.inputs ++
      SealPool.ShareRows.consolidate.outputs := by decide
  have range := (bal.range _ member).extract Balance.cons_correct.amount
    (Balance.cons_correct.ranges _ member)
  exact g.opens cons_correct consolidateSlot_correct consolidate_correct
    stable AssetRows.cons_match range

open SpendOpening.Consolidation in
theorem consolidation_statement {slots : Public} (scope : Nat)
    (g : cons.Checks consolidateSlot 57 t v)
    (stable : AssetRows.Stable consolidate AssetData.Consolidate.keep t)
    (bal : Balance.cons.Checks t v) (read : Reads v slots) :
    Opens consolidateSlot 57 t (statement slots scope).cmOut ∧
      let amounts := fun i k => ShareGates.rep (consolidateSlot.registers t i k)
      SealPool.ShareRows.sideValue .input amounts 0 SealPool.ShareRows.consolidate.rows =
        SealPool.ShareRows.sideValue .output amounts 0 SealPool.ShareRows.consolidate.rows := by
  refine ⟨?_, Balance.consolidation bal⟩
  have cm : (statement slots scope).cmOut = fun i => v (72+i.val) := by
    funext i
    exact (read ⟨ConsolidateLayout.commitment+i.val, by change 72+i.val < 93; omega⟩).symm
  rw [cm]
  exact consolidation g stable bal

end SealStark.PathSchedule.Schedule.OutputRows
