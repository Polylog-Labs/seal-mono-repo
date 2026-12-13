module

public import SealStark.ZetaBridge
public import VCVio.OracleComp.QueryTracking.QueryBound.Simulation

/-! Count earlier guesses in a shared classical oracle experiment.

An adaptive prelude may use private coins and choose the statement and
commitment rule. Only 32-byte refills and possible 96-byte second inputs
use this local budget. A previous call at the selected first prefix is
a separate event. -/

@[expose] public section

namespace SealStark.ZetaHistory

open TraceAlpha LeafCache LeafOracle OracleComp OracleSpec ZetaBridge
open SealPool.OpeningBinding
open AlphaPrefix (digestEquiv)
open DigestRoute (Shared)
open SamplerReply (D)
open LazyDraw (RawCache)
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _

def relevant (q : Wire) : Prop := q.length = 32 ∨ q.length = 96

def charged : Shared.Domain → Prop
  | .inl _ => False
  | .inr q => relevant q

def occupied (cache : RawCache) : Set Wire := {q | relevant q ∧ (cache q).isSome}

theorem write (cache : RawCache) (q : Wire) (d : Digest) :
    (occupied (cache.cacheQuery q d)).encard ≤
      (occupied cache).encard + if relevant q then 1 else 0 := by
  split
  · refine (Set.encard_mono ?_).trans (Set.encard_insert_le _ q)
    rintro x ⟨live,used⟩
    rcases (QueryCache.isSome_cacheQuery_apply_iff _ _).mp used with eq|old
    · exact Set.mem_insert_iff.mpr (.inl eq)
    · exact Set.mem_insert_iff.mpr (.inr ⟨live,old⟩)
  · rename_i dead
    rw [add_zero]
    apply Set.encard_mono
    rintro x ⟨live,used⟩
    exact ⟨live,((QueryCache.isSome_cacheQuery_apply_iff _ _).mp used).resolve_left
      (fun eq => dead (eq ▸ live))⟩

variable {α β : Type}

def run (coins : QueryImpl unifSpec ProbComp) (before : OracleComp Shared α) :
    ProbComp (α × RawCache) :=
  (simulateQ (coins.liftTarget (StateT RawCache ProbComp) + MerkleSpec.randomOracle)
    before).run ∅

theorem count (coins : QueryImpl unifSpec ProbComp) (before : OracleComp Shared α) (Q : ℕ)
    (bound : IsQueryBoundP before charged Q) (p : α × RawCache)
    (hit : p ∈ support (run coins before)) : (occupied p.2).encard ≤ Q := by
  unfold run at hit
  have h := bound.resource_le_add_of_mem_support_run_simulateQ
    (fun c => (occupied c).encard) (fun query cache out atStep => ?_) hit
  · have empty : occupied ∅ = ∅ := by ext; simp [occupied]
    simpa only [empty,Set.encard_empty,zero_add] using h
  cases query with
  | inl i =>
    rw [QueryImpl.add_apply_inl] at atStep
    change out ∈ support ((coins i) >>= fun x => pure (x,cache)) at atStep
    simp only [mem_support_bind_iff,mem_support_pure_iff] at atStep
    obtain ⟨_,_,rfl⟩ := atStep
    simp [charged]
  | inr q =>
    rw [QueryImpl.add_apply_inr,randomOracle.run_eq] at atStep
    cases seen : cache q with
    | none =>
      simp only [seen,mem_support_bind_iff,mem_support_pure_iff] at atStep
      obtain ⟨d,_,rfl⟩ := atStep
      exact write cache q d
    | some d =>
      simp only [seen,mem_support_pure_iff] at atStep
      subst out
      exact le_self_add

/-- Both types of raw input name a digest in their first 32 bytes. -/
private theorem first_word (d : Digest) (roots : ZetaPrefix.Roots) :
    RefillTrace.index (ZetaPrefix.encode (d,roots)) = digestEquiv d := by
  unfold RefillTrace.index
  apply congrArg digestEquiv
  apply Vector.ext
  intro i hi
  have left : i < (wire d.toList).length := by simpa [wire] using hi
  simp only [SamplerReply.unpack,ZetaPrefix.encode,Vector.getElem_ofFn,List.getElem?_append_left left]
  simp [wire,hi]

theorem cover (cache : RawCache) (Q : ℕ) (bound : (occupied cache).encard ≤ Q) :
    ∃ seen targets : Finset D, targets.card + seen.card ≤ Q ∧
      (∀ d ∉ seen, LazyDraw.project cache d = none) ∧
      ∀ (d : Digest) (roots : ZetaPrefix.Roots), digestEquiv d ∉ targets →
        cache (ZetaPrefix.encode (d,roots)) = none := by
  have finite := Set.finite_of_encard_le_coe bound
  let keys := finite.toFinset
  have small : keys.card ≤ Q := by
    rw [finite.encard_eq_coe_toFinset_card] at bound
    exact_mod_cast bound
  let short := fun q : Wire => q.length = 32
  refine ⟨(keys.filter short).image RefillTrace.index,
    (keys.filter (fun q => ¬ short q)).image RefillTrace.index,?_,?_,?_⟩
  · refine (add_le_add Finset.card_image_le Finset.card_image_le).trans ?_
    rw [add_comm,Finset.card_filter_add_card_filter_not]
    exact small
  · intro d free
    have len : (LazyDraw.refill d).length = 32 := by simp [LazyDraw.refill,wire]
    unfold LazyDraw.project
    cases h : cache (LazyDraw.refill d) with
    | none => rfl
    | some v =>
      refine (free (Finset.mem_image.mpr ⟨_,Finset.mem_filter.mpr ⟨?_,len⟩,
        LazyDraw.index_refill d⟩)).elim
      exact finite.mem_toFinset.mpr ⟨.inl len,by simp [h]⟩
  · intro d roots free
    have len := ZetaPrefix.size (d,roots)
    cases h : cache (ZetaPrefix.encode (d,roots)) with
    | none => rfl
    | some v =>
      refine (free (Finset.mem_image.mpr ⟨_,Finset.mem_filter.mpr ⟨?_,?_⟩,
        first_word d roots⟩)).elim
      · exact finite.mem_toFinset.mpr ⟨.inr len,by simp [h]⟩
      · simp [short,len]

/-- All choices may depend on the outcome of the prelude. In addition the
commitment rule may depend on the reply to the first challenge. -/
structure Request (β : Type) where
  profile : Bool
  seed : Seed
  key : AlphaPrefix.Key profile
  commit : TraceZeta.Commit
  next : Observer β

variable (choose : α → Request β) (a z : ℕ)

def repeated (p : α × RawCache) : Prop :=
  (p.2 (AlphaPrefix.encode (choose p.1).seed (choose p.1).key)).isSome

def realStep (p : α × RawCache) : ProbComp β :=
  let req := choose p.1
  real req.seed req.key a z req.commit p.2 req.next

def idealStep (p : α × RawCache) : ProbComp β :=
  let req := choose p.1
  ideal req.seed req.key a z req.commit p.2 req.next

/-- Pay once for guessing a predecessor or revisiting any occupied
refill. Only the refill keys contribute to the two sampling errors. -/
def error (Q a : ℕ) : ℝ :=
  guessCost Q 0 (3+a) + (DigestExperiment.cost Q + DigestExperiment.cost (Q + (2+a)))

theorem step (p : α × RawCache) (Q : ℕ) (bound : (occupied p.2).encard ≤ Q)
    (fresh : ¬ repeated choose p) :
    discreteTVDist (realStep choose a z p) (idealStep choose a z p) ≤ error Q a := by
  obtain ⟨seen,targets,le,away,absent⟩ := cover _ _ bound
  have short : seen.card ≤ Q := by omega
  let req := choose p.1
  have first : p.2 (AlphaPrefix.encode req.seed req.key) = none := by
    simpa [repeated,req] using fresh
  refine (history req.seed req.key a z req.commit p.2 seen targets away first
    (fun r => absent r.digest _) req.next).trans ?_
  refine add_le_add ?_ (add_le_add (DigestExperiment.cost_mono short)
    (DigestExperiment.cost_mono (Nat.add_le_add_right short _)))
  unfold guessCost
  rw [Nat.add_zero]
  gcongr

/-- Arbitrary private coins and earlier raw queries, with no freshness
assumption. The term for an earlier use of the selected first prefix
can be large. The argument makes no claim about this term. -/
theorem adaptive (coins : QueryImpl unifSpec ProbComp) (before : OracleComp Shared α)
    (Q : ℕ) (bound : IsQueryBoundP before charged Q) :
    discreteTVDist (run coins before >>= realStep choose a z)
      (run coins before >>= idealStep choose a z) ≤
      (Pr{let p ← run coins before}[repeated choose p]).toReal + error Q a := by
  have change := switch (run coins before) (repeated choose)
    (realStep choose a z) (idealStep choose a z)
  refine (discreteTVDist.triangle _ _ _).trans (add_le_add change ?_)
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun p hit => ?_
  split
  · rw [discreteTVDist.self]
    unfold error guessCost DigestExperiment.cost
    positivity
  · exact step choose a z p Q (count coins before Q bound p hit) (by assumption)

/-- When the prelude never uses the selected alpha prefix there is
no first-prefix loss. The call budget counts repetitions as well. -/
theorem fresh (coins : QueryImpl unifSpec ProbComp) (before : OracleComp Shared α)
    (Q : ℕ) (bound : IsQueryBoundP before charged Q)
    (first : ∀ p ∈ support (run coins before), ¬ repeated choose p) :
    discreteTVDist (run coins before >>= realStep choose a z)
      (run coins before >>= idealStep choose a z) ≤ error Q a := by
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun p hit => ?_
  exact step choose a z p Q (count coins before Q bound p hit) (first p hit)

theorem local_bound (Q a : ℕ) (budget : Q + (3 + a) ≤ 2^64) :
    error Q a ≤ 1/(2:ℝ)^123 := by
  simpa [error,guessCost,Nat.add_comm] using history_allowance 0 Q a (by omega)

end
end SealStark.ZetaHistory
