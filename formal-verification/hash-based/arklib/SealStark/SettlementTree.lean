import SealStark.SettlementInputs
import SealStark.BatchSettlementSoundness

/-!
# Derive the recursive client premise from trace checks

Use the statement seen by the recursive verifier as the transact public
words. The same trace works for every snapshot matching its root. No
opening of a ledger position is required for padding. As in the batch
argument, extraction of satisfying rows is a separate hypothesis.
-/

namespace SealStark.BatchSettlementSoundness

open SealPool NoteCommitments KoalaBear
open PathSchedule.Schedule
open DirectRootGate (Trace Words)

abbrev reference : Permute :=
  PoseidonRows.permute PoseidonRows.mdsColumn SparseRounds.Direct.profile.raw

theorem reference_hash : noteHash reference = directHash := rfl

/-- The client trace supplies the gates before the ledger is chosen. -/
def Leaf (s : RecursiveStatements.Slot Field) : Prop :=
  ∃ (t : Trace) (v : Words), SettlementInputs.Checks t v ∧
    ∀ i : Fin 76, v i.val = s.get i

theorem leaf_reads {v : Words} {s : RecursiveStatements.Slot Field}
    (loaded : ∀ i : Fin 76, v i.val = s.get i) :
    TransactPending.Reads v (canonicalSlot s) := by
  intro i
  exact (loaded i).trans (ZMod.natCast_zmod_val (s.get i)).symm

theorem Leaf.client {s : RecursiveStatements.Slot Field} (leaf : Leaf s) (H : Hash Digest) :
    Client H reference s := by
  obtain ⟨t, v, gates, loaded⟩ := leaf
  intro ledger root
  exact ⟨gates.extracted (leaf_reads loaded) root⟩

/-- For both capacities the digest and re-export checks remain unchanged. -/
def BatchRows.clients {c : Capacity} {pub : Fin 16 → Field}
    (x : BatchRows Leaf reference c pub) (H : Hash Digest) : ExtractedBatch H reference c pub :=
  { x with children := x.children.imp (fun _ leaf => leaf.client H) }

/-- Specialize the packed route to extracted client traces. The pool
supplies the settlement predicate and snapshots. The proof retains the
concrete collision alternatives at both the root and note levels. -/
theorem sixteen_from_traces {H : Hash Digest} {hash : RootSplit.Hash}
    {preprocessed : OpeningBinding.Digest} {heads : RootSplit.Heads} {words} {n : ℕ}
    {D : Type} [DecidableEq D] (dep : SealPool.Deployment D) (env : SealPool.Env)
    (pool : Fin n → SealPool.Slot D) (before : Fin n → SealPool.State D)
    (evaluated : RootSplit.EvaluatedClaims heads words)
    (route : Route hash preprocessed heads .sixteen) (bound : n ≤ 16)
    (raw : Fin (304*n) → Byte) (pad : Fin 304 → Byte)
    (checked : ∀ (s : Fin n) g i,
      (PackedSettlementDecode.read (packedPayload raw pad) s g i).toNat < fieldSize)
    (extract : RootSplit.AuthenticatedRows hash preprocessed heads words →
      Nonempty (BatchRows Leaf reference .sixteen (StatementReexport.digestValues
        (keccak (List.ofFn raw ++ packedPadding n pad)))))
    (ledger : Fin n → List Note)
    (registered : ∀ i, Settles dep env pool before i →
      TransactStatement.root (BatchStatement.decode raw i) =
        rootOf H ((ledger i).map (commit directHash)))
    (node : ∀ a b, H.out (.node a b) = directHash (pair a b)) (zero : H.zero = 0)
    (owners : ∀ i, Settles dep env pool before i →
      TransactSettlement.LedgerOwners directHash (ledger i)) :
    (PerSlot H reference (BatchStatement.decode raw) ledger (Settles dep env pool before) ∨
      PoseidonCollision reference ∨ KeccakCollision) ∨ CacheCollision hash preprocessed heads := by
  apply sixteen_packed (permute := reference) dep env pool before evaluated route bound raw pad
    checked _ ledger registered node zero owners
  intro auth
  obtain ⟨rows⟩ := extract auth
  exact ⟨rows.clients H⟩

end SealStark.BatchSettlementSoundness
