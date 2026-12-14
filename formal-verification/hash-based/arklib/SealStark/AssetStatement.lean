import SealStark.AssetRows

/-!
# The public asset is the asset of an opened input

The public asset is zero for a zero payout. For other payouts, it
agrees with the private columns. A positive payout cannot name a
different asset than an input opened on the same trace.
-/

namespace SealStark.PathSchedule.Schedule.AssetRows

open CalldataField (Byte)
open PackedSettlementDecode (read)
open DirectRootGate (Trace Words)
open ShareGates (F)
open NoteCommitments (Asset Digest pair)
open SpendOpening (Extracted)

variable {t : Trace} {v : Words} {pv : TransactStatement.Slot}

/-- A sum in the field. The payout range proof prevents this sum from
wrapping to zero for a positive decoded integer. -/
private def sum (v : Words) : F :=
  ∑ j : Fin 8, v (TransactLayout.payout + j.val)

private theorem sum_eq (read : TransactPending.Reads v pv) :
    sum v = TransactStatement.payoutSum pv := by
  refine Finset.sum_congr rfl ?_
  intro j _
  rw [TransactStatement.paid, dite_eq_left j.isLt]
  exact read ⟨TransactLayout.payout + j.val, by change 54 + j.val < 76; omega⟩

set_option maxRecDepth 4096 in
private theorem active : weights column.column = 1 := by
  have value : column.read 136 = 1 := by decide
  simp [weights, value]

private theorem test_eq (periodic r v : Words) :
    AssetData.Transact.test periodic r v =
      periodic column.column * (sum v * (1 - r 14)) := by
  simp [AssetData.Transact.test, sum, Fin.sum_univ_succ, column,
    TransactLayout.payout, add_assoc]

private theorem witness_eq (periodic r v : Words) :
    AssetData.Transact.witness periodic r v =
      periodic column.column * (r 14 - sum v * r 15) := by
  simp [AssetData.Transact.witness, sum, Fin.sum_univ_succ, column,
    TransactLayout.payout, add_assoc]

private theorem publish_eq (i : Fin 6) (periodic : Words) (t : Trace) (v : Words) :
    AssetData.Transact.publish i periodic (t 136) v =
      periodic column.column *
        (v (TransactLayout.asset+i.val) - t 136 14 * atRow transactSlot t 136 i) := by
  fin_cases i <;> rfl

structure Payout (t : Trace) (pv : TransactStatement.Slot) : Prop where
  test : TransactStatement.payoutSum pv * (1 - t 136 14) = 0
  witness : t 136 14 = TransactStatement.payoutSum pv * t 136 15
  asset : ∀ i, TransactStatement.publicAsset pv i = t 136 14 * atRow transactSlot t 0 i

theorem gates (h : Checks t v) (read : TransactPending.Reads v pv) :
    Payout t pv := by
  have same := h.stable.same transact_correct tx_match 136 (by decide)
  constructor
  · have gate := h.test
    rw [test_eq, active, one_mul, sum_eq read] at gate
    exact gate
  · have gate := h.witness
    rw [witness_eq, active, one_mul, sum_eq read] at gate
    exact sub_eq_zero.mp gate
  · intro i
    have gate := h.publish i
    rw [publish_eq, active, one_mul, same] at gate
    have asset : v (TransactLayout.asset + i.val) = TransactStatement.publicAsset pv i :=
      read ⟨TransactLayout.asset + i.val, by change 48 + i.val < 76; omega⟩
    rw [asset] at gate
    exact sub_eq_zero.mp gate
theorem published (h : Checks t v) (bal : Balance.tx.Checks t v)
    (read : TransactPending.Reads v pv) :
    TransactStatement.publicAsset pv =
      if TransactStatement.publicOut pv = 0 then 0 else atRow transactSlot t 0 := by
  have g := gates h read
  exact TransactStatement.publicAsset_eq pv _ _ _ (Balance.payout_bound bal read)
    g.test g.witness g.asset

variable (H : SealPool.Hash Digest)
  (node : ∀ x y, H.out (.node x y) = directHash (pair x y))
include node

theorem opened {s : Fin 2} (input : TransactPending.Checks s t v)
    (h : Checks t v) (bal : Balance.tx.Checks t v)
    (read : TransactPending.Reads v pv) :
    Balance.TransactBalance t pv ∧ ∃ x, Extracted transactSlot transactOwner s t v H x ∧
      TransactStatement.publicAsset pv =
        if TransactStatement.publicOut pv = 0 then 0 else x.note.asset := by
  obtain ⟨x, ex, _⟩ := SpendOpening.transact_extract input H node
  refine ⟨Balance.direct bal read, x, ex, ?_⟩
  rw [ex.2.2.2.1, transact_input h.stable]
  exact published h bal read

/-- Use the same 304 bytes that the settlement parser reads for this slot.
The suffix can contain additional calldata after the populated slots. -/
theorem packed {n : Nat} (raw : Fin (304 * n) → Byte) (suffix : List Byte)
    (row : Fin n) (bound : n ≤ 16)
    (checked : ∀ (r : Fin n) g j,
      (read (List.ofFn raw ++ suffix) r g j).toNat < KoalaBear.fieldSize)
    (loaded : ∀ j : Fin 76, v j.val = TransactPending.packedWord (List.ofFn raw ++ suffix) row j)
    {s : Fin 2} (input : TransactPending.Checks s t v)
    (h : Checks t v) (bal : Balance.tx.Checks t v) :
    BatchStatement.encode (BatchStatement.decode raw) = List.ofFn raw ∧
    Balance.TransactBalance t (BatchStatement.decode raw row) ∧
    ∃ x, Extracted transactSlot transactOwner s t v H x ∧
      TransactStatement.publicAsset (BatchStatement.decode raw row) =
        if TransactStatement.publicOut (BatchStatement.decode raw row) = 0
        then 0 else x.note.asset := by
  obtain ⟨original, words⟩ := TransactPending.packed_reads raw suffix row bound checked loaded
  exact ⟨original, opened H node input h bal words⟩

theorem consolidation {s : Fin 8}
    (input : SpendOpening.Gates consolidateAmount consolidateOwner s t v)
    (h : Stable consolidate AssetData.Consolidate.keep t) :
    ∃ x, Extracted consolidateSlot consolidateOwner s t v H x ∧
      x.note.asset = atRow consolidateSlot t 0 := by
  obtain ⟨x, ex, _⟩ := SpendOpening.consolidate_extract input H node
  exact ⟨x, ex, ex.2.2.2.1.trans (consolidate_input h s)⟩

end SealStark.PathSchedule.Schedule.AssetRows
