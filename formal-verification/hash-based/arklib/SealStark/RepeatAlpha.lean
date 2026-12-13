module

public import SealStark.ZetaBridge
public import SealStark.SamplerFuel

/-! Replay at the first direct challenge input. The byte query and the
typed request use one cache. Neither a refill hit nor exhaustion is an
instruction to sample a new challenge at the same address. -/

@[expose] public section

namespace SealStark.RepeatAlpha

open TraceAlpha LeafCache LeafOracle OracleComp OracleSpec ZetaBridge
open SealPool.OpeningBinding
open AlphaPrefix (digestEquiv)
open SamplerReply (D Response World)
open LazyDraw (RawCache)
open DigestExperiment (saved saved_hit)
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _
local instance : SampleableType World := SampleableType.ofFintype _

variable {α β : Type}

/-- Both interfaces read exactly the stored answer and return the same cache. -/
def Stable (q : FlushKey) (a : ℕ) (p : Event) : Prop :=
  (∃ d, p.2 q.val = some d) ∧ actual q a p.2 = pure p

theorem table (q : FlushKey) (a : ℕ) (cache : RawCache) (w : World) :
    Stable q a (LazyDraw.publicResult
      (LazyDraw.result cache (LazyDraw.complete cache w) (3 + a) q.val [])) := by
  constructor
  · have hit := LazyDraw.first cache w (2+a) q.val q.property
    rw [show 2+a+1 = 3+a by omega] at hit
    exact ⟨_,hit⟩
  · have ready := LazyDraw.stored cache (LazyDraw.complete cache w) (3+a) q.val []
    rw [actual]
    simp only [LazyDraw.publicResult,LazyDraw.replay ready,map_pure]
    rfl

theorem real_stable (q : FlushKey) (a : ℕ) (cache : RawCache)
    (first : cache q.val = none) (p : Event) (hit : p ∈ support (actual q a cache)) :
    Stable q a p := by
  have draw := LazyDraw.fresh cache (2+a) q.val [] q.property first
  rw [show 2+a+1 = 3+a by omega] at draw
  rw [actual,support_map,support_eq_of_evalDistEq draw,support_map] at hit
  obtain ⟨_,⟨w,_,rfl⟩,rfl⟩ := hit
  exact table q a cache w

theorem programmed_stable (q : FlushKey) (a : ℕ) (cache : RawCache)
    (p : Event) (hit : p ∈ support (programmed q a cache)) :
    Stable q a p := by
  simp only [programmed,mem_support_bind_iff,mem_support_pure_iff] at hit
  obtain ⟨z,_,v,hv,rfl⟩ := hit
  rw [RefillTrace.program,support_map] at hv
  obtain ⟨o,ho,rfl⟩ := hv
  obtain ⟨w,d,left,rfl,ok⟩ := ChallengeView.consistent q a _ z ho
  have sampled : ChallengeView.sample q a (LazyDraw.project cache) w = some z := by
    simp [ChallengeView.sample,ok]
  simp only [RefillTrace.compact,Option.getD_some,← sampled,LazyDraw.factor]
  exact table q a cache w

/-- Expose the raw reply before the first typed call, then retain both
answers and the exact final table for any continuation. -/
def probe (q : FlushKey) (a : ℕ) (c : RawCache)
    (next : D → Event → ProbComp β) : ProbComp β := do
  let raw ← (MerkleSpec.randomOracle q.val).run c
  let out ← actual q a raw.2
  next (digestEquiv raw.1) out

theorem probe_eq (q : FlushKey) (a : ℕ) (c : RawCache)
    (next : D → Event → ProbComp β) :
    probe q a c next =
      (actual q a c >>= fun out => next (saved out.2 q.val) out) := by
  simp only [probe,actual,bind_map_left,show 3+a = 2+a+1 by omega,LazyDraw.split_draw,
    bind_assoc]
  apply bind_congr_of_forall_mem_support
  rintro ⟨d,u⟩ hit
  have old : u q.val = some d := QueryImpl.withCaching_run_caches _ _ _ _ hit
  rw [randomOracle.run_eq,old,pure_bind]
  apply bind_congr_of_forall_mem_support
  intro out hout
  have same : out.2 q.val = some d := by
    simp only [LazyDraw.resume] at hout
    split at hout
    · rw [mem_support_pure_iff] at hout
      exact hout.symm ▸ old
    · exact DigestExperiment.preserves _ u out hout old
  rw [LazyDraw.publicResult,saved_hit same]

open DigestExperiment (Shared execute execute_bind execute_pure digest_only)

/-- Private coins and either spelling of a request at the selected input. -/
abbrev Local := unifSpec + ((Unit →ₒ D) + (Unit →ₒ Response))

def readRaw (q : FlushKey) : OracleComp Shared D :=
  digestEquiv <$> (liftM (Shared.query (.inr q.val)) : OracleComp Shared _)

def ask (q : FlushKey) (a : ℕ) : OracleComp Shared Response :=
  SamplerReply.report <$> liftComp (draw (3+a) q.val []) Shared

def lower (q : FlushKey) (a : ℕ) : QueryImpl Local (OracleComp Shared)
  | .inl i => liftM (Shared.query (.inl i))
  | .inr (.inl _) => readRaw q
  | .inr (.inr _) => ask q a

def memo (d : D) (r : Response) : QueryImpl Local ProbComp
  | .inl i => liftM (unifSpec.query i)
  | .inr (.inl _) => pure d
  | .inr (.inr _) => pure r

theorem execute_raw (q : FlushKey) (cache : RawCache) :
    execute (readRaw q) cache =
      (fun p => (digestEquiv p.1,p.2)) <$> (MerkleSpec.randomOracle q.val).run cache := by
  rw [readRaw,map_eq_bind_pure_comp,execute_bind,DigestExperiment.raw]
  simp [execute_pure]

theorem execute_ask (q : FlushKey) (a : ℕ) (cache : RawCache) :
    execute (ask q a) cache = actual q a cache := by
  rw [ask,map_eq_bind_pure_comp,execute_bind,digest_only]
  simp [actual,LazyDraw.lazyDraw,execute_pure]
  rfl

/-- After the first typed call, any adaptive order of same-input raw
and typed requests has the same law as reading a single stored pair.
In particular this does not resample after exhaustion. -/
theorem replay (q : FlushKey) (a : ℕ) (p : Event) (stable : Stable q a p)
    (client : OracleComp Local α) :
    execute (simulateQ (lower q a) client) p.2 =
      (fun x => (x,p.2)) <$> simulateQ (memo (saved p.2 q.val) p.1) client := by
  obtain ⟨⟨d,old⟩,hit⟩ := stable
  induction client using OracleComp.inductionOn with
  | pure x => simp [execute_pure]
  | query_bind t next ih =>
    simp only [simulateQ_bind,simulateQ_spec_query,execute_bind]
    cases t with
    | inl i =>
      simp only [lower,memo]
      erw [DigestExperiment.coins i p.2,bind_map_left,map_bind]
      exact bind_congr fun x => ih x
    | inr t =>
      cases t with
      | inl u =>
        simp only [lower,memo]
        erw [execute_raw q p.2,randomOracle.run_eq,old,map_pure,pure_bind,pure_bind]
        simpa only [saved_hit old] using ih (digestEquiv d)
      | inr u =>
        simp only [lower,memo]
        erw [execute_ask q a p.2,hit,pure_bind,pure_bind]
        exact ih p.1

def rawCall : Local.Domain → Prop
  | .inr (.inl _) => True
  | _ => False

def typedCall : Local.Domain → Prop
  | .inr (.inr _) => True
  | _ => False

def charged (t : Shared.Domain) : Prop := t.isRight = true

theorem ask_cost (q : FlushKey) (a : ℕ) :
    IsQueryBoundP (ask q a) charged (3+a) := by
  rw [ask,isQueryBoundP_map_iff,liftComp_add_right_eq_mapLens,
    isQueryBoundP_mapLens_iff _ (fun _ _ => ⟨_,rfl⟩)]
  exact IsQueryBoundP.of_imp (fun _ _ => trivial) (AlphaPrefix.raw_cost _ _ _)

/-- Count invocations, including cache hits, not distinct keys. -/
theorem replay_cost (q : FlushKey) (a : ℕ) (client : OracleComp Local α) (r t : ℕ)
    (hr : IsQueryBoundP client rawCall r) (ht : IsQueryBoundP client typedCall t) :
    IsQueryBoundP (simulateQ (lower q a) client) charged (r + t * (3+a)) := by
  induction client using OracleComp.inductionOn generalizing r t with
  | pure x => simp
  | query_bind s next ih =>
    rw [isQueryBoundP_query_bind_iff] at hr ht
    simp only [simulateQ_bind,simulateQ_spec_query]
    have per : IsQueryBoundP (lower q a s) charged
        ((if rawCall s then 1 else 0) + (if typedCall s then 3+a else 0)) := by
      rcases s with i | u | u
      · simp [lower,rawCall,typedCall,charged]
      · simp [lower,readRaw,rawCall,typedCall,charged]
      · simpa [lower,rawCall,typedCall] using ask_cost q a
    apply (isQueryBoundP_bind per (fun d _ => ih d _ _ (hr.2 d) (ht.2 d))).mono
    have posR := hr.1
    have posT := ht.1
    by_cases er : rawCall s <;> by_cases et : typedCall s <;>
      simp [er,et,Nat.sub_mul] at posR posT ⊢ <;> try omega
    all_goals
      have enough : 3+a ≤ t * (3+a) := by simpa using Nat.mul_le_mul_right (3+a) posT
      omega

/-- A possible earlier answer makes the rejected first digest its own
refill. After using the entire budget, every typed replay still fails,
the first digest remains visible and the refill answer stays fixed. -/
theorem refill_exhaustion (q : FlushKey) (a : ℕ) :
    let slot := LazyDraw.refill RefillTrace.rejectedBlock
    ∃ c : RawCache, (SamplerFuel.rejected,c) ∈ support ((MerkleSpec.randomOracle slot).run ∅) ∧
      c q.val = none ∧ c slot = some SamplerFuel.rejected ∧
      ∃ out : Event, (RefillTrace.rejectedBlock,out) ∈
          support (probe q a c (fun x p => pure (x,p))) ∧ out.1 = none ∧
        saved out.2 q.val = RefillTrace.rejectedBlock ∧
        out.2 slot = some SamplerFuel.rejected ∧ Stable q a out := by
  let d := SamplerFuel.rejected
  let slot := LazyDraw.refill RefillTrace.rejectedBlock
  let c := (∅ : RawCache).cacheQuery slot d
  have size : slot.length = 32 := by simp [slot,LazyDraw.refill,wire]
  have ne : q.val ≠ slot := by
    intro eq
    exact q.property (eq ▸ size)
  have miss : c q.val = none := QueryCache.cacheQuery_of_ne _ _ ne
  have prior : c slot = some d := QueryCache.cacheQuery_self _ _ _
  refine ⟨c,?_,miss,prior,?_⟩
  · rw [randomOracle.run_eq]
    simp [c,slot,d]
  let w : World := (RefillTrace.rejectedBlock,fun _ => RefillTrace.rejectedBlock)
  let out := LazyDraw.publicResult (LazyDraw.result c (LazyDraw.complete c w) (3+a) q.val [])
  have full : LazyDraw.complete c w = fun _ => d := by
    have eq : digestEquiv d = w.2 (RefillTrace.index slot) :=
      digestEquiv.apply_symm_apply _
    have update := LazyDraw.update ∅ slot size d rfl w.1 w.2
    rw [eq,Function.update_eq_self] at update
    refine update.trans ?_
    funext x
    simp [LazyDraw.complete,SamplerReply.fixed,w,LazyDraw.project,d,SamplerFuel.rejected]
  have poss : out ∈ support (actual q a c) := by
    have law := LazyDraw.fresh c (2+a) q.val [] q.property miss
    rw [show 2+a+1 = 3+a by omega] at law
    rw [actual,support_map,support_eq_of_evalDistEq law,support_map]
    exact ⟨_,⟨w,by simp,rfl⟩,rfl⟩
  have init := LazyDraw.first c w (2+a) q.val q.property
  rw [show 2+a+1 = 3+a by omega] at init
  have raw : saved out.2 q.val = RefillTrace.rejectedBlock :=
    (saved_hit init).trans (digestEquiv.apply_symm_apply _)
  refine ⟨out,?_,?_,raw,LazyDraw.grows c w _ q.val miss slot d prior,table q a c w⟩
  · rw [probe_eq,mem_support_bind_iff]
    exact ⟨out,poss,by simp [raw]⟩
  · change SamplerReply.report (SamplerReply.run _ _ _ _) = none
    rw [full,SamplerFuel.reject_all _ _ _ (fun _ => rfl)]
    rfl

end
end SealStark.RepeatAlpha
