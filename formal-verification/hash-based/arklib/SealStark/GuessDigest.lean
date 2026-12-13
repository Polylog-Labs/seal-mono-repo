module

public import SealStark.LazyDraw
public import VCVio.EvalDist.ProbabilityBounds

/-! Guessing the last digest before a bounded draw.

The digest in a successful reply need not itself be uniform. Instead,
charge each fresh query for hitting a target or an occupied refill input.
The latter includes a cycle back to any earlier refill in this draw. -/

@[expose] public section

namespace SealStark.GuessDigest

open TraceAlpha LeafCache LeafOracle OracleComp OracleSpec
open SealPool.OpeningBinding
open AlphaPrefix (digestEquiv)
open SamplerReply (D Tape)
open LazyDraw (RawCache project)
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _

def guessed (targets : Finset D) (p : LazyDraw.Result) : Prop :=
  ∃ r, p.1 = some r ∧ digestEquiv r.digest ∈ targets

private theorem sample (s : Finset D) :
    Pr{let d ←$ᵗ Digest}[digestEquiv d ∈ s] ≤ s.card * ((2:ℝ≥0∞)^256)⁻¹ := by
  have h := prEvent_exists_finset_le_card_mul s ($ᵗ Digest)
    (fun i d => digestEquiv d = i)
    (fun i _ => SampleableType.prEvent_uniformSample_apply_eq_le digestEquiv.injective i)
  have size : Nat.card Digest = 2^256 :=
    (Nat.card_congr digestEquiv).trans (Nat.card_fin _)
  rw [size, Nat.cast_pow, Nat.cast_ofNat] at h
  exact (prEvent_mono _ _ _ fun d hit => ⟨digestEquiv d, hit, rfl⟩).trans h

private theorem tracked (c : RawCache) (q : Wire) (d : Digest) (seen : Finset D)
    (outside : ∀ i ∉ seen, project c i = none) :
    ∀ i ∉ insert (RefillTrace.index q) seen, project (c.cacheQuery q d) i = none := by
  intro i free
  simp only [Finset.mem_insert,not_or] at free
  by_cases len : q.length = 32
  · rw [LazyDraw.project_update c q len d,Function.update_of_ne free.1,outside i free.2]
  · rw [LazyDraw.project_prefix c q len d,outside i free.2]

/-- A fixed per-step budget avoids assumptions about the distribution of
the reply conditioned on the number of refills or on successful parsing. -/
theorem bound (targets : Finset D) (n fuel : ℕ) (c : RawCache) (q : Wire) (pending : Tape)
    (fresh : c q = none) (seen : Finset D) (outside : ∀ i ∉ seen, project c i = none)
    (limit : targets.card + seen.card + fuel ≤ n) :
    Pr{let p ← LazyDraw.lazyDraw c fuel q pending}[guessed targets p] ≤
      fuel * (n * ((2:ℝ≥0∞)^256)⁻¹) := by
  induction fuel generalizing q pending c seen with
  | zero => simp [LazyDraw.lazyDraw,draw,guessed]
  | succ fuel ih =>
    let more := insert (RefillTrace.index q) seen
    let danger := targets ∪ more
    have size : more.card ≤ seen.card + 1 := Finset.card_insert_le _ _
    have total : danger.card ≤ n := (Finset.card_union_le _ _).trans (by omega)
    rw [LazyDraw.split_draw,randomOracle.run_eq,fresh]
    simp only [bind_assoc,pure_bind,Nat.cast_succ,add_mul,one_mul]
    rw [add_comm]
    refine (prEvent_bind_le_prEvent_add _ _ (fun d => digestEquiv d ∈ danger) _ ?_).trans
      (add_le_add ((sample danger).trans ?_) le_rfl)
    · intro d safe
      have clear : digestEquiv d ∉ targets ∧ digestEquiv d ∉ more := by
        simpa only [danger,Finset.mem_union,not_or] using safe
      have kept := tracked c q d seen outside
      simp only [LazyDraw.resume]
      split
      · rename_i r h
        rw [SamplerReply.five_parse] at h
        obtain ⟨_,_,rfl⟩ := Option.map_eq_some_iff.mp h
        simp [guessed,clear.1]
      · have miss := kept _ clear.2
        rw [project,LazyDraw.refill,digestEquiv.symm_apply_apply d,Option.map_eq_none_iff] at miss
        exact ih _ _ _ miss more kept (by omega)
    · gcongr

end
end SealStark.GuessDigest
