import SealPool.Frame

/-!
# Idle backing, including ETH credits

Redeeming shares makes the assets available for two payments. Both payments must fit
without using any other position's idle balance or ETH already owed to a payee.
A failed ETH push moves that amount into the credits the pool must cover.
-/

namespace SealPool

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] {dep : Deployment D} {env : Env} {s s' : State D}

namespace IdleBacking

/-- For one token, reserve the part of a payout that still has to be paid. An idle
position's id is the token itself. -/
private def Covered (s : State D) (token reserve : Nat) : Prop :=
  s.totalShares token + (if token = 0 then pendingTotal s else 0) + reserve ≤ s.bal token

private theorem after_redeem {id shares assets t : Nat} (ht : t < 2 ^ 160)
    (h : redeem dep env s id shares = some (s', assets)) (before : Covered s t 0) :
    Covered s' t (if t = tokenOf id then assets else 0) := by
  obtain ⟨_, _, pending, enough, burned, kinds⟩ := redeem_spec h
  unfold Covered pendingTotal at *
  rw [pending, burned]
  rcases kinds with ⟨mode, rfl, bal⟩ | ⟨mode, _, bal⟩
  · have tok : tokenOf id = id := by
      unfold tokenOf
      apply Nat.mod_eq_of_lt
      unfold modeOf at mode
      omega
    rw [bal, tok]
    by_cases eq : t = id
    · subst t; rw [upd_same, ite_eq_left rfl]; omega
    · rw [upd_other _ _ eq, ite_eq_right eq]; exact before
  · have ne : t ≠ id := by
      intro eq; subst id
      rw [modeOf, Nat.div_eq_of_lt ht] at mode
      cases mode
    rw [bal, upd_other _ _ ne]
    by_cases eq : t = tokenOf id
    · subst t; rw [upd_same, ite_eq_left rfl]; omega
    · rw [upd_other _ _ eq, ite_eq_right eq]; exact before

private theorem after_pay {t token to amount rest : Nat}
    (h : pay env s token to amount = some s')
    (before : Covered s t (if t = token then amount + rest else 0)) :
    Covered s' t (if t = token then rest else 0) := by
  unfold pay at h
  split at h
  · rename_i zero
    cases h; simpa only [zero, Nat.zero_add] using before
  · split at h
    · rename_i failed
      cases h
      obtain ⟨rfl, _⟩ := failed
      by_cases same : t = 0
      · subst t
        simp [Covered, pendingTotal] at before ⊢
        omega
      · simpa [Covered, same] using before
    · split at h
      · cases h
        by_cases same : t = token
        · subst t
          simp only [Covered, pendingTotal, upd_same, ite_true] at before ⊢
          omega
        · simpa [Covered, pendingTotal, same, upd_other _ _ same] using before
      · cases h

private theorem after_payout {t id shares recipient relayer fee : Nat} (ht : t < 2 ^ 160)
    (h : payout dep env s id shares recipient relayer fee = some s')
    (before : Covered s t 0) : Covered s' t 0 := by
  unfold payout at h
  split at h
  · cases h
  · rename_i s₁ assets hr
    split at h
    · cases h
    · rename_i ok
      split at h
      · cases h
      · rename_i s₂ hp
        have funded := after_redeem ht hr before
        have first := after_pay (rest := fee) hp (by
          rw [Nat.sub_add_cancel (show fee ≤ assets by omega)]
          exact funded)
        simpa using after_pay (rest := 0) h (by simpa using first)

private theorem after_settleTx {st : TxStmt D} {w : TxWitness D} {now t : Nat}
    (h : settleTx s st w now = some s') (before : Covered s t 0) : Covered s' t 0 := by
  obtain ⟨_, _, _, _, shares, bal, pending⟩ := settleTx_spec h
  unfold Covered pendingTotal
  rw [shares, bal, pending]
  exact before

private theorem after_tx {st : TxStmt D} {a : CtxArgs} {w : TxWitness D} {t : Nat}
    (ht : t < 2 ^ 160) (h : TxStep dep env s st a w s') (before : Covered s t 0) :
    Covered s' t 0 := by
  obtain ⟨_, _, _, _, _, _, _, _, _, _, _, hs, hp⟩ := h
  have settled := after_settleTx hs before
  split at hp
  · subst hp; exact settled
  · exact after_payout ht hp settled

private theorem after_batch {slots : List (Slot D)} {t : Nat} (ht : t < 2 ^ 160)
    (h : Settle dep env s slots s') (before : Covered s t 0) : Covered s' t 0 := by
  induction h with
  | nil => exact before
  | skip _ _ _ ih => exact ih before
  | settle _ _ hs hp _ ih =>
    apply ih
    have settled := after_settleTx hs before
    split at hp
    · subst hp; exact settled
    · exact after_payout ht hp settled

/-- Claiming takes out every credit of the payee, even when several pushes failed. -/
theorem partition_credits (ps : List (Addr × Nat)) (a : Addr) :
    ((ps.filter (·.1 ≠ a)).map (·.2)).sum + ((ps.filter (·.1 = a)).map (·.2)).sum =
      (ps.map (·.2)).sum := by
  induction ps with
  | nil => rfl
  | cons p rest ih =>
    by_cases eq : p.1 = a <;> simp [eq] at ih ⊢ <;> omega

private theorem after_claim {t : Nat} (payee : Addr) (before : Covered s t 0) :
    Covered (deliverCredit s payee) t 0 := by
  unfold deliverCredit
  by_cases eth : t = 0
  · subst t
    have credits := partition_credits s.pending payee
    simp only [Covered, pendingTotal, pendingOf, ite_true, upd_same] at before ⊢
    omega
  · simpa [Covered, eth, upd_other _ _ eth] using before

private theorem after_step {c : Call D} {t : Nat} (ht : t < 2 ^ 160)
    (h : Step dep env s c s') (before : Covered s t 0) : Covered s' t 0 := by
  cases h with
  | registerPosition | commitRoot | accrue => exact before
  | @deposit token amount pre mode hint _ _ _ _ _ _ _ _ _ =>
    by_cases idle : mode = 0
    · subst mode
      by_cases same : t = token
      · subst token
        simp [Covered, pendingTotal, positionId, depositShares] at before ⊢
        omega
      · simpa [Covered, pendingTotal, positionId, same, upd_other _ _ same] using before
    · have ne : t ≠ positionId token mode := by
        unfold positionId
        omega
      simpa [Covered, pendingTotal, idle, upd_other _ _ ne] using before
  | transact _ tx => exact after_tx ht tx before
  | transactForAction _ tx => exact after_tx ht tx before
  | consolidate cons =>
    obtain ⟨_, _, _, _, _, _, _, _, ins⟩ := cons
    unfold insertLeaves at ins
    split at ins
    · simp only [Option.map_some, Option.some.injEq] at ins
      subst ins; exact before
    · simp at ins
  | settleVerified _ _ _ _ batch => exact after_batch ht batch before
  | claim => exact after_claim _ before
  | claimFor => exact after_claim _ before
  | @donate token amount =>
    by_cases same : t = token
    · subst token
      simp only [Covered, pendingTotal, upd_same] at before ⊢
      omega
    · simpa [Covered, pendingTotal, upd_other _ _ same] using before

private theorem reachable {now : Nat} (h : Reachable dep now s) {t : Nat} (ht : t < 2 ^ 160) :
    Covered s t 0 := by
  induction h with
  | init => simp [Covered, initState, pendingTotal]
  | step _ _ step ih => exact after_step ht step ih

end IdleBacking

/-- **Goal 3.** Every reachable state covers its idle shares and all outstanding ETH
credits, without any assumption on accepted proofs or hashes. -/
theorem backingIdle (dep : Deployment D) : Goal_backingIdle dep := by
  intro now s hr t ht
  simpa [IdleBacking.Covered, positionId] using IdleBacking.reachable hr ht

/-- A nonzero ETH credit can be claimed in full as soon as the caller accepts ETH.
The call clears the caller's credits and leaves every other address's credits intact. -/
theorem claimReady {t : Nat} (hr : Reachable dep t s) (later : t ≤ env.now)
    (credit : pendingOf s env.sender ≠ 0) (accepts : env.pushFails env.sender = false) :
    ∃ paid, Step dep env s .claim paid ∧ Reachable dep env.now paid ∧
      paid.payments = s.payments ++ [⟨0, env.sender, pendingOf s env.sender, false⟩] ∧
      paid.bal 0 + pendingOf s env.sender = s.bal 0 ∧ pendingOf paid env.sender = 0 ∧
      ∀ a, a ≠ env.sender → pendingOf paid a = pendingOf s a := by
  have backed := backingIdle dep t s hr 0 (by decide)
  have partition := IdleBacking.partition_credits s.pending env.sender
  have covered : pendingOf s env.sender ≤ s.bal 0 := by
    simp only [pendingTotal, ite_true] at backed
    unfold pendingOf
    omega
  have step := Step.claim (dep := dep) (env := env) (s := s) credit accepts covered
  refine ⟨_, step, .step hr later step, rfl, ?_, ?_, ?_⟩
  all_goals unfold deliverCredit
  · simp only [upd_same, Nat.sub_add_cancel covered]
  · unfold pendingOf
    have empty : s.pending.filter (fun _ => false) = [] := by simp
    simp [List.filter_filter, empty]
  · intro a different
    unfold pendingOf
    simp only [List.filter_filter]
    congr 3
    funext p
    by_cases same : p.1 = a <;> simp [same, different]

/-- A third party can deliver the payee's credit without changing any other credit.
The original caller stays in the environment of the reachable step. -/
theorem claimForReady {t : Nat} (hr : Reachable dep t s) (later : t ≤ env.now)
    {payee : Addr} (credit : pendingOf s payee ≠ 0) (accepts : env.pushFails payee = false) :
    ∃ paid, Step dep env s (.claimFor payee) paid ∧ Reachable dep env.now paid ∧
      paid.payments = s.payments ++ [⟨0, payee, pendingOf s payee, false⟩] ∧
      paid.bal 0 + pendingOf s payee = s.bal 0 ∧ pendingOf paid payee = 0 ∧
      ∀ a, a ≠ payee → pendingOf paid a = pendingOf s a := by
  obtain ⟨paid, ok, _, delivered, debited, cleared, other⟩ :=
    claimReady (env := { env with sender := payee }) hr later credit accepts
  have step : Step dep env s (.claimFor payee) paid := claimFor_iff.mpr ok
  exact ⟨paid, step, .step hr later step, delivered, debited, cleared, other⟩

/-- A payee who refuses ETH cannot have a successful claim pushed by another caller. -/
theorem claimForRejected {payee : Addr} (rejects : env.pushFails payee = true) :
    ¬∃ paid, Step dep env s (.claimFor payee) paid := by
  rintro ⟨paid, ok⟩
  cases ok with
  | claimFor _ accepts _ => simp [rejects] at accepts

end SealPool
