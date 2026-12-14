import SealStark.AcceptedInputs
import SealStark.ConsolidateLayout
import SealStark.PendingStatement

/-!
# From the two public word arrays to a location in the history

The pool record is a premise. Use its root, scope, refund bit and
published nullifier for the very same input, without relying on
the contents of the record's ghost witness.
-/

namespace SealStark.PathSchedule.Schedule.SpendOpening

open NoteCommitments
open DirectRootGate (Trace Words)
open TransactPending (scopeWords)
open ConsolidateLayout

namespace Consolidation

abbrev Public := Fin width → BatchStatement.Value

def rootValue (pv : Public) : Digest :=
  fun i => (pv ⟨root + i.val, by change 0 + i.val < 93; omega⟩).val

def nullifier (pv : Public) (s : Fin 8) : Digest :=
  fun i => (pv ⟨nullifiers + 8 * s.val + i.val, by change 8 + 8 * s.val + i.val < 93; omega⟩).val

def statement (pv : Public) (poolScope : Nat) : SealPool.ConsStmt Digest where
  root := rootValue pv
  nf := List.ofFn (nullifier pv)
  cmOut := fun i => (pv ⟨commitment + i.val, by change 72 + i.val < 93; omega⟩).val
  ctx := ∑ i : Fin 8, (pv ⟨context + i.val, by change 80 + i.val < 93; omega⟩).val * 2 ^ (30 * i.val)
  scope := poolScope

def ScopeMatches (pv : Public) (poolScope : Nat) : Prop :=
  ∀ i : Fin 5, (pv ⟨scope + i.val, by change 88 + i.val < 93; omega⟩).val =
    poolScope / 2 ^ (30 * i.val) % 2 ^ 30

def Reads (v : Words) (pv : Public) : Prop := ∀ i : Fin width, v i.val = (pv i).val

theorem Reads.fields {v pv poolScope} (read : Reads v pv)
    (matched : ScopeMatches pv poolScope) (s : Fin 8) :
    (statement pv poolScope).root = consolidate.input.root.root v ∧
    consolidateSlot.scope v = scopeWords poolScope ∧
    (statement pv poolScope).nf[s.val]? = some (consolidatePublication.value s v) := by
  refine ⟨?_, ?_, ?_⟩
  · funext i
    exact (read ⟨root + i.val, by change 0 + i.val < 93; omega⟩).symm
  · funext i
    exact (read ⟨scope + i.val, by change 88 + i.val < 93; omega⟩).trans
      (congrArg (fun n : Nat => (n : ShareGates.F)) (matched i))
  · change (List.ofFn (nullifier pv))[s.val]? = _
    rw [List.getElem?_eq_getElem (by rw [List.length_ofFn]; exact s.isLt), List.getElem_ofFn]
    apply congrArg some
    funext i
    exact (read ⟨nullifiers + 8 * s.val + i.val,
      by change 8 + 8 * s.val + i.val < 93; omega⟩).symm

end Consolidation

variable {dep : SealPool.Deployment Digest} {pool : SealPool.State Digest}
  {record : Fin pool.accepted.length} {v : Words} {t : Trace} {poolScope time : Nat}

/-- Use for a direct transaction or for a successful row using
`TransactPending.packed_reads`. Skipped rows do not create a record. -/
theorem transact_bound {s : Fin 2} {pv : TransactStatement.Slot} {w : SealPool.TxWitness Digest}
    (node : ∀ x y, dep.H.out (.node x y) = directHash (pair x y))
    (g : TransactPending.Checks s t v) (read : TransactPending.Reads v pv)
    (matched : TransactPending.ScopeMatches pv poolScope)
    (logged : pool.accepted.get record =
      .tx (TransactPending.statement pv poolScope) w time) :
    ∃ x, Bound dep (pool := pool) ⟨record, s.val⟩ x ∧
      Extracted transactSlot transactOwner s t v dep.H x ∧
      OwnerRows.kind x.owner = transactPublication.pending s t := by
  obtain ⟨x, extract, kind⟩ := transact_extract g dep.H node
  obtain ⟨rootEq, scopeEq, refundEq, published⟩ := read.fields g.owner matched
  refine ⟨x, ⟨transactPublication.value s v, ?_, ?_⟩, extract, kind⟩
  · simp only [Location.entry, logged, SealPool.Accepted.nfs]
    exact published
  · have bound := extract.1
    change x.Valid dep.H _ (transactSlot.scope v) (TransactOwner.refund v) _ at bound
    rw [← rootEq, scopeEq, ← refundEq] at bound
    simp only [Location.entry, logged]
    exact bound

/-- The eight consolidation slots use the same pool scope. An enabled
consolidation input can only open as an ordinary note. -/
theorem consolidate_bound {s : Fin 8} {pv : Consolidation.Public} {w : SealPool.ConsWitness Digest}
    (node : ∀ x y, dep.H.out (.node x y) = directHash (pair x y))
    (g : Gates consolidateAmount consolidateOwner s t v)
    (read : Consolidation.Reads v pv) (matched : Consolidation.ScopeMatches pv poolScope)
    (logged : pool.accepted.get record = .cons (Consolidation.statement pv poolScope) w time) :
    ∃ x, Bound dep (pool := pool) ⟨record, s.val⟩ x ∧
      Extracted consolidateSlot consolidateOwner s t v dep.H x ∧
      OwnerRows.kind x.owner = 0 := by
  obtain ⟨x, extract, kind⟩ := consolidate_extract g dep.H node
  obtain ⟨rootEq, scopeEq, published⟩ := read.fields matched s
  refine ⟨x, ⟨consolidatePublication.value s v, ?_, ?_⟩, extract, kind⟩
  · simp only [Location.entry, logged, SealPool.Accepted.nfs]
    exact published
  · have bound := extract.1
    rw [← rootEq, scopeEq] at bound
    simp only [Location.entry, logged]
    exact bound

end SealStark.PathSchedule.Schedule.SpendOpening
