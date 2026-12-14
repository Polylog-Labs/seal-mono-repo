import SealPool.BatchEffects
import SealStark.SettlementTree

/-!
# A batch extends one opened commitment log

Read the exact writes from the replay, then open the appended commitments
using the output rows from the same traces that justify the settled inputs.
This provides openings for the final leaves. An opening of a precommitment
by a recipient or refund key is a separate property.
-/

namespace SealStark.BatchSettlementSoundness

open SealPool NoteCommitments KoalaBear
open PathSchedule.Schedule
open TransactSettlement (outputRow)
open BatchPayout (kept selected_eq kept_iff)
open BatchStatus (Status)

variable {dep : Deployment Digest} {env : Env} {initial final : State Digest}
    {n : Nat} {pool : Fin n → SealPool.Slot Digest} {pv : Fin n → Slot}
    {ds : List Status} {rows : List BatchPayout.Row} {notes : Fin n → List Note}

/-- Ignore skipped rows. Concatenate each submitted row's fields in wire order. -/
def emitted {α : Type} {k : Nat} (ds : List Status) (values : Fin n → Fin k → α) : List α :=
  (kept ds).flatMap fun i => List.ofFn (values i)

def positionId (row : Slot) : Nat :=
  ∑ i : Fin 6, (TransactStatement.publicAsset row i).val * 2 ^ (27 * i.val)

/-- The physical writes, stated without any extraction assumption. -/
structure Writes (initial final : State Digest) (pv : Fin n → Slot) (ds : List Status) : Prop where
  leaves : final.leaves = initial.leaves ++ emitted ds (fun i => TransactStatement.commitment (pv i))
  spent : final.nullifierSpent = mark initial.nullifierSpent
    (emitted ds (fun i => TransactStatement.nullifier (pv i)))
  distinct : (emitted ds (fun i => TransactStatement.nullifier (pv i))).Nodup
  fresh : ∀ x ∈ emitted ds (fun i => TransactStatement.nullifier (pv i)),
    initial.nullifierSpent x = false
  shares : ∀ id, final.totalShares id + ((kept ds).map fun i =>
    if id = positionId (pv i)
    then TransactStatement.publicOut (pv i) else 0).sum = initial.totalShares id

private theorem flatten_one {α β : Type} (f : α → β) (xs : List α) :
    (xs.flatMap fun x => [f x]) = xs.map f := by
  induction xs with
  | nil => rfl
  | cons a l ih => simp [ih]

theorem writes (statements : ∀ i, (pool i).st = TransactPending.statement (pv i) dep.scope)
    (plan : BatchPayout.replay dep env initial (List.ofFn pool) = some (final, ds, rows))
    (count : ds.length = n) : Writes initial final pv ds := by
  obtain ⟨leaves, spent, distinct, fresh, shares⟩ := BatchPayout.effects plan
  rw [selected_eq _ _ _ count] at leaves spent distinct fresh
  simp only [statements] at leaves spent distinct fresh
  refine ⟨leaves, spent, distinct, fresh, ?_⟩
  intro id
  specialize shares id
  rw [selected_eq _ _ _ count] at shares
  simp only [BatchPayout.burn, statements, flatten_one] at shares
  exact shares

/-- All three outputs per settled row come from the same extraction as the
input authorization, asset, refund and conservation statements. -/
def Outputs (H : Hash Digest) (pv : Fin n → Slot) (notes : Fin n → List Note)
    (ds : List Status) (out : Fin n → Fin 3 → Note) : Prop :=
  ∀ i, ds[i.val]? = some .settled →
    ∃ x : TransactSettlement.Extracted H directHash (notes i) (pv i),
      TransactSettlement.Certified x ∧ ∀ j, out i j = x.amounts.outputs (outputRow j)

theorem opened {H : Hash Digest} {ledger : List Note}
    (leaves : initial.leaves = ledger.map (commit directHash))
    (done : Writes initial final pv ds)
    (checked : PerSlot H reference pv notes (fun i => ds[i.val]? = some .settled)) :
    ∃ out, Outputs H pv notes ds out ∧
      final.leaves = (ledger ++ emitted ds out).map (commit directHash) := by
  have one : ∀ i, ∃ pieces : Fin 3 → Note, ds[i.val]? = some .settled →
      ∃ x : TransactSettlement.Extracted H directHash (notes i) (pv i),
        TransactSettlement.Certified x ∧ ∀ j, pieces j = x.amounts.outputs (outputRow j) := by
    intro i
    by_cases active : ds[i.val]? = some .settled
    · obtain ⟨x, certificate⟩ := checked i active
      exact ⟨_, fun _ => ⟨x, certificate, fun j => rfl⟩⟩
    · exact ⟨fun _ => ⟨0, 0, 0⟩, fun h => False.elim (active h)⟩
  choose out cert using one
  refine ⟨out, cert, ?_⟩
  rw [done.leaves, leaves, List.map_append]
  congr 1
  unfold emitted
  rw [List.map_flatMap]
  suffices eq : ((kept ds).map fun i => List.ofFn (TransactStatement.commitment (pv i))) =
      ((kept ds).map fun i => (List.ofFn (out i)).map (commit directHash)) by
    simpa [List.flatMap_def] using congrArg List.flatten eq
  apply List.map_congr_left
  intro i mem
  obtain ⟨x, certificate, same⟩ := cert i ((kept_iff i).mp mem)
  rw [List.map_ofFn]
  apply congrArg List.ofFn
  funext j
  rw [Function.comp_apply, same]
  exact (certificate.outputs j).2.symm

end SealStark.BatchSettlementSoundness
