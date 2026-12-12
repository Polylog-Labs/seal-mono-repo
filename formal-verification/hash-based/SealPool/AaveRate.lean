import SealPool.Proved

/-!
# Aave share pricing (§1.3)

The rate is (assets + 1) / (supply + VIRTUAL_SHARES). Compare these ratios by
cross multiplication so that the inequalities include the two rounding steps.
The state transitions use natural numbers and assume exact reserve movements.
-/

namespace SealPool.AaveRate

variable {D : Type} [DecidableEq D] {dep : Deployment D} {env : Env}
  {s s' : State D} {token amount hint id shares assets : Nat} {pre : D}

-- Work with the balances including the virtual offsets.
private theorem mint_rate (a s x : Nat) : a * (s + x * s / a) ≤ (a + x) * s := by
  rw [Nat.mul_add a s, Nat.add_mul a x s]
  exact Nat.add_le_add_left (Nat.mul_div_le (x * s) a) _

private theorem burn_rate (a s k : Nat) : a * (s - k) ≤ (a - k * a / s) * s := by
  rw [Nat.mul_sub, Nat.sub_mul, Nat.mul_comm a k]
  exact Nat.sub_le_sub_left (Nat.div_mul_le_self (k * a) s) _

private theorem redeem_minted (a s x : Nat) :
    (x * s / a) * (a + x) / (s + x * s / a) ≤ x := by
  apply Nat.div_le_of_le_mul
  rw [Nat.mul_add _ a x, Nat.add_mul s _ x, Nat.mul_comm s x]
  exact Nat.add_le_add_right (Nat.div_mul_le_self (x * s) a) _

/-- Minting shares rounds down. The reserve backing each outstanding share
cannot fall when the deposit is applied. -/
theorem deposit (step : Step dep env s (.deposit token amount pre 1 hint) s') :
    (s.aBal token + 1) * (s'.totalShares (positionId token 1) + VIRTUAL_SHARES) ≤
      (s'.aBal token + 1) * (s.totalShares (positionId token 1) + VIRTUAL_SHARES) := by
  cases step
  simp only [Nat.one_ne_zero, ite_false, upd_same, depositShares]
  rw [Nat.add_right_comm _ _ VIRTUAL_SHARES, Nat.add_right_comm (s.aBal token) amount 1]
  exact mint_rate (s.aBal token + 1) (s.totalShares (positionId token 1) + VIRTUAL_SHARES) amount

/-- Redeeming shares also rounds down. A successful redemption preserves
or increases the rate on the remaining shares. -/
theorem redeem (aave : modeOf id = 1)
    (result : SealPool.redeem dep env s id shares = some (s', assets)) :
    (s.aBal (tokenOf id) + 1) * (s'.totalShares id + VIRTUAL_SHARES) ≤
      (s'.aBal (tokenOf id) + 1) * (s.totalShares id + VIRTUAL_SHARES) := by
  obtain ⟨_, _, _, supply, _, _⟩ := redeem_spec result
  have covered := backingAave dep s id shares supply
  unfold SealPool.redeem at result
  simp only [Nat.not_lt.mpr supply, ite_false, aave, Nat.one_ne_zero, true_and] at result
  split at result
  · split at result
    · cases result
    · cases result
      simp only [upd_same]
      rw [← Nat.sub_add_comm supply, ← Nat.sub_add_comm covered]
      exact burn_rate (s.aBal (tokenOf id) + 1) (s.totalShares id + VIRTUAL_SHARES) shares
  · cases result

/-- Without intervening state changes, the newly issued shares cannot
redeem for more than the deposit, even with an existing reserve surplus. -/
theorem roundTrip (step : Step dep env s (.deposit token amount pre 1 hint) s') :
    aaveAssets s' (positionId token 1) (depositShares s token amount 1) ≤ amount := by
  have valid : token < 2 ^ 160 := by
    cases step with
    | deposit _ _ _ pos _ _ _ _ _ => exact pos.1
  have underlying : tokenOf (positionId token 1) = token := by
    have one (t n : Nat) (lt : t < n) : (t + 1 * n) % n = t := by
      rw [Nat.one_mul, Nat.add_mod_right, Nat.mod_eq_of_lt lt]
    exact one token (2 ^ 160) valid
  have issued : s'.totalShares (positionId token 1) =
      s.totalShares (positionId token 1) + depositShares s token amount 1 := by
    cases step
    simp only [upd_same]
  have credited : s'.aBal token = s.aBal token + amount := by
    cases step
    simp only [Nat.one_ne_zero, ite_false, upd_same]
  rw [aaveAssets, underlying, issued, credited, Nat.add_right_comm (s.aBal token) amount 1,
    Nat.add_right_comm _ _ VIRTUAL_SHARES]
  simp only [depositShares, Nat.one_ne_zero, ite_false]
  exact redeem_minted (s.aBal token + 1) (s.totalShares (positionId token 1) + VIRTUAL_SHARES) amount

end SealPool.AaveRate
