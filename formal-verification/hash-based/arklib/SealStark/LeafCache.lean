module

public import SealStark.LeafOracle
public import VCVio.OracleComp.QueryTracking.RandomOracle.FinMOfFn

/-! Lazy oracle sampling for a commitment, including the cache carried into
subsequent calls to the same oracle. -/

@[expose] public section

namespace SealStark.LeafCache

open OracleComp OracleSpec

def install {A D : Type} [DecidableEq A] : (n : ℕ) → (Fin n → A) → (Fin n → D) →
    (A →ₒ D).QueryCache → (A →ₒ D).QueryCache
  | 0, _, _, cache => cache
  | n+1, key, label, cache =>
    install n (fun i => key i.succ) (fun i => label i.succ) (cache.cacheQuery (key 0) (label 0))

private theorem install_away {A D : Type} [DecidableEq A] (n : ℕ)
    (key : Fin n → A) (label : Fin n → D) (cache : (A →ₒ D).QueryCache) (q : A)
    (away : ∀ i, key i ≠ q) : install n key label cache q = cache q := by
  induction n generalizing cache with
  | zero => rfl
  | succ n ih =>
    rw [install, ih _ _ _ (fun i => away i.succ), QueryCache.cacheQuery_of_ne _ _ (away 0).symm]

private theorem install_at {A D : Type} [DecidableEq A] (n : ℕ)
    (key : Fin n → A) (inj : Function.Injective key) (label : Fin n → D)
    (cache : (A →ₒ D).QueryCache) (i : Fin n) :
    install n key label cache (key i) = some (label i) := by
  induction n generalizing cache with
  | zero => exact i.elim0
  | succ n ih =>
    refine Fin.cases ?_ (fun j => ?_) i
    · rw [install, install_away _ _ _ _ _ (fun j e => Fin.succ_ne_zero j (inj e)),
        QueryCache.cacheQuery_self]
    · exact ih _ (fun _ _ e => Fin.succ_injective n (inj e)) _ _ j

/-- Completing the cached lazy oracle with a fixed answer table gives
precisely the programmed oracle used by the Merkle and guessing theorems. -/
theorem complete_install {A D : Type} [DecidableEq A] (n : ℕ) (key : Fin n → A)
    (inj : Function.Injective key) (label : Fin n → D) (cache : (A →ₒ D).QueryCache) (base : A → D) :
    (fun q => (install n key label cache q).getD (base q)) =
      LeafOracle.program key label (fun q => (cache q).getD (base q)) := by
  classical
  funext q
  by_cases hit : ∃ i, key i = q
  · obtain ⟨i,rfl⟩ := hit
    rw [install_at _ _ inj, LeafOracle.program_at _ inj]
    rfl
  · rw [install_away _ _ _ _ _ (not_exists.mp hit), LeafOracle.program_away _ _ _ _ (not_exists.mp hit)]

/-- Fresh, distinct inputs return independent labels. Unlike a statement
about the answers alone, this equality includes arbitrary subsequent oracle
queries as well as the final shared cache. The address type may be infinite. -/
theorem fresh_commit {A D X : Type} [DecidableEq A] [SampleableType D]
    (n : ℕ) (key : Fin n → A) (inj : Function.Injective key)
    (cache : (A →ₒ D).QueryCache) (fresh : ∀ i, cache (key i) = none)
    (next : (Fin n → D) → OracleComp (A →ₒ D) X) :
    (simulateQ (randomOracle (spec := A →ₒ D)) (do
      let labels ← Fin.mOfFn n fun i => (liftM ((A →ₒ D).query (key i)) : OracleComp (A →ₒ D) D)
      next labels)).run cache =
    (do let labels ← Fin.mOfFn n (fun _ => ($ᵗ D))
        (simulateQ (randomOracle (spec := A →ₒ D)) (next labels)).run (install n key labels cache)) := by
  induction n generalizing cache with
  | zero => simp [install]
  | succ n ih =>
    simp only [Fin.mOfFn, bind_assoc, pure_bind]
    rw [simulateQ_bind, StateT.run_bind, simulateQ_spec_query, randomOracle.run_eq, fresh 0]
    simp only [bind_assoc, pure_bind]
    apply bind_congr
    intro response
    have tail : Function.Injective (fun i : Fin n => key i.succ) :=
      fun _ _ e => Fin.succ_injective _ (inj e)
    have unused (i : Fin n) : (cache.cacheQuery (key 0) response) (key i.succ) = none := by
      rw [OracleSpec.QueryCache.cacheQuery_of_ne]
      · exact fresh i.succ
      · exact fun e => Fin.succ_ne_zero i (inj e)
    simpa [install, Function.comp_def, bind_assoc] using
      ih (fun i => key i.succ) tail (cache.cacheQuery (key 0) response) unused
        (fun rest => next (Fin.cons response rest))

open LeafOracle SealPool.OpeningBinding

noncomputable local instance : SampleableType Digest := SampleableType.ofFintype _

private theorem install_update {A D : Type} [DecidableEq A] (n : ℕ) (key : Fin n → A)
    (inj : Function.Injective key) (label : Fin n → D) (cache : (A →ₒ D).QueryCache)
    (q : A) (away : ∀ i, key i ≠ q) (v : D) :
    (install n key label cache).cacheQuery q v = install n key label (cache.cacheQuery q v) := by
  apply QueryCache.ext
  intro p
  by_cases hit : ∃ i, key i = p
  · obtain ⟨i,rfl⟩ := hit
    rw [QueryCache.cacheQuery_of_ne _ _ (away i), install_at _ _ inj, install_at _ _ inj]
  · rw [install_away _ _ _ _ _ (not_exists.mp hit)]
    by_cases same : p = q
    · subst p
      simp only [QueryCache.cacheQuery_self]
    · rw [QueryCache.cacheQuery_of_ne _ _ same, QueryCache.cacheQuery_of_ne _ _ same,
        install_away _ _ _ _ _ (not_exists.mp hit)]

abbrev MerkleSpec := Wire →ₒ Digest

/-- Compute a root from supplied leaf digests by querying the shared oracle
at the actual 64-byte internal-node preimages, bottom-up and left-to-right. -/
def rootM {I : Type} (label : I → Digest) : LeafOracle.Tree I → OracleComp MerkleSpec Digest
  | .leaf i => pure (label i)
  | .node l r => do
    let a ← rootM label l
    let b ← rootM label r
    liftM (MerkleSpec.query (wire (parentInput 0 a b)))

/-- Installing the leaf table can wait until this computation returns. -/
def DelaysInstall {X : Type} (put : MerkleSpec.QueryCache → MerkleSpec.QueryCache)
    (oa : OracleComp MerkleSpec X) : Prop := ∀ cache,
  (simulateQ (randomOracle (spec := MerkleSpec)) oa).run (put cache) =
    (do let (x,cache') ← (simulateQ (randomOracle (spec := MerkleSpec)) oa).run cache
        pure (x,put cache'))

theorem delays_bind {X Y : Type} (put : MerkleSpec.QueryCache → MerkleSpec.QueryCache)
    (m : OracleComp MerkleSpec X) (f : X → OracleComp MerkleSpec Y)
    (hm : DelaysInstall put m) (hf : ∀ x, DelaysInstall put (f x)) :
    DelaysInstall put (m >>= f) := by
  intro cache
  simp only [simulateQ_bind,StateT.run_bind,hm cache,bind_assoc,pure_bind]
  apply bind_congr
  rintro ⟨x,c⟩
  exact hf x c

/-- Repeat queries and prior hits away from the pending leaves are allowed. -/
theorem delays_query (n : ℕ) (key : Fin n → Wire) (inj : Function.Injective key)
    (label : Fin n → Digest) (q : Wire) (away : ∀ i, key i ≠ q) :
    DelaysInstall (install n key label) (liftM (MerkleSpec.query q) : OracleComp MerkleSpec Digest) := by
  intro c
  simp only [simulateQ_spec_query]
  change (MerkleSpec.randomOracle q).run (install n key label c) =
    ((MerkleSpec.randomOracle q).run c >>= fun pair => pure (pair.1,install n key label pair.2))
  rw [randomOracle.run_eq, randomOracle.run_eq, install_away n key label c q away]
  cases h : c q with
  | some v => simp
  | none => simp [install_update n key inj label c q away]

theorem root_delays (n : ℕ) (key : Fin n → Wire) (inj : Function.Injective key)
    (separate : ∀ i, (key i).length ≠ 64) (label : Fin n → Digest) (tree : LeafOracle.Tree (Fin n)) :
    DelaysInstall (install n key label) (rootM label tree) := by
  induction tree with
  | leaf i => intro c; simp [rootM]
  | node l r hl hr =>
    apply delays_bind _ _ _ hl
    intro a
    apply delays_bind _ _ _ hr
    intro b
    let q := wire (parentInput 0 a b)
    have away (i) : key i ≠ q := fun eq => separate i
      ((congrArg List.length eq).trans (by simp [q,wire,parentInput]))
    exact delays_query n key inj label q away

/-- Exact simulation of a fresh fixed commitment stage, including its public
root and all subsequent queries. The reference computes the root before it
installs the leaf values. Only the continuation receives the programmed cache. -/
theorem fresh_root {X : Type} (c : Bool) (n : ℕ) (row : Fin n → Wire)
    (salts : Fin n → SaltQueries.Salt)
    (inj : Function.Injective (fun i => row i ++ SaltQueries.saltBytes (salts i)))
    (lengths : ∀ i, (row i ++ SaltQueries.saltBytes (salts i)).length ∈ sizes c)
    (cache : MerkleSpec.QueryCache) (fresh : ∀ i, cache (row i ++ SaltQueries.saltBytes (salts i)) = none)
    (tree : LeafOracle.Tree (Fin n)) (next : Digest → (Fin n → Digest) → OracleComp MerkleSpec X) :
    let key := fun i => row i ++ SaltQueries.saltBytes (salts i)
    (simulateQ (randomOracle (spec := MerkleSpec)) (do
      let labels ← Fin.mOfFn n fun i => (liftM (MerkleSpec.query (key i)) : OracleComp MerkleSpec Digest)
      let root ← rootM labels tree
      next root labels)).run cache =
    (do let labels ← Fin.mOfFn n (fun _ => ($ᵗ Digest))
        let (root,base) ← (simulateQ (randomOracle (spec := MerkleSpec)) (rootM labels tree)).run cache
        (simulateQ (randomOracle (spec := MerkleSpec)) (next root labels)).run (install n key labels base)) := by
  intro key
  have sep (i) : (key i).length ≠ 64 := fun eq => sizes_separate c (eq ▸ lengths i)
  rw [fresh_commit n key inj cache fresh (fun labels => rootM labels tree >>= (fun r => next r labels))]
  apply bind_congr
  intro labels
  simp only [simulateQ_bind,StateT.run_bind,root_delays n key inj sep labels tree cache,
    bind_assoc,pure_bind]

end SealStark.LeafCache
