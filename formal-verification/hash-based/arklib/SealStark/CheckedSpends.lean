import SealStark.AcceptedStatements

/-!
# Uniqueness across the two input layouts

The premises identify the actual fields checked by each input and
the log location that uses those fields. A trace position can appear
twice at different accepted locations only with a concrete collision
among the calls compared in the two paths, commitments or owners.
-/

namespace SealStark.PathSchedule.Schedule.SpendOpening

open DirectRootGate (Words Trace)
open NoteCommitments (Digest)
open CalldataField (Byte)
open PackedSettlementDecode (read)

/-- The index is determined by the selected trace. Two proofs may have
different layouts, roots, public words, flags, witnesses and timestamps. -/
inductive Checked {pool : SealPool.State Digest} : Location pool → Nat → Prop where
  | tx {r : Fin pool.accepted.length} {s : Fin 2} {t : Trace} {v : Words}
      {pv : TransactStatement.Slot} {w : SealPool.TxWitness Digest} {scope time : Nat}
      (g : TransactPending.Checks s t v)
      (words : TransactPending.Reads v pv)
      (matched : TransactPending.ScopeMatches pv scope)
      (logged : pool.accepted.get r = .tx (TransactPending.statement pv scope) w time) :
      Checked ⟨r, s.val⟩ (transact.position s t)
  | cons {r : Fin pool.accepted.length} {s : Fin 8} {t : Trace} {v : Words}
      {pv : Consolidation.Public} {w : SealPool.ConsWitness Digest} {scope time : Nat}
      (g : Gates consolidateAmount consolidateOwner s t v)
      (words : Consolidation.Reads v pv)
      (matched : Consolidation.ScopeMatches pv scope)
      (logged : pool.accepted.get r = .cons (Consolidation.statement pv scope) w time) :
      Checked ⟨r, s.val⟩ (consolidate.position s t)

variable {pool : SealPool.State Digest} {dep : SealPool.Deployment Digest}
    {now i : Nat} {l r : Location pool}

/-- The packed path also preserves the exact slot bytes, independently
of any suffix that follows the populated rows. -/
theorem Checked.packed {n : Nat} {s : Fin 2} {t : Trace} {v : Words}
    {record : Fin pool.accepted.length} {scope time : Nat} {w : SealPool.TxWitness Digest}
    (raw : Fin (304 * n) → Byte) (suffix : List Byte) (row : Fin n) (bound : n ≤ 16)
    (checked : ∀ (r : Fin n) g j,
      (read (List.ofFn raw ++ suffix) r g j).toNat < KoalaBear.fieldSize)
    (loaded : ∀ j : Fin 76, v j.val = TransactPending.packedWord (List.ofFn raw ++ suffix) row j)
    (g : TransactPending.Checks s t v)
    (matched : TransactPending.ScopeMatches (BatchStatement.decode raw row) scope)
    (logged : pool.accepted.get record =
      .tx (TransactPending.statement (BatchStatement.decode raw row) scope) w time) :
    BatchStatement.encode (BatchStatement.decode raw) = List.ofFn raw ∧
      Checked (pool := pool) ⟨record, s.val⟩ (transact.position s t) := by
  obtain ⟨bytes, words⟩ := TransactPending.packed_reads raw suffix row bound checked loaded
  exact ⟨bytes, .tx g words matched logged⟩

theorem Checked.opening (a : Checked l i)
    (node : ∀ x y, dep.H.out (.node x y) = directHash (NoteCommitments.pair x y)) :
    ∃ x, Bound dep l x ∧ x.position = i := by
  cases a with
  | tx g words matched logged =>
    obtain ⟨x, bound, fields, _⟩ := transact_bound node g words matched logged
    exact ⟨x, bound, fields.2.1⟩
  | cons g words matched logged =>
    obtain ⟨x, bound, fields, _⟩ := consolidate_bound node g words matched logged
    exact ⟨x, bound, fields.2.1⟩

/-- A discrepancy is scoped to the compared inputs and the prefixes
selected by their roots. No injectivity hypothesis on the digest is used. -/
def ComparedCollision (dep : SealPool.Deployment Digest) (l r : Location pool) (i : Nat) : Prop :=
  ∃ x y, Bound dep l x ∧ Bound dep r y ∧ x.position = i ∧ y.position = i ∧
    (PathCollision dep l x ∨ PathCollision dep r y ∨
      NoteCommitments.Collision directHash x.note y.note ∨
      OwnerRows.Conflicting directHash x.owner y.owner x.blind y.blind ∨ KeyCollision x y)

theorem Checked.unique (reach : SealPool.Reachable dep now pool)
    (node : ∀ x y, dep.H.out (.node x y) = directHash (NoteCommitments.pair x y))
    (zero : dep.H.zero = 0) (a : Checked l i) (b : Checked r i) :
    l = r ∨ ComparedCollision dep l r i := by
  obtain ⟨x, first, left⟩ := a.opening node
  obtain ⟨y, second, right⟩ := b.opening node
  rcases one_location reach node zero first second (left.trans right.symm) with same | bad
  · exact Or.inl same
  · exact Or.inr ⟨x, y, first, second, left, right, bad⟩

/-- Every alternative discrepancy supplies distinct inputs to the
concrete hash with identical outputs. -/
theorem ComparedCollision.witness (bad : ComparedCollision dep l r i) :
    ∃ u v, u ≠ v ∧ directHash u = directHash v := by
  obtain ⟨x, y, _, _, _, _, failure⟩ := bad
  rcases failure with a | b | c | d | e
  · obtain ⟨_, _, _, pair, _, ne, eq⟩ := a
    exact ⟨pair.1, pair.2, ne, eq⟩
  · obtain ⟨_, _, _, pair, _, ne, eq⟩ := b
    exact ⟨pair.1, pair.2, ne, eq⟩
  · obtain ⟨u, _, v, _, ne, eq⟩ := c
    exact ⟨u, v, ne, eq⟩
  · obtain ⟨u, _, v, _, ne, eq⟩ := d
    exact ⟨u, v, ne, eq⟩
  · exact ⟨_, _, e.2.1, e.2.2⟩

end SealStark.PathSchedule.Schedule.SpendOpening
