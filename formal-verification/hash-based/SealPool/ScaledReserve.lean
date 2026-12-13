import SealPool.AaveStability

/-!
# Fixed-index rounding in the scaled reserve fixture

The Solidity tests track scaled units, round supplies down and burns up,
and floor the balance read. Bound the change to an incumbent holder's
quote in this fixture without assuming an exact underlying balance delta.
All arithmetic is natural. The reserve index stays fixed within each call.
-/

namespace SealPool.ScaledReserve

/-- One scaled unit, rounded up to whole underlying units. -/
def loss (i r : Nat) : Nat := (i + r - 1) / r

private theorem unit_le {r : Nat} (hr : 0 < r) (i : Nat) : i ≤ loss i r * r := by
  have rem := Nat.mod_lt (i + r - 1) hr
  have split := Nat.div_add_mod (i + r - 1) r
  rw [loss, Nat.mul_comm]
  omega

-- A floor in scaled units loses strictly less than one unit. The old scaled
-- balance can have a fractional part, so compare the two balance reads together.
theorem supply {i r : Nat} (hi : 0 < i) (hr : 0 < r) (scaled amount : Nat) :
    scaled * i / r + amount ≤ (scaled + amount * r / i) * i / r + loss i r := by
  rw [← Nat.add_mul_div_right _ _ hr, ← Nat.add_mul_div_right _ _ hr]
  apply Nat.div_le_div_right
  have rem := Nat.mod_lt (amount * r) hi
  have split := Nat.mod_add_div (amount * r) i
  have unit := unit_le hr i
  rw [Nat.add_mul, Nat.mul_comm (amount * r / i)]
  omega

theorem burn {i r : Nat} (hr : 0 < r) (scaled amount : Nat) :
    scaled * i / r - amount ≤
      (scaled - (amount * r + i - 1) / i) * i / r + loss i r := by
  rw [Nat.sub_le_iff_le_add, ← Nat.add_mul_div_right _ _ hr, ← Nat.add_mul_div_right _ _ hr]
  apply Nat.div_le_div_right
  have rounded := Nat.div_mul_le_self (amount * r + i - 1) i
  have unit := unit_le hr i
  rw [Nat.sub_mul]
  omega

/-- If a balance read comes up short by at most `dust` underlying units, the
quote for any holder with at most the outstanding supply loses at most that
much relative to the exact-movement model at the same post-call supply. -/
theorem quote {exactBalance actualBalance dust supply shares : Nat}
    (bound : exactBalance ≤ actualBalance + dust) (held : shares ≤ supply) :
    shares * (exactBalance + 1) / (supply + VIRTUAL_SHARES) ≤
      shares * (actualBalance + 1) / (supply + VIRTUAL_SHARES) + dust := by
  have pos : 0 < supply + VIRTUAL_SHARES := by unfold VIRTUAL_SHARES; omega
  rw [← Nat.add_mul_div_right _ _ pos]
  apply Nat.div_le_div_right
  calc
    _ ≤ shares * (actualBalance + 1 + dust) := Nat.mul_le_mul_left _ (by omega)
    _ ≤ _ := by
      rw [Nat.mul_add _ _ dust, Nat.mul_comm shares dust]
      exact Nat.add_le_add_left (Nat.mul_le_mul_left _ (by omega)) _

/-- A second depositor enters at the current quote. Bound the decline in
an incumbent's quote using the actual scaled mint and the new share supply. -/
theorem afterSupply {i r : Nat} (hi : 0 < i) (hr : 0 < r) (scaled amount : Nat)
    {total held : Nat} (incumbent : held ≤ total) :
    let balance := scaled * i / r
    let minted := amount * (total + VIRTUAL_SHARES) / (balance + 1)
    let credited := (scaled + amount * r / i) * i / r
    held * (balance + 1) / (total + VIRTUAL_SHARES) ≤
      held * (credited + 1) / (total + minted + VIRTUAL_SHARES) + loss i r := by
  intro balance minted credited
  have rate : (balance + 1) * (total + minted + VIRTUAL_SHARES) ≤
      (balance + amount + 1) * (total + VIRTUAL_SHARES) := by
    rw [Nat.add_right_comm total, Nat.add_right_comm balance]
    exact AaveRate.mint_rate _ _ _
  exact Nat.le_trans
    (AaveRate.floor_le (Nat.add_pos_right _ (by decide : 0 < VIRTUAL_SHARES))
      (Nat.add_pos_right _ (by decide : 0 < VIRTUAL_SHARES)) rate held)
    (quote (supply hi hr scaled amount) (Nat.le_trans incumbent (Nat.le_add_right _ _)))

/-- A different holder leaves. Assume the shares and assets are available.
The model uses natural subtraction. A completed reserve burn also requires
sufficient scaled units. -/
theorem afterBurn {i r : Nat} (hr : 0 < r) (scaled : Nat)
    {total burned held : Nat} (remaining : held + burned ≤ total)
    (covered : burned * (scaled * i / r + 1) / (total + VIRTUAL_SHARES) ≤ scaled * i / r) :
    let balance := scaled * i / r
    let paid := burned * (balance + 1) / (total + VIRTUAL_SHARES)
    let debited := (scaled - (paid * r + i - 1) / i) * i / r
    held * (balance + 1) / (total + VIRTUAL_SHARES) ≤
      held * (debited + 1) / (total - burned + VIRTUAL_SHARES) + loss i r := by
  intro balance paid debited
  have enough : paid ≤ balance := covered
  have rate : (balance + 1) * (total - burned + VIRTUAL_SHARES) ≤
      (balance - paid + 1) * (total + VIRTUAL_SHARES) := by
    rw [← Nat.sub_add_comm (by omega : burned ≤ total), ← Nat.sub_add_comm enough]
    exact AaveRate.burn_rate _ _ _
  exact Nat.le_trans
    (AaveRate.floor_le (Nat.add_pos_right _ (by decide : 0 < VIRTUAL_SHARES))
      (Nat.add_pos_right _ (by decide : 0 < VIRTUAL_SHARES)) rate held)
    (quote (burn hr scaled paid) (by omega))

end SealPool.ScaledReserve
