module

public import Mathlib.LinearAlgebra.Lagrange
public import Mathlib.Algebra.Polynomial.RingDivision
public import Mathlib.RingTheory.Polynomial.Basic
public import Mathlib.Tactic.LinearCombination

/-! Joint opening distributions for the quotient masks of HidingFriPcs.
The first seven masks are free; the last cancels their weighted sum. -/

public section

namespace SealStark.QuotientMask

open Polynomial Finset

variable {F : Type*} [Field F] {k : ℕ}

noncomputable def complete (c : Fin (k+1) → F) (r : Fin k → F[X]) : Fin (k+1) → F[X] :=
  Fin.snoc r (-(C (c (Fin.last k))⁻¹) * ∑ i, C (c i.castSucc) * r i)

theorem complete_mem {N : ℕ} (c : Fin (k+1) → F) (r : Fin k → degreeLT F N)
    (i : Fin (k+1)) : complete c (fun l => r l) i ∈ degreeLT F N := by
  induction i using Fin.lastCases with
  | cast j => simp [complete]
  | last =>
    simp only [complete,Fin.snoc_last,neg_mul,← smul_eq_C_mul]
    exact (degreeLT F N).neg_mem ((degreeLT F N).smul_mem _
      ((degreeLT F N).sum_mem fun j _ => (degreeLT F N).smul_mem _ (r j).property))

private theorem complete_sum (c : Fin (k+1) → F) (hc : c (Fin.last k) ≠ 0)
    (r : Fin k → F[X]) : ∑ i, C (c i) * complete c r i = 0 := by
  rw [Fin.sum_univ_castSucc]
  simp only [complete, Fin.snoc_castSucc, Fin.snoc_last]
  rw [← mul_assoc, mul_neg, ← map_mul, mul_inv_cancel₀ hc, map_one]
  ring

private theorem eq_complete (c : Fin (k+1) → F) (hc : c (Fin.last k) ≠ 0)
    (u : Fin (k+1) → F[X]) (h : ∑ i, C (c i) * u i = 0) :
    u = complete c (fun i => u i.castSucc) := by
  funext i
  induction i using Fin.lastCases with
  | last =>
    apply mul_left_cancel₀ (show C (c (Fin.last k)) ≠ 0 by simpa using hc)
    have h' := complete_sum c hc (fun i => u i.castSucc)
    rw [Fin.sum_univ_castSucc] at h h'
    simp only [complete, Fin.snoc_castSucc] at h' ⊢
    exact add_left_cancel (h.trans h'.symm)
  | cast i => simp [complete]

/-- If the recombined quotient agrees modulo the observation polynomial, a
translation of the independent masks couples all chunk observations at once.
The common-product and selector hypotheses are discharged below for cosets. -/
private theorem coupling {N : ℕ} (M : F[X]) (monic : M.Monic) (budget : M.degree ≤ N)
    (v w : Fin (k+1) → F[X]) (c : Fin (k+1) → F) (hc : c (Fin.last k) ≠ 0)
    (K : F[X]) (hK : K ≠ 0) (scale : ∀ i, w i * v i = K * C (c i))
    (partition : ∑ i, w i = 1)
    (q₁ q₂ : Fin (k+1) → F[X]) (Q : F[X]) (recombine : ∑ i, w i * (q₁ i - q₂ i) = Q)
    (chunk : ∀ i, v i ∣ q₁ i - q₂ i - Q) (obs : M ∣ Q) :
    ∃ e : (Fin k → degreeLT F N) ≃ (Fin k → degreeLT F N),
      ∀ r i, (q₁ i + v i * complete c (fun j => r j) i) %ₘ M =
        (q₂ i + v i * complete c (fun j => e r j) i) %ₘ M := by
  classical
  choose g hg using chunk
  have balance : ∑ i, C (c i) * g i = 0 := by
    apply mul_left_cancel₀ hK
    rw [mul_zero, Finset.mul_sum]
    calc
      ∑ i, K * (C (c i) * g i) = ∑ i, w i * (q₁ i - q₂ i - Q) := by
        apply Finset.sum_congr rfl
        intro i _
        rw [hg, ← mul_assoc, ← scale, mul_assoc]
      _ = 0 := by simp_rw [mul_sub (w _) (_ - _) Q]; rw [Finset.sum_sub_distrib,
                    ← Finset.sum_mul, recombine, partition, one_mul, sub_self]
  let d (i : Fin (k+1)) : degreeLT F N :=
    ⟨g i %ₘ M, mem_degreeLT.mpr ((degree_modByMonic_lt _ monic).trans_le budget)⟩
  have reduced : ∑ i, C (c i) * (d i : F[X]) = 0 := by
    have h := congrArg (modByMonicHom M) balance
    simpa only [← smul_eq_C_mul, map_sum, map_smul, modByMonicHom_apply, map_zero, d] using h
  refine ⟨Equiv.addRight (fun i => d i.castSucc), fun r i => ?_⟩
  let u := fun i => complete c (fun j => (r j : F[X])) i + (d i : F[X])
  have hu : u = complete c (fun j => (r j : F[X]) + (d j.castSucc : F[X])) := by
    have h := eq_complete c hc u (by simp [u, mul_add, Finset.sum_add_distrib,
      complete_sum c hc, reduced])
    simpa [u, complete, Fin.snoc_castSucc] using h
  change _ = (q₂ i + v i * complete c (fun j => (r j : F[X]) + (d j.castSucc : F[X])) i) %ₘ M
  rw [← hu]
  apply modByMonic_eq_of_dvd_sub monic
  obtain ⟨t, ht⟩ := obs
  use t + v i * (g i /ₘ M)
  dsimp [u, d]
  have hdiv := modByMonic_add_div (g i) M
  linear_combination hg i + ht - v i * hdiv

/-- For a coset of size N and shift s, a = s^N. The Rust vanishing
polynomial is (X/s)^N - 1. -/
@[expose] noncomputable def vanish (N : ℕ) (a : Fin (k+1) → F) (i : Fin (k+1)) : F[X] :=
  C (a i)⁻¹ * (X^N - C (a i))

/-- The final chunk's coefficient buffer is initialized to zero, then
subtracts each free coefficient times its relative normalizer. -/
theorem last_coeff (c : Fin (k+1) → F) (r : Fin k → F[X]) (n : ℕ) :
    (complete c r (Fin.last k)).coeff n =
      -(∑ j, (c j.castSucc * (c (Fin.last k))⁻¹) * (r j).coeff n) := by
  classical
  simp only [complete,Fin.snoc_last,neg_mul,coeff_neg,coeff_C_mul,finsetSum_coeff,Finset.mul_sum]
  rw [← Finset.sum_neg_distrib]
  exact Finset.sum_congr rfl fun i _ => by ring

/-- On the generator-shifted LDE the PCS subtracts the scaled mask
coefficient at k and adds it, times (generator/shift)^N, at N+k.
The resulting polynomial contribution is precisely the coset vanishing
polynomial times the sampled mask, including on the chunk domain itself. -/
theorem buffer_mask (N : ℕ) (shift : Fin (k+1) → F) (i : Fin (k+1)) (nonzero : shift i ≠ 0)
    (gen x : F) (r : degreeLT F N) :
    (∑ j : Fin N, ((gen/(shift i))^N * (gen^j.val * r.val.coeff j.val) * x^(N+j.val) -
      (gen^j.val * r.val.coeff j.val) * x^j.val)) =
    (vanish N (fun l => (shift l)^N) i).eval (gen*x) * r.val.eval (gen*x) := by
  classical
  rw [eval_eq_sum_degreeLTEquiv r.property,Finset.mul_sum]
  apply Finset.sum_congr rfl
  intro j _
  simp only [vanish,eval_mul,eval_C,eval_sub,eval_pow,eval_X,mul_pow,div_pow,pow_add]
  change _ = _ * (r.val.coeff j.val * _)
  field_simp [nonzero]

/-- Inverse product of the other vanishing polynomials at chunk i's first point. -/
@[expose] noncomputable def normalizer (a : Fin (k+1) → F) (i : Fin (k+1)) : F :=
  ∏ j ∈ univ.erase i, (a j * (a i - a j)⁻¹)

/-- The normalizer used by the masking model is the reciprocal of the
product of the other cosets' vanishing values at the first point of i,
as computed by the PCS before filling its last coefficient buffer. -/
theorem normalizer_at_shift (N : ℕ) (shift : Fin (k+1) → F) (nz : ∀ i, shift i ≠ 0) (i) :
    normalizer (fun l => (shift l)^N) i =
      (∏ j ∈ univ.erase i, ((shift i / shift j)^N - 1))⁻¹ := by
  classical
  rw [← Finset.prod_inv_distrib]
  apply Finset.prod_congr rfl
  intro j _
  rw [div_pow,div_sub_one (pow_ne_zero N (nz j)),inv_div,div_eq_mul_inv]

@[expose] noncomputable def selector (N : ℕ) (a : Fin (k+1) → F) (i : Fin (k+1)) : F[X] :=
  C (normalizer a i) * ∏ j ∈ univ.erase i, vanish N a j

theorem selector_lagrange (N : ℕ) (a : Fin (k+1) → F) (ha : Function.Injective a)
    (nz : ∀ i, a i ≠ 0) (i : Fin (k+1)) :
    selector N a i = (Lagrange.basis univ a i).comp (X^N) := by
  simp only [selector, normalizer, map_prod, ← Finset.prod_mul_distrib,
    Lagrange.basis, Polynomial.prod_comp]
  apply Finset.prod_congr rfl
  intro j hj
  simp only [vanish, Lagrange.basisDivisor, mul_comp, C_comp, sub_comp, X_comp]
  rw [← mul_assoc, ← map_mul]
  congr 2
  field_simp [nz j, sub_ne_zero.mpr (ha.ne (ne_of_mem_erase hj).symm)]

theorem selector_sum (N : ℕ) (a : Fin (k+1) → F) (ha : Function.Injective a)
    (nz : ∀ i, a i ≠ 0) : ∑ i, selector N a i = 1 := by
  simp_rw [selector_lagrange N a ha nz]
  rw [← Polynomial.sum_comp, Lagrange.sum_basis ha.injOn univ_nonempty, one_comp]

@[expose] noncomputable def recompose (N : ℕ) (a : Fin (k+1) → F) (q : Fin (k+1) → F[X]) : F[X] :=
  ∑ i, selector N a i * q i

/-- The last dependent mask cancels the first k masks as a polynomial
identity, including after evaluation away from every committed chunk. -/
theorem recompose_masked (N : ℕ) (a : Fin (k+1) → F) (ha : Function.Injective a)
    (nz : ∀ i, a i ≠ 0) (q : Fin (k+1) → F[X]) (r : Fin k → F[X]) :
    recompose N a (fun i => q i + vanish N a i * complete (normalizer a) r i) =
    recompose N a q := by
  classical
  have c : normalizer a (Fin.last k) ≠ 0 := Finset.prod_ne_zero_iff.mpr fun j hj =>
    mul_ne_zero (nz j) (inv_ne_zero (sub_ne_zero.mpr (ha.ne (ne_of_mem_erase hj).symm)))
  have v (i : Fin (k+1)) : selector N a i * vanish N a i =
      (∏ j, vanish N a j) * C (normalizer a i) := by
    rw [selector,mul_assoc,Finset.prod_erase_mul _ _ (mem_univ i),mul_comm]
  simp only [recompose,mul_add,Finset.sum_add_distrib,← mul_assoc,v]
  simp only [mul_assoc,← Finset.mul_sum,complete_sum _ c, mul_zero,add_zero]

/-- A bijection on the k independently sampled degree-bounded masks preserves
every opened chunk modulo M, including queries inside one of the chunk cosets.
For the direct circuits k = 7, and this statement applies to each base column. -/
theorem jointOpenings {N : ℕ} (hN : 0 < N) (a : Fin (k+1) → F) (ha : Function.Injective a)
    (nz : ∀ i, a i ≠ 0) (M : F[X]) (monic : M.Monic) (budget : M.degree ≤ N)
    (q₁ q₂ : Fin (k+1) → F[X])
    (obs : M ∣ recompose N a q₁ - recompose N a q₂) :
    ∃ e : (Fin k → degreeLT F N) ≃ (Fin k → degreeLT F N),
      ∀ r i, (q₁ i + vanish N a i * complete (normalizer a) (fun j => r j) i) %ₘ M =
        (q₂ i + vanish N a i * complete (normalizer a) (fun j => e r j) i) %ₘ M := by
  classical
  let v := vanish N a
  let w := selector N a
  let diff := fun i => q₁ i - q₂ i
  have part := selector_sum N a ha nz
  have combine : ∑ i, w i * diff i = recompose N a q₁ - recompose N a q₂ := by
    simp only [diff, mul_sub, Finset.sum_sub_distrib, recompose, w]
  apply coupling M monic budget v w (normalizer a) _ (∏ i, v i) _ _ part q₁ q₂ _ combine _ obs
  · apply Finset.prod_ne_zero_iff.mpr
    intro j hj
    exact mul_ne_zero (nz j) (inv_ne_zero (sub_ne_zero.mpr (ha.ne (ne_of_mem_erase hj).symm)))
  · apply Finset.prod_ne_zero_iff.mpr
    intro i _
    exact mul_ne_zero (by simpa using nz i) (X_pow_sub_C_ne_zero hN _)
  · intro i
    change (C _ * ∏ j ∈ univ.erase i, v j) * v i = (∏ j, v j) * C _
    rw [mul_assoc, Finset.prod_erase_mul _ _ (mem_univ i), mul_comm]
  · intro i
    rw [← combine]
    have ident : diff i - ∑ j, w j * diff j = ∑ j, w j * (diff i - diff j) := by
      simp_rw [mul_sub, Finset.sum_sub_distrib, ← Finset.sum_mul]
      change _ = (∑ j, selector N a j) * _ - _
      rw [part, one_mul]
    change v i ∣ diff i - _
    rw [ident]
    apply Finset.dvd_sum
    intro j _
    by_cases eq : i = j
    · simp [eq]
    · exact dvd_mul_of_dvd_left (dvd_mul_of_dvd_right
        (Finset.dvd_prod_of_mem v (mem_erase.mpr ⟨eq, mem_univ i⟩)) _) _

/-- Divisibility of the extension-valued quotient by the *base-field*
observation modulus determines the residue of every independently masked base
coordinate. A single scalar evaluation in the extension does not supply all
these coordinates at an out-of-domain point. -/
theorem coordinateResidues {G : Type*} [Field G] [Algebra F G] {D : ℕ}
    (b : Fin D → G) (independent : LinearIndependent F b)
    (M : F[X]) (monic : M.Monic) (q : Fin D → F[X])
    (obs : M.map (algebraMap F G) ∣ ∑ j, b j • (q j).map (algebraMap F G)) :
    ∀ j, M ∣ q j := by
  let f := algebraMap F G
  have hr := (modByMonic_eq_zero_iff_dvd (monic.map f)).mpr obs
  have reduced : ∑ j, b j • ((q j %ₘ M).map f) = 0 := by
    change modByMonicHom (M.map f) (∑ j, b j • (q j).map f) = 0 at hr
    simpa only [map_sum, map_smul, modByMonicHom_apply, ← map_modByMonic f monic] using hr
  intro j
  apply (modByMonic_eq_zero_iff_dvd monic).mp
  ext t
  have h := congrArg (fun p : G[X] => p.coeff t) reduced
  simp only [finsetSum_coeff, AddMonoidAlgebra.coeff_smul_apply, coeff_map, coeff_zero, smul_eq_mul] at h
  have hz : (∑ i, ((q i %ₘ M).coeff t) • b i) = 0 := by
    simpa only [Algebra.smul_def, mul_comm, f] using h
  exact (Fintype.linearIndependent_iff.mp independent _ hz) j

/-- All quotient data columns use independent masks. Equal extension-valued
quotients on the observation modulus admit a joint coupling of all data chunks. -/
theorem jointCoordinateOpenings {G : Type*} [Field G] [Algebra F G] {D N : ℕ}
    (b : Fin D → G) (independent : LinearIndependent F b)
    (hN : 0 < N) (a : Fin (k+1) → F) (ha : Function.Injective a) (nz : ∀ i, a i ≠ 0)
    (M : F[X]) (monic : M.Monic) (budget : M.degree ≤ N)
    (q₁ q₂ : Fin D → Fin (k+1) → F[X])
    (obs : M.map (algebraMap F G) ∣ ∑ j, b j •
      (recompose N a (q₁ j) - recompose N a (q₂ j)).map (algebraMap F G)) :
    ∃ e : (Fin D → Fin k → degreeLT F N) ≃ (Fin D → Fin k → degreeLT F N),
      ∀ r j i, (q₁ j i + vanish N a i * complete (normalizer a) (fun l => r j l) i) %ₘ M =
        (q₂ j i + vanish N a i * complete (normalizer a) (fun l => e r j l) i) %ₘ M := by
  have allCoords := coordinateResidues b independent M monic _ obs
  choose e he using fun j => jointOpenings hN a ha nz M monic budget (q₁ j) (q₂ j) (allCoords j)
  exact ⟨Equiv.piCongrRight e, fun r j i => he j (r j) i⟩

end SealStark.QuotientMask
