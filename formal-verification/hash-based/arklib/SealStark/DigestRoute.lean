module

public import SealStark.AlphaPrefix
public import VCVio.OracleComp.QueryTracking.RandomOracle.RoutingLens

/-! Separate the two direct first-challenge namespaces from all other calls
to the shared digest oracle. A client may adapt its next query to earlier
replies. Keys may already be present before a proof starts. -/

@[expose] public section

namespace SealStark.DigestRoute

open TraceAlpha AlphaPrefix LeafCache LeafOracle OracleComp OracleSpec
open SealPool.OpeningBinding

noncomputable local instance : SampleableType Digest := SampleableType.ofFintype _

abbrev Seeds := Bool → Seed
abbrev Slot := (Key false ⊕ Key true) ⊕ Wire
abbrev Spec := Slot →ₒ Digest

def slot (seeds : Seeds) (q : Wire) : Slot :=
  match decode false (seeds false) q with
  | some k => .inl (.inl k)
  | none =>
    match decode true (seeds true) q with
    | some k => .inl (.inr k)
    | none => .inr q

def bytes (seeds : Seeds) : Slot → Wire
  | .inl (.inl k) => encode (seeds false) k
  | .inl (.inr k) => encode (seeds true) k
  | .inr q => q

theorem transact (seeds : Seeds) (k : Key false) :
    slot seeds (encode (seeds false) k) = .inl (.inl k) := by
  simp [slot, (decode_iff _ _ k).mpr rfl]

theorem consolidate (seeds : Seeds) (k : Key true) :
    slot seeds (encode (seeds true) k) = .inl (.inr k) := by
  have miss : decode false (seeds false) (encode (seeds true) k) = none :=
    different_profile (seeds true) (seeds false) k
  simp [slot, miss, (decode_iff _ _ k).mpr rfl]

theorem other (seeds : Seeds) (c : Bool) (q : Wire)
    (len : q.length = 32 ∨ q.length = 64 ∨ q.length ∈ sizes c) :
    slot seeds q = .inr q := by
  simp [slot, not_merkle_or_refill false c _ _ len, not_merkle_or_refill true c _ _ len]

theorem left_inverse (seeds : Seeds) : Function.LeftInverse (bytes seeds) (slot seeds) := by
  intro q
  unfold slot
  split
  · exact (decode_iff _ _ _).mp (by assumption)
  · split
    · exact (decode_iff _ _ _).mp (by assumption)
    · rfl

/-- No duplicate entries in the ambient component. A raw query for an
alpha prefix is served from its typed slot, regardless of who asked first. -/
def partition (seeds : Seeds) (cache : MerkleSpec.QueryCache) : Spec.QueryCache :=
  QueryCache.ofFn fun s =>
    if slot seeds (bytes seeds s) = s then cache (bytes seeds s) else none

def recover (seeds : Seeds) (cache : Spec.QueryCache) : MerkleSpec.QueryCache :=
  QueryCache.ofFn fun q => cache (slot seeds q)

theorem at_slot (seeds : Seeds) (cache : MerkleSpec.QueryCache) (q : Wire) :
    partition seeds cache (slot seeds q) = cache q := by
  change (if slot seeds (bytes seeds (slot seeds q)) = slot seeds q
    then cache (bytes seeds (slot seeds q)) else none) = cache q
  have inv : bytes seeds (slot seeds q) = q := left_inverse seeds q
  rw [inv, ite_eq_left rfl]

theorem restore (seeds : Seeds) (cache : MerkleSpec.QueryCache) :
    recover seeds (partition seeds cache) = cache := by
  apply QueryCache.ext
  exact at_slot seeds cache

theorem no_copy (seeds : Seeds) (cache : MerkleSpec.QueryCache) (q : Wire)
    (typed : (slot seeds q).isLeft = true) :
    partition seeds cache (.inr q) = none := by
  have miss : slot seeds q ≠ .inr q := fun e => by simp [e] at typed
  simp [partition, bytes, miss]

theorem update (seeds : Seeds) (cache : MerkleSpec.QueryCache) (q : Wire) (d : Digest) :
    partition seeds (cache.cacheQuery q d) =
      (partition seeds cache).cacheQuery (slot seeds q) d := by
  apply QueryCache.ext
  intro s
  by_cases same : s = slot seeds q
  · subst s
    simp [at_slot]
  rw [QueryCache.cacheQuery_of_ne _ _ same]
  by_cases valid : slot seeds (bytes seeds s) = s
  · have away : bytes seeds s ≠ q := fun e => same (valid.symm.trans (congrArg _ e))
    simp [partition, valid, QueryCache.cacheQuery_of_ne _ _ away]
  · simp [partition, valid]

def route {X : Type} (seeds : Seeds) (client : OracleComp MerkleSpec X) :
    OracleComp Spec X := RandomOracleRouting.route (slot seeds) client

/-- Exact equality of the joint law, including the state left for any
continuation. No independence condition is imposed on the initial cache. -/
theorem adaptive {X : Type} (seeds : Seeds) (client : OracleComp MerkleSpec X)
    (cache : MerkleSpec.QueryCache) :
    Prod.map id (partition seeds) <$> (simulateQ MerkleSpec.randomOracle client).run cache =
      (simulateQ Spec.randomOracle (route seeds client)).run (partition seeds cache) := by
  unfold route RandomOracleRouting.route
  rw [OracleComp.simulateQ_mapLens]
  apply map_run_simulateQ_eq_of_query_map_eq
  intro q prior
  simp only [QueryImpl.comapLens_apply, RandomOracleRouting.lens, id_map]
  rw [randomOracle.run_eq,randomOracle.run_eq,at_slot]
  cases prior q with
  | some d => simp
  | none => simp [update,Prod.map, map_eq_bind_pure_comp]

def typed (s : Slot) : Prop := s.isLeft = true
instance : DecidablePred typed := fun _ => inferInstanceAs (Decidable (_ = true))

theorem cost {X : Type} (seeds : Seeds) (client : OracleComp MerkleSpec X) (n : ℕ) :
    IsQueryBoundP (route seeds client) typed n ↔
      IsQueryBoundP client (fun q => typed (slot seeds q)) n := by
  exact isQueryBoundP_mapLens_iff (RandomOracleRouting.lens (slot seeds))
    (fun _ _ => ⟨_,rfl⟩)

/-- Refilling from a 32-byte preimage can never cost a second typed
query, even if a caller selected a different profile on its previous call. -/
theorem draw_cost (seeds : Seeds) (fuel : ℕ) (q : Wire)
    (pending : List KeccakSampling.Word) :
    IsQueryBoundP (draw fuel q pending) (fun r => typed (slot seeds r)) 1 := by
  have f := prefix_cost false (seeds false) fuel q pending
  have t := prefix_cost true (seeds true) fuel q pending
  refine IsQueryBoundP.of_imp ?_ ((f.or t).mono ?_)
  · intro r h
    unfold slot typed at h
    unfold recognized
    cases a : decode false (seeds false) r <;>
      cases b : decode true (seeds true) r <;> simp_all
  · by_cases a : recognized false (seeds false) q
    · have b : ¬ recognized true (seeds true) q := by
        obtain ⟨k,hk⟩ := Option.isSome_iff_exists.mp a
        rw [← (decode_iff _ _ _).mp hk]
        have miss : decode true (seeds true) (encode (seeds false) k) = none :=
          different_profile (seeds false) (seeds true) k
        simp [recognized, miss]
      simp [a,b]
    · simp [a]
      split <;> decide

abbrev Shared := unifSpec + MerkleSpec
abbrev Routed := unifSpec + Spec

def keepCoins (seeds : Seeds) : PFunctor.Lens Shared.toPFunctor Routed.toPFunctor where
  toFunA := Sum.map id (slot seeds)
  toFunB
    | .inl _ => id
    | .inr _ => id

/-- Private random choices may be interleaved with public calls. Only the
latter consult the shared digest cache. -/
theorem adaptive_coins {X : Type} (seeds : Seeds) (coins : QueryImpl unifSpec ProbComp)
    (client : OracleComp Shared X) (cache : MerkleSpec.QueryCache) :
    Prod.map id (partition seeds) <$>
      (simulateQ (coins.liftTarget (StateT MerkleSpec.QueryCache ProbComp) +
        MerkleSpec.randomOracle) client).run cache =
      (simulateQ (coins.liftTarget (StateT Spec.QueryCache ProbComp) + Spec.randomOracle)
        (client.mapLens (keepCoins seeds))).run (partition seeds cache) := by
  rw [OracleComp.simulateQ_mapLens]
  apply map_run_simulateQ_eq_of_query_map_eq
  rintro (i | q) prior
  · simp only [QueryImpl.comapLens_apply, keepCoins, Sum.map_inl, id_eq, id_map,
      QueryImpl.add_apply_inl]
    exact QueryImpl.run_liftTarget_map_eq coins _ i prior
  · simp only [QueryImpl.comapLens_apply, keepCoins, Sum.map_inr, id_map, QueryImpl.add_apply_inr]
    rw [randomOracle.run_eq, randomOracle.run_eq, at_slot]
    cases prior q with
    | some d => simp
    | none => simp [update, Prod.map, map_eq_bind_pure_comp]

abbrev Both := Key false ⊕ Key true
abbrev API := unifSpec + (MerkleSpec + (Both →ₒ Option Reply))

def first (seeds : Seeds) : Both → Wire
  | .inl k => encode (seeds false) k
  | .inr k => encode (seeds true) k

theorem first_slot (seeds : Seeds) (k : Both) :
    slot seeds (first seeds k) = .inl k := by
  cases k with
  | inl k => exact transact seeds k
  | inr k => exact consolidate seeds k

/-- A direct request uses the actual bounded rejection sampler. A raw
request for its encoded prefix or any refill uses the very same oracle. -/
def lower (seeds : Seeds) (fuel : ℕ) : QueryImpl API (OracleComp Shared)
  | .inl i => liftM (Shared.query (.inl i))
  | .inr (.inl q) => liftM (Shared.query (.inr q))
  | .inr (.inr k) => liftComp (draw fuel (first seeds k) []) Shared

def publicCall (q : API.Domain) : Prop := q.isRight = true
instance : DecidablePred publicCall := fun _ => inferInstanceAs (Decidable (_ = true))

def charged (s : Routed.Domain) : Prop :=
  match s with
  | .inl _ => False
  | .inr r => typed r

instance : DecidablePred charged
  | .inl _ => isFalse id
  | .inr r => inferInstanceAs (Decidable (typed r))

def digest (s : Routed.Domain) : Prop := s.isRight = true
instance : DecidablePred digest := fun _ => inferInstanceAs (Decidable (_ = true))

def requests {X : Type} (seeds : Seeds) (fuel : ℕ) (client : OracleComp API X) :
    OracleComp Routed X :=
  (simulateQ (lower seeds fuel) client).mapLens (keepCoins seeds)

/-- Equality for a mixed interface, with no assumption about the order of
direct and raw calls, the query budget or the previous state of the oracle. -/
theorem mixed {X : Type} (seeds : Seeds) (fuel : ℕ) (coins : QueryImpl unifSpec ProbComp)
    (client : OracleComp API X) (cache : MerkleSpec.QueryCache) :
    Prod.map id (partition seeds) <$>
      (simulateQ (coins.liftTarget (StateT MerkleSpec.QueryCache ProbComp) +
        MerkleSpec.randomOracle) (simulateQ (lower seeds fuel) client)).run cache =
      (simulateQ (coins.liftTarget (StateT Spec.QueryCache ProbComp) + Spec.randomOracle)
        (requests seeds fuel client)).run (partition seeds cache) :=
  adaptive_coins seeds coins _ cache

/-- Convert an adaptive command budget into a digest budget. The cost
hypothesis applies even when an answer to a prior command is repeated. -/
private theorem scaled {X : Type} (seeds : Seeds) (fuel : ℕ) (p : Routed.Domain → Prop)
    [DecidablePred p] (unit : ℕ)
    (per : ∀ t, IsQueryBoundP (lower seeds fuel t) (fun q => p ((keepCoins seeds).toFunA q))
      (if publicCall t then unit else 0))
    (client : OracleComp API X) (n : ℕ) (h : IsQueryBoundP client publicCall n) :
    IsQueryBoundP (requests seeds fuel client) p (n * unit) := by
  unfold requests
  rw [isQueryBoundP_mapLens_iff (keepCoins seeds) (by
    rintro (i | q) x <;> exact ⟨x,rfl⟩)]
  induction client using OracleComp.inductionOn generalizing n with
  | pure a => simp
  | query_bind t next ih =>
    rw [isQueryBoundP_query_bind_iff] at h
    simp only [simulateQ_bind, simulateQ_query, OracleQuery.input_query, OracleQuery.cont_query,
      id_map]
    have budget := isQueryBoundP_bind (per t) (fun d _ => ih d _ (h.2 d))
    apply budget.mono
    by_cases pub : publicCall t
    · have pos := h.1.resolve_left (not_not.mpr pub)
      simp only [ite_eq_left pub]
      rw [Nat.sub_mul, one_mul]
      have enough : unit ≤ n * unit := by simpa using Nat.mul_le_mul_right unit pos
      omega
    · simp [pub]

/-- A raw call may itself be a first-challenge query. Counting one per
public command covers that case and every direct command, for any fuel. -/
theorem typed_bound {X : Type} (seeds : Seeds) (fuel : ℕ) (client : OracleComp API X)
    (n : ℕ) (h : IsQueryBoundP client publicCall n) :
    IsQueryBoundP (requests seeds fuel client) charged n := by
  rw [← Nat.mul_one n]
  refine scaled seeds fuel charged 1 ?_ client n h
  rintro (i | q | k)
  · simp only [lower]
    rw [isQueryBoundP_query_iff]
    intro h
    exact False.elim h
  · simp [lower, publicCall]
  · simp only [lower, publicCall, Sum.isRight_inr, ite_true, liftComp_add_right_eq_mapLens]
    rw [isQueryBoundP_mapLens_iff _ (fun _ _ => ⟨_,rfl⟩)]
    exact draw_cost seeds fuel _ _

/-- Counting all public digest calls includes fresh and repeated refills.
At fuel zero direct calls return no reply, while raw commands still cost one. -/
theorem digest_bound {X : Type} (seeds : Seeds) (fuel : ℕ) (client : OracleComp API X)
    (n : ℕ) (h : IsQueryBoundP client publicCall n) :
    IsQueryBoundP (requests seeds fuel client) digest (n * max 1 fuel) := by
  refine scaled seeds fuel digest _ ?_ client n h
  rintro (i | q | k)
  · simp [lower, keepCoins, digest]
  · simp [lower, publicCall, keepCoins, digest]
  · simp only [lower, publicCall, Sum.isRight_inr, ite_true, liftComp_add_right_eq_mapLens]
    rw [isQueryBoundP_mapLens_iff _ (fun _ _ => ⟨_,rfl⟩)]
    exact IsQueryBoundP.of_imp (fun _ _ => trivial) ((raw_cost fuel _ _).mono (le_max_right _ _))

/-- A positive fuel limit forces the first typed query. This counts
requests, including hits, rather than fresh table insertions. -/
theorem needs_one (seeds : Seeds) (k : Both) (fuel : ℕ) :
    ¬ IsQueryBoundP (route seeds (draw (fuel + 1) (first seeds k) [])) typed 0 := by
  rw [cost]
  simp only [draw, isQueryBoundP_query_bind_iff, first_slot]
  intro h
  exact (h.1.resolve_right (by decide)) rfl

theorem root_free {I : Type} (seeds : Seeds) (label : I → Digest) (tree : LeafOracle.Tree I) :
    IsQueryBoundP (rootM label tree) (fun q => typed (slot seeds q)) 0 := by
  induction tree with
  | leaf i => simp [rootM]
  | node l r hl hr =>
    simp only [rootM]
    refine isQueryBoundP_bind hl (m := 0) (fun a _ => ?_)
    refine isQueryBoundP_bind hr (m := 0) (fun b _ => ?_)
    have away := other seeds false (wire (parentInput 0 a b))
      (.inr (.inl (by simp [wire,parentInput])))
    rw [isQueryBoundP_query_iff]
    simp [away,typed]

/-- The complete direct trace tree with its first challenge costs at most
one typed digest query, including all internal-node and refill reads. -/
theorem stage_cost {c : Bool} (seeds : Seeds) (pv : Fin (publicCount c) → FieldWord)
    (fuel : ℕ) (labels : Labels c) :
    IsQueryBoundP (route seeds (stage (seeds c) pv fuel labels)) typed 1 := by
  rw [cost]
  unfold stage
  refine isQueryBoundP_bind (root_free seeds _ _) (m := 1) (fun root _ => ?_)
  refine isQueryBoundP_bind (draw_cost seeds _ _ _) (m := 0) (fun reply _ => ?_)
  apply isQueryBoundP_pure

end SealStark.DigestRoute
