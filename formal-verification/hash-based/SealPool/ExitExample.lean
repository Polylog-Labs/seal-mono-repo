import SealPool.DirectExit
import SealPool.Example

/-!
# Non-vacuity of direct exit and claim

The holder deposits 100 ETH units, withdraws from a different address without a relayer,
then claims the full credit after a failed ETH push. The witness satisfies the relation.
-/

namespace SealPool.Example

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] (H : Hash D)

private def blocked : Env := ⟨3, 8, fun _ => true, false⟩
private def ethNote : Note D := ⟨preA H, 0, 100, 2⟩

def DeferredExit : Prop :=
  ∃ deposit committed withdrawn paid st a w,
    Reachable (dep H) 2 deposit ∧ deposit.bal 0 = 100 ∧
    Step (dep H) blocked deposit .commitRoot committed ∧
    RTransact H st w ∧ Step (dep H) blocked committed (.transact st a w) withdrawn ∧
    withdrawn.nullifierSpent (noteNullifier (dep H) (skA H) 0 (ethNote H)) = true ∧
    withdrawn.totalShares 0 = 0 ∧ pendingOf withdrawn 3 = 100 ∧
    Step (dep H) (env 4 3) withdrawn .claim paid ∧ Reachable (dep H) 4 paid ∧
    pendingOf paid 3 = 0 ∧ paid.payments = [⟨0, 3, 100, true⟩, ⟨0, 3, 100, false⟩]

private theorem runExit (hinj : ∀ a b : Block D, H.out a = H.out b → a = b)
    (hz : ∀ b, H.out b ≠ H.zero) (hsh : InjOn H.shareLimbs (· < SHARE_BOUND)) :
    DeferredExit H := by
  have pos : ValidPosition (dep H) 0 0 :=
    ⟨by decide, by decide, fun h => absurd h (by decide)⟩
  have listed : Reachable (dep H) 1 _ :=
    Reachable.step (env := env 1 1) (c := .registerPosition 0 0) Reachable.init (Nat.le_refl _)
      (Step.registerPosition rfl pos rfl rfl)
  have deposited : Reachable (dep H) 2 _ :=
    Reachable.step (env := env 2 2) (c := .deposit 0 100 (preA H) 0 0) listed (by decide)
      (Step.deposit (by decide) (by decide) (hz _) pos rfl
        (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 0 + 1 ≤ MAX_LEAVES; decide))
  have distinct : dummyNullifier (dep H) (skA H) H.zero ≠
      noteNullifier (dep H) (skA H) 0 (ethNote H) := nf_ne hinj (by simp)
  obtain ⟨st, a, w, committed, withdrawn, deferred, rel, first, second, reached, payments,
      failed, credit, burned, marked⟩ :=
    directWithdrawal (n := ethNote H) (blind := H.zero) deposited
      (by intro p hp; change p ∈ [] at hp; cases hp)
      ⟨fun x y _ _ _ eq => hinj x y eq, fun pre asset shares _ _ => hz (cmBlock H pre asset shares), hsh⟩
      rfl (by change 0 ∉ ([] : List Nat); simp) rfl rfl (fun x y _ _ _ eq => hinj x y eq)
      (by show modeOf 0 = 0; decide) (by show (100 : Nat) ≠ 0; decide)
      (by show 100 < SHARE_BOUND; decide) (by show (100 : Nat) ≤ 100; decide)
      (by show 1 + 3 ≤ MAX_LEAVES; decide) rfl distinct blocked (by decide) (to := 3) (by decide)
  have missed := failed.mpr ⟨rfl, rfl⟩
  subst deferred
  have owed : pendingOf withdrawn 3 = 100 := credit rfl
  obtain ⟨paid, claim, final, transfer, _, cleared, _⟩ :=
    claimReady (env := env 4 3) reached (by decide)
      (by change pendingOf withdrawn 3 ≠ 0; rw [owed]; decide) rfl
  refine ⟨_, _, _, _, _, _, _, deposited, rfl, first, rel, second, marked, burned, owed,
    claim, final, cleared, ?_⟩
  rw [transfer, payments]
  change [Payment.mk 0 3 100 true, Payment.mk 0 3 (pendingOf withdrawn 3) false] = _
  rw [owed]

/-- A direct exit, failed push and subsequent full claim, with no premises left. -/
theorem deferredExit : DeferredExit termHash :=
  runExit termHash termHash_injective termHash_ne_zero (fun a b _ _ h => by simpa [termHash] using h)

end SealPool.Example
