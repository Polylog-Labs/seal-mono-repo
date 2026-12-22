import SealPool.ScaledHistory

/-!
# Two beneficiaries at one reserve index

This models the successful ERC-20 branch of SealPool._splitAssets. The reserve
burns ceil(amount * ray / index) scaled units per call at a fixed index. Each
call pays its exact underlying amount. The contract checks the return value
and balance delta, and rejects a split with no remaining positive net amount.
The theorem tracks amounts and scaled units. It does not model EVM execution.
-/

namespace SealPool.ScaledReserve.Payout

def units (i r amount : Nat) : Nat := (amount * r + i - 1) / i

def net (i r quote fee : Nat) : Nat :=
  min (quote - fee) ((units i r quote - units i r fee) * i / r)

theorem units_le_iff {i : Nat} (hi : 0 < i) (r q n : Nat) :
    units i r q ≤ n ↔ q * r ≤ n * i := by
  rw [units, ← Nat.lt_succ_iff, Nat.div_lt_iff_lt_mul hi, Nat.succ_mul]
  omega

private theorem covers {i : Nat} (hi : 0 < i) (r q : Nat) :
    q * r ≤ units i r q * i :=
  (units_le_iff hi r q _).mp (Nat.le_refl _)

private theorem monotone {i r fee quote : Nat} (hi : 0 < i) (hf : fee ≤ quote) :
    units i r fee ≤ units i r quote :=
  (units_le_iff hi r fee _).mpr (Nat.le_trans (Nat.mul_le_mul_right r hf) (covers hi r quote))

theorem gross_le {i r quote fee : Nat} (hf : fee ≤ quote) :
    net i r quote fee + fee ≤ quote := by
  unfold net
  omega

/-- At a fixed index, the scaled credit rounds down. Redeeming up to
the newly minted shares immediately cannot pay more than the deposit,
even counting the fee and any pre-existing fractional reserve units. -/
theorem roundTrip (s : Reserve) {ray amount shares fee : Nat} (hr : 0 < ray)
    (limit : shares ≤ (s.deposit ray amount).total - s.total)
    (hf : fee ≤ (s.deposit ray amount).assets ray shares) :
    net s.index ray ((s.deposit ray amount).assets ray shares) fee + fee ≤ amount := by
  apply Nat.le_trans (gross_le hf)
  have credit : (s.deposit ray amount).scaled * s.index / ray ≤
      s.scaled * s.index / ray + amount := by
    rw [Reserve.deposit, Nat.add_mul, ← Nat.add_mul_div_right _ _ hr]
    exact Nat.div_le_div_right (Nat.add_le_add_left (Nat.div_mul_le_self _ _) _)
  let a := s.scaled * s.index / ray + 1
  let supply := s.total + VIRTUAL_SHARES
  let minted := amount * supply / a
  have cap : shares ≤ minted := by simpa only [Reserve.deposit, Nat.add_sub_cancel_left] using limit
  have assets : (s.deposit ray amount).scaled * s.index / ray + 1 ≤ a + amount := by
    unfold a
    omega
  have issued : (s.deposit ray amount).total + VIRTUAL_SHARES = supply + minted :=
    Nat.add_right_comm s.total minted VIRTUAL_SHARES
  rw [Reserve.assets, issued]
  exact Nat.le_trans (Nat.div_le_div_right (Nat.mul_le_mul cap assets))
    (AaveRate.redeem_minted a supply amount)

theorem within_budget {i r quote fee : Nat} (hr : 0 < r) (hi : 0 < i) (hf : fee ≤ quote) :
    units i r (net i r quote fee) + units i r fee ≤ units i r quote := by
  have h := (Nat.le_div_iff_mul_le hr).mp
    (show net i r quote fee ≤ (units i r quote - units i r fee) * i / r from Nat.min_le_right _ _)
  have hnet := (units_le_iff hi r _ _).mpr h
  have hfee := monotone (r := r) hi hf
  omega

/-- No larger amount for the recipient meets both the quote and the scaled debit cap. -/
theorem maximal {i r quote fee amount : Nat} (hr : 0 < r) (hi : 0 < i)
    (hq : amount + fee ≤ quote)
    (hb : units i r amount + units i r fee ≤ units i r quote) :
    amount ≤ net i r quote fee := by
  rw [net, Nat.le_min]
  constructor
  · omega
  · rw [Nat.le_div_iff_mul_le hr, ← units_le_iff hi]
    omega

/-- At or above par, the two debits consume exactly the original budget. -/
theorem exact_debit {i r quote fee : Nat} (hr : 0 < r) (hi : r ≤ i) (hf : fee ≤ quote) :
    units i r (net i r quote fee) + units i r fee = units i r quote := by
  have pos : 0 < i := Nat.lt_of_lt_of_le hr hi
  apply Nat.le_antisymm (within_budget hr pos hf)
  by_cases h : net i r quote fee = quote - fee
  · have eq : quote = net i r quote fee + fee := by omega
    apply (units_le_iff pos _ _ _).mpr
    conv =>
      lhs
      rw [eq, Nat.add_mul]
    rw [Nat.add_mul]
    exact Nat.add_le_add (covers pos _ _) (covers pos _ _)
  · let budget := units i r quote - units i r fee
    have eq : net i r quote fee = budget * i / r := by
      unfold net at *
      unfold budget
      omega
    have less : budget * i < (net i r quote fee + 1) * r := by
      rw [eq, ← Nat.div_lt_iff_lt_mul hr]
      exact Nat.lt_succ_self _
    have cap := covers pos r (net i r quote fee)
    rw [Nat.succ_mul] at less
    have strict : budget * i < (units i r (net i r quote fee) + 1) * i := by
      rw [Nat.succ_mul]
      omega
    have enough : budget < units i r (net i r quote fee) + 1 :=
      Nat.lt_of_mul_lt_mul_right strict
    unfold budget at enough
    omega

/-- A successful split implements the very same scaled transition as History.burn. -/
theorem reserve_debit {s : Reserve} {ray shares fee : Nat}
    (hr : 0 < ray) (hi : ray ≤ s.index) (hf : fee ≤ s.assets ray shares) :
    units s.index ray (net s.index ray (s.assets ray shares) fee) + units s.index ray fee =
      s.debit ray shares :=
  exact_debit hr hi hf

end SealPool.ScaledReserve.Payout
