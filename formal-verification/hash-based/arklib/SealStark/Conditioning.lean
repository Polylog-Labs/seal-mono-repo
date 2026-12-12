module

public import Mathlib.Algebra.Polynomial.RingDivision
public import Mathlib.RingTheory.Polynomial.Basic

/-! Euclidean division splits a uniformly sampled degree-bounded polynomial
into independent uniform residue and quotient. The input, output and fibre
bijections also handle a zero-dimensional mask. -/

@[expose] public section

namespace SealStark.Conditioning

open Polynomial

variable {F : Type*} [Field F]

theorem quotient_lt (M : F[X]) (hm : M.Monic) (n : ℕ)
    (p : degreeLT F (M.natDegree+n)) : (p.val /ₘ M).degree < n := by
  have hp := mem_degreeLT.mp p.property
  by_cases zero : p.val /ₘ M = 0
  · simp [zero]
  have large : M.degree ≤ p.val.degree := le_of_not_gt fun h => zero ((divByMonic_eq_zero_iff hm).mpr h)
  have pn : p.val ≠ 0 := by rintro h; simp [h] at zero
  have hs := degree_add_divByMonic hm large
  rw [degree_eq_natDegree hm.ne_zero, degree_eq_natDegree zero, degree_eq_natDegree pn] at hs
  rw [degree_eq_natDegree pn] at hp
  rw [degree_eq_natDegree zero]
  exact_mod_cast (show (p.val /ₘ M).natDegree < n by
    have eq : M.natDegree + (p.val /ₘ M).natDegree = p.val.natDegree := by exact_mod_cast hs
    have bound : p.val.natDegree < M.natDegree+n := by exact_mod_cast hp
    omega)

theorem join_lt (M : F[X]) (hm : M.Monic) {n : ℕ}
    (a : degreeLT F M.natDegree) (b : degreeLT F n) :
    (a.val + M*b.val).degree < M.natDegree+n := by
  apply (degree_add_le _ _).trans_lt
  apply max_lt
  · exact (mem_degreeLT.mp a.property).trans_le (by exact_mod_cast Nat.le_add_right M.natDegree n)
  · by_cases h : b.val = 0
    · simp [h]
    rw [degree_mul, degree_eq_natDegree hm.ne_zero, degree_eq_natDegree h]
    have hb := mem_degreeLT.mp b.property
    rw [degree_eq_natDegree h] at hb
    exact_mod_cast Nat.add_lt_add_left (show b.val.natDegree < n by exact_mod_cast hb) M.natDegree

/-- Every pair of a short opening residue and a free residual has exactly one
preimage, the polynomial a + M*b. Uniform samples consequently split as a
product even after conditioning on any particular residue. -/
noncomputable def split (M : F[X]) (hm : M.Monic) (n : ℕ) :
    degreeLT F (M.natDegree+n) ≃ degreeLT F M.natDegree × degreeLT F n where
  toFun p := (⟨p.val %ₘ M, mem_degreeLT.mpr (by
    simpa [degree_eq_natDegree hm.ne_zero] using degree_modByMonic_lt p.val hm)⟩,
    ⟨p.val /ₘ M, mem_degreeLT.mpr (quotient_lt M hm n p)⟩)
  invFun x := ⟨x.1.val + M*x.2.val, mem_degreeLT.mpr (by
    simpa only [Nat.cast_add] using join_lt M hm x.1 x.2)⟩
  left_inv p := Subtype.ext (modByMonic_add_div p.val M)
  right_inv x := by
    have ha : x.1.val.degree < M.degree := by
      simpa only [degree_eq_natDegree hm.ne_zero] using mem_degreeLT.mp x.1.property
    apply Prod.ext <;> apply Subtype.ext
    · simp [add_modByMonic, (modByMonic_eq_self_iff hm).mpr ha, hm]
    · simp [add_divByMonic, (divByMonic_eq_zero_iff hm).mpr ha, mul_divByMonic_cancel_left _ hm]

end SealStark.Conditioning
