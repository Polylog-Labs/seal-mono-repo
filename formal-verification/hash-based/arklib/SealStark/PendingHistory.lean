import SealStark.PendingSlot
import SealPool.Proved
import SealPool.SettlementRoots

/-!
# A pending payment in the pool's accepted history

Connect the nullifier derived from the direct AIR to the model's log
of successful settlements. This step requires a correspondence between
the public words and an accepted statement. It does not assume the
model's relation or extraction predicates for the witness.
-/

namespace SealStark.PathSchedule.Schedule.TransactPending

open DirectRootGate (Words Trace)
open NoteCommitments (Digest Note commit)

/-- Five little-endian 30-bit limbs, as in `seal_core::statement::scope`. -/
def scopeWords (scope : Nat) : PendingNullifier.Scope :=
  fun i => ((scope / 2 ^ (30 * i.val) % 2 ^ 30 : Nat) : ShareGates.F)

/-- Fields needed from a successful settlement. A skipped batch row
does not create such a record. The witness is never inspected. -/
def Recorded (pool : SealPool.State Digest)
    (s : Fin 2) (v : Words) (time : Nat) : Prop :=
  ∃ st witness, SealPool.Accepted.tx st witness time ∈ pool.accepted ∧
    st.root = transact.input.root.root v ∧
    transactSlot.scope v = scopeWords st.scope ∧
    st.refund = TransactOwner.refund v ∧
    st.nf[s.val]? = some (transactPublication.value s v)

variable {dep : SealPool.Deployment Digest} {pool : SealPool.State Digest}
  {now time time' : Nat} {s s' : Fin 2} {v w : Words} {t u : Trace}

/-- The accepted record selects both its scope and its snapshot.
They come from the deployment and the prefix of its commitment log. -/
theorem Recorded.snapshot (a : Recorded pool s v time)
    (reach : SealPool.Reachable dep now pool) (ledger : List Note)
    (leaves : pool.leaves = ledger.map (commit directHash)) :
    transactSlot.scope v = scopeWords dep.scope ∧
    ∃ notes, notes <+: ledger ∧
      transact.input.root.root v = SealPool.rootOf dep.H (notes.map (commit directHash)) := by
  obtain ⟨st, witness, logged, root, words, _⟩ := a
  obtain ⟨scope, ⟨pre, part, eq⟩, _⟩ := (SealPool.SettlementRoots.reachable reach).recorded _ logged
  refine ⟨words.trans (congrArg scopeWords scope), ledger.take pre.length,
    List.take_prefix .., root.symm.trans ?_⟩
  rw [List.map_take, ← leaves, ← List.prefix_iff_eq_take.mp part]
  exact eq

/-- The refund flag and root read from the public statement enforce
the pool's seven-day clock, including in a batch. No assumption on the
contents of the ghost witness or the private spend is needed. -/
theorem Recorded.refund_delay (a : Recorded pool s v time)
    (reach : SealPool.Reachable dep now pool) (refund : TransactOwner.refund v = true) :
    pool.rootTime (transact.input.root.root v) ≠ 0 ∧
    pool.rootTime (transact.input.root.root v) + SealPool.REFUND_DELAY ≤ time := by
  obtain ⟨st, witness, logged, root, _, flag, _⟩ := a
  rw [← root]
  exact ((SealPool.SettlementRoots.reachable reach).recorded _ logged).2.2 (flag.trans refund)

/-- The refund flags distinguish the two transactions, even if they
occurred in the same call. A reachable pool cannot record the same
nullifier in both of them. No order between the records is needed. -/
theorem Recorded.distinct (reach : SealPool.Reachable dep now pool)
    (a : Recorded pool s v time) (b : Recorded pool s' w time')
    (different : TransactOwner.refund v ≠ TransactOwner.refund w) :
    transactPublication.value s v ≠ transactPublication.value s' w := by
  obtain ⟨l, x, ha, _, _, fa, na⟩ := a
  obtain ⟨r, y, hb, _, _, fb, nb⟩ := b
  have ne : SealPool.Accepted.tx l x time ≠ SealPool.Accepted.tx r y time' := by
    intro eq
    cases eq
    exact different (fa.symm.trans fb)
  have pair := (List.nodup_flatMap.mp (SealPool.nullifiersOnce dep now pool reach)).2
  have separate : List.Disjoint l.nf r.nf := pair.forall ha hb ne
  intro same
  rw [same] at na
  exact separate (List.mem_of_getElem? na) (List.mem_of_getElem? nb)

/-- A collision on a prefix of the current commitment log at the
publicly selected root. -/
def Checks.PrefixCollision (g : Checks s t v) (H : SealPool.Hash Digest)
    (ledger : List Note) : Prop :=
  ∃ notes, notes <+: ledger ∧
    transact.input.root.root v = SealPool.rootOf H (notes.map (commit directHash)) ∧
    g.Collision H notes

private theorem lookup {notes ledger : List Note} {pos : Nat} {m : Note}
    (part : notes <+: ledger) (present : notes[pos]? = some m) : ledger[pos]? = some m := by
  obtain ⟨suffix, rfl⟩ := part
  have inside := (List.getElem?_eq_some_iff.mp present).choose
  rwa [List.getElem?_append_left inside]

theorem Recorded.certified (log : Recorded pool s v time) (reach : SealPool.Reachable dep now pool)
    (g : Checks s t v)
    (node : ∀ x y, dep.H.out (.node x y) = directHash (NoteCommitments.pair x y))
    (zero : dep.H.zero = 0) (ledger : List Note)
    (leaves : pool.leaves = ledger.map (commit directHash))
    (recipient refundKey : Digest) (blind : OwnerRows.Blind)
    (created : ∀ m, ledger[transact.position s t]? = some m →
      m.pre = directHash (OwnerRows.block directHash (.pending recipient refundKey) blind)) :
    PendingNullifier.Certified directHash (scopeWords dep.scope) ledger (transact.position s t)
      (transactPublication.value s v) (spender s t) (TransactOwner.refund v)
      (.pending recipient refundKey) blind ∨ g.PrefixCollision dep.H ledger := by
  obtain ⟨scope, notes, part, root⟩ := log.snapshot reach ledger leaves
  rcases g.certified dep.H node zero notes root recipient refundKey blind
      (fun m found => created m (lookup part found)) with valid | bad
  · rw [scope] at valid
    obtain ⟨m, hm, result⟩ := valid
    exact Or.inl ⟨m, lookup part hm, result⟩
  · exact Or.inr ⟨notes, part, root, bad⟩

/-- Two successful records with checked rows claiming and refunding
one pending leaf require a path, commitment or owner discrepancy.
The correspondence, creation openings and trace checks remain
premises. Neither snapshot is required to be the earlier one. -/
theorem accepted_claim_refund (reach : SealPool.Reachable dep now pool)
    (one : Recorded pool s v time) (two : Recorded pool s' w time')
    (a : Checks s t v) (b : Checks s' u w)
    (node : ∀ x y, dep.H.out (.node x y) = directHash (NoteCommitments.pair x y))
    (zero : dep.H.zero = 0) (ledger : List Note)
    (leaves : pool.leaves = ledger.map (commit directHash))
    (sameIndex : transact.position s' u = transact.position s t)
    (claim : TransactOwner.refund v = false) (refund : TransactOwner.refund w = true)
    (recipient refundKey : Digest) (blind : OwnerRows.Blind)
    (created : ∀ m, ledger[transact.position s t]? = some m →
      m.pre = directHash (OwnerRows.block directHash (.pending recipient refundKey) blind)) :
    a.PrefixCollision dep.H ledger ∨ b.PrefixCollision dep.H ledger ∨
      ∃ m, ledger[transact.position s t]? = some m ∧
        OwnerRows.Discrepancy directHash m (.pending recipient refundKey) blind := by
  have different : TransactOwner.refund v ≠ TransactOwner.refund w := by simp [claim, refund]
  have disjoint := Recorded.distinct reach one two different
  rcases one.certified reach a node zero ledger leaves recipient refundKey blind created with
    left | bad
  · rcases two.certified reach b node zero ledger leaves recipient refundKey blind
      (by rw [sameIndex]; exact created) with right | bad
    · rw [claim] at left
      rw [refund, sameIndex] at right
      rcases PendingNullifier.claim_refund (suffix := []) (refund := transactPublication.value s' w)
          (refunder := spender s' u) left (by simpa using right) with same | bad
      · exact (disjoint same.1).elim
      · exact Or.inr (Or.inr bad)
    · exact Or.inr (Or.inl bad)
  · exact Or.inl bad

end SealStark.PathSchedule.Schedule.TransactPending
