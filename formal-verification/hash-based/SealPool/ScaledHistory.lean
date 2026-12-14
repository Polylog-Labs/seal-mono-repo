import SealPool.ScaledReserve

/-!
# A holder across other users' reserve calls

Follow a fixed number of shares through the arithmetic of MockAavePool.
An index increase between calls never consumes the rounding budget. A supply
or a burn adds the ceiling of one scaled unit at the index of that call.
-/

namespace SealPool.ScaledReserve

/-- The reserve's scaled balance held by the pool, index, and pool share supply. -/
structure Reserve where
  scaled : Nat
  index : Nat
  total : Nat

def Reserve.assets (s : Reserve) (ray shares : Nat) : Nat :=
  shares * (s.scaled * s.index / ray + 1) / (s.total + VIRTUAL_SHARES)

def Reserve.deposit (s : Reserve) (ray amount : Nat) : Reserve :=
  { s with
    scaled := s.scaled + amount * ray / s.index
    total := s.total + amount * (s.total + VIRTUAL_SHARES) / (s.scaled * s.index / ray + 1) }

def Reserve.debit (s : Reserve) (ray shares : Nat) : Nat :=
  (s.assets ray shares * ray + s.index - 1) / s.index

/-- Even rounding the number of debited units up cannot overdraw the
scaled balance. This uses both floors in the pool's asset quote. -/
theorem debit_le {s : Reserve} {ray shares : Nat} (hr : 0 < ray)
    (hi : 0 < s.index) (hs : shares ≤ s.total) : s.debit ray shares ≤ s.scaled := by
  have covered : s.assets ray shares ≤ s.scaled * s.index / ray := quote_le_balance _ hs
  have enough := (Nat.le_div_iff_mul_le hr).mp covered
  apply Nat.le_of_lt_succ
  rw [Reserve.debit, Nat.div_lt_iff_lt_mul hi, Nat.succ_mul]
  omega

/-- The last argument counts accumulated rounding loss in underlying units.
Each burn leaves the holder's shares outstanding. The arithmetic allows
zero amounts, including calls the pool might reject. -/
inductive History (ray held : Nat) (first : Reserve) : Reserve → Nat → Prop
  | start (positive : 0 < first.index) (owned : held ≤ first.total) : History ray held first first 0
  | accrue {s cost} (past : History ray held first s cost) {next : Nat} (rises : s.index ≤ next) :
      History ray held first { s with index := next } cost
  | supply {s cost} (past : History ray held first s cost) (amount : Nat) :
      History ray held first (s.deposit ray amount) (cost + loss s.index ray)
  | burn {s next : Reserve} {cost} (past : History ray held first s cost) {shares : Nat}
      (other : held + shares ≤ s.total)
      (fixed : next.index = s.index) (reduced : next.total = s.total - shares)
      (debited : next.scaled = s.scaled - s.debit ray shares) :
      History ray held first next (cost + loss s.index ray)

variable {ray held cost : Nat} {first last : Reserve}

private theorem extend {a b c d x : Nat} (past : a ≤ b + c) (step : b ≤ d + x) :
    a ≤ d + (c + x) := by omega

private theorem increase (s : Reserve) {next : Nat} (rises : s.index ≤ next) :
    s.assets ray held ≤ ({ s with index := next } : Reserve).assets ray held := by
  unfold Reserve.assets
  apply Nat.div_le_div_right
  apply Nat.mul_le_mul_left
  apply Nat.add_le_add_right
  exact Nat.div_le_div_right (Nat.mul_le_mul_left s.scaled rises)

private theorem deposit_bound (s : Reserve) (amount : Nat) (hr : 0 < ray)
    (hi : 0 < s.index) (kept : held ≤ s.total) :
    s.assets ray held ≤ (s.deposit ray amount).assets ray held + loss s.index ray :=
  afterSupply hi hr s.scaled amount kept

private theorem burn_bound (s : Reserve) {shares : Nat} (hr : 0 < ray)
    (other : held + shares ≤ s.total) :
    s.assets ray held ≤
      held * ((s.scaled - s.debit ray shares) * s.index / ray + 1) /
      (s.total - shares + VIRTUAL_SHARES) + loss s.index ray :=
  afterBurn (i := s.index) hr s.scaled other

theorem History.bound (h : History ray held first last cost) (hr : 0 < ray) :
    0 < last.index ∧ held ≤ last.total ∧
      first.assets ray held ≤ last.assets ray held + cost := by
  induction h with
  | start hi kept => exact ⟨hi, kept, Nat.le_add_right _ 0⟩
  | @accrue s cost _ next rises ih =>
    exact ⟨Nat.lt_of_lt_of_le ih.1 rises, ih.2.1,
      Nat.le_trans ih.2.2 (Nat.add_le_add_right (increase s rises) cost)⟩
  | @supply s cost _ amount ih =>
    exact ⟨ih.1, Nat.le_trans ih.2.1 (Nat.le_add_right _ _),
      extend ih.2.2 (deposit_bound s amount hr ih.1 ih.2.1)⟩
  | @burn s next cost _ shares other fixed reduced debited ih =>
    refine ⟨fixed.symm ▸ ih.1, reduced.symm ▸ Nat.le_sub_of_add_le other, extend ih.2.2 ?_⟩
    unfold Reserve.assets
    rw [fixed, reduced, debited]
    exact burn_bound s hr other

/-- A starting quote larger than the accumulated budget still pays at
least the difference. The final redemption fits both balances. Liquidity,
transaction inclusion and the right to spend the note are separate premises. -/
theorem History.exit (h : History ray held first last cost) (hr : 0 < ray)
    (large : cost < first.assets ray held) :
    0 < last.assets ray held ∧ first.assets ray held - cost ≤ last.assets ray held ∧
      last.assets ray held ≤ last.scaled * last.index / ray ∧
      last.debit ray held ≤ last.scaled := by
  obtain ⟨hi, hs, bound⟩ := h.bound hr
  exact ⟨by omega, by omega, quote_le_balance _ hs, debit_le hr hi hs⟩

end SealPool.ScaledReserve
