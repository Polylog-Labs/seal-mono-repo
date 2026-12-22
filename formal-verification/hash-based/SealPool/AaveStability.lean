import SealPool.AaveRate

/-!
# Aave redemption quotes across pool calls

Track the integer quote for a fixed share count. The model credits deposits
and debits redemptions exactly and allows nonnegative accrual. It has no
transition for a loss of reserve assets.
-/

namespace SealPool.AaveRate

variable {D : Type} [DecidableEq D] {dep : Deployment D} {env : Env}
  {s s' : State D} {id shares : Nat}

-- Compare the rounded quotes without cancelling a possibly zero share count.
theorem floor_le {a b m n : Nat} (hm : 0 < m) (hn : 0 < n)
    (rate : a * n ≤ b * m) (k : Nat) : k * a / m ≤ k * b / n := by
  rw [Nat.le_div_iff_mul_le hn]
  apply Nat.le_of_mul_le_mul_right _ hm
  calc
    k * a / m * n * m = k * a / m * m * n := Nat.mul_right_comm _ _ _
    _ ≤ k * a * n := Nat.mul_le_mul_right n (Nat.div_mul_le_self _ _)
    _ ≤ k * b * m := by rw [Nat.mul_assoc, Nat.mul_assoc]; exact Nat.mul_le_mul_left k rate

omit [DecidableEq D] in
private theorem from_rate
    (rate : (s.aBal (tokenOf id) + 1) * (s'.totalShares id + VIRTUAL_SHARES) ≤
      (s'.aBal (tokenOf id) + 1) * (s.totalShares id + VIRTUAL_SHARES)) :
    aaveAssets s id shares ≤ aaveAssets s' id shares :=
  floor_le (by unfold VIRTUAL_SHARES; omega) (by unfold VIRTUAL_SHARES; omega) rate shares

private theorem after_redeem {other k assets : Nat} (aave : modeOf id = 1)
    (result : SealPool.redeem dep env s other k = some (s', assets)) :
    aaveAssets s id shares ≤ aaveAssets s' id shares := by
  by_cases same : id = other
  · subst other
    exact from_rate (redeem aave result)
  unfold SealPool.redeem at result
  split at result
  · cases result
  · split at result
    · cases result
      simp only [aaveAssets, upd_other _ _ same, Nat.le_refl]
    · split at result
      · rename_i enabled
        have different : tokenOf id ≠ tokenOf other := by
          have otherMode := enabled.1
          intro equal
          apply same
          calc
            id = tokenOf id + 2 ^ 160 * modeOf id := (Nat.mod_add_div _ _).symm
            _ = tokenOf other + 2 ^ 160 * modeOf other := by rw [equal, aave, otherMode]
            _ = other := Nat.mod_add_div _ _
        simp only at result
        split at result
        · cases result
        · cases result
          simp only [aaveAssets, upd_other _ _ same, upd_other _ _ different, Nat.le_refl]
      · cases result

omit [DecidableEq D] in
private theorem after_pay {token to amount : Nat} (h : pay env s token to amount = some s') :
    aaveAssets s' id shares = aaveAssets s id shares := by
  unfold pay at h
  split at h
  · cases h; rfl
  · split at h
    · cases h; rfl
    · split at h
      · cases h; rfl
      · cases h

private theorem after_payout {other k to relay fee : Nat} (aave : modeOf id = 1)
    (h : payout dep env s other k to relay fee = some s') :
    aaveAssets s id shares ≤ aaveAssets s' id shares := by
  unfold payout at h
  split at h
  · cases h
  · rename_i s₁ assets burnt
    split at h
    · cases h
    · split at h
      · cases h
      · rename_i s₂ paid
        rw [after_pay h, after_pay paid]
        exact after_redeem aave burnt

private theorem after_settlement {st : TxStmt D} {w : TxWitness D}
    {recipient relayer fee : Nat} {written : State D} (aave : modeOf id = 1)
    (hs : settleTx s st w env.now = some written)
    (hp : if st.publicOut = 0 then s' = written
      else payout dep env written st.pubAsset st.publicOut recipient relayer fee = some s') :
    aaveAssets s id shares ≤ aaveAssets s' id shares := by
  have preserved : aaveAssets written id shares = aaveAssets s id shares := by
    unfold settleTx insertLeaves at hs
    split at hs
    · simp only [Option.map_some, Option.some.injEq] at hs
      subst hs; rfl
    · simp at hs
  rw [← preserved]
  split at hp
  · subst hp; exact Nat.le_refl _
  · exact after_payout aave hp

private theorem after_tx {st : TxStmt D} {a : CtxArgs} {w : TxWitness D}
    (aave : modeOf id = 1) (h : TxStep dep env s st a w s') :
    aaveAssets s id shares ≤ aaveAssets s' id shares := by
  obtain ⟨_, _, _, _, _, _, _, _, _, _, _, hs, hp⟩ := h
  exact after_settlement (s := useRoot dep.H env.now s st.root) aave hs hp

/-- Includes skipped rows, transfers and successive redemptions in the same batch. -/
theorem batch {slots : List (Slot D)} (aave : modeOf id = 1)
    (h : Settle dep env s slots s') :
    aaveAssets s id shares ≤ aaveAssets s' id shares := by
  induction h with
  | nil => exact Nat.le_refl _
  | skip _ _ _ ih => exact ih
  | settle _ _ hs hp _ ih => exact Nat.le_trans (after_settlement aave hs hp) ih

private theorem after_deposit {token amount pre mode hint}
    (aave : modeOf id = 1) (h : Step dep env s (.deposit token amount pre mode hint) s') :
    aaveAssets s id shares ≤ aaveAssets s' id shares := by
  have pos : ValidPosition dep token mode := by
    cases h with
    | deposit _ _ _ valid _ _ _ _ _ => exact valid
  have bound := pos.1
  have modes := pos.2.1
  have canonical : id = tokenOf id + 2 ^ 160 := by
    have rep : id = tokenOf id + 2 ^ 160 * modeOf id := (Nat.mod_add_div _ _).symm
    rwa [aave, Nat.mul_one] at rep
  by_cases idle : mode = 0
  · subst mode
    have different : id ≠ positionId token 0 := by
      rw [positionId, Nat.zero_mul]
      omega
    cases h
    simp only [aaveAssets, ite_true, upd_other _ _ different, Nat.le_refl]
  have active : mode = 1 := by omega
  subst mode
  by_cases same : tokenOf id = token
  · have eq : id = positionId token 1 := by
      rw [positionId, Nat.one_mul, ← same]
      exact canonical
    apply from_rate
    rw [same, eq]
    exact deposit h
  · have different : id ≠ positionId token 1 := by
      rw [canonical, positionId, Nat.one_mul]
      exact fun eq => same (Nat.add_right_cancel eq)
    cases h
    simp only [aaveAssets, Nat.one_ne_zero, ite_false, upd_other _ _ different,
      upd_other _ _ same, Nat.le_refl]

/-- Every successful call preserves the quote for a fixed number of Aave shares
or increases it. This compares prices only, independently of note ownership. -/
theorem step {c : Call D} (aave : modeOf id = 1) (h : Step dep env s c s') :
    aaveAssets s id shares ≤ aaveAssets s' id shares := by
  cases h with
  | registerPosition | commitRoot | claim | claimFor | donate => exact Nat.le_refl _
  | @deposit token amount pre mode hint h₁ h₂ h₃ h₄ h₅ h₆ h₇ h₈ h₉ =>
    exact after_deposit (hint := hint) aave (.deposit h₁ h₂ h₃ h₄ h₅ h₆ h₇ h₈ h₉)
  | transact _ tx => exact after_tx aave tx
  | transactForAction _ tx => exact after_tx aave tx
  | consolidate cons =>
    obtain ⟨_, _, _, _, _, _, _, _, ins⟩ := cons
    unfold insertLeaves at ins
    split at ins
    · simp only [Option.map_some, Option.some.injEq] at ins
      subst ins; exact Nat.le_refl _
    · simp at ins
  | settleVerified _ _ _ _ result => exact batch aave result
  | @accrue token amount =>
    by_cases same : tokenOf id = token
    · subst token
      simp only [aaveAssets, upd_same]
      exact Nat.div_le_div_right (Nat.mul_le_mul_left _ (by omega))
    · simp only [aaveAssets, upd_other _ _ same, Nat.le_refl]

end SealPool.AaveRate
