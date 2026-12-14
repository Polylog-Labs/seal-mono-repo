import SealPool.BatchStates
import SealPool.SettlementRoots
import SealStark.SettlementEffects

/-!
# Choose the ledger for a settled slot from the reachable pool

Replay the batch in order. Every row marked settled uses a root present
before the call. Take a prefix of a single opening of that commitment
log. Neither skipped rows nor padding require an opening of their roots.
-/

namespace SealStark.BatchSettlementSoundness

open SealPool NoteCommitments KoalaBear
open PathSchedule.Schedule
open BatchPayout (replay outcomes Observations Accounts recorded total grouped empty)
open BatchStatus (Status)

variable {dep : Deployment Digest} {env : Env} {initial final : State Digest}
  {time n : Nat} {ledger : List Note}

/-- The populated slots are the pool's decoding of the statement prefix.
The scope limbs are checked separately by the pool. -/
structure Decoded (dep : Deployment Digest) (pv : Fin n → Slot)
    (pool : Fin n → SealPool.Slot Digest) : Prop where
  statement : ∀ i, (pool i).st = TransactPending.statement (pv i) dep.scope
  scope : ∀ i, TransactPending.ScopeMatches (pv i) dep.scope

theorem prefix_owners {notes : List Note} (part : notes <+: ledger)
    (owners : TransactSettlement.LedgerOwners directHash ledger) :
    Nonempty (TransactSettlement.LedgerOwners directHash notes) := by
  obtain ⟨suffix, rfl⟩ := part
  refine ⟨fun i => ?_⟩
  let original := owners ⟨i.val, by rw [List.length_append]; omega⟩
  refine ⟨original.owner, original.blind, fun m found => original.created m ?_⟩
  rwa [List.getElem?_append_left i.isLt]

variable {pool : Fin n → SealPool.Slot Digest} {before : Fin n → State Digest}
  {pv : Fin n → Slot}

theorem snapshots (reach : Reachable dep time initial) (decoded : Decoded dep pv pool)
    (seen : Observations dep initial pool before)
    (leaves : initial.leaves = ledger.map (commit directHash)) (env : Env) :
    ∃ notes : Fin n → List Note, (∀ i, notes i <+: ledger) ∧
      ∀ i, Settles dep env pool before i →
        TransactStatement.root (pv i) = rootOf dep.H ((notes i).map (commit directHash)) := by
  have one : ∀ i, ∃ notes : List Note, notes <+: ledger ∧
      (Settles dep env pool before i →
        TransactStatement.root (pv i) = rootOf dep.H (notes.map (commit directHash))) := by
    intro i
    by_cases active : Settles dep env pool before i
    · have registered : initial.rootTime (pool i).st.root ≠ 0 := by
        rw [← seen.clock i]
        exact fun missing => active.2 (Or.inl missing)
      obtain ⟨pre, part, root⟩ := (SettlementRoots.reachable reach).known _ registered
      rw [decoded.statement i] at root
      refine ⟨ledger.take pre.length, List.take_prefix .., fun _ => ?_⟩
      rw [List.map_take, ← leaves, ← List.prefix_iff_eq_take.mp part]
      exact root
    · exact ⟨[], List.nil_prefix, fun h => False.elim (active h)⟩
  choose notes part roots using one
  exact ⟨notes, part, roots⟩

theorem outcome_iff (seen : Observations dep initial pool before) (i : Fin n) :
    (outcomes dep env pool before)[i.val]? = some .settled ↔ Settles dep env pool before i := by
  simp only [outcomes, List.getElem?_ofFn, dite_eq_left i.isLt, Option.some.injEq,
    BatchStatus.settled_iff, Settles, seen.checks i, true_and]

/-- The scope checked by the pool and both time bounds refer to the
word values that supply the certified nullifier and its refund mode. -/
structure Admission (dep : Deployment Digest) (env : Env) (initial : State Digest)
    (pv : Slot) (sl : SealPool.Slot Digest) : Prop where
  scope : TransactStatement.scope pv = TransactPending.scopeWords dep.scope
  current : env.now ≤ sl.side.expiry
  mature : TransactStatement.refund pv = true →
    initial.rootTime (TransactStatement.root pv) + REFUND_DELAY ≤ env.now

theorem admission (decoded : Decoded dep pv pool) (seen : Observations dep initial pool before)
    (i : Fin n) (active : Settles dep env pool before i) :
    Admission dep env initial (pv i) (pool i) := by
  have fresh : ¬ SlotStale env (before i) (pool i) :=
    fun stale => active.2 (Or.inr (Or.inl stale))
  constructor
  · funext j
    exact congrArg (fun n : Nat => (n : ShareGates.F)) (decoded.scope i j)
  · exact Nat.le_of_not_lt fun expired => fresh (Or.inl expired)
  · unfold SlotStale at fresh
    rw [seen.clock i, decoded.statement i] at fresh
    exact fun refund => Nat.le_of_not_lt fun early =>
      fresh (Or.inr (Or.inr ⟨refund, early⟩))

/-- The result applies to the same statuses as the executable replay,
including the case where an earlier row already spent a nullifier. -/
theorem settle_packed {hash : RootSplit.Hash} {preprocessed : OpeningBinding.Digest}
    {heads : RootSplit.Heads} {words}
    (reach : Reachable dep time initial)
    (step : Step dep env initial (.settleVerified (List.ofFn pool)) final)
    (raw : Fin (304*n) → Byte) (pad : Fin 304 → Byte)
    (decoded : Decoded dep (BatchStatement.decode raw) pool)
    (evaluated : RootSplit.EvaluatedClaims heads words)
    (route : Route hash preprocessed heads .sixteen)
    (checked : ∀ (s : Fin n) g i,
      (PackedSettlementDecode.read (packedPayload raw pad) s g i).toNat < fieldSize)
    (extract : RootSplit.AuthenticatedRows hash preprocessed heads words →
      Nonempty (BatchRows Leaf reference .sixteen (StatementReexport.digestValues
        (keccak (List.ofFn raw ++ packedPadding n pad)))))
    (leaves : initial.leaves = ledger.map (commit directHash))
    (owners : TransactSettlement.LedgerOwners directHash ledger)
    (node : ∀ a b, dep.H.out (.node a b) = directHash (pair a b)) (zero : dep.H.zero = 0) :
    ∃ (decisions : List Status) (rows : List BatchPayout.Row) (notes : Fin n → List Note),
      replay dep env initial (List.ofFn pool) = some (final, decisions, rows) ∧
      Accounts initial final n decisions rows ∧
      (∀ t a, recorded t a final = recorded t a initial + total t a (grouped empty rows)) ∧
      (∀ i, notes i <+: ledger) ∧
      (∀ i, decisions[i.val]? = some .settled →
        Admission dep env initial (BatchStatement.decode raw i) (pool i)) ∧
      Writes initial final (BatchStatement.decode raw) decisions ∧
      (((∃ out, Outputs dep.H (BatchStatement.decode raw) notes decisions out ∧
            final.leaves = (ledger ++ emitted decisions out).map (commit directHash)) ∨
        PoseidonCollision reference ∨ KeccakCollision) ∨ CacheCollision hash preprocessed heads) := by
  obtain ⟨width, states, rows, seen, plan⟩ := BatchPayout.observations step
  obtain ⟨notes, part, roots⟩ := snapshots reach decoded seen leaves env
  have earlier : ∀ i, TransactSettlement.LedgerOwners directHash (notes i) :=
    fun i => Classical.choice (prefix_owners (part i) owners)
  obtain ⟨decisions, payments, replayed, accounts, group⟩ := BatchPayout.settlement step
  rw [plan] at replayed
  cases replayed
  rw [List.length_ofFn] at accounts
  refine ⟨_, rows, notes, plan, accounts, group, part, ?_,
    writes decoded.statement plan accounts.count, ?_⟩
  · exact fun i active => admission decoded seen i ((outcome_iff seen i).mp active)
  have same : (fun i : Fin n => (outcomes dep env pool states)[i.val]? = some .settled) =
      Settles dep env pool states := by
    funext i
    exact propext (outcome_iff seen i)
  have result := sixteen_from_traces dep env pool states evaluated route width raw pad checked extract
    notes roots node zero (fun i _ => earlier i)
  rw [← same] at result
  -- Keep all collision branches. Only the certified branch opens the new leaves.
  exact result.imp (fun checked => checked.imp
    (opened leaves (writes decoded.statement plan accounts.count)) id) id

end SealStark.BatchSettlementSoundness
