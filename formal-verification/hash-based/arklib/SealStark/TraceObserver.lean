module

public import SealStark.ZetaBridge

/-! Adaptive access to the same byte oracle after the trace root and
the first two bounded draws. The observer can see every leaf digest,
but the reference execution never receives the private leaf preimages. -/

@[expose] public section

namespace SealStark.TraceObserver

open TraceAlpha LeafCache LeafOracle OracleComp OracleSpec
open SealPool.OpeningBinding
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _

variable {β : Type} {n : ℕ}

private theorem written (q t : Wire) (cache : MerkleSpec.QueryCache)
    (seen : q = t ∨ (cache q).isSome) :
    ∀ p ∈ support ((MerkleSpec.randomOracle t).run cache), (p.2 q).isSome := by
  intro p h
  rw [randomOracle.run_eq] at h
  cases old : cache t with
  | none =>
    simp only [old,mem_support_bind_iff,mem_support_pure_iff] at h
    obtain ⟨_,_,rfl⟩ := h
    exact (QueryCache.isSome_cacheQuery_apply_iff _ _).mpr seen
  | some d =>
    simp only [old,mem_support_pure_iff] at h
    subst p
    rcases seen with rfl | prior
    · simp [old]
    · exact prior

theorem persists (q : Wire) (client : OracleComp MerkleSpec β)
    (cache : MerkleSpec.QueryCache) (seen : (cache q).isSome) :
    ∀ p ∈ support ((simulateQ MerkleSpec.randomOracle client).run cache), (p.2 q).isSome := by
  induction client using OracleComp.inductionOn generalizing cache with
  | pure x => simp [seen]
  | query_bind t next ih =>
    simp only [simulateQ_bind,StateT.run_bind,simulateQ_spec_query,mem_support_bind_iff]
    rintro p ⟨⟨d,c⟩,h,h'⟩
    exact ih d c (written q t cache (.inr seen) (d,c) h) p h'

def output (client : OracleComp MerkleSpec β) (cache : MerkleSpec.QueryCache) : ProbComp β := do
  let (x,_) ← (simulateQ MerkleSpec.randomOracle client).run cache
  pure x

def touched (key : Fin n → Wire) (cache : MerkleSpec.QueryCache) : Prop :=
  ∃ i, (cache (key i)).isSome

/-- Until a request hits the installed table, both runs use the same
answer and update the same public cache. The event is measured solely
on the run without the table. Earlier hits are counted conservatively. -/
theorem forget (key : Fin n → Wire) (inj : Function.Injective key)
    (labels : Fin n → Digest) (client : OracleComp MerkleSpec β) (cache : MerkleSpec.QueryCache) :
    ENNReal.ofReal (discreteTVDist (output client (install n key labels cache))
      (output client cache)) ≤
    Pr{let p ← (simulateQ MerkleSpec.randomOracle client).run cache}[touched key p.2] := by
  induction client using OracleComp.inductionOn generalizing cache with
  | pure x => simp [output,discreteTVDist.self]
  | query_bind t next ih =>
    by_cases hit : ∃ i, key i = t
    · rw [prEvent_eq_one_of_forall_mem_support _ _ ?_]
      · simpa using ENNReal.ofReal_le_ofReal (discreteTVDist.le_one _ _)
      obtain ⟨i,hi⟩ := hit
      simp only [simulateQ_bind,StateT.run_bind,simulateQ_spec_query,mem_support_bind_iff]
      rintro p ⟨⟨d,c⟩,h,h'⟩
      exact ⟨i,persists _ (next d) c (written _ t cache (.inl hi) (d,c) h) p h'⟩
    · unfold output
      simp only [simulateQ_bind,StateT.run_bind,
        delays_query n key inj labels t (not_exists.mp hit) cache,bind_assoc,pure_bind]
      simp only [simulateQ_spec_query]
      exact discreteTVDist.ofReal_bind_bind_le_prEvent
        ((MerkleSpec.randomOracle t).run cache)
        (fun p => output (next p.1) (install n key labels p.2))
        (fun p => output (next p.1) p.2)
        (fun p => (simulateQ MerkleSpec.randomOracle (next p.1)).run p.2)
        (fun p => touched key p.2) (fun p => ih p.1 p.2)

variable {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
  (a z : ℕ) (commit : TraceZeta.Commit) (cache : MerkleSpec.QueryCache)
  (next : TraceZeta.Prefix → Labels c → OracleComp MerkleSpec β)

/-- The observer's output in the real leaf experiment. Its private
state includes the byte cache for all trace and transcript queries. -/
def actual (key : Fin (count c) → Wire) : ProbComp β :=
  output (do
    let labels ← Fin.mOfFn (count c) fun i =>
      (liftM (MerkleSpec.query (key i)) : OracleComp MerkleSpec Digest)
    let view ← stage seed pv a labels
    let r ← TraceZeta.second z commit view
    next (view,r) labels) cache

/-- The reference samples the labels, computes the Merkle root and
challenges and answers follow-up calls with the same lazy oracle.
Only the first component is released. The cache measures guesses. -/
def reference : ProbComp (β × MerkleSpec.QueryCache) := do
  let (p,labels,base) ← TraceZeta.simulator seed pv a z commit cache
  (simulateQ MerkleSpec.randomOracle (next p labels)).run base

def simulated : ProbComp β := do
  let (x,_) ← reference seed pv a z commit cache next
  pure x

/-- Fresh distinct leaf preimages can be erased from the reference
execution, including during adaptive observation of the two draws. -/
theorem fresh (key : Fin (count c) → Wire) (inj : Function.Injective key)
    (lengths : ∀ i, (key i).length = traceBytes c) (miss : ∀ i, cache (key i) = none) :
    ENNReal.ofReal (discreteTVDist (actual seed pv a z commit cache next key)
      (simulated seed pv a z commit cache next)) ≤
    Pr{let p ← reference seed pv a z commit cache next}[touched key p.2] := by
  unfold actual output simulated reference
  rw [TraceZeta.fresh_pair seed pv a z commit key inj lengths cache miss next]
  simp only [bind_assoc]
  exact discreteTVDist.ofReal_bind_bind_le_prEvent
    (TraceZeta.simulator seed pv a z commit cache)
    (fun p => output (next p.1 p.2.1) (install _ key p.2.1 p.2.2))
    (fun p => output (next p.1 p.2.1) p.2.2)
    (fun p => (simulateQ MerkleSpec.randomOracle (next p.1 p.2.1)).run p.2.2)
    (fun p => touched key p.2) (fun p => forget key inj p.2.1 (next p.1 p.2.1) p.2.2)

end

end SealStark.TraceObserver
