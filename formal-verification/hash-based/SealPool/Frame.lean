import SealPool.Goals

/-!
# What each effect changes

Small lemmas that the invariant proofs share: commits touch only `rootTime`, payments only
balances, credits and the payment log, and settling a proof only the tree, the nullifiers and
the accepted log.
-/

namespace SealPool

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D]

/-- The fields that neither a commit nor a payout changes. -/
structure Book (s s' : State D) : Prop where
  registered : s'.registered = s.registered
  spent : s'.nullifierSpent = s.nullifierSpent
  accepted : s'.accepted = s.accepted

theorem Book.refl (s : State D) : Book s s := ⟨rfl, rfl, rfl⟩

theorem Book.trans {s₁ s₂ s₃ : State D} (a : Book s₁ s₂) (b : Book s₂ s₃) : Book s₁ s₃ :=
  ⟨b.1.trans a.1, b.2.trans a.2, b.3.trans a.3⟩

theorem commit_book (H : Hash D) (now : Nat) (s : State D) : Book s (commit H now s) :=
  ⟨rfl, rfl, rfl⟩

theorem useRoot_book (H : Hash D) (now : Nat) (s : State D) (r : D) : Book s (useRoot H now s r) :=
  ⟨rfl, rfl, rfl⟩

theorem commit_frame (H : Hash D) (now : Nat) (s : State D) :
    (commit H now s).leaves = s.leaves ∧ (commit H now s).totalShares = s.totalShares ∧
    (commit H now s).bal = s.bal ∧ (commit H now s).pending = s.pending ∧
    (commit H now s).payments = s.payments := ⟨rfl, rfl, rfl, rfl, rfl⟩

theorem useRoot_frame (H : Hash D) (now : Nat) (s : State D) (r : D) :
    (useRoot H now s r).leaves = s.leaves ∧ (useRoot H now s r).totalShares = s.totalShares ∧
    (useRoot H now s r).bal = s.bal ∧ (useRoot H now s r).pending = s.pending ∧
    (useRoot H now s r).payments = s.payments := ⟨rfl, rfl, rfl, rfl, rfl⟩

/-- After a commit at a nonzero time, the current root is known. -/
theorem commit_known (H : Hash D) {now : Nat} (s : State D) (h : now ≠ 0) :
    (commit H now s).rootTime (currentRoot H s) ≠ 0 := by
  show (if s.rootTime (currentRoot H s) = 0 then upd s.rootTime (currentRoot H s) now
    else s.rootTime) (currentRoot H s) ≠ 0
  split
  · simpa using h
  · assumption

/-- A known root needs no commit. -/
theorem useRoot_known (H : Hash D) (now : Nat) (s : State D) {r : D} (h : s.rootTime r ≠ 0) :
    useRoot H now s r = s := by
  unfold useRoot; simp [h]

/-- A payment: the log grows by the payment made, if any. -/
theorem pay_spec {env : Env} {s s' : State D} {token payee amount : Nat}
    (h : pay env s token payee amount = some s') :
    Book s s' ∧ s'.totalShares = s.totalShares ∧
    ((amount = 0 ∧ s' = s) ∨
     ∃ d, s'.payments = s.payments ++ [⟨token, payee, amount, d⟩]) := by
  unfold pay at h
  split at h
  · cases h; exact ⟨Book.refl _, rfl, Or.inl ⟨by assumption, rfl⟩⟩
  · split at h
    · cases h; exact ⟨⟨rfl, rfl, rfl⟩, rfl, Or.inr ⟨true, rfl⟩⟩
    · split at h
      · cases h; exact ⟨⟨rfl, rfl, rfl⟩, rfl, Or.inr ⟨false, rfl⟩⟩
      · cases h

theorem redeem_spec {dep : Deployment D} {env : Env} {s s' : State D} {id shares assets : Nat}
    (h : redeem dep env s id shares = some (s', assets)) :
    Book s s' ∧ s'.payments = s.payments ∧ s'.pending = s.pending ∧ shares ≤ s.totalShares id ∧
    s'.totalShares = upd s.totalShares id (s.totalShares id - shares) ∧
    ((modeOf id = 0 ∧ assets = shares ∧ s'.bal = s.bal) ∨
     (modeOf id = 1 ∧ assets = aaveAssets s id shares ∧
      s'.bal = upd s.bal (tokenOf id) (s.bal (tokenOf id) + assets))) := by
  unfold redeem at h
  split at h
  · cases h
  · rename_i hlt
    split at h
    · cases h; exact ⟨⟨rfl, rfl, rfl⟩, rfl, rfl, by omega, rfl, Or.inl ⟨by assumption, rfl, rfl⟩⟩
    · split at h
      · simp only at h
        split at h
        · cases h
        · cases h; rename_i hm _
          exact ⟨⟨rfl, rfl, rfl⟩, rfl, rfl, by omega, rfl, Or.inr ⟨hm.1, rfl, rfl⟩⟩
      · cases h

/-- A payout pays only its recipient, and its relayer exactly the fee. -/
theorem payout_spec {dep : Deployment D} {env : Env} {s s' : State D}
    {id shares recipient relayer fee : Nat}
    (h : payout dep env s id shares recipient relayer fee = some s') :
    Book s s' ∧ ∃ new, s'.payments = s.payments ++ new ∧
      ∀ p ∈ new, p.payee = recipient ∨ (p.payee = relayer ∧ p.amount = fee) := by
  unfold payout at h
  split at h
  · cases h
  · rename_i s₁ assets hr
    obtain ⟨b1, p1, -⟩ := redeem_spec hr
    split at h
    · cases h
    · split at h
      · cases h
      · rename_i s₂ h2
        obtain ⟨b2, -, q2⟩ := pay_spec h2
        obtain ⟨b3, -, q3⟩ := pay_spec h
        refine ⟨b1.trans (b2.trans b3), ?_⟩
        have e2 : ∃ n2, s₂.payments = s₁.payments ++ n2 ∧ ∀ p ∈ n2, p.payee = recipient := by
          rcases q2 with ⟨-, rfl⟩ | ⟨d, hd⟩
          · exact ⟨[], by simp, by simp⟩
          · exact ⟨_, hd, by simp⟩
        have e3 : ∃ n3, s'.payments = s₂.payments ++ n3 ∧
            ∀ p ∈ n3, p.payee = relayer ∧ p.amount = fee := by
          rcases q3 with ⟨-, rfl⟩ | ⟨d, hd⟩
          · exact ⟨[], by simp, by simp⟩
          · exact ⟨_, hd, by simp⟩
        obtain ⟨n2, h2', hn2⟩ := e2
        obtain ⟨n3, h3', hn3⟩ := e3
        refine ⟨n2 ++ n3, by rw [h3', h2', p1, List.append_assoc], ?_⟩
        intro p hp
        rcases List.mem_append.1 hp with hp | hp
        · exact Or.inl (hn2 p hp)
        · exact Or.inr (hn3 p hp)

/-- An idle payout with no fee, to a recipient that is not 0, of a token (not ETH). -/
theorem payout_idle {dep : Deployment D} {env : Env} {s : State D} {id shares recipient relayer : Nat}
    (hm : modeOf id = 0) (hsup : shares ≤ s.totalShares id) (ht : tokenOf id ≠ 0)
    (hbal : shares ≤ s.bal (tokenOf id)) (hr : recipient ≠ 0) (h0 : shares ≠ 0) :
    payout dep env s id shares recipient relayer 0 = some
      { s with totalShares := upd s.totalShares id (s.totalShares id - shares),
               bal := upd s.bal (tokenOf id) (s.bal (tokenOf id) - shares),
               payments := s.payments ++ [⟨tokenOf id, recipient, shares, false⟩] } := by
  have hlt : ¬ s.totalShares id < shares := Nat.not_lt.2 hsup
  simp only [payout, redeem, hlt, hm, ite_false, ite_true]
  simp only [Nat.not_lt_zero, false_or, Nat.sub_zero, hr, and_false, ite_false]
  simp only [pay, h0, ht, false_and, ite_false, hbal, ite_true]

theorem settleTx_spec {s s' : State D} {st : TxStmt D} {w : TxWitness D} {now : Nat}
    (h : settleTx s st w now = some s') :
    s'.registered = s.registered ∧ s'.nullifierSpent = mark s.nullifierSpent st.nf ∧
    s'.accepted = s.accepted ++ [.tx st w now] ∧ s'.payments = s.payments ∧
    s'.totalShares = s.totalShares ∧ s'.bal = s.bal ∧ s'.pending = s.pending := by
  unfold settleTx insertLeaves at h
  split at h
  · simp only [Option.map_some, Option.some.injEq] at h; subst h
    exact ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩
  · simp at h

theorem mark_mono {f : D → Bool} {ns : List D} {x : D} (h : f x = true) : mark f ns x = true := by
  simp [mark, h]

theorem mark_mem (f : D → Bool) {ns : List D} {x : D} (h : x ∈ ns) : mark f ns x = true := by
  simp [mark, h]

end SealPool
