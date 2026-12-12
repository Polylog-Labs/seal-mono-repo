module

public import SealStark.ClientOpenings

/-! Public simulation of trace and quotient data when their out-of-domain
openings determine which rows will be queried. -/

@[expose] public section

namespace SealStark.AdaptiveData

open Polynomial KoalaBear RandomizerOpenings ObservationGeometry TraceQuotient DeepReduction ClientOpenings

abbrev Coins (p : Profile) := TraceMasks F p.width p.rows × ChunkMasks F 5 7 p.rows
abbrev Indices (p : Profile) := Finset (Fin (2^p.ldeLog.val))
abbrev Columns (p : Profile) := (Fin p.width → F[X]) × (Fin 5 → Fin 8 → F[X])
abbrev Early (p : Profile) := (Fin p.width → G × G) × (Fin 5 → Fin 8 → G)
abbrev Air (p : Profile) := G → (Fin p.width → G) → (Fin p.width → G) → G
abbrev Chunks (p : Profile) := TraceMasks F p.width p.rows → Fin 5 → Fin 8 → F[X]

noncomputable def masked (p : Profile) (w : Fin p.width → F[X]) (q : Chunks p) (r : Coins p) :
    Columns p :=
  (trace (X^p.rows - 1) w r.1,chunk p.nodes (q r.1) r.2)

noncomputable def publicColumns (p : Profile) (ζ : G) (air : Air p) (xs : Finset F) (r : Coins p) :
    Columns p :=
  masked p 0 (OpeningSimulator.chunks basis (X^p.rows-1) p.step (points ζ xs) air) r

/-- Current and next trace openings and every quotient-coordinate opening
at the out-of-domain challenge. -/
noncomputable def ood (p : Profile) (ζ : G) (columns : Columns p) : Early p :=
  (fun j => (((columns.1 j).map embed).eval ζ, ((columns.1 j).map embed).eval (embed p.step*ζ)),
   fun j i => ((columns.2 j i).map embed).eval ζ)

/-- These residues determine all data openings at the selected rows and the
out-of-domain points. -/
noncomputable def residues (p : Profile) (ζ : G) (xs : Finset F) (columns : Columns p) : Columns p :=
  (fun j => columns.1 j %ₘ traceMod ζ p.step xs, fun j i => columns.2 j i %ₘ modulus ζ xs)

private theorem root_at (ζ : G) (xs : Finset F) : ((modulus ζ xs).map embed).eval ζ = 0 := by
  simp [modulus,eval_map,← aeval_def]

theorem early_congr (p : Profile) (ζ : G) (outside : ζ ∉ embed.range) (xs : Finset F)
    (a b : Columns p) (same : residues p ζ xs a = residues p ζ xs b) :
    ood p ζ a = ood p ζ b := by
  have hy : ζ ∈ points ζ xs := Multiset.mem_toFinset.mpr
    ((mem_roots ((monic ζ xs).map embed).ne_zero).mpr (root_at ζ xs))
  have T := (budgets ζ outside p.step xs).1
  have rot := covers_rotations ζ p.step xs ζ hy
  apply Prod.ext
  · funext j
    have h := congrArg (fun v : Columns p => v.1 j) same
    exact Prod.ext (TraceQuotient.eval_eq T h rot.1) (TraceQuotient.eval_eq T h rot.2)
  · funext j i
    have h := congrArg (fun v : Columns p => v.2 j i) same
    exact TraceQuotient.eval_eq (monic ζ xs) h (root_at ζ xs)

private theorem contains_early (ζ : G) (xs : Finset F) : points ζ ∅ ⊆ points ζ xs := by
  intro y hy
  have h := (mem_roots ((monic ζ ∅).map embed).ne_zero).mp (Multiset.mem_toFinset.mp hy)
  simp only [IsRoot,modulus,queryFactors,Finset.prod_empty,mul_one] at h
  apply Multiset.mem_toFinset.mpr ((mem_roots ((monic ζ xs).map embed).ne_zero).mpr ?_)
  simp only [IsRoot,modulus,Polynomial.map_mul,eval_mul,h,zero_mul]

/-- Interpolating the public AIR at the later rows leaves the earlier
serialized coordinates at ζ unchanged on the very same simulator coins. -/
theorem stable_residues (p : Profile) (ζ : G) (outside : ζ ∉ embed.range)
    (air : Air p) (xs : Finset F) (r : Coins p) :
    residues p ζ ∅ (publicColumns p ζ air xs r) = residues p ζ ∅ (publicColumns p ζ air ∅ r) := by
  apply Prod.ext
  · rfl
  funext j i
  let M := modulus ζ ∅
  have div := OpeningSimulator.chunks_restrict basis (X^p.rows-1) M (monic ζ ∅) p.step
    (points ζ ∅) (points ζ xs) (contains_early ζ xs) (splits_observations ζ outside ∅)
    air r.1 j i
  apply modByMonic_eq_of_dvd_sub (monic ζ ∅)
  change M ∣ (_ + _) - (_ + _)
  simpa only [add_sub_add_right_eq_sub] using div

theorem stable_ood (p : Profile) (ζ : G) (outside : ζ ∉ embed.range)
    (air : Air p) (xs : Finset F) (r : Coins p) :
    ood p ζ (publicColumns p ζ air xs r) = ood p ζ (publicColumns p ζ air ∅ r) :=
  early_congr p ζ outside ∅ _ _ (stable_residues p ζ outside air xs r)

/-- Choose the matching tape from a family of bijections using a first
observation. Preservation of that observation gives the inverse even when
different tapes request different schedules. -/
noncomputable def chooseEquiv {R V I : Type*} (a b : R → V) (choose : V → I)
    (e : I → R ≃ R) (prefixEq : ∀ i r, a r = b (e i r)) : R ≃ R where
  toFun r := e (choose (a r)) r
  invFun r := (e (choose (b r))).symm r
  left_inv r := by
    dsimp only
    rw [← prefixEq (choose (a r)) r,Equiv.symm_apply_apply]
  right_inv r := by
    dsimp only
    have h := prefixEq (choose (b r)) ((e (choose (b r))).symm r)
    rw [Equiv.apply_symm_apply] at h
    rw [h,Equiv.apply_symm_apply]

/-- Choose the distinct indices from the early data with any public
selection function. The simulator samples the masks once, emits the early
openings using only their conjugacy orbit, and then extends the interpolation
at the requested rows. One permutation of the uniform mask space preserves
the complete resulting data transcript. -/
theorem simulates (p : Profile) (ζ : G) (outside : ζ ∉ embed.range) (air : Air p)
    (select : Early p → Indices p) (budget : ∀ v, (select v).card ≤ p.simulationCapacity)
    (w : Fin p.width → F[X]) (q : Chunks p)
    (correct : ∀ v, MatchesAIR p.nodes basis (X^p.rows-1) p.step
      (points ζ (p.queryPoints (select v))) air w q) :
    let real := masked p w q
    let sim := publicColumns p ζ air
    let first := fun r => ood p ζ (real r)
    let earlySim := fun r => ood p ζ (sim ∅ r)
    ∃ e : Coins p ≃ Coins p, ∀ r,
      first r = earlySim (e r) ∧ select (first r) = select (earlySim (e r)) ∧
      residues p ζ (p.queryPoints (select (first r))) (real r) =
        residues p ζ (p.queryPoints (select (earlySim (e r))))
          (sim (p.queryPoints (select (earlySim (e r)))) (e r)) := by
  classical
  intro real sim first earlySim
  choose f hf using fun v => dataOpenings p ζ outside (select v) (budget v) air w q (correct v)
  have matchAll (v : Early p) (r : Coins p) : residues p ζ (p.queryPoints (select v)) (real r) =
      residues p ζ (p.queryPoints (select v)) (sim (p.queryPoints (select v)) (f v r)) := by
    obtain ⟨traceEq,chunkEq⟩ := hf v r
    exact Prod.ext (funext traceEq) (funext (fun j => funext (chunkEq j)))
  have preserve (v r) : first r = earlySim (f v r) :=
    (early_congr p ζ outside _ _ _ (matchAll v r)).trans (stable_ood p ζ outside air _ _)
  let e := chooseEquiv first earlySim id f preserve
  refine ⟨e, fun r => ?_⟩
  have h : first r = earlySim (e r) := preserve (first r) r
  refine ⟨h,congrArg select h,?_⟩
  rw [← h]
  exact matchAll (first r) r

end SealStark.AdaptiveData
