import SealPool.Example
import SealPool.LiveNullifiers

/-!
# Two identical pending deposits, one claim

Exercise both live-nullifier theorems after a nonempty history of accepted proofs. The
second deposit has exactly the same commitment as the first, including its share count.
-/

namespace SealPool.Example

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] (H : Hash D)

def pendingPre : D := pendPreOf H (pkOf H (skA H)) (pkOf H (skB H)) H.zero
def payment (time : Nat) : Note D := ⟨pendingPre H, 5, 100, time⟩
def changeNote : Note D := ⟨preA H, 5, 40, 4⟩

private def pairLeaves : List D :=
  let cm := cmOf H (pendingPre H) 5 100
  [cm, cm]

private def claimInput : Input D :=
  ⟨skA H, false, true, H.zero, pkOf H (skA H), pkOf H (skB H), 100, 0,
    pathOf H (pairLeaves H) 0, H.zero⟩

private def claimWitness : TxWitness D :=
  ⟨5, [claimInput H, dummy H (skA H)], (w1 H).outs⟩

private def claimStatement : TxStmt D :=
  { st1 H with root := rootOf H (pairLeaves H), nf := (claimWitness H).ins.map (Input.nf H 1 5) }

def OneClaimed : Prop :=
  ∃ s, Reachable (dep H) 4 s ∧ Extracted (dep H) s ∧ HashPremises (dep H) s ∧
    s.notes[0]? = some (payment H 2) ∧ s.notes[1]? = some (payment H 3) ∧
    s.notes[3]? = some (changeNote H) ∧ consumed s = [0] ∧
    s.nullifierSpent (pendingNullifier (dep H) 0 (payment H 2)) = true ∧
    s.nullifierSpent (pendingNullifier (dep H) 1 (payment H 3)) = false ∧
    s.nullifierSpent (noteNullifier (dep H) (skA H) 3 (changeNote H)) = false

private theorem claimRun (hinj : ∀ a b : Block D, H.out a = H.out b → a = b)
    (hz : ∀ b, H.out b ≠ H.zero) (hsh : InjOn H.shareLimbs (· < SHARE_BOUND)) :
    OneClaimed H := by
  have nd : (claimStatement H).nf.Nodup := by
    simp only [claimStatement, claimWitness, List.map, List.nodup_cons, List.mem_cons,
      List.mem_nil_iff, or_false, not_false_eq_true, List.nodup_nil, and_true]
    exact nf_ne hinj (by simp [Input.nkBlock, claimInput, dummy])
  have rel : RTransact H (claimStatement H) (claimWitness H) := by
    refine ⟨rfl, rfl, ?_, rfl, rfl, (rel1 hinj hz).2.2.2.2.2.1, by show 0 < SHARE_BOUND; decide,
      rfl, nd, rfl⟩
    intro i hi
    simp only [claimWitness, List.mem_cons, List.mem_nil_iff, or_false] at hi
    rcases hi with rfl | rfl
    · exact ⟨by simp [claimInput], fun _ => rfl, member_pathOf H (pairLeaves H) 0 (by decide),
        by show 100 < SHARE_BOUND; decide⟩
    · exact ⟨by simp [dummy], by simp [dummy], rfl, by show 0 < SHARE_BOUND; decide⟩
  have r1 : Reachable (dep H) 1 _ :=
    Reachable.step (env := env 1 1) (c := .registerPosition 5 0) Reachable.init (Nat.le_refl _)
      (Step.registerPosition rfl validPos rfl rfl)
  have r2 : Reachable (dep H) 2 _ :=
    Reachable.step (env := env 2 2) (c := .deposit 5 100 (pendingPre H) 0 0) r1 (by decide)
      (Step.deposit (by decide) (by decide) (hz _) validPos rfl
        (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 0 + 1 ≤ MAX_LEAVES; decide))
  have r3 : Reachable (dep H) 3 _ :=
    Reachable.step (env := env 3 2) (c := .deposit 5 100 (pendingPre H) 0 0) r2 (by decide)
      (Step.deposit (by decide) (by decide) (hz _) validPos rfl
        (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 1 + 1 ≤ MAX_LEAVES; decide))
  have r4 : Reachable (dep H) 4 _ :=
    Reachable.step (env := env 4 2) (c := .transact (claimStatement H) a1 (claimWitness H)) r3
      (by decide) (Step.transact rfl
        ⟨by decide, rfl, rfl, rfl, rfl, Or.inr rfl, by intro h; simp [claimStatement, st1] at h,
          nd, fun _ _ => rfl, fun _ => ⟨rfl, rfl⟩, _, rfl, rfl⟩)
  have finish {s : State D} (hr : Reachable (dep H) 4 s)
      (acc : s.accepted = [.tx (claimStatement H) (claimWitness H) 4])
      (n0 : s.notes[0]? = some (payment H 2)) (n1 : s.notes[1]? = some (payment H 3))
      (n3 : s.notes[3]? = some (changeNote H)) : OneClaimed H := by
    have ex : Extracted (dep H) s := by
      intro p hp
      rw [acc, List.mem_singleton] at hp
      subst p; exact rel
    have hashes : HashPremises (dep H) s :=
      ⟨fun a b _ _ _ e => hinj a b e, fun pre asset shares _ _ => hz (cmBlock H pre asset shares), hsh⟩
    have used : consumed s = [0] := by unfold consumed; rw [acc]; rfl
    refine ⟨s, hr, ex, hashes, n0, n1, n3, used, ?_, ?_, ?_⟩
    · apply ((nfInv_reachable hr).2 _).mpr
      rw [acc]
      exact List.mem_flatMap.mpr ⟨_, List.mem_singleton_self _, List.mem_cons_self⟩
    · exact refundPerPayment (dep H) 4 s hr ex hashes 1 _ (pkOf H (skA H)) (pkOf H (skB H))
        H.zero n1 (by simp [used]) rfl (fun a b _ _ _ e => hinj a b e)
    · exact exitUnspent (dep H) 4 s hr ex hashes 3 _ (skA H) H.zero n3
        (by simp [used]) rfl (fun a b _ _ _ e => hinj a b e)
  exact finish r4 rfl rfl rfl rfl

/-- A closed instance with two equal commitments, one marked payment and two live notes. -/
theorem oneClaimed : OneClaimed termHash :=
  claimRun termHash termHash_injective termHash_ne_zero (fun a b _ _ h => by simpa [termHash] using h)

end SealPool.Example
