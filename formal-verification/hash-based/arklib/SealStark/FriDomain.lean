module

public import SealStark.FriFold

/-! FRI uses unshifted subgroup coordinates after the input DEEP reduction.
Identify a contiguous bit-reversed coset opening with its ArkLib folding block. -/

@[expose] public section

namespace SealStark.FriDomain

open FriFold CompPoly.CPolynomial.NTT.Transform

theorem reverse_append (lo hi slot j : ℕ) (bound : j < 2^lo) :
    bitRevNat (lo+hi) (slot*2^lo+j) = bitRevNat hi slot + 2^hi*bitRevNat lo j := by
  induction lo generalizing j with
  | zero => have : j = 0 := by simpa using bound
            simp [this, bitRevNat]
  | succ lo ih =>
    let i := j/2
    have hi' : i < 2^lo := by rw [pow_succ] at bound; dsimp [i]; omega
    have size : lo+1+hi = (lo+hi)+1 := by omega
    rw [size]
    rcases (show j = 2*i ∨ j = 2*i+1 by dsimp [i]; omega) with h | h
    · rw [h, show slot*2^(lo+1)+2*i = 2*(slot*2^lo+i) by rw [pow_succ]; ring,
        bitRevNat_even, bitRevNat_even, ih i hi']
    · rw [h, show slot*2^(lo+1)+(2*i+1) = 2*(slot*2^lo+i)+1 by rw [pow_succ]; ring,
        bitRevNat_odd, bitRevNat_odd, ih i hi', pow_add]
      ring

theorem reverse_twice (k j : ℕ) (h : j < 2^k) : bitRevNat k (bitRevNat k j) = j := by
  induction k generalizing j with
  | zero => have : j = 0 := by simpa using h
            simp [this, bitRevNat]
  | succ k ih =>
    let i := j/2
    have hi : i < 2^k := by rw [pow_succ] at h; dsimp [i]; omega
    rcases (show j = 2*i ∨ j = 2*i+1 by dsimp [i]; omega) with eq | eq
    · rw [eq, bitRevNat_even]
      simpa [ih i hi, bitRevNat] using reverse_append k 1 0 (bitRevNat k i) (bitRevNat_lt _ _)
    · rw [eq, bitRevNat_odd]
      simpa [ih i hi, bitRevNat, Nat.add_comm] using
        reverse_append k 1 1 (bitRevNat k i) (bitRevNat_lt _ _)

variable {F : Type} [Field F]

/-- Scaling the evaluation points by the LDE coset shift preserves the indexed
Reed–Solomon code, hence also its possible agreement sets with any input word. -/
theorem shifted_code_eq {ι : Type} [Fintype ι] (α γ : ι ↪ F) (g : Fˣ)
    (shift : ∀ i, γ i = (g : F)*α i) (d : ℕ) :
    ReedSolomon.code γ d = ReedSolomon.code α d := by
  let forward (x y : ι ↪ F) (a : Fˣ) (h : ∀ i, x i = (a : F)*y i) :
      ReedSolomon.code x d ≤ ReedSolomon.code y d := by
    intro word hw
    obtain ⟨p, degree, eval⟩ := ReedSolomon.mem_code_iff_eval.mp hw
    apply ReedSolomon.mem_code_iff_eval.mpr
    let t := Polynomial.C (a : F) * Polynomial.X
    have ht : t.degree = 1 := by simp [t, a.ne_zero]
    refine ⟨p.comp t, ?_, fun i => ?_⟩
    · simpa [Polynomial.degree_comp (show 0 < t.degree by rw [ht]; decide), ht] using degree
    · simpa [Polynomial.eval_comp, t, h i] using eval i
  apply le_antisymm (forward γ α g shift)
  apply forward α γ g⁻¹
  intro i
  simp [shift i]

/-- The full subgroup domain in natural exponent order. -/
def subgroup (h : ℕ) (w : F) (prim : IsPrimitiveRoot w (2^h)) : Domain.SmoothCosetFftDomain h F where
  subgroupDomain := {
    toFun i := Units.mk0 (w^i.toAdd.val) (pow_ne_zero _ (prim.ne_zero (by positivity)))
    map_one' := by apply Units.ext; change w^(0:ℕ) = 1; simp
    map_mul' i j := by
      apply Units.ext
      change w^((i.toAdd.val+j.toAdd.val) % (2^h)) = w^i.toAdd.val * w^j.toAdd.val
      rw [← pow_add]
      simpa only [← prim.eq_orderOf] using pow_mod_orderOf w (i.toAdd.val+j.toAdd.val) }
  subgroupDomain_inj := by
    intro i j eq
    apply Multiplicative.toAdd.injective
    exact Fin.ext (prim.pow_inj i.toAdd.isLt j.toAdd.isLt (congrArg Units.val eq))
  cosetGenerator := 1

theorem subgroup_at (h : ℕ) (w : F) (prim : IsPrimitiveRoot w (2^h)) (i : Fin (2^h)) :
    subgroup h w prim i = w^i.val := by change 1*_ = _; exact one_mul _

/-- Location of a row entry in natural exponent order. The storage index before
bit reversal consists of the group index followed by the within-row index. -/
def location (lo hi : ℕ) (slot : Fin (2^hi)) (j : Fin (2^lo)) : Fin (2^(lo+hi)) :=
  ⟨bitRevNat (lo+hi) (slot.val*2^lo+j.val), bitRevNat_lt _ _⟩

private def block (lo hi : ℕ) (slot : Fin (2^hi)) : Fin (2^lo) ↪ Fin (2^(lo+hi)) where
  toFun j := ⟨bitRevNat hi slot.val+2^hi*j.val, by
    have a := bitRevNat_lt hi slot.val
    have b := Nat.mul_le_mul_left (2^hi) (show j.val+1 ≤ 2^lo from j.isLt)
    rw [Nat.mul_add] at b
    rw [pow_add, Nat.mul_comm (2^lo)]
    omega⟩
  inj' i j h := by
    have eq := congrArg Fin.val h
    exact Fin.ext (Nat.eq_of_mul_eq_mul_left (by positivity : 0 < 2^hi) (Nat.add_left_cancel eq))

/-- The local reference check on a contiguous physical row equals ArkLib's
word fold at the projected group point, for every word. -/
theorem reference_eq_foldValue [DecidableEq F] (lo hi : ℕ) (w : F)
    (hw : IsPrimitiveRoot w (2^(lo+hi))) (slot : Fin (2^hi))
    (f : Fin (2^(lo+hi)) → F) (β : F) :
    let s := w^(bitRevNat hi slot.val)
    let ω := w^(2^hi)
    reference lo β s ω (fun j => f (location lo hi slot j)) =
      ProximityGap.foldValue (subgroup _ w hw) f lo β (s^(2^lo)) := by
  intro s ω
  let d := subgroup _ w hw
  let e := block lo hi slot
  have coord (j : Fin (2^lo)) : d (e j) = s*ω^j.val := by
    change subgroup _ w hw _ = _
    rw [subgroup_at, ← pow_mul, ← pow_add]
    rfl
  have vals (j : Fin (2^lo)) : naturalRow lo (fun i => f (location lo hi slot i)) j.val = f (e j) := by
    apply congrArg f
    apply Fin.ext
    change bitRevNat _ (_+bitRevNat lo j.val) = _
    rw [reverse_append _ _ _ _ (bitRevNat_lt _ _), reverse_twice lo j j.isLt]
    rfl
  have face (j : Fin (2^lo)) : d (e j)^(2^lo) = s^(2^lo) := by
    rw [coord, mul_pow]
    have root : ω^(2^lo) = 1 := by
      dsimp [ω]
      rw [← pow_mul, Nat.mul_comm (2^hi), ← pow_add, hw.pow_eq_one]
    have hz : (ω^j.val)^(2^lo) = 1 := by
      rw [← pow_mul, Nat.mul_comm j.val, pow_mul, root, one_pow]
    rw [hz, mul_one]
  let expected := reference lo β s ω (fun i => f (location lo hi slot i))
  have ok : RoundConsistency.roundConsistencyCheck β (fun j => (d (e j), f (e j))) expected = true := by
    rw [RoundConsistency.roundConsistencyCheck_eq_true_iff]
    simp only [coord, ← vals]
    rfl
  exact ((RoundConsistency.roundConsistencyCheck_eq_foldValue d f e _ β expected face).mp ok).symm

end SealStark.FriDomain
