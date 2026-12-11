import SealPool.Authorization
import SealPool.LiveExample

/-!
# A refund at the deadline against an older root

Commit a first payment, deposit the same commitment again and refund only the first.
The newer payment has not yet reached its own deadline when the first refund settles.
-/

namespace SealPool.Example

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] (H : Hash D)

private def oldTree : List D := [cmOf H (pendingPre H) 5 100]
private def deadline : Nat := 2 + REFUND_DELAY
private def context : CtxArgs := { a1 with expiry := deadline }

private def refundInput : Input D :=
  ⟨skB H, false, true, H.zero, pkOf H (skA H), pkOf H (skB H), 100, 0,
    pathOf H (oldTree H) 0, H.zero⟩

private def refundWitness : TxWitness D :=
  ⟨5, [refundInput H, dummy H (skB H)], (w1 H).outs⟩

private def refundStatement : TxStmt D :=
  { st1 H with
    root := rootOf H (oldTree H)
    nf := (refundWitness H).ins.map (Input.nf H 1 5)
    ctx := (dep H).ctxHash context
    refund := true }

def RefundAtDeadline : Prop :=
  ∃ s p e, Reachable (dep H) deadline s ∧ Extracted (dep H) s ∧ HashPremises (dep H) s ∧
    p ∈ s.accepted ∧ e ∈ p.spends ∧ e.refund = true ∧ e.index = 0 ∧
    s.notes[e.index]? = some (payment H 2) ∧ s.notes[1]? = some (payment H 3) ∧
    MaySpend H e.sk e.refund (payment H 2).pre ∧
    (payment H 2).time + REFUND_DELAY = e.time ∧ e.time < (payment H 3).time + REFUND_DELAY ∧
    s.nullifierSpent (pendingNullifier (dep H) 1 (payment H 3)) = false

private theorem commitTime (s : State D) (old : ∀ r, s.rootTime r ≤ 2) :
    (commit H 2 s).rootTime (currentRoot H s) ≤ 2 := by
  simp only [commit]
  split
  · rw [upd_same]; exact Nat.le_refl _
  · exact old _

private theorem elapsed (s : State D) (r : D) (known : s.rootTime r ≠ 0) (early : s.rootTime r ≤ 2) :
    (useRoot H deadline s r).rootTime r + REFUND_DELAY ≤ deadline := by
  rw [useRoot_known _ _ _ known]
  exact Nat.add_le_add_right early _

private theorem refundRun (hinj : ∀ a b : Block D, H.out a = H.out b → a = b)
    (hz : ∀ b, H.out b ≠ H.zero) (hsh : InjOn H.shareLimbs (· < SHARE_BOUND)) :
    RefundAtDeadline H := by
  have nd : (refundStatement H).nf.Nodup := by
    simp only [refundStatement, refundWitness, List.map, List.nodup_cons, List.mem_cons,
      List.mem_nil_iff, or_false, not_false_eq_true, List.nodup_nil, and_true]
    exact nf_ne hinj (by simp [Input.nkBlock, refundInput, dummy])
  have rel : RTransact H (refundStatement H) (refundWitness H) := by
    refine ⟨rfl, rfl, ?_, rfl, rfl, (rel1 hinj hz).2.2.2.2.2.1, by show 0 < SHARE_BOUND; decide,
      rfl, nd, rfl⟩
    intro i hi
    simp only [refundWitness, List.mem_cons, List.mem_nil_iff, or_false] at hi
    rcases hi with rfl | rfl
    · exact ⟨by simp [refundInput], fun _ => rfl, member_pathOf H (oldTree H) 0 (by decide),
        by show 100 < SHARE_BOUND; decide⟩
    · exact ⟨by simp [dummy], by simp [dummy], rfl, by show 0 < SHARE_BOUND; decide⟩
  have listed : Reachable (dep H) 1 _ :=
    Reachable.step (env := env 1 1) (c := .registerPosition 5 0) Reachable.init (Nat.le_refl _)
      (Step.registerPosition rfl validPos rfl rfl)
  have one : Reachable (dep H) 2 _ :=
    Reachable.step (env := env 2 2) (c := .deposit 5 100 (pendingPre H) 0 0) listed (by decide)
      (Step.deposit (by decide) (by decide) (hz _) validPos rfl
        (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 0 + 1 ≤ MAX_LEAVES; decide))
  have committed : Reachable (dep H) 2 _ :=
    Reachable.step (env := env 2 2) (c := .commitRoot) one (by decide) Step.commitRoot
  have two : Reachable (dep H) 3 _ :=
    Reachable.step (env := env 3 2) (c := .deposit 5 100 (pendingPre H) 0 0) committed (by decide)
      (Step.deposit (by decide) (by decide) (hz _) validPos rfl
        (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 1 + 1 ≤ MAX_LEAVES; decide))
  have refunded : Reachable (dep H) deadline _ :=
    Reachable.step (env := env deadline 3) (c := .transact (refundStatement H) context (refundWitness H))
      two (by decide)
      (Step.transact rfl
        ⟨by decide, rfl, rfl, rfl, rfl, Or.inl (commit_known H _ (now := 2) (by decide)),
          fun _ => elapsed H _ _ (commit_known H _ (now := 2) (by decide)) (commitTime H _ (by
            intro r
            change upd (fun _ => 0) (rootOf H []) 1 r ≤ 2
            unfold upd
            split <;> simp)),
          nd, fun _ _ => rfl, fun _ => ⟨rfl, rfl⟩, _, rfl, rfl⟩)
  have finish {s : State D} (hr : Reachable (dep H) deadline s)
      (acc : s.accepted = [.tx (refundStatement H) (refundWitness H) deadline])
      (n0 : s.notes[0]? = some (payment H 2)) (n1 : s.notes[1]? = some (payment H 3)) :
      RefundAtDeadline H := by
    have ex : Extracted (dep H) s := by
      intro p hp
      rw [acc, List.mem_singleton] at hp
      subst p; exact rel
    have hashes : HashPremises (dep H) s :=
      ⟨fun a b _ _ _ e => hinj a b e, fun pre asset shares _ _ => hz (cmBlock H pre asset shares), hsh⟩
    let p := Accepted.tx (refundStatement H) (refundWitness H) deadline
    let e : Spend D := ⟨0, skB H, true, deadline⟩
    have hp : p ∈ s.accepted := by rw [acc]; exact List.mem_singleton_self _
    have he : e ∈ p.spends := List.mem_cons_self
    obtain ⟨n, hn, auth⟩ := authorization (dep H) _ s hr ex hashes p hp e he
    change s.notes[0]? = some n at hn
    rw [n0, Option.some.injEq] at hn
    subst n
    refine ⟨s, p, e, hr, ex, hashes, hp, he, rfl, rfl, n0, n1, auth, rfl,
      by show 2 + REFUND_DELAY < 3 + REFUND_DELAY; decide, ?_⟩
    have used : consumed s = [0] := by unfold consumed; rw [acc]; rfl
    exact refundPerPayment (dep H) deadline s hr ex hashes 1 _ (pkOf H (skA H)) (pkOf H (skB H))
      H.zero n1 (by simp [used]) rfl (fun a b _ _ _ eq => hinj a b eq)
  exact finish refunded rfl rfl rfl

theorem refundAtDeadline : RefundAtDeadline termHash :=
  refundRun termHash termHash_injective termHash_ne_zero (fun a b _ _ h => by simpa [termHash] using h)

end SealPool.Example
