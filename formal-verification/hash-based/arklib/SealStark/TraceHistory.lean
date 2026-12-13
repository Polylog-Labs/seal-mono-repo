module

public import SealStark.TracePrivacy
public import SealStark.ZetaHistory

/-! An observer can request arbitrary bytes before the trace is made.
This prelude runs on the same lazy oracle used by both experiments. -/

@[expose] public section

namespace SealStark.TraceObserver

open TraceAlpha LeafCache LeafOracle KoalaBear OracleComp OracleSpec
open DigestRoute (Shared)
open SealPool.OpeningBinding
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _

variable {α β : Type} {c : Bool}

def charged (c : Bool) : Shared.Domain → Prop
  | .inl _ => False
  | .inr q => q.length = traceBytes c

/-- A prelude with private coins may choose its requests adaptively.
Only raw calls of the right length count towards the earlier budget. -/
theorem prior_budget (coins : QueryImpl unifSpec ProbComp) (before : OracleComp Shared α)
    (P : ℕ) (bound : IsQueryBoundP before (charged c) P) (p : α × MerkleSpec.QueryCache)
    (hit : p ∈ support (ZetaHistory.run coins before)) : (occupied c p.2).encard ≤ P := by
  unfold ZetaHistory.run at hit
  have h := bound.resource_le_add_of_mem_support_run_simulateQ
    (fun s => (occupied c s).encard) (fun query cache out atStep => ?_) hit
  · have empty : occupied c ∅ = ∅ := by ext; simp [occupied]
    simpa only [empty,Set.encard_empty,zero_add] using h
  cases query with
  | inl i =>
    rw [QueryImpl.add_apply_inl] at atStep
    change out ∈ support ((coins i) >>= fun x => pure (x,cache)) at atStep
    simp only [mem_support_bind_iff,mem_support_pure_iff] at atStep
    obtain ⟨_,_,rfl⟩ := atStep
    simp [charged]
  | inr q =>
    rw [QueryImpl.add_apply_inr] at atStep
    by_cases paid : q.length = traceBytes c <;>
      simpa only [charged,paid,ite_true,ite_false] using write c q cache out atStep

/-- The prelude selects public parameters and private rows. The observer
and the rule producing later roots cannot read the new hidden salts.
Rows may depend on all of them. The size includes the 20-byte suffix. -/
structure Request (c : Bool) (β : Type) where
  seed : Seed
  pv : Fin (publicCount c) → FieldWord
  commit : TraceZeta.Commit
  next : TraceZeta.Prefix → Labels c → OracleComp MerkleSpec β
  row : Rows (count c)
  lengths : ∀ x i, (row x i).length + 20 = traceBytes c

variable (choose : α → Request c β) (a z : ℕ)

def realStep (p : α × MerkleSpec.QueryCache) : ProbComp β :=
  let req := choose p.1
  salted req.seed req.pv a z req.commit p.2 req.next req.row

def idealStep (p : α × MerkleSpec.QueryCache) : ProbComp β :=
  let req := choose p.1
  simulated req.seed req.pv a z req.commit p.2 req.next

/-- Both sides use the actual bounded draws. No independence between
digest calls, upper bound on their fuel or freshness of their inputs is
needed for this comparison. -/
theorem adaptive (coins : QueryImpl unifSpec ProbComp) (before : OracleComp Shared α)
    (P Q : ℕ) (prior : IsQueryBoundP before (charged c) P)
    (later : ∀ u p labels,
      IsQueryBoundP ((choose u).next p labels) (fun q => q.length = traceBytes c) Q) :
    discreteTVDist (ZetaHistory.run coins before >>= realStep choose a z)
      (ZetaHistory.run coins before >>= idealStep choose a z) ≤ (cost (count c) (P+Q)).toReal := by
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun p hit => ?_
  have finite : cost (count c) (P+Q) ≠ ∞ := by
    unfold cost
    apply ENNReal.div_ne_top (by finiteness)
    exact_mod_cast (show fieldSize ^ 5 ≠ 0 by decide)
  apply (ENNReal.ofReal_le_iff_le_toReal finite).mp
  let req := choose p.1
  have lengths (x i) : (keys req.row x i).length = traceBytes c := by
    simpa only [keys,List.length_append,SaltQueries.saltBytes,List.length_ofFn] using req.lengths x i
  exact privacy req.seed req.pv a z req.commit p.2 req.next req.row lengths P Q
    (prior_budget coins before P prior p hit) (later p.1)

/-- A local bound for the trace term alone, with up to 2^64 earlier
and later trace-sized requests combined. -/
theorem local_bound (c : Bool) (Q : ℕ) (budget : Q ≤ 2^64) :
    (cost (count c) Q).toReal ≤ 1 / (2 : ℝ)^(if c then 70 else 71 : ℕ) := by
  have cap : ((count c).choose 2 + count c * Q) * 2^(if c then 70 else 71 : ℕ)
      ≤ fieldSize ^ 5 := by
    refine (Nat.mul_le_mul_right _ (Nat.add_le_add_left (Nat.mul_le_mul_left (count c) budget) _)).trans ?_
    cases c <;> simp only [Nat.choose_two_right] <;> decide
  rw [cost,ENNReal.toReal_div,ENNReal.toReal_natCast,ENNReal.toReal_natCast,
    div_le_div_iff₀ (by positivity) (by positivity),one_mul]
  exact_mod_cast cap

end

end SealStark.TraceObserver
