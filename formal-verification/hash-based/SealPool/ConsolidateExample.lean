import SealPool.Example
import SealPool.ConsolidateEffects

/-!
# A reachable consolidation

Two identical deposits occupy different leaf indices. The owner spends both in
one consolidation, filling the remaining six slots with zero-share dummies.
This is an example for the ledger and relation under the free term hash. It does
not assert that the production prover generates an accepting trace.
-/

namespace SealPool.Example.Consolidate

open SealPool.Example

private abbrev H := termHash

private def deployment := { dep H with consolidateEnabled := true }

private def deposits := [cmA H, cmA H]

private def spend (i : Nat) : Input Term :=
  { inA H with index := i, path := pathOf H deposits i }

private def pad (i : Nat) : Input Term := { dummy H (skA H) with index := i }

private def witness : ConsWitness Term :=
  ⟨skA H, 5, [spend 0, spend 1, pad 2, pad 3, pad 4, pad 5, pad 6, pad 7], H.zero, 200⟩

private def statement : ConsStmt Term :=
  ⟨rootOf H deposits, witness.ins.map (Input.nf H 1 5), cmOf H (preA H) 5 200, 100, 1⟩

private theorem distinct : statement.nf.Nodup := by
  simp only [statement, witness, List.map, List.nodup_cons, List.mem_cons, List.mem_nil_iff,
    or_false, not_false_eq_true, List.nodup_nil, and_true, not_or]
  repeat' first | constructor | apply nf_ne termHash_injective
  all_goals simp [Input.nkBlock, spend, pad, inA, dummy]

private theorem relation : RConsolidate H statement witness := by
  refine ⟨rfl, ?_, rfl, rfl, by show 200 < SHARE_BOUND; decide, rfl, distinct⟩
  intro i hi
  simp only [witness, List.mem_cons, List.mem_nil_iff, or_false] at hi
  rcases hi with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl
  · exact ⟨rfl, rfl, by simp [spend, inA], by simp [spend, inA],
      member_pathOf H deposits 0 (by decide), by show 100 < SHARE_BOUND; decide⟩
  · exact ⟨rfl, rfl, by simp [spend, inA], by simp [spend, inA],
      member_pathOf H deposits 1 (by decide), by show 100 < SHARE_BOUND; decide⟩
  all_goals
    exact ⟨rfl, rfl, by simp [pad, dummy], by simp [pad, dummy], by simp [pad, dummy],
      by show 0 < SHARE_BOUND; decide⟩

/-- The relation and actual ledger transition can hold together. The amount of token
5 held in custody stays at 200 and exactly the two deposit indices are consumed. -/
theorem run :
    ∃ (d : Deployment Term) (s s' : State Term) (st : ConsStmt Term) (w : ConsWitness Term),
      Reachable d 3 s ∧ RConsolidate termHash st w ∧
      ConsStep d (env 4 2) s st 0 0 0 100 w s' ∧ Reachable d 4 s' ∧
      Consolidation.Effects d (env 4 2) s s' st 0 0 0 100 w ∧
      d.H = termHash ∧ s.leaves = [cmA termHash, cmA termHash] ∧
      consumed s' = [0, 1] ∧ w.outShares = 200 ∧ s'.totalShares 5 = 200 ∧
      s'.bal 5 = 200 ∧ s'.payments = [] := by
  have valid : ValidPosition deployment 5 0 :=
    ⟨by decide, by decide, fun h => absurd h (by decide)⟩
  have r1 : Reachable deployment 1 _ :=
    Reachable.step (env := env 1 1) (c := .registerPosition 5 0) Reachable.init (Nat.le_refl _)
      (Step.registerPosition rfl valid rfl rfl)
  have r2 : Reachable deployment 2 _ :=
    Reachable.step (env := env 2 2) (c := .deposit 5 100 (preA H) 0 0) r1 (by decide)
      (Step.deposit (by decide) (by decide) (termHash_ne_zero _) valid rfl
        (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 0 + 1 ≤ MAX_LEAVES; decide))
  have r3 : Reachable deployment 3 _ :=
    Reachable.step (env := env 3 2) (c := .deposit 5 100 (preA H) 0 0) r2 (by decide)
      (Step.deposit (by decide) (by decide) (termHash_ne_zero _) valid rfl
        (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 1 + 1 ≤ MAX_LEAVES; decide))
  have r4 : Reachable deployment 4 _ :=
    Reachable.step (env := env 4 2) (c := .consolidate statement 0 0 0 100 witness) r3
      (by decide) (Step.consolidate ⟨rfl, by decide, rfl, rfl, rfl, Or.inr rfl, distinct,
        fun _ _ => rfl, rfl⟩)
  refine ⟨_, _, _, _, _, r3, relation, ?_, r4, Consolidation.effects r3 ?_,
    rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩
  all_goals exact ⟨rfl, by decide, rfl, rfl, rfl, Or.inr rfl, distinct, fun _ _ => rfl, rfl⟩

end SealPool.Example.Consolidate
