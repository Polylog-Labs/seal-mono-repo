module

public import SealStark.RandomizerOpenings
public import Mathlib.FieldTheory.Minpoly.IsConjRoot
public import Mathlib.FieldTheory.Minpoly.IsIntegrallyClosed
public import Mathlib.Tactic.LinearCombination

/-! The two DEEP opening points in the direct circuits are ζ and gζ.
A query word and its opened values determine the initial FRI polynomial
modulo V/(X−ζ), including its values at the other conjugates of ζ. -/

@[expose] public section

namespace SealStark.DeepReduction

open Polynomial RandomizerOpenings

abbrev embed := algebraMap F G

private theorem rotate_minpoly {K E : Type*} [Field K] [Field E] [Algebra K E]
    (z : E) (hi : IsIntegral K z) (deg : (minpoly K z).natDegree = 5)
    (g : K) (nz : g ≠ 0) (order : g^5 ≠ 1) : aeval (g • z) (minpoly K z) ≠ 0 := by
  intro bad
  have eq : minpoly K z = minpoly K (g • z) := isConjRoot_of_aeval_eq_zero hi bad
  rw [IsIntegrallyClosed.minpoly_smul nz hi] at eq
  have h := congrArg (fun p : K[X] => p.coeff 0) eq
  simp only [coeff_scaleRoots, Nat.sub_zero, deg] at h
  have h0 := (minpoly.irreducible hi).not_isRoot_of_natDegree_ne_one
    (x := 0) (by rw [deg]; decide)
  have c0 : (minpoly K z).coeff 0 ≠ 0 := by simpa only [coeff_zero_eq_eval_zero, IsRoot] using h0
  exact order (mul_left_cancel₀ c0 (h.symm.trans (mul_one _).symm))

theorem rotated_ne_conjugate (ζ : G) (outside : ζ ∉ embed.range) (g : F)
    (nonzero : g ≠ 0) (order : g^5 ≠ 1) :
    aeval (embed g * ζ) (minpoly F ζ) ≠ 0 := by
  simpa only [Algebra.smul_def] using rotate_minpoly (K := F) ζ
    (Algebra.IsIntegral.isIntegral ζ) (Randomizer.challengeDegree ζ outside) g nonzero order

theorem rotated_modulus_ne (ζ : G) (outside : ζ ∉ embed.range) (g : F)
    (nonzero : g ≠ 0) (order : g^5 ≠ 1) (xs : Finset F) :
    ((modulus ζ xs).map embed).eval (embed g * ζ) ≠ 0 := by
  have rotOutside : embed g * ζ ∉ embed.range := by
    rintro ⟨x, eq⟩
    apply outside
    use g⁻¹ * x
    rw [map_mul, eq, ← mul_assoc, ← map_mul, inv_mul_cancel₀ nonzero, map_one, one_mul]
  have h := rotated_ne_conjugate ζ outside g nonzero order
  simp only [modulus, Polynomial.map_mul, eval_mul]
  apply mul_ne_zero (by simpa [aeval_def, eval_map] using h)
  simp only [queryFactors, Polynomial.map_prod, Polynomial.map_sub, map_X, map_C, eval_prod,
    eval_sub, eval_X, eval_C]
  exact Finset.prod_ne_zero_iff.mpr (fun x _ => sub_ne_zero.mpr fun he => rotOutside ⟨x, he.symm⟩)

noncomputable def line (t : G) : G[X] := X - C t

/-- Dividing by X−t removes the constant remainder p(t), as in the PCS's
(row − opened value)/(x − t). -/
noncomputable def deep (t : G) (p : G[X]) : G[X] := p /ₘ line t

theorem deep_spec (t : G) (p : G[X]) : line t * deep t p = p - C (p.eval t) := by
  have h := modByMonic_add_div p (X - C t)
  rw [modByMonic_X_sub_C_eq_C_eval] at h
  change (X-C t)*(p /ₘ (X-C t)) = _
  linear_combination h

noncomputable def factor (ζ : G) (xs : Finset F) : G[X] := deep ζ ((modulus ζ xs).map embed)

theorem factor_spec (ζ : G) (xs : Finset F) : line ζ * factor ζ xs = (modulus ζ xs).map embed := by
  rw [factor, deep_spec]
  simp [modulus, eval_map, ← aeval_def]

theorem factor_monic (ζ : G) (xs : Finset F) : (factor ζ xs).Monic := by
  change (factor ζ xs).leadingCoeff = 1
  have h := congrArg leadingCoeff (factor_spec ζ xs)
  simpa only [line, leadingCoeff_mul, (monic_X_sub_C ζ).leadingCoeff, one_mul,
    ((monic ζ xs).map embed).leadingCoeff] using h

theorem factor_size (ζ : G) (outside : ζ ∉ embed.range) (xs : Finset F) :
    (factor ζ xs).natDegree + 1 = (modulus ζ xs).natDegree := by
  rw [factor, deep, line, natDegree_divByMonic _ (monic_X_sub_C _), natDegree_map, natDegree_X_sub_C,
    size ζ outside xs]
  omega

/-- Representative made from the common opening residue and the value opened
at the reduction point. For t ≠ ζ we correct the value at t by a multiple of
the full observation modulus; at ζ the residue already gives that value. -/
noncomputable def publicTerm (ζ t : G) (xs : Finset F) (residue : F[X]) (opened : G) : G[X] :=
  let a := residue.map embed
  let v := (modulus ζ xs).map embed
  deep t (if t = ζ then a else a + v*C ((opened-a.eval t)/v.eval t))

theorem term_determined (ζ t : G) (xs : Finset F) (p : F[X])
    (regular : t = ζ ∨ ((modulus ζ xs).map embed).eval t ≠ 0) :
    factor ζ xs ∣ deep t (p.map embed) -
      publicTerm ζ t xs (p %ₘ modulus ζ xs) ((p.map embed).eval t) := by
  let V := modulus ζ xs
  let a := (p %ₘ V).map embed
  let b := (p /ₘ V).map embed
  let v := V.map embed
  have decomp : p.map embed = a + v*b := by
    simpa only [Polynomial.map_add, Polynomial.map_mul, a, b, v] using
      congrArg (Polynomial.map embed) (modByMonic_add_div p V).symm
  have fv : v = line ζ * factor ζ xs := (factor_spec ζ xs).symm
  by_cases eq : t = ζ
  · subst t
    use b
    simp only [publicTerm, ite_true]
    change deep ζ (p.map embed) - deep ζ a = _
    rw [decomp, fv]
    simp [deep, add_divByMonic, mul_assoc, mul_divByMonic_cancel_left _ (monic_X_sub_C ζ), line]
  · have vt := regular.resolve_left eq
    let c := ((p.map embed).eval t-a.eval t)/v.eval t
    let rep := a + v*C c
    have eval_rep : rep.eval t = (p.map embed).eval t := by
      dsimp [rep, c]
      rw [eval_add, eval_mul, eval_C, mul_div_cancel₀ _ vt]
      ring
    have nonroot : ¬ (factor ζ xs).IsRoot t := by
      intro zero
      exact vt (by rw [← factor_spec, eval_mul, show (factor ζ xs).eval t = 0 from zero, mul_zero])
    have cop := ((irreducible_X_sub_C t).isCoprime_or_dvd (factor ζ xs)).resolve_right
      (fun h => nonroot (dvd_iff_isRoot.mp h))
    change factor ζ xs ∣ deep t (p.map embed) - deep t (ite (t=ζ) _ _)
    simp only [eq, ite_false]
    change factor ζ xs ∣ deep t (p.map embed) - deep t rep
    apply cop.symm.dvd_of_dvd_mul_left
    change factor ζ xs ∣ line t * (deep t (p.map embed) - deep t rep)
    rw [mul_sub, deep_spec, deep_spec, eval_rep]
    use line ζ * (b-C c)
    change _ - _ - (a + v * C c - _) = _
    rw [decomp, fv]
    ring

end SealStark.DeepReduction
