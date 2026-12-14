import SealStark.BalanceRows
import SealStark.PendingStatement

/-!
# Shares and the published payout

The payout read by TransactAir is the same integer as the payout
decoded from the 76 canonical statement words. The batch corollary
uses the parser for one populated slot. It does not presume every
slot is enabled or paid. Consolidation has no public payout.
-/

namespace SealStark.PathSchedule.Schedule.Balance

open DirectRootGate (Words Trace)
open SealPool.ShareRows (sideValue)
open ShareGates (rep)
open CalldataField (Byte)
open PackedSettlementDecode (read)

variable {v : Words} {t : Trace} {pv : TransactStatement.Slot}

def TransactBalance (t : Trace) (pv : TransactStatement.Slot) : Prop :=
  let amounts := fun i k => rep (transactSlot.registers t i k)
  sideValue .input amounts 0 SealPool.ShareRows.transact.rows =
    sideValue .output amounts 0 SealPool.ShareRows.transact.rows +
      (TransactStatement.publicOut pv : Int)

/-- Alias only the eight payout words. No extension of the 76-word public
vector beyond its end can affect the integer amount. -/
private theorem paid_lane (words : TransactPending.Reads v pv) {k : Nat} (hk : k < 8) :
    tx.paid v k = TransactStatement.paid pv k := by
  rw [TransactStatement.paid, dite_eq_left hk]
  exact words ⟨TransactLayout.payout + k, by change 54 + k < 76; omega⟩

theorem payout_bound (h : tx.Checks t v) (words : TransactPending.Reads v pv) :
    ∀ k < 8, (TransactStatement.paid pv k).val < 2^16 := by
  intro k hk
  have range := (h.publicRange 127 rfl).extract tx_correct.amount (tx_correct.publicRange 127 rfl)
  have bound := (range.toRows.limbBound k hk).2
  rw [← paid_lane words hk, h.paid tx_correct hk]
  change ((transactSlot.registers t 135 k).val : Int) ≤ 65535 at bound
  change (transactSlot.registers t 135 k).val < 65536
  omega

private theorem same_amount (words : TransactPending.Reads v pv) :
    NoteCommitments.amount (tx.paid v) = NoteCommitments.amount (TransactStatement.paid pv) := by
  have aux (start n : Nat) (le : start+n ≤ 8) :
      NoteCommitments.pack (fun k => (tx.paid v k).val) start n =
      NoteCommitments.pack (fun k => (TransactStatement.paid pv k).val) start n := by
    induction n generalizing start with
    | zero => rfl
    | succ n ih =>
      rw [NoteCommitments.pack, NoteCommitments.pack, paid_lane words (by omega : start < 8),
          ih (start+1) (by omega)]
  exact aux 0 8 (by decide)

theorem direct (h : tx.Checks t v) (words : TransactPending.Reads v pv) :
    TransactBalance t pv := by
  have eq := h.conservation tx_correct
  rw [same_amount words, ← TransactStatement.payout_eq pv (payout_bound h words)] at eq
  exact eq

theorem packed {n : Nat} (raw : Fin (304 * n) → Byte) (suffix : List Byte)
    (row : Fin n) (bound : n ≤ 16)
    (checked : ∀ (r : Fin n) g j,
      (read (List.ofFn raw ++ suffix) r g j).toNat < KoalaBear.fieldSize)
    (loaded : ∀ j : Fin 76, v j.val = TransactPending.packedWord (List.ofFn raw ++ suffix) row j)
    (h : tx.Checks t v) :
    BatchStatement.encode (BatchStatement.decode raw) = List.ofFn raw ∧
    TransactBalance t (BatchStatement.decode raw row) := by
  obtain ⟨original, words⟩ := TransactPending.packed_reads raw suffix row bound checked loaded
  exact ⟨original, direct h words⟩

theorem consolidation (h : cons.Checks t v) :
    let amounts := fun i k => rep (consolidateSlot.registers t i k)
    sideValue .input amounts 0 SealPool.ShareRows.consolidate.rows =
      sideValue .output amounts 0 SealPool.ShareRows.consolidate.rows := by
  have zero : NoteCommitments.amount (cons.paid v) = 0 := by
    change NoteCommitments.amount (fun _ => 0) = 0
    decide
  simpa only [zero, Nat.cast_zero, add_zero] using h.conservation cons_correct

end SealStark.PathSchedule.Schedule.Balance
