import SealPool.PreparedExit
import SealPool.Example
import SealPool.AssetFlow
import SealPool.SplitRedemption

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
      rfl (by change 0 ∉ ([] : List Nat); simp) rfl (fun x y _ _ _ eq => hinj x y eq)
      (by show modeOf 0 = 0; decide) (by show (100 : Nat) ≠ 0; decide)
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

private def market : Deployment Term := { dep termHash with aaveEnabled := true, weth := 4 }
private def yieldNote : Note Term := ⟨preA termHash, positionId 0 1, 100000000, 2⟩

/-- With 100 units deposited, burning 40.5 million shares pays 40 units,
then burning the remaining 59.5 million pays 59. One burn would pay 100. -/
theorem splitDeposit :
    ∃ funded last,
      AssetFlow.Trace market 2 funded [.registerPosition 0 1, .deposit 0 100 (preA termHash) 1 0] ∧
      AssetFlow.accounted 0 funded = 100 ∧
      aaveAssets funded yieldNote.asset yieldNote.shares = 100 ∧
      AaveRate.Burns market yieldNote.asset funded last yieldNote.shares 99 ∧
      last.totalShares yieldNote.asset = 0 ∧ last.aBal 0 = 1 := by
  have pos : ValidPosition market 0 1 :=
    ⟨by decide, by decide, fun _ => ⟨rfl, by decide⟩⟩
  have listed := AssetFlow.Trace.step (dep := market) (env := env 1 1)
    .init (Nat.le_refl _) (Step.registerPosition rfl pos rfl rfl)
  have deposited := AssetFlow.Trace.step (env := env 2 2)
    (c := .deposit 0 100 (preA termHash) 1 0) listed (by decide)
    (Step.deposit (by decide) (by decide) (termHash_ne_zero _) pos rfl (fun _ => rfl)
      (by show (100000000 : Nat) ≠ 0; decide)
      (by show (100000000 : Nat) ≤ MAX_SHARES; decide) (by show 0 + 1 ≤ MAX_LEAVES; decide))
  let source {s calls} (_ : AssetFlow.Trace market 2 s calls) := s
  let after (s : State Term) (supply reserve withdrawn : Nat) :=
    { s with totalShares := upd s.totalShares yieldNote.asset supply,
             aBal := upd s.aBal 0 reserve, bal := upd s.bal 0 withdrawn }
  let mid := after (source deposited) 59500000 60 40
  let last := after mid 0 1 99
  refine ⟨_, last, deposited, deposited.exactly (t := 0) (by decide), rfl, ?_, ?_, ?_⟩
  · refine .cons (env := env 3 2) (mid := mid) (next := mid)
      (k := 40500000) (q := 40) (rest := 59500000) (paid := 59) ?_ rfl rfl
      (.cons (env := env 4 2) (mid := last) (next := last)
        (k := 59500000) (q := 59) (rest := 0) (paid := 0) ?_ rfl rfl .nil)
    all_goals simp only [redeem, yieldNote, modeOf, tokenOf, positionId, aaveAssets, env, market,
      source, mid, last, after, upd_same, initState, depositShares, VIRTUAL_SHARES] <;> rfl
  · rfl
  · rfl

/-- Deposit 100 ETH units into Aave, accrue seven, then withdraw. The quote is
⌊100 · 108 / 101⌋ = 106. One unit remains in the reserve. The recipient's first
push fails, so it claims the 106 units in a separate transaction. -/
theorem deferredAaveExit :
    ∃ earned committed withdrawn paid st a w,
      Reachable market 3 earned ∧ earned.aBal 0 = 107 ∧
      earned.totalShares (positionId 0 1) = 100000000 ∧
      aaveAssets earned (positionId 0 1) 100000000 = 106 ∧
      Step market blocked earned .commitRoot committed ∧
      RTransact termHash st w ∧ Step market blocked committed (.transact st a w) withdrawn ∧
      withdrawn.nullifierSpent (noteNullifier market (skA termHash) 0 yieldNote) = true ∧
      withdrawn.totalShares (positionId 0 1) = 0 ∧ withdrawn.aBal 0 = 1 ∧
      pendingOf withdrawn 3 = 106 ∧
      Step market (env 4 3) withdrawn .claim paid ∧ Reachable market 4 paid ∧
      pendingOf paid 3 = 0 ∧ paid.payments = [⟨0, 3, 106, true⟩, ⟨0, 3, 106, false⟩] := by
  have pos : ValidPosition market 0 1 :=
    ⟨by decide, by decide, fun _ => ⟨rfl, by decide⟩⟩
  have listed : Reachable market 1 _ :=
    Reachable.step (env := env 1 1) (c := .registerPosition 0 1) Reachable.init
      (Nat.le_refl _) (Step.registerPosition rfl pos rfl rfl)
  have deposited : Reachable market 2 _ :=
    Reachable.step (env := env 2 2) (c := .deposit 0 100 (preA termHash) 1 0) listed (by decide)
      (Step.deposit (by decide) (by decide) (termHash_ne_zero _) pos rfl (fun _ => rfl)
        (by show (100000000 : Nat) ≠ 0; decide)
        (by show (100000000 : Nat) ≤ MAX_SHARES; decide) (by show 0 + 1 ≤ MAX_LEAVES; decide))
  have earned : Reachable market 3 _ :=
    Reachable.step (env := env 3 2) (c := .accrue 0 7) deposited (by decide) Step.accrue
  have distinct : dummyNullifier market (skA termHash) termHash.zero ≠
      noteNullifier market (skA termHash) 0 yieldNote := nf_ne termHash_injective (by simp)
  obtain ⟨st, a, w, committed, withdrawn, deferred, rel, first, second, reached, payments,
      failed, credit, burned, marked, reserve⟩ :=
    directAaveWithdrawal (n := yieldNote) (blind := termHash.zero) earned
      (by intro p hp; change p ∈ [] at hp; cases hp)
      ⟨fun x y _ _ _ eq => termHash_injective x y eq,
       fun pre asset shares _ _ => termHash_ne_zero (cmBlock termHash pre asset shares),
       fun a b _ _ h => by simpa [market, dep, termHash] using h⟩
      rfl (by change 0 ∉ ([] : List Nat); simp) rfl
      (fun x y _ _ _ eq => termHash_injective x y eq)
      (by show modeOf (positionId 0 1) = 1; decide) rfl
      (by show (106 : Nat) ≠ 0; decide) (by show 1 + 3 ≤ MAX_LEAVES; decide)
      rfl distinct blocked (by decide) rfl (to := 3) (by decide)
  have missed := failed.mpr ⟨rfl, rfl⟩
  subst deferred
  have owed : pendingOf withdrawn 3 = 106 := credit rfl
  change withdrawn.aBal 0 + 106 = 107 at reserve
  obtain ⟨paid, claim, final, transfer, _, cleared, _⟩ :=
    claimReady (env := env 4 3) reached (by decide)
      (by change pendingOf withdrawn 3 ≠ 0; rw [owed]; decide) rfl
  refine ⟨_, _, _, _, _, _, _, earned, rfl, rfl, rfl, first, rel, second, marked,
    burned, by omega, owed, claim, final, cleared, ?_⟩
  rw [transfer, payments]
  change [Payment.mk 0 3 106 true, Payment.mk 0 3 (pendingOf withdrawn 3) false] = _
  rw [owed]

/-- A withdrawal prepared when one deposit backed the reserve. Another holder
deposits 100 units before inclusion and the reserve earns 14. Redeeming the
original 100 million shares pays ⌊100 · 215 / 201⌋ = 106 at the deadline. -/
theorem preparedAaveExit :
    ∃ source later paid,
      Reachable market 2 source ∧ source.leaves.length = 1 ∧
      AfterCommit market source (env 3 8) 5 later ∧ later.leaves.length = 2 ∧
      later.rootTime (currentRoot termHash source) ≠ 0 ∧
      aaveAssets source yieldNote.asset yieldNote.shares = 100 ∧
      aaveAssets later yieldNote.asset yieldNote.shares = 106 ∧
      let st := DirectExit.statementUntil market source yieldNote 0 (skA termHash) termHash.zero 6 3
      let w := DirectExit.witness market source yieldNote 0 (skA termHash) termHash.zero termHash.zero
      RTransact termHash st w ∧
      Step market (env 6 7) later (.transact st (DirectExit.argsUntil 6 3) w) paid ∧
      Reachable market 6 paid ∧ paid.payments = [⟨0, 3, 106, false⟩] ∧
      paid.totalShares yieldNote.asset = 100000000 ∧ paid.aBal 0 = 108 ∧
      paid.nullifierSpent (noteNullifier market (skA termHash) 0 yieldNote) = true ∧
      paid.nullifierSpent (dummyNullifier market (skA termHash) termHash.zero) = true := by
  have pos : ValidPosition market 0 1 :=
    ⟨by decide, by decide, fun _ => ⟨rfl, by decide⟩⟩
  have listed : Reachable market 1 _ :=
    Reachable.step (env := env 1 1) (c := .registerPosition 0 1) Reachable.init
      (Nat.le_refl _) (Step.registerPosition rfl pos rfl rfl)
  have deposited : Reachable market 2 _ :=
    Reachable.step (env := env 2 2) (c := .deposit 0 100 (preA termHash) 1 0) listed (by decide)
      (Step.deposit (by decide) (by decide) (termHash_ne_zero _) pos rfl (fun _ => rfl)
        (by show (100000000 : Nat) ≠ 0; decide)
        (by show (100000000 : Nat) ≤ MAX_SHARES; decide) (by show 0 + 1 ≤ MAX_LEAVES; decide))
  have beginAt {s : State Term} (_ : Reachable market 2 s) :
      AfterCommit market s (env 3 8) 3 (commit termHash 3 s) := .start
  have other := AfterCommit.step (env := env 4 4) (c := .deposit 0 100 (preB termHash) 1 0)
    (beginAt deposited) (by decide)
    (Step.deposit (by decide) (by decide) (termHash_ne_zero _) pos rfl (fun _ => rfl)
      (by show (100000000 : Nat) ≠ 0; decide)
      (by show (100000000 : Nat) ≤ MAX_SHARES; decide) (by show 1 + 1 ≤ MAX_LEAVES; decide))
  have run := AfterCommit.step (env := env 5 5) (c := .accrue 0 14) other (by decide) Step.accrue
  have distinct : dummyNullifier market (skA termHash) termHash.zero ≠
      noteNullifier market (skA termHash) 0 yieldNote := nf_ne termHash_injective (by simp)
  obtain ⟨valid, _, paid, deferred, tx, reached, payments, failed, _, burned, marked, reserve⟩ :=
    preparedWithdrawal (n := yieldNote) (blind := termHash.zero) (expiry := 6) (to := 3)
      deposited (by decide) (by decide) run
      (by intro p hp; change p ∈ [] at hp; cases hp)
      ⟨fun x y _ _ _ eq => termHash_injective x y eq,
       fun pre asset shares _ _ => termHash_ne_zero (cmBlock termHash pre asset shares),
       fun a b _ _ h => by simpa [market, dep, termHash] using h⟩
      rfl (by change 0 ∉ ([] : List Nat); simp) rfl
      (fun x y _ _ _ eq => termHash_injective x y eq)
      (by show (100000000 : Nat) ≠ 0; decide) (by show 2 + 3 ≤ MAX_LEAVES; decide)
      rfl distinct (env 6 7) (by decide) (by decide) (by decide)
      (Or.inr ⟨rfl, rfl, rfl, run.positive rfl (by show (100 : Nat) ≠ 0; decide)⟩)
  have delivered : deferred = false := by
    cases deferred with
    | false => rfl
    | true => cases (failed.mp rfl).2
  subst deferred
  have debit := reserve rfl
  change paid.aBal 0 + 106 = 214 at debit
  refine ⟨_, _, paid, deposited, rfl, run, rfl, (run.timestamp (by decide)).2,
    rfl, rfl, valid, tx, reached, payments, burned, by omega, ?_, ?_⟩
  · rw [marked]; exact mark_mem _ (by simp [DirectExit.statementUntil])
  · rw [marked]; exact mark_mem _ (by simp [DirectExit.statementUntil])

end SealPool.Example
