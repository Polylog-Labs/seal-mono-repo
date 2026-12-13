module

public import SealStark.AlphaSimulator

/-! Relating the online simulator to the ideal experiment's lazy public cache. -/

@[expose] public section

namespace SealStark.FirstAlphaBridge.Online

open OracleComp OracleSpec LeafCache
open scoped Classical ProbabilityTheory

noncomputable section

local instance : SampleableType Quintic := SampleableType.ofFintype _

abbrev PublicCache := IdealPublic.QueryCache

def evaluate {α : Type} (comp : IdealComp α) (c : PublicCache) : ProbComp (α × PublicCache) :=
  let coins := (unifSpec.passthrough : QueryImpl unifSpec ProbComp)
  (simulateQ (coins.liftTarget (StateT PublicCache ProbComp) +
    IdealPublic.randomOracle) comp).run c

theorem evaluate_pure {α : Type} (a : α) (c : PublicCache) :
    evaluate (pure a) c = pure (a,c) := by
  simp [evaluate]

theorem evaluate_bind {α β : Type} (a : IdealComp α) (f : α → IdealComp β) (c : PublicCache) :
    evaluate (a >>= f) c = evaluate a c >>= fun p => evaluate (f p.1) p.2 := by
  simp [evaluate, StateT.run_bind]

theorem evaluate_map {α β : Type} (a : IdealComp α) (f : α → β) (c : PublicCache) :
    evaluate (f <$> a) c = Prod.map f id <$> evaluate a c := by
  simp [evaluate, StateT.run_map]
  rfl

theorem evaluate_query (q : IdealPublic.Domain) (c : PublicCache) :
    evaluate (liftM (IdealAPI.query (.inr q))) c =
      (IdealPublic.randomOracle q).run c := by
  simp [evaluate,simulateQ_query]

theorem evaluate_coins {α : Type} (p : ProbComp α) (c : PublicCache) :
    evaluate (liftComp p IdealAPI) c = (fun a => (a,c)) <$> p := by
  induction p using OracleComp.inductionOn with
  | pure a => simp [evaluate_pure]
  | query_bind t next ih =>
    rw [liftComp_bind, evaluate_bind]
    simp [evaluate, QueryImpl.liftTarget]
    exact bind_congr ih

theorem evaluate_support {α : Type} {a : IdealComp α} {x : α} {c c' : PublicCache}
    (h : (x,c') ∈ support (evaluate a c)) : x ∈ support a := by
  induction a using OracleComp.inductionOn generalizing c with
  | pure y =>
    rw [evaluate_pure,mem_support_pure_iff,Prod.mk.injEq] at h
    rw [mem_support_pure_iff]
    exact h.1
  | query_bind q next ih =>
    rw [evaluate_bind,mem_support_bind_iff] at h
    obtain ⟨⟨y,u⟩,_,e⟩ := h
    rw [mem_support_bind_iff]
    exact ⟨y,by simp,ih y e⟩

/-- Agreement at all typed keys, in both directions. Private draws do
not touch either public oracle. -/
def Agrees (s : Tables) (c : PublicCache) :=
  ∀ k : AlphaKey, c (.inr k) = (s.keys k).map Entry.value

theorem agrees_empty : Agrees empty ∅ := fun _ => rfl

variable {s t : Tables} {c c' : PublicCache} {seed : TraceAlpha.Seed} {extra n : ℕ}

theorem Agrees.raw (h : Agrees s c) (bs : List UInt8) (d : Digest) :
    Agrees s (c.cacheQuery (.inl bs) d) := by
  intro k
  rw [QueryCache.cacheQuery_of_ne _ _ (by simp),h k]

/-- Expose the cache left to the continuation. Projecting it and the
simulator state away recovers the original client experiment. -/
def execute (seed : TraceAlpha.Seed) (extra : ℕ) {α : Type}
    (client : OracleComp RealAPI α) (s : Tables) (c : PublicCache) :
    ProbComp ((α × Tables) × PublicCache) :=
  evaluate ((simulateQ (simulator seed extra).step client).run s) c

theorem experiment (seed : TraceAlpha.Seed) (extra : ℕ) {α : Type} (client : OracleComp RealAPI α) :
    runIdeal ((simulator seed extra).apply client) =
      (fun p => p.1.1) <$> execute seed extra client empty ∅ := by
  simp [runIdeal,Simulator.apply,StateT.run'_eq,execute,evaluate,StateT.run_map]

def lookupLocal (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (z : Quintic) (s : Tables) :
    ProbComp (Entry × Tables) :=
  match s.keys k with
  | some a => pure (a,s)
  | none => record k z s <$> RefillTrace.program (AlphaPrefix.initial seed (alphaKeyEquiv.symm k)) extra s.refills z

/-- The sampler itself changes only the simulator's tables. -/
theorem lookup_local (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (z : Quintic)
    (s : Tables) (c : PublicCache) :
    evaluate (lookup seed extra k z s) c =
      (fun p => (p,c)) <$> lookupLocal seed extra k z s := by
  cases e : s.keys k <;> simp only [lookup,lookupLocal,e]
  · rw [evaluate_map,evaluate_coins]
    simp
  · simp [evaluate_pure]

/-- Make the single ideal prefix query and keep both the public answer
and its completion. The two request routes expose different projections. -/
def dispatch (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (s : Tables) :
    IdealComp ((Quintic × Entry) × Tables) := do
  let z ← liftM (IdealAPI.query (.inr (.inr k)))
  (fun p => ((z,p.1),p.2)) <$> lookup seed extra k z s

theorem prefix_route (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (s : Tables) :
    (raw seed extra (prefixBytes seed k)).run s =
      (fun p => (p.1.2.first,p.2)) <$> dispatch seed extra k s := by
  simp [StateT.run,raw,(recognizes seed _ k).2 rfl,dispatch]
  rfl

theorem typed_route (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (s : Tables) :
    ((simulator seed extra).step (.inr (.inr k))).run s =
      (fun p => (some (p.1.1,p.1.2.tail),p.2)) <$> dispatch seed extra k s := by
  rw [typed_step]
  simp only [simulator,finish,StateT.run,dispatch,map_eq_bind_pure_comp,Function.comp_def,
    bind_assoc,pure_bind, Prod.map,id]

theorem cached (hc : Agrees s c) (seed : TraceAlpha.Seed) (extra : ℕ)
    (k : AlphaKey) (a : Entry) (hit : s.keys k = some a) :
    evaluate (dispatch seed extra k s) c = pure (((a.value,a),s),c) := by
  rw [dispatch,evaluate_bind,evaluate_query,randomOracle.run_eq,hc k,hit]
  simp [lookup,hit,evaluate_pure]

theorem fresh (hc : Agrees s c) (seed : TraceAlpha.Seed) (extra : ℕ)
    (k : AlphaKey) (miss : s.keys k = none) :
    evaluate (dispatch seed extra k s) c =
      (($ᵗ Quintic) >>= fun z => (fun v => (((z,(record k z s v).1),(record k z s v).2),
         c.cacheQuery (.inr k) z)) <$>
           RefillTrace.program (AlphaPrefix.initial seed (alphaKeyEquiv.symm k)) extra s.refills z) := by
  rw [dispatch,evaluate_bind,evaluate_query,randomOracle.run_eq,hc k,miss]
  simp only [Option.map_none,bind_assoc,pure_bind,evaluate_map,lookup_local]
  simp [lookupLocal,miss]

theorem Agrees.install (hc : Agrees s c) (k : AlphaKey) (z : Quintic) (v : RefillTrace.View) :
    Agrees (record k z s v).2 (c.cacheQuery (.inr k) z) := by
  intro key
  by_cases same : key = k
  · subst key
    simp [record]
  · have ne : (Sum.inr key : IdealPublic.Domain) ≠ .inr k := by simp [same]
    rw [QueryCache.cacheQuery_of_ne _ _ ne, hc key]
    simp [record,same]

/-- A typed answer supplies exactly the quintic saved in the entry.
This would fail for a stand-alone response stream that could change
an ideal answer between two calls. -/
theorem dispatch_agrees (hc : Agrees s c) (k : AlphaKey) (z : Quintic) (a : Entry)
    (out : (((z,a),t),c') ∈ support (evaluate (dispatch seed extra k s) c)) :
    Agrees t c' ∧ t.keys k = some a ∧ z = a.value := by
  cases prior : s.keys k with
  | some b =>
    rw [cached hc seed extra k b prior] at out
    simp only [mem_support_pure_iff, Prod.mk.injEq] at out
    obtain ⟨⟨⟨rfl,rfl⟩,rfl⟩,rfl⟩ := out
    exact ⟨hc,prior,rfl⟩
  | none =>
    rw [fresh hc seed extra k prior, mem_support_bind_iff] at out
    obtain ⟨r,_,mem⟩ := out
    rw [support_map] at mem
    obtain ⟨v,_,e⟩ := mem
    simp only [Prod.mk.injEq] at e
    obtain ⟨⟨⟨rfl,rfl⟩,rfl⟩,rfl⟩ := e
    exact ⟨hc.install _ _ _,by simp [record],rfl⟩

theorem typed_agrees (hc : Agrees s c) (k : AlphaKey) (y : AlphaReply)
    (out : ((y,t),c') ∈ support
      (evaluate (((simulator seed extra).step (.inr (.inr k))).run s) c)) :
    Agrees t c' ∧ ∃ a, t.keys k = some a ∧ y = some (a.value,a.tail) := by
  rw [typed_route,evaluate_map,support_map] at out
  obtain ⟨⟨⟨⟨z,a⟩,u⟩,d⟩,h,e⟩ := out
  simp only [Prod.map,id,Prod.mk.injEq] at e
  obtain ⟨⟨rfl,rfl⟩,rfl⟩ := e
  obtain ⟨g,stored,rfl⟩ := dispatch_agrees hc k z a h
  exact ⟨g,a,stored,rfl⟩

theorem forward_agrees (hc : Agrees s c) (bs : List UInt8) (y : Digest)
    (out : (y,c') ∈ support (evaluate (forward bs) c)) : Agrees s c' := by
  rw [forward,evaluate_query,randomOracle.run_eq] at out
  split at out
  · simp only [mem_support_pure_iff,Prod.mk.injEq] at out
    exact out.2.symm ▸ hc
  · rw [mem_support_bind_iff] at out
    obtain ⟨d,_,mem⟩ := out
    simp only [mem_support_pure_iff,Prod.mk.injEq] at mem
    rw [mem.2]
    exact hc.raw _ _

theorem raw_agrees (hc : Agrees s c) (bs : List UInt8) (y : Digest)
    (out : ((y,t),c') ∈ support (evaluate ((raw seed extra bs).run s) c)) : Agrees t c' := by
  cases p : prefixKey seed bs with
  | some k =>
    rw [← (recognizes seed bs k).1 p, prefix_route, evaluate_map, support_map] at out
    obtain ⟨⟨⟨⟨z,a⟩,u⟩,d⟩,h,e⟩ := out
    simp only [Prod.map,id,Prod.mk.injEq] at e
    obtain ⟨⟨rfl,rfl⟩,rfl⟩ := e
    exact (dispatch_agrees hc k z a h).1
  | none =>
    simp only [StateT.run,raw,p] at out
    split at out
    · split at out
      · simp only [evaluate_pure,mem_support_pure_iff,Prod.mk.injEq] at out
        obtain ⟨⟨rfl,rfl⟩,rfl⟩ := out
        exact hc
      · rw [evaluate_map,support_map] at out
        obtain ⟨⟨d,u⟩,hit,e⟩ := out
        simp only [Prod.map,id,Prod.mk.injEq] at e
        obtain ⟨⟨rfl,rfl⟩,rfl⟩ := e
        exact forward_agrees hc bs d hit
    · rw [evaluate_map,support_map] at out
      obtain ⟨⟨d,u⟩,hit,e⟩ := out
      simp only [Prod.map,id,Prod.mk.injEq] at e
      obtain ⟨⟨rfl,rfl⟩,rfl⟩ := e
      exact forward_agrees hc bs d hit

theorem step_agrees (hc : Agrees s c) (q : RealAPI.Domain) (y : RealAPI q)
    (out : ((y,t),c') ∈ support
      (evaluate (((simulator seed extra).step q).run s) c)) :
    Agrees t c' := by
  rcases q with (i | bs | k)
  · change ((y,t),c') ∈ support (evaluate ((fun x => (x,s)) <$>
      (liftM (IdealAPI.query (.inl i)) : IdealComp _)) c) at out
    rw [evaluate_map,support_map] at out
    obtain ⟨⟨z,d⟩,hit,e⟩ := out
    simp only [Prod.map,id,Prod.mk.injEq] at e
    obtain ⟨⟨rfl,rfl⟩,rfl⟩ := e
    change (z,d) ∈ support (evaluate (liftComp (liftM (unifSpec.query i) : ProbComp _) IdealAPI) c) at hit
    rw [evaluate_coins,support_map] at hit
    obtain ⟨_,_,e⟩ := hit
    cases e
    exact hc
  · exact raw_agrees hc bs y out
  · exact (typed_agrees hc k y out).1

theorem adaptive_agrees (hc : Agrees s c) {α : Type} (client : OracleComp RealAPI α) (x : α)
    (out : ((x,t),c') ∈ support (execute seed extra client s c)) : Agrees t c' := by
  unfold execute at out
  induction client using OracleComp.inductionOn generalizing s c with
  | pure a =>
    simp only [simulateQ_pure,StateT.run_pure,evaluate_pure,mem_support_pure_iff,Prod.mk.injEq] at out
    obtain ⟨⟨rfl,rfl⟩,rfl⟩ := out
    exact hc
  | query_bind q next ih =>
    simp only [simulateQ_bind,simulateQ_query,OracleQuery.input_query,OracleQuery.cont_query,
      id_map,StateT.run_bind,evaluate_bind,mem_support_bind_iff] at out
    obtain ⟨⟨⟨a,u⟩,d⟩,first,rest⟩ := out
    exact ih a (step_agrees hc q a first) rest

/-- Agreement and replay from the actual empty caches for any client.
The same table used to answer subsequent raw calls reproduces all
quintics in the ideal oracle's cache. -/
theorem ideal_reachable {α : Type} (client : OracleComp RealAPI α) (Q : ℕ)
    (cost : IsQueryBoundP client (fun q => isPublic q = true) Q) (x : α)
    (out : ((x,t),c') ∈ support (execute seed extra client empty ∅)) :
    Agrees t c' ∧ Good seed extra t (Q * (2 + extra)) :=
  ⟨adaptive_agrees agrees_empty client x out, reachable client Q cost x (evaluate_support out)⟩

local instance : SampleableType SamplerReply.World := SampleableType.ofFintype _

/-- The one-prefix comparison with the actual ideal cache after an
arbitrary adaptive history. A successful comparison can pass both
updated tables and the complete public cache to the next computation.
On sampler exhaustion the observer is unconstrained. -/
theorem fresh_cost (hc : Agrees s c) (good : Good seed extra s n) (k : AlphaKey)
    (miss : s.keys k = none) {α : Type}
    (next : ((Quintic × Entry) × Tables) × PublicCache → ProbComp α)
    (exhausted : RefillTrace.View → ProbComp α) :
    discreteTVDist
      (($ᵗ SamplerReply.World) >>= fun w =>
        let v := RefillTrace.publish s.refills w (3 + extra)
          (AlphaPrefix.encode seed (alphaKeyEquiv.symm k))
        match ChallengeView.sample (AlphaPrefix.initial seed (alphaKeyEquiv.symm k)) extra s.refills w with
        | some z => next (((z,(record k z s v).1),(record k z s v).2),c.cacheQuery (.inr k) z)
        | none => exhausted v)
      (evaluate (dispatch seed extra k s) c >>= next) ≤
      1/(2:ℝ)^126 + (2*n+1)/(2:ℝ)^256 := by
  obtain ⟨seen,le,unseen⟩ := good.bounded
  have result := RefillTrace.direct (AlphaPrefix.initial seed (alphaKeyEquiv.symm k)) extra s.refills seen unseen
    (fun choice v => match choice with
    | some z => next (((z,(record k z s v).1),(record k z s v).2),c.cacheQuery (.inr k) z)
    | none => exhausted v)
  rw [fresh hc seed extra k miss]
  simp only [bind_assoc,bind_map_left]
  refine result.trans (add_le_add le_rfl (div_le_div_of_nonneg_right ?_ (by positivity)))
  exact add_le_add (mul_le_mul_of_nonneg_left (Nat.cast_le.mpr le) (by norm_num)) le_rfl

/-- A repeated typed request uses the exact quintic visible to the
client and its recorded suffix. No fresh sampling or cache update occurs. -/
theorem exact_repeat (hc : Agrees s c) (seed : TraceAlpha.Seed) (extra : ℕ)
    (k : AlphaKey) (a : Entry) (hit : s.keys k = some a) :
    evaluate (((simulator seed extra).step (.inr (.inr k))).run s) c =
      pure ((some (a.value,a.tail),s),c) ∧
    evaluate ((raw seed extra (prefixBytes seed k)).run s) c =
      pure ((a.first,s),c) := by
  rw [typed_route,prefix_route,evaluate_map,evaluate_map,cached hc seed extra k a hit]
  simp

/-- Every possible output of the unchanged ideal game admits a final
public cache with a stable, exact replay witness for each typed answer. -/
theorem client_output {α : Type} (client : OracleComp RealAPI α) (Q : ℕ)
    (cost : IsQueryBoundP client (fun q => isPublic q = true) Q) (x : α)
    (hit : x ∈ support (runIdeal ((simulator seed extra).apply client))) :
    ∃ (u : Tables) (d : PublicCache),
      ((x,u),d) ∈ support (execute seed extra client empty ∅) ∧
      Good seed extra u (Q * (2 + extra)) ∧
      ∀ (k : AlphaKey) (z : Quintic), d (.inr k) = some z ↔
        ∃ a, u.keys k = some a ∧ a.value = z ∧ Replays seed extra k a u.refills := by
  rw [experiment,support_map] at hit
  obtain ⟨⟨⟨y,u⟩,d⟩,out,rfl⟩ := hit
  obtain ⟨hc,good⟩ := ideal_reachable client Q cost y out
  refine ⟨u,d,out,good,?_⟩
  intro k z
  rw [hc k,Option.map_eq_some_iff]
  exact ⟨fun ⟨a,e,h⟩ => ⟨a,e,h,good.replay k a e⟩,fun ⟨a,e,h,_⟩ => ⟨a,e,h⟩⟩

end
end SealStark.FirstAlphaBridge.Online
