module

public import SealStark.DeepReduction

/-! Public sampler for the direct prover's initial FRI polynomial. Fix an
opening schedule, the other committed polynomials, public challenges, query
positions and randomizer openings. Five independently sampled free residuals
are enough to mask the *entire* reduced polynomial within its public fibre. -/

@[expose] public section

namespace SealStark.FriSimulator

open Polynomial RandomizerOpenings DeepReduction

variable {m : ℕ}

def point (ζ : G) (g : F) (next : Bool) : G := if next then embed g * ζ else ζ

noncomputable def word (weights targets : Fin m → G) (p : Fin m → G[X]) : G[X] :=
  ∑ i, C (weights i) * deep (targets i) (p i)

noncomputable def publicWord (ζ : G) (xs : Finset F) (weights targets : Fin m → G)
    (residues : Fin m → F[X]) (openings : Fin m → G) : G[X] :=
  ∑ i, C (weights i) * publicTerm ζ (targets i) xs (residues i) (openings i)

private theorem word_residue (ζ : G) (outside : ζ ∉ embed.range) (g : F) (gnz : g ≠ 0)
    (go : g^5 ≠ 1) (xs : Finset F) (w : Fin m → G) (next : Fin m → Bool) (p : Fin m → F[X]) :
    factor ζ xs ∣ word w (fun i => point ζ g (next i)) (fun i => (p i).map embed) -
      publicWord ζ xs w (fun i => point ζ g (next i)) (fun i => p i %ₘ modulus ζ xs)
        (fun i => ((p i).map embed).eval (point ζ g (next i))) := by
  unfold word publicWord
  rw [← Finset.sum_sub_distrib]
  apply Finset.dvd_sum
  intro i _
  rw [← mul_sub]
  apply dvd_mul_of_dvd_right
  apply term_determined
  cases h : next i with
  | false => exact Or.inl (by simp [point, h])
  | true =>
    right
    simpa [h, point] using (rotated_modulus_ne ζ outside g gnz go xs)

private theorem word_mem {d n : ℕ} (weights targets : Fin m → G) (p : Fin m → F[X])
    (hp : ∀ i, (p i).degree < (1+(d+n) : ℕ)) :
    word weights targets (fun i => (p i).map embed) ∈ degreeLT G (d+n) := by
  apply Submodule.sum_mem
  intro i _
  rw [← smul_eq_C_mul]
  apply Submodule.smul_mem
  apply mem_degreeLT.mpr
  let L := line (targets i)
  have hl : L.Monic := monic_X_sub_C _
  apply Conditioning.quotient_lt L hl (d+n)
    (p := ⟨(p i).map embed, mem_degreeLT.mpr (by
      simpa only [L, line, natDegree_X_sub_C] using degree_map_le.trans_lt (hp i))⟩)

private theorem mixed (α : G) (outside : α ∉ embed.range) (k n : ℕ) :
    ∃ e : (Fin 5 → degreeLT F n) ≃ degreeLT G n, ∀ r,
      (e r : G[X]) = ∑ j, C (α^(k+j.val)) * (r j : F[X]).map embed := by
  obtain ⟨e, he⟩ := Randomizer.mixPolynomial α outside k n
  refine ⟨e, fun r => ?_⟩
  apply AddMonoidAlgebra.ext
  apply Finsupp.ext
  intro t
  simp only [finsetSum_coeff, coeff_C_mul, coeff_map]
  by_cases ht : t < n
  · simpa only [mul_comm] using he r ⟨t, ht⟩
  · have zero {K : Type} [Field K] (x : degreeLT K n) : (x.val.coeff t) = 0 :=
      (degree_lt_iff_coeff_zero _ _).mp (mem_degreeLT.mp x.property) t (by omega)
    rw [zero (e r)]
    simp only [zero, map_zero, mul_zero, Finset.sum_const_zero]

private theorem shifted_deep (ζ : G) (xs : Finset F) (a b : F[X]) :
    deep ζ ((a + modulus ζ xs * b).map embed) =
      deep ζ (a.map embed) + factor ζ xs * b.map embed := by
  rw [Polynomial.map_add, Polynomial.map_mul, ← factor_spec]
  simp [deep, line, add_divByMonic, mul_assoc, mul_divByMonic_cancel_left _ (monic_X_sub_C ζ)]

/-- The simulator uses just the observations of the other data columns and the
five randomizer residues A. Sample a fresh uniform polynomial U of degree < n
and return public % W + W*U. A bijection on the five free base-polynomial
residuals identifies that polynomial with the prover's actual DEEP word. -/
theorem simulates {n : ℕ} (ζ α : G) (zOut : ζ ∉ embed.range) (aOut : α ∉ embed.range)
    (g : F) (gnz : g ≠ 0) (go : g^5 ≠ 1) (xs : Finset F) (offset : ℕ)
    (w : Fin m → G) (next : Fin m → Bool)
    (p : Fin m → degreeLT F ((modulus ζ xs).natDegree+n))
    (A : Fin 5 → degreeLT F (modulus ζ xs).natDegree) :
    let t := fun i => point ζ g (next i)
    let weight := fun j : Fin 5 => α^(offset+j.val)
    let base := word weight (fun _ => ζ) (fun j => (A j).val.map embed)
    let pub := publicWord ζ xs w t (fun i => (p i).val %ₘ modulus ζ xs)
      (fun i => ((p i).val.map embed).eval (t i)) + base
    let W := factor ζ xs
    ∃ e : (Fin 5 → degreeLT F n) ≃ degreeLT G n, ∀ b,
      word w t (fun i => (p i).val.map embed) +
        word weight (fun _ => ζ) (fun j => ((A j).val + modulus ζ xs * (b j).val).map embed)
        = pub %ₘ W + W*(e b : G[X]) := by
  intro t weight base pub W
  let real := word w t (fun i => (p i).val.map embed) + base
  have wm : W.Monic := factor_monic ζ xs
  have sz := factor_size ζ zOut xs
  have bound : real ∈ degreeLT G (W.natDegree+n) := by
    apply Submodule.add_mem
    · apply word_mem
      intro i
      rw [show 1+(W.natDegree+n) = (modulus ζ xs).natDegree+n by dsimp [W]; omega]
      exact mem_degreeLT.mp (p i).property
    · apply word_mem
      intro j
      have h := mem_degreeLT.mp (A j).property
      exact h.trans_le (by exact_mod_cast (show (modulus ζ xs).natDegree ≤ 1+(W.natDegree+n) by
        dsimp [W]; omega))
  have obs : W ∣ real - pub := by
    simpa only [real, pub, add_sub_add_right_eq_sub] using word_residue ζ zOut g gnz go xs w next (fun i => (p i).val)
  have residue := modByMonic_eq_of_dvd_sub wm obs
  let shift : degreeLT G n := ⟨real /ₘ W, mem_degreeLT.mpr
    (Conditioning.quotient_lt W wm n ⟨real, bound⟩)⟩
  obtain ⟨mix, hmix⟩ := mixed α aOut offset n
  use mix.trans (Equiv.addRight shift)
  intro b
  have expand :
      word weight (fun _ => ζ) (fun j => ((A j).val + modulus ζ xs * (b j).val).map embed) =
        base + W*(mix b : G[X]) := by
    simp only [word, shifted_deep, mul_add, Finset.sum_add_distrib, base, hmix, Finset.mul_sum]
    congr 1
    apply Finset.sum_congr rfl
    intro j _
    dsimp [W, weight]
    ring
  rw [expand, ← add_assoc]
  change real + W*(mix b : G[X]) = pub %ₘ W + W*((mix b : G[X])+real /ₘ W)
  rw [← residue]
  linear_combination modByMonic_add_div real W |>.symm

/-- Condition on the openings sent by the prover. Any fixed FRI folding and
query computation applied to the real initial word has the same distribution
as applying that computation to the public word sampler. The source of the
bijection consists of original polynomials with those actual openings. -/
theorem viewGivenOpenings {Y : Type*} {n : ℕ} (view : G[X] → Y)
    (ζ α : G) (zOut : ζ ∉ embed.range) (aOut : α ∉ embed.range)
    (g : F) (gnz : g ≠ 0) (go : g^5 ≠ 1) (xs : Finset F) (offset : ℕ)
    (w : Fin m → G) (next : Fin m → Bool) (p : Fin m → degreeLT F ((modulus ζ xs).natDegree+n))
    (A : Fin 5 → degreeLT F (modulus ζ xs).natDegree) :
    let t := fun i => point ζ g (next i)
    let weight := fun j : Fin 5 => α^(offset+j.val)
    let pub := publicWord ζ xs w t (fun i => (p i).val %ₘ modulus ζ xs)
      (fun i => ((p i).val.map embed).eval (t i)) +
      word weight (fun _ => ζ) (fun j => (A j).val.map embed)
    let W := factor ζ xs
    ∃ e : (∀ j, {r : degreeLT F ((modulus ζ xs).natDegree+n) //
      sameOpenings ζ xs r.val (A j).val}) ≃ degreeLT G n, ∀ r,
      view (word w t (fun i => (p i).val.map embed) +
        word weight (fun _ => ζ) (fun j => (r j).val.val.map embed)) =
        view (pub %ₘ W + W*(e r : G[X])) := by
  intro t weight pub W
  obtain ⟨mix, h⟩ := simulates ζ α zOut aOut g gnz go xs offset w next p A
  let residuals := Equiv.piCongrRight (fun j => fibre ζ zOut xs n (A j))
  refine ⟨residuals.trans mix, fun r => congrArg view ?_⟩
  have eq (j) := fibre_reconstruct ζ zOut xs n (A j) (r j)
  simp_rw [eq]
  exact h (residuals r)

end SealStark.FriSimulator
