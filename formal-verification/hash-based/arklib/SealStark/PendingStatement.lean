import SealStark.PendingHistory
import SealStark.PackedSettlementDecode
import SealStark.TransactStatement

/-!
# From canonical public values to a recorded pending input

Use the same 76 words for the modeled pool and the public columns of
the AIR. The pool tests a nonzero refund word. The circuit tests for
one, so agreeing on the word alone does not suffice without its gate.
-/

namespace SealStark.PathSchedule.Schedule.TransactPending

open DirectRootGate (Words Trace)
open NoteCommitments (Digest)
open CalldataField (Byte)

/-- Pool statement for a canonical row. The scope comes from the pool
and is compared limb by limb below. The asset and context sums describe
the in-range encoding. No range result for these fields is used here. -/
def statement (pv : TransactStatement.Slot) (scope : Nat) : SealPool.TxStmt Digest where
  root := TransactStatement.root pv
  nf := List.ofFn (TransactStatement.nullifier pv)
  cmOut := List.ofFn (TransactStatement.commitment pv)
  pubAsset := ∑ i : Fin 6, (TransactStatement.publicAsset pv i).val * 2 ^ (27 * i.val)
  publicOut := TransactStatement.publicOut pv
  ctx := ∑ i : Fin 8, (TransactStatement.context pv i).val * 2 ^ (30 * i.val)
  scope := scope
  refund := TransactStatement.refund pv

/-- The scope comparison in TransactPV, with the pool's scope hash
supplied as a natural number. -/
def ScopeMatches (pv : TransactStatement.Slot) (scope : Nat) : Prop :=
  ∀ i : Fin 5, (pv ⟨TransactLayout.scope + i.val, by change 70 + i.val < 76; omega⟩).val =
    scope / 2 ^ (30 * i.val) % 2 ^ 30

def Reads (v : Words) (pv : TransactStatement.Slot) : Prop :=
  ∀ i : Fin 76, v i.val = TransactStatement.field pv i

variable {v : Words} {pv : TransactStatement.Slot} {s : Fin 2} {t : Trace}
  {pool : SealPool.State Digest} {scope time : Nat} {w : SealPool.TxWitness Digest}

theorem Reads.refund (read : Reads v pv) (owner : TransactOwner.Checks s t v) :
    TransactStatement.refund pv = TransactOwner.refund v := by
  have flag := TransactOwner.refund_value owner
  have same := read ⟨TransactLayout.refund, by decide⟩
  change v OwnerData.Transact.refundColumn = _ at same
  rw [same] at flag
  apply Bool.eq_iff_iff.mpr
  rw [TransactStatement.refund, decide_eq_true_eq, ← TransactStatement.field_val, flag]
  cases TransactOwner.refund v <;> simp [OwnerRows.flag]

/-- Keep the statement identity when referring to its position in the pool's log. -/
theorem Reads.fields (read : Reads v pv) (owner : TransactOwner.Checks s t v)
    (matched : ScopeMatches pv scope) :
    (statement pv scope).root = transact.input.root.root v ∧
    transactSlot.scope v = scopeWords scope ∧
    (statement pv scope).refund = TransactOwner.refund v ∧
    (statement pv scope).nf[s.val]? = some (transactPublication.value s v) := by
  refine ⟨?_, ?_, read.refund owner, ?_⟩
  · funext i
    exact (read ⟨TransactLayout.root + i.val, by change 0 + i.val < 76; omega⟩).symm
  · funext i
    exact (read ⟨TransactLayout.scope + i.val, by change 70 + i.val < 76; omega⟩).trans
      (congrArg (fun n : Nat => (n : ShareGates.F)) (matched i))
  · change (List.ofFn (TransactStatement.nullifier pv))[s.val]? = _
    rw [List.getElem?_eq_getElem (by rw [List.length_ofFn]; exact s.isLt), List.getElem_ofFn]
    apply congrArg some
    funext i
    exact (read ⟨TransactLayout.nullifiers + 8 * s.val + i.val,
      by change 8 + 8 * s.val + i.val < 76; omega⟩).symm

/-- It suffices to match the canonical row once, including the scope
check. Neither slot has a separate nullifier or refund hypothesis. -/
theorem Reads.recorded (read : Reads v pv) (owner : TransactOwner.Checks s t v)
    (matched : ScopeMatches pv scope)
    (logged : SealPool.Accepted.tx (statement pv scope) w time ∈ pool.accepted) :
    Recorded pool s v time := by
  exact ⟨_, _, logged, read.fields owner matched⟩

open PackedSettlementDecode (read groupOf laneOf)

/-- The value stored by the packed decoder, including Montgomery reduction. -/
def packedWord {n : Nat} (data : List Byte) (row : Fin n) (i : Fin 76) : ShareGates.F :=
  (YulWord.mulmod (read data row (groupOf i) (laneOf i)) 1057030144 2130706433).toNat

/-- The same 76 words are used for the record and the checked rows. -/
theorem packed_reads {n : Nat} (raw : Fin (304 * n) → Byte)
    (suffix : List Byte) (row : Fin n) (bound : n ≤ 16)
    (checked : ∀ (r : Fin n) g i,
      (read (List.ofFn raw ++ suffix) r g i).toNat < KoalaBear.fieldSize)
    (loaded : ∀ i : Fin 76, v i.val = packedWord (List.ofFn raw ++ suffix) row i) :
    BatchStatement.encode (BatchStatement.decode raw) = List.ofFn raw ∧
    Reads v (BatchStatement.decode raw row) := by
  have fits : 304 * n < 2 ^ 256 := (Nat.mul_le_mul_left 304 bound).trans_lt (by decide)
  have canonical := PackedSettlementDecode.canonical_of_checked raw suffix fits checked
  refine ⟨BatchStatement.encode_decode raw canonical, ?_⟩
  intro i
  have stored := (PackedSettlementDecode.decoded raw suffix row (groupOf i) (laneOf i) fits).2
  rw [PackedSettlementDecode.column_at] at stored
  exact (loaded i).trans (congrArg (fun n : Nat => (n : ShareGates.F)) stored)

/-- A successful batch slot read from the four-word loads. Canonical
input makes re-encoding recover the exact prefix of bytes. A suffix
such as a padding row cannot change the recorded input. -/
theorem packed_recorded {n : Nat} (raw : Fin (304 * n) → Byte)
    (suffix : List Byte) (row : Fin n) (bound : n ≤ 16)
    (checked : ∀ (r : Fin n) g i,
      (read (List.ofFn raw ++ suffix) r g i).toNat < KoalaBear.fieldSize)
    (loaded : ∀ i : Fin 76, v i.val = packedWord (List.ofFn raw ++ suffix) row i)
    (owner : TransactOwner.Checks s t v) (matched : ScopeMatches (BatchStatement.decode raw row) scope)
    (logged : SealPool.Accepted.tx (statement (BatchStatement.decode raw row) scope) w time ∈
      pool.accepted) :
    BatchStatement.encode (BatchStatement.decode raw) = List.ofFn raw ∧ Recorded pool s v time := by
  obtain ⟨encoded, reads⟩ := packed_reads raw suffix row bound checked loaded
  exact ⟨encoded, reads.recorded owner matched logged⟩

end SealStark.PathSchedule.Schedule.TransactPending
