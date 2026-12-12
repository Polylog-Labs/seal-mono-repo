module

public import SealStark.TraceQuotient

/-! A public simulator for the trace and quotient data openings at fixed
challenges and query positions. The public AIR function includes its quotient
denominator. No satisfying assignment is needed for the interpolated chunks. -/

public section

namespace SealStark.OpeningSimulator

open Polynomial TraceQuotient QuotientMask

variable {F G : Type*} [Field F] [Field G] [Algebra F G] {D : ℕ}

/-- Split an extension polynomial coefficientwise in the commitment basis. -/
noncomputable def coordinate (b : Module.Basis (Fin D) F G) (p : G[X]) (j : Fin D) : F[X] :=
  ∑ t ∈ p.support, monomial t (b.repr (p.coeff t) j)

private theorem coeff_coordinate (b : Module.Basis (Fin D) F G) (p : G[X]) (j t) :
    (coordinate b p j).coeff t = b.repr (p.coeff t) j := by
  classical
  simp only [coordinate, finsetSum_coeff, coeff_monomial, Finsupp.single_apply]
  by_cases ht : t ∈ p.support
  · simp [ht]
  · simp [ht, notMem_support_iff.mp ht]

private theorem reconstruct (b : Module.Basis (Fin D) F G) (p : G[X]) :
    ∑ j, b j • (coordinate b p j).map (algebraMap F G) = p := by
  ext t
  simp only [finsetSum_coeff, AddMonoidAlgebra.coeff_smul_apply, coeff_map, coeff_coordinate, smul_eq_mul]
  simpa only [Algebra.smul_def, mul_comm] using b.sum_repr (p.coeff t)

private noncomputable def interpolateAIR {W N : ℕ}
    (Z : F[X]) (g : F) (points : Finset G) (air : G → (Fin W → G) → (Fin W → G) → G)
    (r : TraceMasks F W N) : G[X] := by
  classical
  let atPoint := fun x j => ((trace Z 0 r j).map (algebraMap F G)).eval x
  exact Lagrange.interpolate points id fun y => air y (atPoint y) (atPoint (algebraMap F G g * y))

/-- Sample the trace masks for the zero polynomial, evaluate the public AIR
on each observation point, and interpolate its values in the commitment basis. -/
noncomputable def chunks {W k N : ℕ} (b : Module.Basis (Fin D) F G)
    (Z : F[X]) (g : F) (points : Finset G) (air : G → (Fin W → G) → (Fin W → G) → G)
    (r : TraceMasks F W N) (j : Fin D) (_ : Fin (k+1)) : F[X] :=
  coordinate b (interpolateAIR Z g points air r) j

/-- Each base-field coordinate has degree strictly below the number of
points used to interpolate the public AIR. -/
theorem chunks_degree {W k N : ℕ} (b : Module.Basis (Fin D) F G)
    (Z : F[X]) (g : F) (points : Finset G) (air : G → (Fin W → G) → (Fin W → G) → G)
    (r : TraceMasks F W N) (j : Fin D) (i : Fin (k+1)) :
    (chunks b Z g points air r j i).degree < points.card := by
  classical
  have h : (interpolateAIR Z g points air r).degree < points.card :=
    Lagrange.degree_interpolate_lt _ Function.injective_id.injOn
  apply (degree_lt_iff_coeff_zero _ _).mpr
  intro t ht
  change (coordinate b (interpolateAIR Z g points air r) j).coeff t = 0
  rw [coeff_coordinate, (degree_lt_iff_coeff_zero _ _).mp h _ ht]
  simp

/-- Extending the interpolation set preserves every coordinate on the old
observation modulus. This lets the simulator disclose out-of-domain values
before it knows which base-field query rows will be requested. -/
theorem chunks_restrict {W k N : ℕ} (b : Module.Basis (Fin D) F G) (Z M : F[X])
    (hm : M.Monic) (g : F) (small large : Finset G) (sub : small ⊆ large)
    (split : M.map (algebraMap F G) = ∏ y ∈ small, (X-C y))
    (air : G → (Fin W → G) → (Fin W → G) → G) (r : TraceMasks F W N) (j : Fin D) (i : Fin (k+1)) :
    M ∣ chunks b Z g large air r j i - chunks b Z g small air r j i := by
  classical
  let P := interpolateAIR Z g large air r
  let Q := interpolateAIR Z g small air r
  have agree : M.map (algebraMap F G) ∣ P-Q := by
    rw [split]
    apply Finset.prod_dvd_of_coprime (fun _ _ _ _ h =>
      isCoprime_X_sub_C_of_isUnit_sub (sub_ne_zero.mpr h).isUnit)
    intro y hy
    apply dvd_iff_isRoot.mpr
    let values := fun y => air y (fun l => ((trace Z 0 r l).map (algebraMap F G)).eval y)
      (fun l => ((trace Z 0 r l).map (algebraMap F G)).eval (algebraMap F G g * y))
    have evalAt (s : Finset G) (hy : y ∈ s) :
        (interpolateAIR Z g s air r).eval y = values y :=
      Lagrange.eval_interpolate_at_node values Function.injective_id.injOn hy
    change (P-Q).eval y = 0
    rw [eval_sub]
    exact sub_eq_zero.mpr ((evalAt large (sub hy)).trans (evalAt small hy).symm)
  apply coordinateResidues b b.linearIndependent M hm (fun j => coordinate b P j-coordinate b Q j) _ j
  simpa only [Polynomial.map_sub,smul_sub,Finset.sum_sub_distrib,reconstruct] using agree

private theorem simulatedAIR {W k N : ℕ} (b : Module.Basis (Fin D) F G)
    (Z : F[X]) (g : F) (points : Finset G) (air : G → (Fin W → G) → (Fin W → G) → G)
    (a : Fin (k+1) → F) (ha : Function.Injective a) (nz : ∀ i, a i ≠ 0) :
    MatchesAIR (N := N) a b Z g points air 0 (chunks b Z g points air) := by
  classical
  intro r y hy
  let atPoint := fun x j => ((trace Z 0 r j).map (algebraMap F G)).eval x
  let values := fun y => air y (atPoint y) (atPoint (algebraMap F G g * y))
  let p := Lagrange.interpolate points id values
  change (∑ j, b j • (∑ i, selector N a i * coordinate b p j).map (algebraMap F G)).eval y = values y
  simp_rw [← Finset.sum_mul, selector_sum N a ha nz, one_mul, reconstruct]
  exact Lagrange.eval_interpolate_at_node values Function.injective_id.injOn hy

/-- For each valid witness trace and its actual chunks, the uniform mask space
has a bijection to the public simulator's mask space preserving the entire
fixed-opening view. This view includes the trace and all quotient data
coordinates, before FRI, commitments, and Fiat–Shamir. -/
theorem simulates {W k N : ℕ} (hN : 0 < N) (a : Fin (k+1) → F)
    (ha : Function.Injective a) (nz : ∀ i, a i ≠ 0) (b : Module.Basis (Fin D) F G)
    (Z T M : F[X]) (tm : T.Monic) (tb : T.degree ≤ N) (coprime : IsCoprime Z T)
    (mm : M.Monic) (mb : M.degree ≤ N) (points : Finset G) (g : F)
    (splitM : M.map (algebraMap F G) = ∏ y ∈ points, (X - C y))
    (traceRoots : ∀ y ∈ points, (T.map (algebraMap F G)).eval y = 0 ∧
      (T.map (algebraMap F G)).eval (algebraMap F G g * y) = 0)
    (air : G → (Fin W → G) → (Fin W → G) → G)
    (w : Fin W → F[X]) (q : TraceMasks F W N → Fin D → Fin (k+1) → F[X])
    (correct : MatchesAIR a b Z g points air w q) :
    ∃ e : (TraceMasks F W N × ChunkMasks F D k N) ≃ (TraceMasks F W N × ChunkMasks F D k N),
      ∀ r, (∀ j, trace Z w r.1 j %ₘ T = trace Z 0 (e r).1 j %ₘ T) ∧
        ∀ j i, chunk a (q r.1) r.2 j i %ₘ M =
          chunk a (chunks b Z g points air (e r).1) (e r).2 j i %ₘ M :=
  TraceQuotient.jointOpenings hN a ha nz b b.linearIndependent Z T M tm tb coprime mm mb
    points g splitM traceRoots air w 0 q _ correct (simulatedAIR b Z g points air a ha nz)

end SealStark.OpeningSimulator
