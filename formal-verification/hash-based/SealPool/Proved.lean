import SealPool.Frame

/-!
# Proved properties

Contract-level facts that need no premise: listing is add-only, nullifiers stay spent, no
nullifier is accepted twice (goal 2 at the nullifier level), every payment goes to a party
bound into an accepted statement's `ctx` (goal 4), and Aave redemptions are covered by the
pool's aTokens (goal 3, Aave backing).
-/

namespace SealPool

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D]

/-- The nullifier invariant: accepted nullifiers are distinct and exactly the marked ones. -/
def NfInv (s : State D) : Prop :=
  (s.accepted.flatMap Accepted.nfs).Nodup ∧
  ∀ n, s.nullifierSpent n = true ↔ n ∈ s.accepted.flatMap Accepted.nfs

theorem NfInv.of_book {s s' : State D} (b : Book s s') (h : NfInv s) : NfInv s' := by
  unfold NfInv; rw [b.accepted, b.spent]; exact h

/-- Accepting a proof whose nullifiers are distinct and unmarked keeps the invariant. -/
theorem NfInv.accept {s s' : State D} {p : Accepted D} (h : NfInv s) (hnd : p.nfs.Nodup)
    (hun : ∀ n ∈ p.nfs, s.nullifierSpent n = false) (ha : s'.accepted = s.accepted ++ [p])
    (hs : s'.nullifierSpent = mark s.nullifierSpent p.nfs) : NfInv s' := by
  unfold NfInv; rw [ha, hs]
  refine ⟨?_, ?_⟩
  · simp only [List.flatMap_append, List.flatMap_cons, List.flatMap_nil, List.append_nil]
    refine List.nodup_append.2 ⟨h.1, hnd, ?_⟩
    intro a ha b hb hab; subst hab
    have := (h.2 a).mpr ha; rw [hun a hb] at this; cases this
  · intro n
    simp [mark, h.2]

/-- What a direct `transact` does to the fields the goals read. -/
theorem txStep_spec {dep : Deployment D} {env : Env} {s s' : State D} {st : TxStmt D}
    {a : CtxArgs} {w : TxWitness D} (h : TxStep dep env s st a w s') :
    st.ctx = dep.ctxHash a ∧ st.nf.Nodup ∧ (∀ n ∈ st.nf, s.nullifierSpent n = false) ∧
    s'.registered = s.registered ∧ (NfInv s → NfInv s') ∧
    (∀ n, s.nullifierSpent n = true → s'.nullifierSpent n = true) ∧
    ∃ new, s'.payments = s.payments ++ new ∧ ∀ p ∈ new, PaidTo env a p := by
  obtain ⟨-, hctx, -, -, -, -, -, hnd, hun, -, s₂, hs₂, hpay⟩ := h
  have bu := useRoot_book dep.H env.now s st.root
  have fu := useRoot_frame dep.H env.now s st.root
  obtain ⟨r2, sp2, ac2, pm2, -, -, -⟩ := settleTx_spec hs₂
  have hun' : ∀ n ∈ st.nf, (useRoot dep.H env.now s st.root).nullifierSpent n = false := by
    rw [bu.spent]; exact hun
  -- the state after settling, before any payout
  have k2 : s₂.registered = s.registered ∧ (NfInv s → NfInv s₂) ∧
      (∀ n, s.nullifierSpent n = true → s₂.nullifierSpent n = true) := by
    refine ⟨r2.trans bu.registered, fun hi => ?_, fun n hn => ?_⟩
    · exact NfInv.accept (p := .tx st w env.now) (hi.of_book bu) hnd hun' ac2 sp2
    · rw [sp2]; exact mark_mono (by rw [bu.spent]; exact hn)
  refine ⟨hctx, hnd, hun, ?_⟩
  split at hpay
  · subst hpay
    exact ⟨k2.1, k2.2.1, k2.2.2, [], by simp [pm2, fu.2.2.2.2], by simp⟩
  · obtain ⟨b, new, hnew, hp⟩ := payout_spec hpay
    refine ⟨b.registered.trans k2.1, fun hi => (k2.2.1 hi).of_book b, fun n hn => ?_, new, ?_, ?_⟩
    · rw [b.spent]; exact k2.2.2 n hn
    · rw [hnew, pm2, fu.2.2.2.2]
    · intro p hp'; rcases hp p hp' with e | e
      · exact Or.inl e
      · exact Or.inr e

theorem consStep_spec {dep : Deployment D} {env : Env} {s s' : State D} {st : ConsStmt D}
    {relayer memoHash hint expiry : Nat} {w : ConsWitness D}
    (h : ConsStep dep env s st relayer memoHash hint expiry w s') :
    s'.registered = s.registered ∧ (NfInv s → NfInv s') ∧
    (∀ n, s.nullifierSpent n = true → s'.nullifierSpent n = true) ∧ s'.payments = s.payments := by
  obtain ⟨-, -, -, -, -, -, hnd, hun, hs⟩ := h
  have bu := useRoot_book dep.H env.now s st.root
  have fu := useRoot_frame dep.H env.now s st.root
  unfold insertLeaves at hs
  split at hs
  · simp only [Option.map_some, Option.some.injEq] at hs; subst hs
    refine ⟨bu.registered, fun hi => ?_, fun n hn => ?_, fu.2.2.2.2⟩
    · exact NfInv.accept (p := .cons st w env.now) (hi.of_book bu) hnd
        (by rw [bu.spent]; exact hun) rfl rfl
    · exact mark_mono (by rw [bu.spent]; exact hn)
  · simp at hs

/-- What a batch does to the fields the goals read. Every payment goes to a party of a row
that settled in this batch: its nullifiers were unspent before and are spent after. A skipped
row pays nothing, its relayer's fee included. -/
theorem settle_spec {dep : Deployment D} {env : Env}
    {s s' : State D} {slots : List (Slot D)} (h : Settle dep env s slots s') :
    s'.registered = s.registered ∧ (NfInv s → NfInv s') ∧
    (∀ n, s.nullifierSpent n = true → s'.nullifierSpent n = true) ∧
    ∃ new, s'.payments = s.payments ++ new ∧
      ∀ p ∈ new, ∃ sl ∈ slots, sl.st.ctx = dep.ctxHash sl.side.ctx ∧ PaidTo env sl.side.ctx p ∧
        ∀ n ∈ sl.st.nf, s.nullifierSpent n = false ∧ s'.nullifierSpent n = true := by
  induction h with
  | nil => exact ⟨rfl, id, fun _ h => h, [], by simp, by simp⟩
  | skip _ _ _ ih =>
    obtain ⟨r, i, m, new, hn, hp⟩ := ih
    exact ⟨r, i, m, new, hn, fun p hp' => by
      obtain ⟨sl, hsl, h⟩ := hp p hp'; exact ⟨sl, List.mem_cons_of_mem _ hsl, h⟩⟩
  | @settle s sl rest s₂ s₃ s' hchk hfresh hs₂ hpay _ ih =>
    obtain ⟨r, i, m, new, hn, hp⟩ := ih
    obtain ⟨r2, sp2, ac2, pm2, -, -, -⟩ := settleTx_spec hs₂
    have hun : ∀ n ∈ sl.st.nf, s.nullifierSpent n = false := by
      intro n hn'
      cases hv : s.nullifierSpent n
      · rfl
      · exact (hfresh (Or.inr (Or.inl (Or.inr (Or.inl ⟨n, hn', hv⟩))))).elim
    have k2 : s₂.registered = s.registered ∧ (NfInv s → NfInv s₂) ∧
        (∀ n, s.nullifierSpent n = true → s₂.nullifierSpent n = true) := by
      exact ⟨r2, fun hi => NfInv.accept (p := .tx sl.st sl.w env.now) hi hchk.2.2.2.2.1 hun ac2 sp2,
        fun n hn => by rw [sp2]; exact mark_mono hn⟩
    have own : ∀ n ∈ sl.st.nf, s₂.nullifierSpent n = true := fun n hn => by
      rw [sp2]; exact mark_mem _ hn
    -- the row's own payments
    have k3 : s₃.registered = s.registered ∧ (NfInv s → NfInv s₃) ∧
        (∀ n, s.nullifierSpent n = true → s₃.nullifierSpent n = true) ∧
        (∀ n ∈ sl.st.nf, s₃.nullifierSpent n = true) ∧
        ∃ n3, s₃.payments = s.payments ++ n3 ∧ ∀ p ∈ n3, PaidTo env sl.side.ctx p := by
      split at hpay
      · subst hpay; exact ⟨k2.1, k2.2.1, k2.2.2, own, [], by simp [pm2], by simp⟩
      · obtain ⟨b, n3, h3, hp3⟩ := payout_spec hpay
        refine ⟨b.registered.trans k2.1, fun hi => (k2.2.1 hi).of_book b,
          fun n hn => by rw [b.spent]; exact k2.2.2 n hn,
          fun n hn => by rw [b.spent]; exact own n hn, n3, by rw [h3, pm2], ?_⟩
        intro p hp'; rcases hp3 p hp' with e | e
        · exact Or.inl e
        · exact Or.inr e
    obtain ⟨r3, i3, m3, o3, n3, h3, hp3⟩ := k3
    refine ⟨r.trans r3, fun hi => i (i3 hi), fun n hn => m n (m3 n hn), n3 ++ new,
      by rw [hn, h3, List.append_assoc], ?_⟩
    intro p hp'
    rcases List.mem_append.1 hp' with hp' | hp'
    · exact ⟨sl, List.mem_cons_self .., hchk.1, hp3 p hp',
        fun n hn' => ⟨hun n hn', m n (o3 n hn')⟩⟩
    · obtain ⟨sl', hsl, hc, hpd, hnf⟩ := hp p hp'
      refine ⟨sl', List.mem_cons_of_mem _ hsl, hc, hpd, fun n hn' => ⟨?_, (hnf n hn').2⟩⟩
      cases hv : s.nullifierSpent n
      · rfl
      · have h0 := (hnf n hn').1
        rw [m3 n hv] at h0
        cases h0

/-- Per step: listing, nullifier marks and the nullifier invariant. -/
theorem step_spec {dep : Deployment D} {env : Env} {s s' : State D} {c : Call D}
    (h : Step dep env s c s') :
    (∀ id, s.registered id = true → s'.registered id = true) ∧ (NfInv s → NfInv s') ∧
    (∀ n, s.nullifierSpent n = true → s'.nullifierSpent n = true) := by
  cases h with
  | @registerPosition token mode _ _ _ _ =>
    refine ⟨fun id hid => ?_, id, fun _ h => h⟩
    by_cases e : id = positionId token mode
    · subst e; simp
    · simp [upd_other _ _ e, hid]
  | deposit => exact ⟨fun _ h => h, id, fun _ h => h⟩
  | commitRoot =>
    have b := commit_book dep.H env.now s
    exact ⟨fun _ h => by rw [b.registered]; exact h, NfInv.of_book b, fun _ h => by rw [b.spent]; exact h⟩
  | transact _ ht =>
    obtain ⟨-, -, -, r, i, m, -⟩ := txStep_spec ht
    exact ⟨fun _ h => by rw [r]; exact h, i, m⟩
  | transactForAction _ ht =>
    obtain ⟨-, -, -, r, i, m, -⟩ := txStep_spec ht
    exact ⟨fun _ h => by rw [r]; exact h, i, m⟩
  | consolidate hc =>
    obtain ⟨r, i, m, -⟩ := consStep_spec hc
    exact ⟨fun _ h => by rw [r]; exact h, i, m⟩
  | settleVerified _ _ _ _ hs =>
    obtain ⟨r, i, m, -⟩ := settle_spec hs
    exact ⟨fun _ h => by rw [r]; exact h, i, m⟩
  | claim | claimFor => exact ⟨fun _ h => h, id, fun _ h => h⟩
  | donate => exact ⟨fun _ h => h, id, fun _ h => h⟩
  | accrue => exact ⟨fun _ h => h, id, fun _ h => h⟩

/-- Listing is add-only: no step unlists a position (§4.9). -/
theorem registered_monotone {dep : Deployment D} {env : Env} {s s' : State D} {c : Call D}
    (h : Step dep env s c s') {id : PosId} (hid : s.registered id = true) :
    s'.registered id = true := (step_spec h).1 id hid

/-- A spent nullifier stays spent. -/
theorem spent_monotone {dep : Deployment D} {env : Env} {s s' : State D} {c : Call D}
    (h : Step dep env s c s') {n : D} (hn : s.nullifierSpent n = true) :
    s'.nullifierSpent n = true := (step_spec h).2.2 n hn

/-- **Goal 2 (nullifiers).** No nullifier is accepted twice, and only accepted nullifiers are marked. -/
theorem nfInv_reachable {dep : Deployment D} {t : Nat} {s : State D} (h : Reachable dep t s) :
    NfInv s := by
  induction h with
  | init => exact ⟨by simp [initState], by simp [initState]⟩
  | step _ _ hs ih => exact (step_spec hs).2.1 ih

theorem nullifiersOnce (dep : Deployment D) : Goal_nullifiersOnce dep :=
  fun _ _ h => (nfInv_reachable h).1

/-- **Goal 4.** Every payment goes to a recipient or relayer bound into an accepted statement's
`ctx` (the relayer receives exactly the fee), or delivers a credit to its owner. -/
theorem payoutsBound (dep : Deployment D) : Goal_payoutsBound dep := by
  intro env s c s' h
  cases h with
  | registerPosition => exact ⟨[], by simp, by simp⟩
  | deposit => exact ⟨[], by simp, by simp⟩
  | commitRoot => exact ⟨[], by simp [(commit_frame dep.H env.now s).2.2.2.2], by simp⟩
  | transact _ ht =>
    obtain ⟨hctx, -, -, -, -, -, new, hn, hp⟩ := txStep_spec ht
    exact ⟨new, hn, fun p hp' => ⟨hctx, hp p hp'⟩⟩
  | transactForAction _ ht =>
    obtain ⟨hctx, -, -, -, -, -, new, hn, hp⟩ := txStep_spec ht
    exact ⟨new, hn, fun p hp' => ⟨hctx, hp p hp'⟩⟩
  | consolidate hc => exact ⟨[], by simp [(consStep_spec hc).2.2.2], by simp⟩
  | settleVerified _ _ _ _ hs =>
    obtain ⟨-, -, -, new, hn, hp⟩ := settle_spec hs
    exact ⟨new, hn, fun p hp' => by
      obtain ⟨sl, hsl, hc, hpd, -⟩ := hp p hp'; exact ⟨sl, hsl, hc, hpd⟩⟩
  | claim | claimFor => exact ⟨_, rfl, by simp [PaymentBound]⟩
  | donate => exact ⟨[], by simp, by simp⟩
  | accrue => exact ⟨[], by simp, by simp⟩

/-- **Batch fees.** Every payment of a batch goes to a party of a row the batch settled: its
nullifiers were unspent before and are spent after. A skipped row (unknown root, expired,
spent, a refund too early, Aave) is never paid, its relayer's fee included. -/
theorem batch_pays_only_settled {dep : Deployment D} {env : Env} {s s' : State D}
    {slots : List (Slot D)} (h : Step dep env s (.settleVerified slots) s') :
    ∃ new, s'.payments = s.payments ++ new ∧
      ∀ p ∈ new, ∃ sl ∈ slots, sl.st.ctx = dep.ctxHash sl.side.ctx ∧ PaidTo env sl.side.ctx p ∧
        ∀ n ∈ sl.st.nf, s.nullifierSpent n = false ∧ s'.nullifierSpent n = true := by
  cases h with
  | settleVerified _ _ _ _ hs => exact (settle_spec hs).2.2.2

/-- With `ctx` binding, a bound payment goes to the parties the prover chose: if the prover's
context `a₀` hashes to the accepted `ctx`, the paid context is `a₀`. -/
theorem paidTo_intended {dep : Deployment D} {env : Env} {a a₀ : CtxArgs} {p : Payment}
    (hb : CtxBinding dep (fun x => x = a ∨ x = a₀)) (ha : dep.ctxHash a = dep.ctxHash a₀)
    (hp : PaidTo env a p) : PaidTo env a₀ p := by
  have : a = a₀ := hb a a₀ (Or.inl rfl) (Or.inr rfl) ha
  subst this; exact hp

/-- **Q10, per-leaf pending nullifiers.** Two leaves `i` and `j` holding one pending commitment
`cm` have the same nullifier only if `i = j`, given no collision among the four blocks of the
two nullifiers. A claim and a refund of one leaf still share its nullifier (same blocks). This is
the step `Goal_refundPerPayment` rests on. -/
theorem pendingNullifier_perLeaf (H : Hash D) (cm pre : D) (scope i j : Nat)
    (hcf : CollisionFreeOn H (fun b => b = .nkPend pre i scope ∨ b = .nkPend pre j scope ∨
      b = .node cm (H.out (.nkPend pre i scope)) ∨ b = .node cm (H.out (.nkPend pre j scope))))
    (h : compress H cm (H.out (.nkPend pre i scope)) = compress H cm (H.out (.nkPend pre j scope))) :
    i = j := by
  have hn := hcf _ _ (Or.inr (Or.inr (Or.inl rfl))) (Or.inr (Or.inr (Or.inr rfl))) rfl h
  injection hn with _ hk
  have hb := hcf _ _ (Or.inl rfl) (Or.inr (Or.inl rfl)) rfl hk
  injection hb with _ hi

/-- The virtual offsets keep every redemption quote within the reported balance. -/
theorem quote_le_balance (assets : Nat) {shares total : Nat} (hs : shares ≤ total) :
    shares * (assets + 1) / (total + VIRTUAL_SHARES) ≤ assets := by
  have hV : 0 < VIRTUAL_SHARES := by decide
  apply Nat.le_of_lt_succ
  rw [Nat.div_lt_iff_lt_mul (by omega)]
  calc shares * (assets + 1)
      ≤ total * (assets + 1) := Nat.mul_le_mul_right _ hs
    _ < (total + VIRTUAL_SHARES) * (assets + 1) :=
        Nat.mul_lt_mul_of_pos_right (by omega) (by omega)
    _ = assets.succ * (total + VIRTUAL_SHARES) := Nat.mul_comm _ _

/-- **Goal 3 (Aave backing).** `shares · (A + 1) / (S + V) ≤ A` for `shares ≤ S`. -/
theorem backingAave (dep : Deployment D) : Goal_backingAave dep :=
  fun _ _ _ hs => quote_le_balance _ hs

end SealPool
