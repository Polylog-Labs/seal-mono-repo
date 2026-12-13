module

public import SealStark.ZetaPrefix

/-! Continue the direct trace experiment with the bounded zeta sampler.
The next two commitments can depend on the trace root and the *actual*
first reply. This separates the transcript step from any argument that
the prover can simulate the commitments themselves. -/

@[expose] public section

namespace SealStark.TraceZeta

open TraceAlpha LeafCache LeafOracle OracleComp OracleSpec
open SealPool.OpeningBinding

noncomputable local instance : SampleableType Digest := SampleableType.ofFintype _

abbrev Commit := Digest → Reply → ZetaPrefix.Roots

/-- Absorbing new data discards the spare words of the last digest. The
digest itself, including one returned by a refill, prefixes the new input.
Exhaustion in the first draw stops the transcript before the second. -/
def second (fuel : ℕ) (commit : Commit) (view : View) : OracleComp MerkleSpec (Option Reply) :=
  match view.2 with
  | none => pure none
  | some r => draw fuel (ZetaPrefix.encode (r.digest,commit view.1 r)) []

def pair {c : Bool} (seed : Seed) (k : AlphaPrefix.Key c)
    (a z : ℕ) (commit : Commit) : OracleComp MerkleSpec (Option Reply × Option Reply) := do
  let r ← draw a (AlphaPrefix.encode seed k) []
  Prod.mk r <$> second z commit (k.2,r)

theorem raw_cost {c : Bool} (seed : Seed) (k : AlphaPrefix.Key c) (a z : ℕ) (commit : Commit) :
    IsQueryBoundP (pair seed k a z commit) (fun _ => True) (a + z) := by
  apply isQueryBoundP_bind (AlphaPrefix.raw_cost a _ _)
  intro r _
  rw [isQueryBoundP_map_iff]
  cases r with
  | none => apply isQueryBoundP_pure
  | some r => exact AlphaPrefix.raw_cost _ _ _

private theorem flush_cost (fuel : ℕ) (q : Wire) (pending : List KeccakSampling.Word) :
    IsQueryBoundP (draw fuel q pending) (fun t => t.length = 96)
      (if q.length = 96 then 1 else 0) := by
  induction fuel generalizing q pending with
  | zero => simp [draw]
  | succ n ih =>
    simp only [draw]
    rw [isQueryBoundP_query_bind_iff]
    refine ⟨by split <;> simp_all, fun d => ?_⟩
    split
    · apply isQueryBoundP_pure
    · have h := ih (wire d.toList) (pending ++ words d)
      rw [ite_eq_right (by simp [wire])] at h
      exact h.mono (Nat.zero_le _)

/-- Count every 96-byte input, even if it hits an entry supplied by an
earlier raw query. No refill in either draw can count a second time. -/
theorem zeta_cost {c : Bool} (seed : Seed) (k : AlphaPrefix.Key c) (a z : ℕ) (commit : Commit) :
    IsQueryBoundP (pair seed k a z commit) (fun t => t.length = 96) 1 := by
  have first := flush_cost a (AlphaPrefix.encode seed k) []
  rw [ite_eq_right (by rw [AlphaPrefix.encode, key_length]; cases c <;> decide)] at first
  apply isQueryBoundP_bind (n := 0) (m := 1) first
  intro r _
  rw [isQueryBoundP_map_iff]
  cases r with
  | none => apply isQueryBoundP_pure
  | some r =>
    simp only [second]
    apply (flush_cost _ _ _).mono
    split <;> decide

theorem second_delays {c : Bool} (fuel : ℕ) (commit : Commit) (view : View)
    (key : Fin (count c) → Wire) (inj : Function.Injective key)
    (lengths : ∀ i, (key i).length = traceBytes c) (labels : Labels c) :
    DelaysInstall (install (count c) key labels) (second fuel commit view) := by
  unfold second
  split
  · intro cache; simp
  · have long (i) : 672 < (key i).length := by rw [lengths]; cases c <;> decide
    apply draw_delays key inj labels long
    rw [ZetaPrefix.size]
    decide

abbrev Prefix := View × Option Reply

/-- Compute both draws before installing any private trace-leaf keys. -/
noncomputable def simulator {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (a z : ℕ) (commit : Commit) (cache : MerkleSpec.QueryCache) :
    ProbComp (Prefix × Labels c × MerkleSpec.QueryCache) := do
  let (v,labels,base) ← TraceAlpha.simulator seed pv a cache
  let (r,after) ← (simulateQ MerkleSpec.randomOracle (second z commit v)).run base
  return ((v,r),labels,after)

/-- The continuation sees the same joint reply and cache, including
arbitrary hits on prior queries, failed draws and shared refill keys.
Resuming it still requires installing the private leaf table. -/
theorem fresh_pair {X : Type} {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (a z : ℕ) (commit : Commit)
    (key : Fin (count c) → Wire) (inj : Function.Injective key)
    (lengths : ∀ i, (key i).length = traceBytes c)
    (cache : MerkleSpec.QueryCache) (fresh : ∀ i, cache (key i) = none)
    (next : Prefix → Labels c → OracleComp MerkleSpec X) :
    (simulateQ MerkleSpec.randomOracle (do
      let labels ← Fin.mOfFn (count c) fun i => (liftM (MerkleSpec.query (key i)) : OracleComp MerkleSpec Digest)
      let view ← stage seed pv a labels
      let r ← second z commit view
      next (view,r) labels)).run cache =
    (do let (p,labels,base) ← simulator seed pv a z commit cache
        (simulateQ MerkleSpec.randomOracle (next p labels)).run
          (install (count c) key labels base)) := by
  rw [fresh_stage seed pv a key inj lengths cache fresh
    (fun view labels => second z commit view >>= fun r => next (view,r) labels)]
  simp only [simulator, bind_assoc, pure_bind]
  apply bind_congr
  rintro ⟨view,labels,base⟩
  simp only [simulateQ_bind, StateT.run_bind,
    second_delays z commit view key inj lengths labels base, bind_assoc, pure_bind]

/-- The transcript used in the leaf experiment and the one run on proof
fixtures agree exactly once the tree supplies its trace root. -/
theorem from_root {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (a z : ℕ) (commit : Commit) (labels : Labels c) :
    (do let v ← stage seed pv a labels
        let r ← second z commit v
        pure (v,r)) =
    (do let root ← rootM labels (full (VerifierMul.directLeaves c).logLde id)
        let (ra,rz) ← pair seed (c := c) (pv,root) a z commit
        pure ((root,ra),rz) : OracleComp MerkleSpec Prefix) := by
  simp only [stage,pair,AlphaPrefix.encode,map_eq_bind_pure_comp,Function.comp_def,bind_assoc,pure_bind]

/-- Project to the observable draws, discarding the private installation.
The right-hand side uses only the statement, prior cache, public parameters
and the supplied rule for the two later commitments. -/
theorem public_view {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (a z : ℕ) (commit : Commit)
    (key : Fin (count c) → Wire) (inj : Function.Injective key)
    (lengths : ∀ i, (key i).length = traceBytes c)
    (cache : MerkleSpec.QueryCache) (fresh : ∀ i, cache (key i) = none) :
    (do let (p,_) ← (simulateQ MerkleSpec.randomOracle (do
          let labels ← Fin.mOfFn (count c) fun i => (liftM (MerkleSpec.query (key i)) : OracleComp MerkleSpec Digest)
          let v ← stage seed pv a labels
          let r ← second z commit v
          pure (v,r))).run cache
        pure p : ProbComp Prefix) =
    (do let (p,_) ← simulator seed pv a z commit cache
        pure p) := by
  have h := fresh_pair seed pv a z commit key inj lengths cache fresh (fun p _ => pure p)
  have proj := congrArg (fun m : ProbComp (Prefix × MerkleSpec.QueryCache) =>
    m >>= fun t => pure t.1) h
  simpa [bind_assoc] using proj

end SealStark.TraceZeta
