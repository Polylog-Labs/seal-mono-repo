module

public import SealStark.TraceObserver
public import VCVio.OracleComp.QueryTracking.QueryBound.Simulation

/-! Count distinct trace-sized requests on the reference path.
Digest refills and calls made by the tree or the transcript do not
consume this budget. Repeated requests may still be charged. -/

@[expose] public section

namespace SealStark.TraceObserver

open TraceAlpha LeafCache LeafOracle OracleComp OracleSpec
open SealPool.OpeningBinding
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _

variable {β : Type} {c : Bool}

def occupied (c : Bool) (cache : MerkleSpec.QueryCache) : Set Wire :=
  {q | q.length = traceBytes c ∧ (cache q).isSome}

private theorem root_cost {I : Type} (c : Bool) (labels : I → Digest) (tree : LeafOracle.Tree I) :
    IsQueryBoundP (rootM labels tree) (fun q => q.length = traceBytes c) 0 := by
  induction tree with
  | leaf i => simp [rootM]
  | node l r hl hr =>
    apply isQueryBoundP_bind (n := 0) (m := 0) hl
    intro a _
    apply isQueryBoundP_bind (n := 0) (m := 0) hr
    intro b _
    rw [isQueryBoundP_query_iff]
    simp [wire,parentInput,traceBytes]
    split <;> decide

private theorem draw_cost (c : Bool) (fuel : ℕ) (q : Wire) (short : q.length ≤ 672)
    (pending : List KeccakSampling.Word) :
    IsQueryBoundP (draw fuel q pending) (fun t => t.length = traceBytes c) 0 := by
  induction fuel generalizing q pending with
  | zero => simp [draw]
  | succ n ih =>
    simp only [draw]
    rw [isQueryBoundP_query_bind_iff]
    have away : q.length ≠ traceBytes c := by unfold traceBytes; split <;> omega
    refine ⟨by simp [away], fun d => ?_⟩
    split
    · apply isQueryBoundP_pure
    · simpa only [away,ite_false,Nat.sub_zero] using ih (wire d.toList) (by simp [wire]) (pending ++ words d)

theorem write (c : Bool) (q : Wire) (s : MerkleSpec.QueryCache)
    (out : Digest × MerkleSpec.QueryCache)
    (h : out ∈ support ((MerkleSpec.randomOracle q).run s)) :
    (occupied c out.2).encard ≤ (occupied c s).encard +
      if q.length = traceBytes c then 1 else 0 := by
  rw [randomOracle.run_eq] at h
  cases seen : s q with
  | some d =>
    simp only [seen,mem_support_pure_iff] at h
    subst out
    exact le_self_add
  | none =>
    simp only [seen,mem_support_bind_iff,mem_support_pure_iff] at h
    obtain ⟨d,_,rfl⟩ := h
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

private theorem growth (cache : MerkleSpec.QueryCache) (client : OracleComp MerkleSpec β)
    (Q : ℕ) (bound : IsQueryBoundP client (fun q => q.length = traceBytes c) Q)
    (p : β × MerkleSpec.QueryCache)
    (hit : p ∈ support ((simulateQ MerkleSpec.randomOracle client).run cache)) :
    (occupied c p.2).encard ≤ (occupied c cache).encard + Q := by
  refine bound.resource_le_add_of_mem_support_run_simulateQ
    (fun s => (occupied c s).encard) (write c) hit

variable (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
  (a z : ℕ) (commit : TraceZeta.Commit) (cache : MerkleSpec.QueryCache)
  (next : TraceZeta.Prefix → Labels c → OracleComp MerkleSpec β)

theorem stage_budget (labels : Labels c) :
    IsQueryBoundP (stage seed pv a labels) (fun q => q.length = traceBytes c) 0 := by
  apply isQueryBoundP_bind (n := 0) (m := 0) (root_cost c _ _)
  intro root _
  have short : (firstKey seed pv root).length ≤ 672 := by rw [key_length]; split <;> decide
  apply isQueryBoundP_bind (n := 0) (m := 0) (draw_cost c _ _ short _)
  exact fun _ _ => isQueryBoundP_pure _ _ _

theorem second_budget (view : View) : IsQueryBoundP (TraceZeta.second z commit view)
    (fun q => q.length = traceBytes c) 0 := by
  unfold TraceZeta.second
  split
  · apply isQueryBoundP_pure
  · apply draw_cost
    rw [ZetaPrefix.size]
    decide

/-- Bound the final cache from the initial cache and the observer's
query budget. The observer can base its calls on the entire prefix. -/
theorem reference_budget (Q : ℕ)
    (bound : ∀ p labels, IsQueryBoundP (next p labels) (fun q => q.length = traceBytes c) Q)
    (out : β × MerkleSpec.QueryCache)
    (hit : out ∈ support (reference seed pv a z commit cache next)) :
    (occupied c out.2).encard ≤ (occupied c cache).encard + Q := by
  simp only [reference,TraceZeta.simulator,TraceAlpha.simulator,bind_assoc,pure_bind,
    mem_support_bind_iff] at hit
  obtain ⟨labels,_,⟨view,mid⟩,h₁,⟨r,last⟩,h₂,h₃⟩ := hit
  have first := stage_budget seed pv a labels
  have second := second_budget (c := c) z commit view
  have h := growth mid _ _ second (_,last) h₂
  have g := growth cache _ _ first (_,mid) h₁
  simp only [Nat.cast_zero,add_zero] at h g
  exact (growth last _ _ (bound (view,r) labels) out h₃).trans (add_le_add_left (h.trans g) _)

end

end SealStark.TraceObserver
