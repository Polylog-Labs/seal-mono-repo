import CompPoly.Fields.KoalaBear.Basic
import SealPool.ShareRows

/-! Lift the share-register constraints from KoalaBear to integer conservation
using the same little-endian range and carry lanes as the AIR. -/

namespace SealStark.ShareGates

open SealPool SealPool.ShareRows

abbrev F := KoalaBear.Field
abbrev Trace := Nat → Nat → F

def rep (x : F) : Int := x.val

@[simp] theorem cast_rep (x : F) : (rep x : F) = x := by
  simp [rep]

private theorem congruence (a b : Int) (h : (a : F) = (b : F)) :
    a % Soundness.p = b % Soundness.p :=
  (ZMod.intCast_eq_intCast_iff' a b KoalaBear.fieldSize).mp h

def word (lane : Nat → F) : Nat → F
  | 0 => 0
  | n+1 => word (fun i => lane (i+1)) n * 2 + lane 0

def bit (x : F) : Bool := decide (x = 1)

theorem cast_bits (lane : Nat → F) (n : Nat)
    (boolean : ∀ j, j < n → lane j * (lane j - 1) = 0) :
    (bitsValue (fun i => bit (lane i)) n : F) = word lane n := by
  induction n generalizing lane with
  | zero => simp [bitsValue, word]
  | succ n ih =>
    have tail := ih (fun i => lane (i+1)) (fun i hi => boolean (i+1) (by omega))
    have h := mul_eq_zero.mp (boolean 0 (by omega))
    simp only [word, bitsValue, Int.cast_add, Int.cast_mul, Int.cast_ofNat, tail]
    rcases h with h | h
    · simp [bit, h]
    · simp [bit, sub_eq_zero.mp h]

/-- Range-check, rotate, and keep equations active between an amount's
commitment row and the eight range rows associated with that commitment. -/
structure AmountGates (r lanes : Trace) (row start : Nat) : Prop where
  boolean : ∀ t, t < 8 → ∀ j, j < 16 → lanes (start+t) j * (lanes (start+t) j - 1) = 0
  first : ∀ t, t < 8 → r (start+t) 0 = word (lanes (start+t)) 16
  rotate : ∀ t, t < 8 → ∀ k, k < 8 → r (start+t+1) k = r (start+t) ((k+1)%8)
  keep : (row ≤ start ∧ ∀ t, row ≤ t → t < start → ∀ k, k < 8 → r (t+1) k = r t k) ∨
    (start+8 ≤ row ∧ ∀ t, start+8 ≤ t → t < row → ∀ k, k < 8 → r (t+1) k = r t k)

def AmountGates.toRows {r lanes row start} (g : AmountGates r lanes row start) :
    AmountRows (fun i k => rep (r i k)) row start := by
  refine ⟨⟨fun t j => bit (lanes (start+t) j), ?_, ?_, ?_⟩, ?_⟩
  · intro t _
    exact ⟨Int.natCast_nonneg _, Int.ofNat_lt.mpr (ZMod.val_lt _)⟩
  · intro t ht
    apply congruence
    rw [cast_rep, cast_bits _ _ (g.boolean t ht), g.first t ht]
  · intro t ht k hk
    exact congrArg rep (g.rotate t ht k hk)
  · rcases g.keep with ⟨le, keep⟩ | ⟨le, keep⟩
    · exact Or.inl ⟨le, fun t a b k h => congrArg rep (keep t a b k h)⟩
    · exact Or.inr ⟨le, fun t a b k h => congrArg rep (keep t a b k h)⟩

def carryLane (layout : AmountLayout) (lanes : Trace) (i j : Nat) : F :=
  lanes (layout.carryRow + (3*i+j)/16) ((3*i+j)%16)

def carry (layout : AmountLayout) (lanes : Trace) (k : Nat) : F :=
  if k = 0 ∨ k = 8 then 0 else word (carryLane layout lanes (k-1)) 3 - layout.carryOffset

def signed (role : Role) (x : F) : F :=
  match role with | .input => x | .output => -x | .idle => 0

theorem conservation (layout : AmountLayout) (profile : layout = transact ∨ layout = consolidate)
    (r s lanes : Trace) (paid : Nat → F)
    (checked : ∀ row start, (row, start) ∈ layout.inputs ++ layout.outputs →
      AmountGates r lanes row start)
    (payout : ∀ k, k < 8 → paid k = if layout.publicRange.isSome then r layout.carryRow k else 0)
    (payoutRange : ∀ start, layout.publicRange = some start → AmountGates r lanes layout.carryRow start)
    (first : ∀ k, k < 8 → s 0 k = 0)
    (step : ∀ i, i < layout.carryRow → ∀ k, k < 8 →
      s (i+1) k = s i k + signed (layout.role i) (r i k))
    (boolean : ∀ i, i < 7 → ∀ j, j < 3 →
      carryLane layout lanes i j * (carryLane layout lanes i j - 1) = 0)
    (gate : ∀ k, k < 8 → s layout.carryRow k - paid k + carry layout lanes k =
      65536 * carry layout lanes (k+1)) :
    sideValue .input (fun i k => rep (r i k)) 0 layout.rows =
      sideValue .output (fun i k => rep (r i k)) 0 layout.rows +
        ShareCarries.netValue (fun k => rep (paid k)) 0 8 := by
  let bits := fun i j => bit (carryLane layout lanes i j)
  have castCarry (k : Nat) (hk : k ≤ 8) :
      (decodedCarry bits layout.carryOffset k : F) = carry layout lanes k := by
    unfold decodedCarry carry
    split
    · simp
    · rename_i h
      simp only [Int.cast_sub, Int.cast_natCast]
      rw [show (bitsValue (bits (k-1)) 3 : F) = _ from
        cast_bits _ _ (boolean (k-1) (by omega))]
  refine scheduledConservation layout profile (fun i k => rep (r i k))
    (fun i k => rep (s i k)) (fun k => rep (paid k)) bits
    (fun a b h => (checked a b h).toRows) ?_ (fun a h => (payoutRange a h).toRows) ?_ ?_ ?_
  · intro k hk
    rw [payout k hk]
    split <;> simp [rep]
  · intro k hk
    simp [first k hk, rep]
  · intro i hi k hk
    apply congruence
    rw [cast_rep, Int.cast_add, cast_rep, step i hi k hk]
    cases layout.role i <;> simp [signed, ShareRows.change]
  · intro k hk
    change _ % Soundness.p = (0 : Int) % Soundness.p
    apply congruence
    simp only [Int.cast_sub, Int.cast_add, Int.cast_mul, Int.cast_ofNat, cast_rep,
      castCarry k (by omega), castCarry (k+1) (by omega), Int.cast_zero]
    exact sub_eq_zero.mpr (gate k hk)

end SealStark.ShareGates
