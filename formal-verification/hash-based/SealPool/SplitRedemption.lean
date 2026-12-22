import SealPool.AaveRate

/-!
# Consecutive redemptions at one reserve

Every burn rounds down. The resulting higher price on the remaining shares
cannot make a sequence of partial redemptions pay more than one redemption
of the same total number of shares.
-/

namespace SealPool.AaveRate

variable {D : Type} [DecidableEq D] {dep : Deployment D} {env : Env}
  {s s' start last : State D} {id shares assets : Nat}

/-- Record actual calls to the model's redemption function. Between burns
other fields may change freely, but this supply and reserve must stay fixed. -/
inductive Burns (dep : Deployment D) (id : PosId) : State D → State D → Nat → Nat → Prop
  | nil {s : State D} : Burns dep id s s 0 0
  | cons {s mid next last : State D} {env : Env} {k q rest paid : Nat} :
      SealPool.redeem dep env s id k = some (mid, q) →
      next.totalShares id = mid.totalShares id →
      next.aBal (tokenOf id) = mid.aBal (tokenOf id) →
      Burns dep id next last rest paid → Burns dep id s last (k + rest) (q + paid)

private theorem rate_trans {a b c x y z : Nat} (pos : 0 < y)
    (first : a * y ≤ b * x) (second : b * z ≤ c * y) : a * z ≤ c * x := by
  apply Nat.le_of_mul_le_mul_right _ pos
  calc
    a * z * y = a * y * z := Nat.mul_right_comm _ _ _
    _ ≤ b * x * z := Nat.mul_le_mul_right z first
    _ = b * z * x := Nat.mul_right_comm _ _ _
    _ ≤ c * y * x := Nat.mul_le_mul_right x second
    _ = c * x * y := Nat.mul_right_comm _ _ _

private theorem effects (mode : modeOf id = 1)
    (ok : SealPool.redeem dep env s id shares = some (s', assets)) :
    s'.totalShares id + shares = s.totalShares id ∧
    s'.aBal (tokenOf id) + assets = s.aBal (tokenOf id) := by
  have enough := (redeem_spec ok).2.2.2.1
  have covered := backingAave dep s id shares enough
  unfold SealPool.redeem at ok
  simp only [Nat.not_lt.mpr enough, ite_false, mode, Nat.one_ne_zero, true_and] at ok
  split at ok
  · split at ok
    · cases ok
    · cases ok
      simp only [upd_same, Nat.sub_add_cancel enough, Nat.sub_add_cancel covered, and_self]
  · cases ok

private theorem Burns.totals (run : Burns dep id s last shares assets) (mode : modeOf id = 1) :
    last.totalShares id + shares = s.totalShares id ∧
    last.aBal (tokenOf id) + assets = s.aBal (tokenOf id) ∧
    (s.aBal (tokenOf id) + 1) * (last.totalShares id + VIRTUAL_SHARES) ≤
      (last.aBal (tokenOf id) + 1) * (s.totalShares id + VIRTUAL_SHARES) := by
  induction run with
  | nil => exact ⟨rfl, rfl, Nat.le_refl _⟩
  | cons ok supply reserve _ ih =>
    obtain ⟨burn, debit⟩ := effects mode ok
    obtain ⟨count, paid, rate⟩ := ih
    rw [supply, reserve] at rate
    exact ⟨by omega, by omega,
      rate_trans (by unfold VIRTUAL_SHARES; omega) (redeem mode ok) rate⟩

/-- Compare total gross assets with a single quote before the first burn. -/
theorem Burns.bound (run : Burns dep id s last shares assets) (mode : modeOf id = 1) :
    assets ≤ aaveAssets s id shares := by
  obtain ⟨count, paid, rate⟩ := run.totals mode
  rw [aaveAssets, Nat.le_div_iff_mul_le (by unfold VIRTUAL_SHARES; omega)]
  rw [← count, ← paid, Nat.add_right_comm _ shares VIRTUAL_SHARES,
    Nat.add_right_comm _ assets 1] at rate ⊢
  simp only [Nat.add_mul, Nat.mul_add, Nat.mul_comm] at rate ⊢
  omega

/-- Any number of partial redemptions of at most the newly minted shares
returns at most the deposit in total, including any fees. The burns may start
from any state with the supply and reserve the deposit left: a pool call
appends its notes and nullifiers before it redeems. -/
theorem splitRoundTrip {token amount hint : Nat} {pre : D}
    (deposit : Step dep env s (.deposit token amount pre 1 hint) s')
    (supply : start.totalShares (positionId token 1) = s'.totalShares (positionId token 1))
    (reserve : start.aBal (tokenOf (positionId token 1)) = s'.aBal (tokenOf (positionId token 1)))
    (run : Burns dep (positionId token 1) start last shares assets)
    (limit : shares ≤ depositShares s token amount 1) : assets ≤ amount := by
  have valid : token < 2 ^ 160 := by
    cases deposit with
    | deposit _ _ _ pos _ _ _ _ _ => exact pos.1
  have mode : modeOf (positionId token 1) = 1 := by
    rw [modeOf, positionId, Nat.one_mul, Nat.add_div_right _ (by decide), Nat.div_eq_of_lt valid]
  have quote := run.bound mode
  unfold aaveAssets at quote
  rw [supply, reserve] at quote
  exact Nat.le_trans quote (Nat.le_trans
    (Nat.div_le_div_right (Nat.mul_le_mul_right _ limit)) (roundTrip deposit))

end SealPool.AaveRate
