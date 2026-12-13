import SealPool.Frontier

/-!
# Checked arithmetic in Aave quotes

The pool computes `units * (num + extra) / (den + shift)`. Each addition and the
multiplication must fit before Solidity divides. Check those intermediates and
compare unsigned 256-bit evaluation with the model's natural-number quotient.
This is about the arithmetic expression, assuming the supplied balances. It does
not model the external calls, storage layout or Solidity compiler.
-/

namespace SealPool.QuoteArithmetic

variable {D : Type}

private theorem note_bound (id : PosId) (ns : List (Note D))
    (bounded : ∀ n ∈ ns, n.shares < SHARE_BOUND) :
    noteValue id ns ≤ ns.length * MAX_SHARES := by
  induction ns with
  | nil => simp [noteValue]
  | cons n rest ih =>
    have head : n.shares ≤ MAX_SHARES :=
      Nat.le_sub_one_of_lt (bounded n List.mem_cons_self)
    have tail := ih fun m h => bounded m (List.mem_cons_of_mem _ h)
    simp only [noteValue, List.map_cons, List.sum_cons, List.length_cons, Nat.succ_mul] at tail ⊢
    split <;> omega

variable [DecidableEq D] {dep : Deployment D} {s : State D} {now : Nat}

/-- A full depth-32 tree still leaves room for the virtual shares inside 160 bits.
Use the history of accepted proofs, without any collision-resistance premise. -/
theorem supply (hr : Reachable dep now s) (he : Extracted dep s) (id : PosId) :
    s.totalShares id + VIRTUAL_SHARES < 2 ^ 160 := by
  have h := History.reachable hr he
  have count := Frontier.capacity hr
  rw [h.leaves, SpendBinding.leaves, List.length_map] at count
  have book := h.accounted id
  have value := note_bound id s.notes (fun n hn => (h.bounded n hn).1)
  have limit := Nat.mul_le_mul_right MAX_SHARES count
  have room : MAX_LEAVES * MAX_SHARES + VIRTUAL_SHARES < 2 ^ 160 := by decide
  omega

private abbrev word := BitVec.ofNat 256

/-- No intermediate wraps, the divisor is positive and unsigned word division
returns exactly the expected number of shares or assets. -/
def Exact (units num extra den shift expected : Nat) : Prop :=
  units < 2 ^ 256 ∧ num + extra < 2 ^ 256 ∧ den + shift < 2 ^ 256 ∧
  units * (num + extra) < 2 ^ 256 ∧ 0 < den + shift ∧
  (word units * (word num + word extra) / (word den + word shift)).toNat = expected

/-- With both offsets added in range, this is the exact limit on the input.
In particular, knowing only the size of the final quotient does not suffice. -/
theorem exact_iff (units num extra den shift : Nat)
    (top : num + extra < 2 ^ 256) (bottom : den + shift < 2 ^ 256)
    (pos : 0 < num + extra) (nz : 0 < den + shift) :
    Exact units num extra den shift (units * (num + extra) / (den + shift)) ↔
      units ≤ (2 ^ 256 - 1) / (num + extra) := by
  rw [Nat.le_div_iff_mul_le pos]
  constructor
  · exact fun h => Nat.le_sub_one_of_lt h.2.2.2.1
  intro fits
  have product : units * (num + extra) < 2 ^ 256 := by omega
  have small := Nat.lt_of_le_of_lt (Nat.le_mul_of_pos_right units pos) product
  refine ⟨small, top, bottom, product, nz, ?_⟩
  simp only [word, BitVec.toNat_udiv, BitVec.toNat_mul, BitVec.toNat_add,
    BitVec.toNat_ofNat, Nat.mod_eq_of_lt small, Nat.mod_eq_of_lt (show num < 2 ^ 256 by omega),
    Nat.mod_eq_of_lt (show extra < 2 ^ 256 by omega), Nat.mod_eq_of_lt (show den < 2 ^ 256 by omega),
    Nat.mod_eq_of_lt (show shift < 2 ^ 256 by omega), Nat.mod_eq_of_lt top,
    Nat.mod_eq_of_lt bottom, Nat.mod_eq_of_lt product]

/-- This sufficient input limit is independent of the history, including yield.
It does not assert that the resulting share count passes the separate mint checks. -/
theorem deposit (hr : Reachable dep now s) (he : Extracted dep s) (token amount : Nat)
    (input : amount ≤ 2 ^ 96) (balance : s.aBal token + 1 < 2 ^ 256) :
    Exact amount (s.totalShares (positionId token 1)) VIRTUAL_SHARES (s.aBal token) 1
      (depositShares s token amount 1) := by
  have shares := supply hr he (positionId token 1)
  simp only [depositShares, Nat.one_ne_zero, ite_false]
  apply (exact_iff _ _ _ _ _ (by omega) balance (by unfold VIRTUAL_SHARES; omega) (by omega)).2
  rw [Nat.le_div_iff_mul_le (by unfold VIRTUAL_SHARES; omega)]
  have product := Nat.mul_lt_mul_of_le_of_lt input shares (by decide)
  exact Nat.le_sub_one_of_lt product

/-- All 128-bit share inputs fit when the aToken balance is also below 2^128.
The balance bound is a premise, not an invariant of an external lending market. -/
theorem redeem (hr : Reachable dep now s) (he : Extracted dep s) (id shares : Nat)
    (input : shares < SHARE_BOUND) (balance : s.aBal (tokenOf id) < 2 ^ 128) :
    Exact shares (s.aBal (tokenOf id)) 1 (s.totalShares id) VIRTUAL_SHARES
      (aaveAssets s id shares) := by
  have issued := supply hr he id
  apply (exact_iff _ _ _ _ _ (by omega) (by omega) (by omega) (by unfold VIRTUAL_SHARES; omega)).2
  rw [Nat.le_div_iff_mul_le (by omega), Nat.mul_comm]
  have adjusted : s.aBal (tokenOf id) + 1 ≤ 2 ^ 128 := by omega
  have product := Nat.mul_lt_mul_of_le_of_lt adjusted input (by decide)
  exact Nat.le_sub_one_of_lt product

end SealPool.QuoteArithmetic
