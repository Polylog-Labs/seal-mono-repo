import SealStark.SpendOpening
import SealPool.SettlementRoots
import SealPool.Proved
import SealStark.PendingHistory

/-!
# One accepted input per commitment index

Compare two checked spends in the same reachable pool. The record
number distinguishes even identical statements at the same time.
The slot number distinguishes several inputs of one statement.
There is no need to open unrelated ledger entries, to order the two
roots, or to assume that a hash is injective.
-/

namespace SealStark.PathSchedule.Schedule.SpendOpening

open NoteCommitments
open TransactPending (scopeWords)

/-- Record number and index within the record's list of public nullifiers.
A slot outside that list cannot be bound to an opening. -/
structure Location (pool : SealPool.State Digest) where
  record : Fin pool.accepted.length
  slot : Nat

variable {pool : SealPool.State Digest} {dep : SealPool.Deployment Digest}
    {now : Nat} {l r : Location pool} {x y : Opening}

def Location.entry (l : Location pool) := pool.accepted.get l.record

/-- Only fields of the public record are used. Its ghost witness is opaque. -/
def Bound (dep : SealPool.Deployment Digest) (l : Location pool) (x : Opening) : Prop :=
  ∃ nf, l.entry.nfs[l.slot]? = some nf ∧
    x.Valid dep.H l.entry.root (scopeWords l.entry.scope) l.entry.refund nf

/-- A reachable history cannot assign a public nullifier to two locations. -/
theorem Location.unique (reach : SealPool.Reachable dep now pool) {nf : Digest}
    (a : l.entry.nfs[l.slot]? = some nf) (b : r.entry.nfs[r.slot]? = some nf) : l = r := by
  obtain ⟨localNodup, pairwise⟩ := List.nodup_flatMap.mp (SealPool.nullifiersOnce dep now pool reach)
  have separated (i j : Fin pool.accepted.length) (lt : i < j) :
      List.Disjoint (pool.accepted.get i).nfs (pool.accepted.get j).nfs :=
    List.pairwise_iff_get.mp pairwise i j lt
  rcases lt_trichotomy l.record r.record with earlier | same | later
  · exact (separated _ _ earlier (List.mem_of_getElem? a) (List.mem_of_getElem? b)).elim
  · cases l with | mk i s =>
    cases r with | mk j t =>
    change i = j at same
    subst j
    change (pool.accepted.get i).nfs[s]? = some nf at a
    change (pool.accepted.get i).nfs[t]? = some nf at b
    obtain ⟨hs, aslot⟩ := List.getElem?_eq_some_iff.mp a
    obtain ⟨ht, bslot⟩ := List.getElem?_eq_some_iff.mp b
    have nd := localNodup _ (pool.accepted.get_mem i)
    have eq : (⟨s, hs⟩ : Fin (pool.accepted.get i).nfs.length) = ⟨t, ht⟩ :=
      nd.get_inj_iff.mp (aslot.trans bslot.symm)
    exact congrArg (Location.mk i) (congrArg Fin.val eq)
  · exact (separated _ _ later (List.mem_of_getElem? b) (List.mem_of_getElem? a)).elim

/-- The comparison uses the prefix actually selected by this record
and the path to the same index in that prefix. -/
def PathCollision (dep : SealPool.Deployment Digest) (l : Location pool) (x : Opening) : Prop :=
  ∃ pre, pre <+: pool.leaves ∧ l.entry.root = SealPool.rootOf dep.H pre ∧
    NoteAuthentication.SnapshotCollision dep.H directHash pre (commit directHash x.note)
      x.position x.siblings

theorem Bound.occupied (a : Bound dep l x) (reach : SealPool.Reachable dep now pool)
    (node : ∀ u v, dep.H.out (.node u v) = directHash (pair u v)) (zero : dep.H.zero = 0) :
    pool.leaves[x.position]? = some (commit directHash x.note) ∨ PathCollision dep l x := by
  obtain ⟨_, _, valid⟩ := a
  obtain ⟨_, ⟨pre, part, root⟩, _⟩ :=
    (SealPool.SettlementRoots.reachable reach).recorded l.entry (pool.accepted.get_mem _)
  have member := valid.member
  rw [root] at member
  rcases NoteAuthentication.snapshot dep.H directHash node pre member with leaf | collision
  · rw [List.getD_eq_getElem?_getD] at leaf
    cases found : pre[x.position]? with
    | none =>
      rw [found, zero] at leaf
      exact (valid.nonzero leaf).elim
    | some cm =>
      obtain ⟨suffix, append⟩ := part
      have inside := (List.getElem?_eq_some_iff.mp found).choose
      have atIndex : commit directHash x.note = cm := by simpa only [found, Option.getD_some] using leaf
      exact Or.inl (by rw [← append, List.getElem?_append_left inside, found, atIndex])
  · exact Or.inr ⟨pre, part, root, collision⟩

/-- Different secret blocks mapping to the same ordinary owner. The pending
nullifier is independent of the spending secret. -/
def KeyCollision (x y : Opening) : Prop :=
  (∃ recipient, x.owner = .ordinary recipient ∧ y.owner = .ordinary recipient) ∧
  OwnerRows.tagged 0x504b3034 x.secret 0 ≠ OwnerRows.tagged 0x504b3034 y.secret 0 ∧
  OwnerRows.pk directHash x.secret = OwnerRows.pk directHash y.secret

theorem Opening.same_value {H leftRoot rightRoot scope leftRefund rightRefund p q}
    (a : x.Valid H leftRoot scope leftRefund p) (b : y.Valid H rightRoot scope rightRefund q)
    (same : x.position = y.position) (note : x.note = y.note) :
    p = q ∨ OwnerRows.Conflicting directHash x.owner y.owner x.blind y.blind ∨ KeyCollision x y := by
  have equal := a.pre.symm.trans ((congrArg Note.pre note).trans b.pre)
  rcases OwnerRows.binding directHash _ _ _ _ equal with owners | different
  · rw [a.publicWord, b.publicWord, Opening.value, Opening.value, same, note]
    cases who : x.owner with
    | pending recipient refundKey =>
      rw [← owners, who]
      exact Or.inl rfl
    | ordinary recipient =>
      have other := owners.symm.trans who
      rw [other]
      by_cases secrets : x.secret = y.secret
      · rw [secrets]
        exact Or.inl rfl
      · have first := a.allowed
        have second := b.allowed
        rw [who] at first
        rw [other] at second
        change recipient = OwnerRows.pk directHash x.secret at first
        change recipient = OwnerRows.pk directHash y.secret at second
        refine Or.inr (Or.inr ⟨⟨recipient, who, other⟩, ?_, first.symm.trans second⟩)
        intro blocks
        exact secrets (by simpa only [OwnerRows.tagged_owner] using congrArg preimage blocks)
  · exact Or.inr (Or.inl different)

/-- The two kinds of double spend, across records and within a single
record, both require an explicit discrepancy on the compared hash calls.
The paths may refer to different prefixes of the commitment log. -/
theorem one_location (reach : SealPool.Reachable dep now pool)
    (node : ∀ u v, dep.H.out (.node u v) = directHash (pair u v)) (zero : dep.H.zero = 0)
    (a : Bound dep l x) (b : Bound dep r y) (same : x.position = y.position) :
    l = r ∨ PathCollision dep l x ∨ PathCollision dep r y ∨
      NoteCommitments.Collision directHash x.note y.note ∨
      OwnerRows.Conflicting directHash x.owner y.owner x.blind y.blind ∨ KeyCollision x y := by
  rcases a.occupied reach node zero with first | collision
  · rcases b.occupied reach node zero with second | collision
    · rw [same, second] at first
      rcases commitment_binding directHash x.note y.note (Option.some.inj first.symm) with note | bad
      · obtain ⟨p, hp, leftValid⟩ := a
        obtain ⟨q, hq, rightValid⟩ := b
        have records := SealPool.SettlementRoots.reachable reach
        rw [(records.recorded l.entry (pool.accepted.get_mem _)).1] at leftValid
        rw [(records.recorded r.entry (pool.accepted.get_mem _)).1] at rightValid
        rcases Opening.same_value leftValid rightValid same note with eq | collision
        · rw [eq] at hp
          exact Or.inl (Location.unique reach hp hq)
        · exact Or.inr (Or.inr (Or.inr (Or.inr collision)))
      · exact Or.inr (Or.inr (Or.inr (Or.inl bad)))
    · exact Or.inr (Or.inr (Or.inl collision))
  · exact Or.inr (Or.inl collision)

end SealStark.PathSchedule.Schedule.SpendOpening
