import SealPool.Basic

/-!
# Intent price and fill fee (§4.3, §4.9, IntentAdapter.sol)

amountAt, owed, setFee and activateFee over natural numbers. product_fits and
fee_fits show that the two products fit an EVM word, so the checked
arithmetic of the contract computes the same values.
-/

namespace SealPool.Intent

/-- The terms that fix the owner's price. -/
structure Auction where
  startAmount : Nat
  endAmount : Nat
  auctionStart : Nat
  auctionEnd : Nat

/-- What admission requires of them (RisingAuction, AuctionEndsBeforeStart). -/
structure Auction.Admitted (a : Auction) : Prop where
  falling : a.endAmount ≤ a.startAmount
  ordered : a.auctionStart ≤ a.auctionEnd

def Auction.decay (a : Auction) (time : Nat) : Nat :=
  (a.startAmount - a.endAmount) * (time - a.auctionStart) / (a.auctionEnd - a.auctionStart)

/-- amountAt(terms, time), with the start boundary checked first. -/
def Auction.amountAt (a : Auction) (time : Nat) : Nat :=
  if time ≤ a.auctionStart then a.startAmount
  else if a.auctionEnd ≤ time then a.endAmount
  else a.startAmount - a.decay time

variable {a : Auction}

private theorem decay_le (time : Nat) (inside : time < a.auctionEnd) :
    a.decay time ≤ a.startAmount - a.endAmount := by
  unfold Auction.decay
  apply Nat.div_le_of_le_mul
  rw [Nat.mul_comm (a.auctionEnd - a.auctionStart)]
  exact Nat.mul_le_mul_left _ (by omega)

/-- The owner never receives less than the floor and is never quoted above the start. -/
theorem amount_bounds (ok : a.Admitted) (time : Nat) :
    a.endAmount ≤ a.amountAt time ∧ a.amountAt time ≤ a.startAmount := by
  have falling := ok.falling
  unfold Auction.amountAt
  split
  · exact ⟨falling, Nat.le_refl _⟩
  · split
    · exact ⟨Nat.le_refl _, falling⟩
    · have := decay_le (a := a) time (by omega)
      omega

/-- The price never rises. -/
theorem amount_antitone (ok : a.Admitted) {t t' : Nat} (later : t ≤ t') :
    a.amountAt t' ≤ a.amountAt t := by
  by_cases early : t ≤ a.auctionStart
  · have eq : a.amountAt t = a.startAmount := by simp [Auction.amountAt, early]
    rw [eq]
    exact (amount_bounds ok t').2
  · by_cases late : a.auctionEnd ≤ t'
    · have eq : a.amountAt t' = a.endAmount := by
        simp [Auction.amountAt, late, show ¬ t' ≤ a.auctionStart by omega]
      rw [eq]
      exact (amount_bounds ok t).1
    · have mono : a.decay t ≤ a.decay t' :=
        Nat.div_le_div_right (Nat.mul_le_mul_left _ (by omega))
      simp only [Auction.amountAt, early, late, show ¬ t' ≤ a.auctionStart by omega,
        show ¬ a.auctionEnd ≤ t by omega, ite_false]
      omega

/-- Strictly inside the auction the price is the exact line rounded up, in the owner's
favour, by less than one unit. Both sides are scaled by the length of the auction. -/
theorem amount_rounding (ok : a.Admitted) {time : Nat} (after : a.auctionStart < time)
    (before : time < a.auctionEnd) :
    let length := a.auctionEnd - a.auctionStart
    let drop := (a.startAmount - a.endAmount) * (time - a.auctionStart)
    a.startAmount * length ≤ a.amountAt time * length + drop ∧
      a.amountAt time * length + drop < (a.startAmount + 1) * length := by
  intro length drop
  have positive : 0 < length := by omega
  have eq : a.amountAt time + drop / length = a.startAmount := by
    have bound := decay_le (a := a) time before
    have falling := ok.falling
    simp only [Auction.amountAt, show ¬ time ≤ a.auctionStart by omega,
      show ¬ a.auctionEnd ≤ time by omega, ite_false]
    change a.startAmount - a.decay time + a.decay time = _
    omega
  have split := Nat.div_add_mod drop length
  have rest := Nat.mod_lt drop positive
  rw [← eq, Nat.add_mul, Nat.add_mul, Nat.add_mul, Nat.mul_comm (drop / length)]
  omega

/-- If both timestamps coincide, the price drops just after them. -/
theorem amount_instant (same : a.auctionStart = a.auctionEnd) (time : Nat) :
    a.amountAt time = if time ≤ a.auctionStart then a.startAmount else a.endAmount := by
  unfold Auction.amountAt
  split
  · rfl
  · rw [ite_eq_left (by omega)]

/-- uint128 amounts and uint64 times cannot overflow the product in amountAt. -/
theorem product_fits {time : Nat} (amount : a.startAmount < 2 ^ 128) (now : time < 2 ^ 64) :
    (a.startAmount - a.endAmount) * (time - a.auctionStart) < 2 ^ 256 :=
  Nat.lt_of_le_of_lt (Nat.mul_le_mul (Nat.sub_le _ _) (Nat.sub_le _ _))
    (Nat.lt_of_lt_of_le (Nat.mul_lt_mul_of_lt_of_lt amount now) (by decide))

/-- The worked example of §4.3: halfway from 1,000,000 to 900,000. -/
example : (Auction.mk 1000000 900000 100 200).amountAt 150 = 950000 := by decide

/-! ## The fill fee -/

def BPS : Nat := 10000
def MAX_FEE_BPS : Nat := 25
def FEE_INCREASE_DELAY : Nat := 14 * 24 * 60 * 60

def feeOf (credit bps : Nat) : Nat := credit * bps / BPS

/-- owed(credit): the solver's total and the fee. -/
def owed (credit bps : Nat) : Nat × Nat := (credit + feeOf credit bps, feeOf credit bps)

example : owed 950000 10 = (950950, 950) := by decide

/-- The fee comes on top of the owner's credit and is at most 25 basis points of it. -/
theorem fee_cap (credit : Nat) {bps : Nat} (cap : bps ≤ MAX_FEE_BPS) :
    (owed credit bps).1 = credit + (owed credit bps).2 ∧
      (owed credit bps).2 * BPS ≤ credit * MAX_FEE_BPS :=
  ⟨rfl, Nat.le_trans (Nat.div_mul_le_self _ _) (Nat.mul_le_mul_left _ cap)⟩

theorem fee_fits {credit bps : Nat} (amount : credit < 2 ^ 128) (cap : bps ≤ MAX_FEE_BPS) :
    credit * bps < 2 ^ 256 :=
  Nat.lt_of_le_of_lt (Nat.mul_le_mul_left _ cap)
    (Nat.lt_of_lt_of_le (Nat.mul_lt_mul_of_pos_right amount (by decide)) (by decide))

/-! ## Changing the fee -/

/-- feeBps, pendingFeeBps and feeAvailableAt (0: nothing scheduled). -/
structure FeeState where
  bps : Nat
  pending : Nat
  availableAt : Nat

def FeeState.init : FeeState := ⟨0, 0, 0⟩

/-- setFee(bps) at time now. The caller's check is part of FeeStep. -/
def FeeState.set (f : FeeState) (now bps : Nat) : FeeState :=
  if f.bps < bps then { f with pending := bps, availableAt := now + FEE_INCREASE_DELAY }
  else { f with bps := bps, availableAt := 0 }

/-- activateFee(). -/
def FeeState.activate (f : FeeState) : FeeState := { f with bps := f.pending, availableAt := 0 }

/-- Successful calls that touch the fee. The log keeps every setFee call, newest first. -/
inductive FeeStep (manager : Addr) (now : Nat) (sender : Addr) :
    FeeState → List (Nat × Nat) → FeeState → List (Nat × Nat) → Prop
  | set {f log bps} : sender = manager → bps ≤ MAX_FEE_BPS →
      FeeStep manager now sender f log (f.set now bps) ((now, bps) :: log)
  | activate {f log} : f.availableAt ≠ 0 → f.availableAt ≤ now →
      FeeStep manager now sender f log f.activate log

inductive FeeHistory (manager : Addr) : FeeState → List (Nat × Nat) → Prop
  | init : FeeHistory manager .init []
  | step {f log now sender f' log'} : FeeHistory manager f log →
      FeeStep manager now sender f log f' log' → FeeHistory manager f' log'

/-- A scheduled rate is capped and comes from the latest setFee call. -/
private theorem fee_invariant {manager : Addr} {f : FeeState} {log : List (Nat × Nat)}
    (h : FeeHistory manager f log) : f.bps ≤ MAX_FEE_BPS ∧ (f.availableAt ≠ 0 →
      f.pending ≤ MAX_FEE_BPS ∧ ∃ t, log.head? = some (t, f.pending) ∧
        f.availableAt = t + FEE_INCREASE_DELAY) := by
  induction h with
  | init => exact ⟨Nat.zero_le _, fun h => absurd rfl h⟩
  | step _ call ih =>
    cases call with
    | set _ cap =>
      unfold FeeState.set
      split
      · exact ⟨ih.1, fun _ => ⟨cap, _, rfl, rfl⟩⟩
      · exact ⟨cap, fun h => absurd rfl h⟩
    | activate scheduled _ => exact ⟨(ih.2 scheduled).1, fun h => absurd rfl h⟩

/-- No sequence of calls takes the fee above 25 basis points. -/
theorem fee_always_capped {manager : Addr} {f : FeeState} {log : List (Nat × Nat)}
    (h : FeeHistory manager f log) : f.bps ≤ MAX_FEE_BPS := (fee_invariant h).1

/-- A call that raises the fee happens at least 14 days after the manager's latest setFee
call, which announced exactly that rate. So any later setFee cancels a scheduled rise. -/
theorem fee_rise_delayed {manager now sender : Nat} {f f' : FeeState}
    {log log' : List (Nat × Nat)} (h : FeeHistory manager f log)
    (call : FeeStep manager now sender f log f' log') (rise : f.bps < f'.bps) :
    ∃ t, log.head? = some (t, f'.bps) ∧ t + FEE_INCREASE_DELAY ≤ now := by
  cases call with
  | set _ _ =>
    unfold FeeState.set at rise
    split at rise
    · exact absurd rise (Nat.lt_irrefl _)
    · exact absurd rise (by simpa using by omega)
  | activate scheduled mature =>
    obtain ⟨_, t, latest, at_⟩ := (fee_invariant h).2 scheduled
    exact ⟨t, latest, at_ ▸ mature⟩

/-- Only the manager can lower the fee or schedule a rise. -/
theorem fee_manager {manager now sender : Nat} {f f' : FeeState} {log log' : List (Nat × Nat)}
    (call : FeeStep manager now sender f log f' log') (changed : log' ≠ log) :
    sender = manager := by
  cases call with
  | set who _ => exact who
  | activate => exact absurd rfl changed

end SealPool.Intent
