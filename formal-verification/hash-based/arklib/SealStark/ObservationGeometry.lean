module

public import SealStark.DeepReduction
public import SealStark.KoalaDomains
public import Mathlib.FieldTheory.Finite.GaloisField
public import Mathlib.RingTheory.Polynomial.Cyclotomic.Basic
public import Mathlib.RingTheory.Polynomial.ScaleRoots

/-! Opening polynomials for direct trace and quotient data. Their roots
include all conjugates of the out-of-domain point, each distinct query, and
for the trace only, the rotations of these points. -/

@[expose] public section

namespace SealStark.ObservationGeometry

open Polynomial KoalaBear RandomizerOpenings DeepReduction

noncomputable def traceMod (ζ : G) (g : F) (xs : Finset F) : F[X] :=
  modulus ζ xs * (modulus ζ xs).scaleRoots g

noncomputable def points (ζ : G) (xs : Finset F) : Finset G :=
  ((modulus ζ xs).map embed).roots.toFinset

private theorem minpoly_no_root (ζ : G) (outside : ζ ∉ embed.range) (x : F) :
    (minpoly F ζ).eval x ≠ 0 :=
  (minpoly.irreducible (Algebra.IsIntegral.isIntegral ζ)).not_isRoot_of_natDegree_ne_one
    (by rw [Randomizer.challengeDegree ζ outside]; decide)

theorem splits_observations (ζ : G) (outside : ζ ∉ embed.range) (xs : Finset F) :
    (modulus ζ xs).map embed = ∏ x ∈ points ζ xs, (X-C x) := by
  classical
  have spl : ((modulus ζ xs).map embed).Splits := by
    simp only [modulus, queryFactors, Polynomial.map_mul, Polynomial.map_prod,
      Polynomial.map_sub, map_X, map_C]
    exact ((inferInstance : Normal F G).splits ζ).mul (Splits.prod fun x _ => Splits.X_sub_C _)
  have sep : (modulus ζ xs).Separable := by
    apply (Algebra.IsSeparable.isSeparable F ζ).mul
    · apply separable_prod' (fun _ _ _ _ h => isCoprime_X_sub_C_of_isUnit_sub (sub_ne_zero.mpr h).isUnit)
      exact fun x _ => separable_X_sub_C
    · apply IsCoprime.prod_right
      intro x _
      exact ((irreducible_X_sub_C x).isCoprime_or_dvd _).resolve_right
        (fun h => minpoly_no_root ζ outside x (dvd_iff_isRoot.mp h)) |>.symm
  rw [points, Finset.prod_eq_multiset_prod, Multiset.toFinset_val,
    Multiset.dedup_eq_self.mpr (nodup_roots sep.map)]
  exact spl.eq_prod_roots_of_monic ((monic ζ xs).map embed)

theorem covers_rotations (ζ : G) (g : F) (xs : Finset F) (y : G) (hy : y ∈ points ζ xs) :
    ((traceMod ζ g xs).map embed).eval y = 0 ∧
      ((traceMod ζ g xs).map embed).eval (embed g * y) = 0 := by
  have hm := monic ζ xs
  have root := (mem_roots ((hm.map embed).ne_zero)).mp (Multiset.mem_toFinset.mp hy)
  have lc : embed (modulus ζ xs).leadingCoeff ≠ 0 := by rw [hm.leadingCoeff, map_one]; exact one_ne_zero
  simp only [traceMod, Polynomial.map_mul, map_scaleRoots _ _ _ lc, eval_mul,
    scaleRoots_eval_mul, root.eq_zero, zero_mul, mul_zero, and_self]

theorem disjoint_trace {N : ℕ} (pos : 0 < N) (g : F) (gen : IsPrimitiveRoot g N)
    (ζ : G) (outside : ζ ∉ embed.range) (xs : Finset F) (off : ∀ x ∈ xs, x^N ≠ 1) :
    IsCoprime (X^N-1) (traceMod ζ g xs) := by
  classical
  have noRoot (h : F) (hh : h^N = 1) : (modulus ζ xs).eval h ≠ 0 := by
    rw [modulus, eval_mul]
    apply mul_ne_zero (minpoly_no_root ζ outside h)
    simp only [queryFactors, eval_prod, eval_sub, eval_X, eval_C]
    exact Finset.prod_ne_zero_iff.mpr fun x hx => sub_ne_zero.mpr fun eq => off x hx (eq ▸ hh)
  rw [X_pow_sub_one_eq_prod pos gen]
  apply IsCoprime.prod_left
  intro h hh
  have hroot := (mem_nthRootsFinset pos (1 : F)).mp hh
  have gnz := gen.ne_zero pos.ne'
  have invRoot : (g⁻¹*h)^N = 1 := by rw [mul_pow, inv_pow, gen.pow_eq_one, hroot]; simp
  apply ((irreducible_X_sub_C h).isCoprime_or_dvd _).resolve_right
  intro dvd
  have eq := (dvd_iff_isRoot.mp dvd).eq_zero
  have rot : ((modulus ζ xs).scaleRoots g).eval h ≠ 0 := by
    have scaled := scaleRoots_eval_mul (modulus ζ xs) (g⁻¹*h) g
    rw [← mul_assoc, mul_inv_cancel₀ gnz, one_mul] at scaled
    rw [scaled]
    exact mul_ne_zero (pow_ne_zero _ gnz) (noRoot _ invRoot)
  exact mul_ne_zero (noRoot h hroot) rot (by simpa [traceMod] using eq)

theorem budgets (ζ : G) (outside : ζ ∉ embed.range) (g : F) (xs : Finset F) :
    (traceMod ζ g xs).Monic ∧ (traceMod ζ g xs).natDegree = 2*(5+xs.card) := by
  have hm := monic ζ xs
  have hs := (monic_scaleRoots_iff g).mpr hm
  exact ⟨hm.mul hs, by rw [traceMod, natDegree_mul hm.ne_zero hs.ne_zero,
    natDegree_scaleRoots, size ζ outside xs, two_mul]⟩

/-- The prover uses the generator-shifted LDE. Every point on it is off the
trace subgroup whenever the trace height divides the LDE height and the LDE
is smaller than the order of the KoalaBear generator. -/
theorem lde_off_trace (log : KoalaDomains.Height) (N : ℕ) (divides : N ∣ 2^log.val)
    (small : 2^log.val < fieldSize-1) (i : Fin (2^log.val)) :
    (primitiveRoot * KoalaDomains.root log ^ i.val)^N ≠ 1 := by
  have hg : IsPrimitiveRoot primitiveRoot (fieldSize-1) := by
    rw [← primitiveRoot_order]; exact IsPrimitiveRoot.orderOf _
  have hw := (KoalaDomains.primitive log).pow_eq_one
  intro eq
  obtain ⟨k, hk⟩ := divides
  have h : (primitiveRoot * KoalaDomains.root log ^ i.val)^(2^log.val) = 1 := by
    exact (congrArg ((primitiveRoot * KoalaDomains.root log ^ i.val)^·) hk).trans
      (by rw [pow_mul, eq, one_pow])
  rw [mul_pow, ← pow_mul, Nat.mul_comm, pow_mul, hw, one_pow, mul_one] at h
  exact hg.pow_ne_one_of_pos_of_lt (by positivity) small h

end SealStark.ObservationGeometry
