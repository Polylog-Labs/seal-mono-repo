module

public import SealStark.SamplerReply
public import VCVio.OracleComp.Constructions.UniformPreimage

/-! Sampling a consistent public view for one fresh first challenge. -/

@[expose] public section

namespace SealStark.ChallengeView

open OracleComp OracleSpec MeasureTheory
open scoped ProbabilityTheory ENNReal

noncomputable section

/-- A one-sided event bound suffices because both computations are lossless. -/
private theorem distance {A : Type} (real ideal : ProbComp A) {ε : ℝ}
    (nonneg : 0 ≤ ε)
    (bound : ∀ p : A → Prop,
      (Pr{let x ← real}[p x]).toReal ≤ (Pr{let x ← ideal}[p x]).toReal + ε) :
    discreteTVDist real ideal ≤ ε := by
  let : MeasurableSpace A := ⊤
  refine (ENNReal.ofReal_le_ofReal_iff nonneg).mp ?_
  rw [ofReal_discreteTVDist_eq]
  change Measure.statEDist (𝒟[real] : Measure A) 𝒟[ideal] ≤ _
  refine iSup_le fun ⟨s, _⟩ => ?_
  let p := fun a : A => a ∈ s
  have h := bound p
  have hc := bound (fun a => ¬ p a)
  rw [prEvent_not_eq_one_sub, prEvent_not_eq_one_sub,
    ENNReal.toReal_sub_of_le (prEvent_le_one _) ENNReal.one_ne_top,
    ENNReal.toReal_sub_of_le (prEvent_le_one _) ENNReal.one_ne_top, ENNReal.toReal_one] at hc
  change ENNReal.absDiff (𝒟[real] {a | p a}) (𝒟[ideal] {a | p a}) ≤ _
  rw [← prEvent_eq_evalDist_of_discrete, ← prEvent_eq_evalDist_of_discrete,
    ENNReal.absDiff_le_iff]
  constructor <;>
    rw [← ENNReal.toReal_le_toReal (prEvent_ne_top _)
        (ENNReal.add_ne_top.mpr ⟨prEvent_ne_top _, ENNReal.ofReal_ne_top⟩),
      ENNReal.toReal_add (prEvent_ne_top _) ENNReal.ofReal_ne_top, ENNReal.toReal_ofReal nonneg]
  · exact h
  · linarith

section Finite

variable {Ω A : Type} [Fintype Ω] [SampleableType Ω] [SampleableType A]
  [DecidableEq A]

open Classical in
/-- Convert a bound for each exceptional set, including exhaustion,
into a distance bound against an ideal draw which never exhausts. -/
theorem marginal [Fintype A] (f : Ω → Option A) {ε : ℝ} (nonneg : 0 ≤ ε)
    (bound : ∀ S : Finset A,
      (Fintype.card {w // ¬ ∃ a, f w = some a ∧ a ∉ S} : ℝ) /
        Fintype.card Ω ≤ S.card / (Fintype.card A : ℝ) + ε) :
    discreteTVDist (f <$> ($ᵗ Ω)) (some <$> ($ᵗ A)) ≤ ε := by
  apply distance _ _ nonneg
  intro p
  rw [prEvent_map, prEvent_map]
  simp only [SampleableType.prEvent_uniformSample, ENNReal.toReal_div,
    ENNReal.toReal_natCast]
  let S := Finset.univ.filter (p ∘ some)
  refine le_trans ?_ (bound S)
  apply div_le_div_of_nonneg_right _ (Nat.cast_nonneg _)
  apply Nat.cast_le.mpr
  rw [Fintype.card_subtype]
  apply Finset.card_le_card
  intro w hw
  rw [Finset.mem_filter] at hw ⊢
  refine ⟨hw.1, ?_⟩
  rintro ⟨a, eq, outside⟩
  apply outside
  exact Finset.mem_filter.mpr ⟨Finset.mem_univ _, by simpa [Function.comp_def, eq] using hw.2⟩

open UniformPreimage

open Classical in
/-- Uniform preimage sampler. A missing preimage returns explicit failure.
The direct sampler below has a preimage for every ideal challenge. -/
def reveal (f : Ω → Option A) (v : Option A) : ProbComp (Option Ω) :=
  if h : Nonempty (Preimage f v) then some <$> sampleUniformPreimage f v h
  else pure none

/-- Permit the observer to see both the requested value and the entire
completed table. The same observer is used on both sides. -/
theorem joint {X : Type} (f : Ω → Option A) (k : Option A → Option Ω → ProbComp X) :
    discreteTVDist
      (($ᵗ Ω) >>= fun w => k (f w) (some w))
      (($ᵗ A) >>= fun z => reveal f (some z) >>= k (some z)) ≤
    discreteTVDist (f <$> ($ᵗ Ω)) (some <$> ($ᵗ A)) := by
  let : MeasurableSpace X := ⊤
  let post := fun a => reveal f a >>= k a
  have exactLaw :
      ((f <$> ($ᵗ Ω)) >>= post) =ᵈ (($ᵗ Ω) >>= fun w => k (f w) (some w)) := by
    apply evalDistEq_iff_evalDist_eq.mpr
    simp only [bind_map_left, post, reveal, dite_eq_left (preimage_apply_nonempty f _)]
    exact bind_uniform_fiber_observe f (fun a w => k a (some w))
  have idealLaw : ((some <$> ($ᵗ A)) >>= post) =
      (($ᵗ A) >>= fun z => reveal f (some z) >>= k (some z)) := by
    simp only [bind_map_left, post]
  rw [← idealLaw]
  refine (discreteTVDist.triangle _ ((f <$> ($ᵗ Ω)) >>= post) _).trans ?_
  rw [discreteTVDist.eq_zero_of_evalDistEq exactLaw.symm, zero_add]
  exact discreteTVDist.bind_le _ _ post

end Finite

open TraceAlpha AlphaPrefix SamplerReply LeafOracle KeccakChallenge
open KeccakSampling (Word accepts accepted_count digestWords readField_iff)
open KoalaBear (Ext5)

private theorem full_digest (a : Fin 5 → Lane) :
    ∃ d : D, ∃ rest, parse 5 (List.ofFn (digestWords d)) = some (a,rest) := by
  have pick : ∀ x : Lane, ∃ w : Word, accepts x w := by
    intro x
    have pos : 0 < Fintype.card {w : Word // accepts x w} := by
      rw [accepted_count]; decide
    obtain ⟨w⟩ := Fintype.card_pos_iff.mp pos
    exact ⟨w.val,w.property⟩
  choose code good using pick
  have reads (xs : List Lane) (tail : Tape) :
      readLanes (xs.map code ++ tail) xs := by
    induction xs with
    | nil => exact True.intro
    | cons x xs ih =>
      rw [List.map_cons, List.cons_append, readLanes]
      exact ⟨_, (readField_iff _ _ _).mpr ⟨[], code x, rfl, by simp, good x⟩, ih⟩
  let pad : Fin 3 → Word := fun _ => 0
  refine ⟨digestWords.symm (Fin.append (code ∘ a) pad), (parse_iff _ _).mpr ?_⟩
  rw [Equiv.apply_symm_apply, List.ofFn_fin_append, ← List.map_ofFn]
  exact reads _ _

/-- Projection of the actual bounded client. Retain the table separately
so an observer may inspect any raw answer and recompute the rest of the reply. -/
def sample {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ)
    (cache : D → Option D) (w : World) : Option Ext5 :=
  (report (run (fixed cache w) (3 + extra) (encode seed key) [])).map Prod.fst

private theorem first_only (cache : D → Option D) (q : Wire) (len : q.length ≠ 32)
    (w : World) : stream (fixed cache w) 1 q = List.ofFn (digestWords w.1) := by
  simp only [stream, List.append_nil, fixed, ite_eq_right len, words_agree,
    Equiv.apply_symm_apply]

/-- Every ideal value is attainable on the very first digest. This
witness never consults the refill table. -/
theorem attainable {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ)
    (cache : D → Option D) (z : Ext5) :
    Nonempty (UniformPreimage.Preimage (sample seed key extra cache) (some z)) := by
  let a := quintic.symm z
  obtain ⟨d,ready⟩ := full_digest a
  let w : World := (d,fun _ => d)
  have len : (encode seed key).length ≠ 32 := by
    unfold encode
    rw [key_length]
    split <;> decide
  have ok : ∃ rest, parse 5 ([] ++ stream (fixed cache w) 1 (encode seed key)) =
      some (a,rest) := by
    rw [List.nil_append, first_only cache _ len]
    exact ready
  obtain ⟨r,hit,lanes,left⟩ :=
    parsed_run (fixed cache w) 1 (2 + extra) (encode seed key) [] rfl a ok
  refine ⟨⟨w, ?_⟩⟩
  rw [← Nat.add_assoc] at hit
  simp only [sample, hit, report, dite_eq_left (show r.remaining < 9 by omega), lanes,
    a, Equiv.apply_symm_apply, Option.map_some]

local instance : DecidableEq Ext5 := Classical.typeDecidableEq _
local instance : SampleableType Ext5 := SampleableType.ofFintype _
local instance : SampleableType World := SampleableType.ofFintype _

/-- Complete the raw view conditional on a supplied ideal challenge.
Enumeration of the finite preimage is an information-theoretic sampler. -/
def program {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ)
    (cache : D → Option D) (z : Ext5) : ProbComp (Option World) :=
  reveal (sample seed key extra cache) (some z)

/-- Every supported result is a complete table. Running the original
bounded client on it yields the specified challenge and a usable reply. -/
theorem consistent {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ)
    (cache : D → Option D) (z : Ext5) {out : Option World}
    (h : out ∈ support (program seed key extra cache z)) :
    ∃ w d left, out = some w ∧
      report (run (fixed cache w) (3 + extra) (encode seed key) []) = some (z,d,left) := by
  have present := attainable seed key extra cache z
  simp only [program, reveal, dite_eq_left present, support_map] at h
  obtain ⟨w, hw, rfl⟩ := h
  have hit := UniformPreimage.mem_support_sampleUniformPreimage _ _ _ hw
  unfold sample at hit
  obtain ⟨⟨x,d,left⟩,ok,eq⟩ := Option.map_eq_some_iff.mp hit
  change x = z at eq
  exact ⟨w,d,left,rfl,eq ▸ ok⟩

/-- The simulator draws one ideal quintic, then supplies a table under
which that value is the actual reply. The observer can see all table
entries, even those the bounded client never requested. -/
theorem direct {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ)
    (cache : D → Option D) (seen : Finset D)
    (fresh : ∀ x ∉ seen, cache x = none) {X : Type}
    (observe : Option Ext5 → Option World → ProbComp X) :
    discreteTVDist
      (($ᵗ World) >>= fun w => observe (sample seed key extra cache w) (some w))
      (($ᵗ Ext5) >>= fun z => program seed key extra cache z >>= observe (some z)) ≤
    1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 := by
  classical
  refine (joint (sample seed key extra cache) observe).trans (marginal _ (by positivity) ?_)
  intro S
  have h := direct_bound seed key extra S cache seen fresh
  rw [add_assoc] at h
  refine le_trans ?_ h
  refine div_le_div_of_nonneg_right (Nat.cast_le.mpr (Fintype.card_subtype_mono _ _ ?_))
    (Nat.cast_nonneg _)
  intro w missedValue
  rintro ⟨x,d,left,answer,clean⟩
  exact missedValue ⟨x, by rw [sample, answer]; rfl, clean⟩

end
end SealStark.ChallengeView
