module

public import SealStark.QuotientMask
public import SealStark.TraceMask
public import Mathlib.Logic.Equiv.Prod

/-! Joint witness independence of the trace and quotient data openings at a
fixed observation set. The quotient chunks may depend on the sampled trace.
The public AIR evaluation must determine the recombined quotient on the entire
observation set, including conjugates of the out-of-domain point. -/

@[expose] public section

namespace SealStark.TraceQuotient

open Polynomial QuotientMask

variable {F G : Type*} [Field F] [Field G] [Algebra F G]

abbrev TraceMasks (F : Type*) [Field F] (W N : ℕ) := Fin W → degreeLT F N
abbrev ChunkMasks (F : Type*) [Field F] (D k N : ℕ) := Fin D → Fin k → degreeLT F N

noncomputable def trace {W N : ℕ} (Z : F[X]) (w : Fin W → F[X])
    (r : TraceMasks F W N) (j : Fin W) : F[X] := w j + Z * (r j : F[X])

noncomputable def chunk {D k N : ℕ} (a : Fin (k+1) → F)
    (q : Fin D → Fin (k+1) → F[X]) (r : ChunkMasks F D k N)
    (j : Fin D) (i : Fin (k+1)) : F[X] :=
  q j i + vanish N a i * complete (normalizer a) (fun l => r j l) i

noncomputable def quotient {D k : ℕ} (N : ℕ) (a : Fin (k+1) → F) (b : Fin D → G)
    (q : Fin D → Fin (k+1) → F[X]) : G[X] :=
  ∑ j, b j • (recompose N a (q j)).map (algebraMap F G)

theorem eval_eq {M p q : F[X]} (monic : M.Monic) (eq : p %ₘ M = q %ₘ M)
    {y : G} (root : (M.map (algebraMap F G)).eval y = 0) :
    (p.map (algebraMap F G)).eval y = (q.map (algebraMap F G)).eval y := by
  have hd : M ∣ p - q := (modByMonic_eq_zero_iff_dvd monic).mp
    (by rw [sub_modByMonic, eq, sub_self])
  obtain ⟨t, ht⟩ := hd
  have h := congrArg (fun v : F[X] => (v.map (algebraMap F G)).eval y) ht
  simpa [root, sub_eq_zero] using h

/-- The AIR evaluator with the public statement and constraint challenge fixed.
Its result includes division by the trace vanishing polynomial at these points. -/
def MatchesAIR {W D k N : ℕ} (a : Fin (k+1) → F) (b : Fin D → G)
    (Z : F[X]) (g : F) (points : Finset G) (air : G → (Fin W → G) → (Fin W → G) → G)
    (w : Fin W → F[X]) (q : TraceMasks F W N → Fin D → Fin (k+1) → F[X]) : Prop :=
  ∀ r y, y ∈ points → (quotient N a b (q r)).eval y = air y
    (fun j => ((trace Z w r j).map (algebraMap F G)).eval y)
    (fun j => ((trace Z w r j).map (algebraMap F G)).eval (algebraMap F G g * y))

/-- For any two witness traces, the same bijection matches all observed trace
and quotient data residues. The observation moduli may include base-field FRI
queries on a quotient chunk. The theorem conditions on public challenges,
query positions and the AIR's pointwise quotient identity. -/
theorem jointOpenings {W D k N : ℕ} (hN : 0 < N) (a : Fin (k+1) → F)
    (ha : Function.Injective a) (nz : ∀ i, a i ≠ 0)
    (b : Fin D → G) (independent : LinearIndependent F b)
    (Z T M : F[X]) (tm : T.Monic) (tb : T.degree ≤ N) (coprime : IsCoprime Z T)
    (mm : M.Monic) (mb : M.degree ≤ N) (points : Finset G) (g : F)
    (splitM : M.map (algebraMap F G) = ∏ y ∈ points, (X - C y))
    (traceRoots : ∀ y ∈ points, (T.map (algebraMap F G)).eval y = 0 ∧
      (T.map (algebraMap F G)).eval (algebraMap F G g * y) = 0)
    (air : G → (Fin W → G) → (Fin W → G) → G)
    (w₁ w₂ : Fin W → F[X])
    (q₁ q₂ : TraceMasks F W N → Fin D → Fin (k+1) → F[X])
    (correct₁ : MatchesAIR a b Z g points air w₁ q₁)
    (correct₂ : MatchesAIR a b Z g points air w₂ q₂) :
    ∃ e : (TraceMasks F W N × ChunkMasks F D k N) ≃ (TraceMasks F W N × ChunkMasks F D k N),
      ∀ r, (∀ j, trace Z w₁ r.1 j %ₘ T = trace Z w₂ (e r).1 j %ₘ T) ∧
        ∀ j i, chunk a (q₁ r.1) r.2 j i %ₘ M = chunk a (q₂ (e r).1) (e r).2 j i %ₘ M := by
  classical
  choose col hcol using fun j => traceMaskCoupling N T Z (w₁ j) (w₂ j) tm tb coprime
  let et := Equiv.piCongrRight col
  have same (r : TraceMasks F W N) (j) : trace Z w₁ r j %ₘ T = trace Z w₂ (et r) j %ₘ T :=
    hcol j (r j)
  have agrees (r : TraceMasks F W N) (y : G) (hy : y ∈ points) :
      (quotient N a b (q₁ r)).eval y = (quotient N a b (q₂ (et r))).eval y := by
    rw [correct₁ r y hy, correct₂ (et r) y hy]
    congr 1
    · funext j
      exact eval_eq tm (same r j) (traceRoots y hy).1
    · funext j
      exact eval_eq tm (same r j) (traceRoots y hy).2
  have observed (r : TraceMasks F W N) :
      M.map (algebraMap F G) ∣ quotient N a b (q₁ r) - quotient N a b (q₂ (et r)) := by
    rw [splitM]
    apply Finset.prod_dvd_of_coprime (fun _ _ _ _ h =>
      isCoprime_X_sub_C_of_isUnit_sub (sub_ne_zero.mpr h).isUnit)
    intro y hy
    apply dvd_iff_isRoot.mpr
    simp [IsRoot, agrees r y hy]
  have data (r : TraceMasks F W N) := jointCoordinateOpenings b independent hN a ha nz M mm mb
    (q₁ r) (q₂ (et r)) (by simpa [Polynomial.map_sub, smul_sub, Finset.sum_sub_distrib,
      quotient] using observed r)
  choose eqm heqm using data
  exact ⟨et.prodShear eqm, fun r => ⟨same r.1, heqm r.1 r.2⟩⟩

end SealStark.TraceQuotient
