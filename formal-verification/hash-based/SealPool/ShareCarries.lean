import SealPool.Soundness

/-! The integer lift of the final carry gate in `enforce_conservation_bits`.
The signed net at each limb includes the public payout. The bounds assume
the range and accumulation gates have supplied the indicated limb totals. -/

namespace SealPool.ShareCarries

/-- Little-endian value of a sequence of signed net limbs. -/
def netValue (net : Nat → Int) (start : Nat) : Nat → Int
  | 0 => 0
  | n + 1 => net start + 65536 * netValue net (start + 1) n

/-- Eight input limbs, or three output limbs and a public payout, each
below 65536, fit these bounds. Every decoded 3-bit carry (offset 0 or 3)
is between −7 and 7. A vanishing KoalaBear residual therefore lifts to ℤ. -/
theorem liftCarry {net cin cout : Int}
    (hn : -524280 ≤ net ∧ net ≤ 524280)
    (hi : -7 ≤ cin ∧ cin ≤ 7) (ho : -7 ≤ cout ∧ cout ≤ 7)
    (gate : (net + cin - 65536 * cout) % (Soundness.p : Int) = 0) :
    net + cin = 65536 * cout := by
  change (net + cin - 65536 * cout) % 2130706433 = 0 at gate
  omega

private theorem telescope (net carry : Nat → Int) (start n : Nat)
    (last : carry (start + n) = 0)
    (step : ∀ k, start ≤ k → k < start + n → net k + carry k = 65536 * carry (k+1)) :
    netValue net start n + carry start = 0 := by
  induction n generalizing start with
  | zero => simpa [netValue] using last
  | succ n ih =>
    have tail := ih (start + 1) (by simpa [Nat.add_assoc, Nat.add_comm 1 n] using last)
      (fun k lo hi => step k (by omega) (by omega))
    have head := step start (by omega) (by omega)
    simp only [netValue]
    omega

theorem sharesConserved (net carry : Nat → Int)
    (first : carry 0 = 0) (last : carry 8 = 0)
    (rangeNet : ∀ i, i < 8 → -524280 ≤ net i ∧ net i ≤ 524280)
    (rangeCarry : ∀ i, i ≤ 8 → -7 ≤ carry i ∧ carry i ≤ 7)
    (gate : ∀ i, i < 8 →
      (net i + carry i - 65536 * carry (i+1)) % (Soundness.p : Int) = 0) :
    netValue net 0 8 = 0 := by
  have h := telescope net carry 0 8 last fun k _ hk =>
    liftCarry (rangeNet k hk) (rangeCarry k (by omega))
      (rangeCarry (k+1) (by omega)) (gate k hk)
  simpa [first] using h

end SealPool.ShareCarries
