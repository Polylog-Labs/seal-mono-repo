module

public import SealStark.RefillTrace
public import VCVio.EvalDist.Monad.UniformTable

/-! Equality in distribution for a lazy sampler and its consumed finite table. -/

@[expose] public section

namespace SealStark.LazyDraw

open OracleComp OracleSpec TraceAlpha LeafCache LeafOracle AlphaPrefix SamplerReply
open SealPool.OpeningBinding
open scoped Classical ProbabilityTheory

noncomputable section

abbrev RawCache := MerkleSpec.QueryCache
abbrev Table := D → D
abbrev Result := Option Reply × RawCache

local instance : SampleableType Digest := SampleableType.ofFintype _
local instance : SampleableType Table := SampleableType.ofFintype _
local instance : SampleableType World := SampleableType.ofFintype _

/-- Inputs of length 32 have a canonical digest index. -/
def refill (d : D) : Wire := wire (digestEquiv.symm d).toList

theorem index_refill (d : D) : RefillTrace.index (refill d) = d := by
  simp [RefillTrace.index,refill,unpack_wire]

theorem refill_index (q : Wire) (len : q.length = 32) : refill (RefillTrace.index q) = q := by
  simp only [refill,RefillTrace.index,Equiv.symm_apply_apply]
  apply List.ext_getElem
  · simp [wire,len]
  · intro i hi h
    simp [wire,unpack,h]

def project (c : RawCache) (d : D) : Option D := (c (refill d)).map digestEquiv

theorem project_at (c : RawCache) (q : Wire) (len : q.length = 32) :
    project c (RefillTrace.index q) = (c q).map digestEquiv := by
  rw [project,refill_index q len]

theorem project_update (c : RawCache) (q : Wire) (len : q.length = 32) (d : Digest) :
    project (c.cacheQuery q d) = Function.update (project c) (RefillTrace.index q)
      (some (digestEquiv d)) := by
  funext x
  by_cases e : x = RefillTrace.index q
  · subst x
    rw [project_at _ _ len,QueryCache.cacheQuery_self,Function.update_self]
    rfl
  · have ne : refill x ≠ q := by
      intro h
      exact e ((index_refill x).symm.trans (congrArg RefillTrace.index h))
    simp [project,QueryCache.cacheQuery_of_ne _ _ ne,Function.update_of_ne e]

theorem project_prefix (c : RawCache) (q : Wire) (len : q.length ≠ 32) (d : Digest) :
    project (c.cacheQuery q d) = project c := by
  funext x
  have ne : refill x ≠ q := by
    rintro rfl
    exact len (by simp [refill,wire])
  simp [project,QueryCache.cacheQuery_of_ne _ _ ne]

/-- Record each consumed answer. Leave every other cell intact. -/
def save (c : RawCache) (f : Wire → Digest) (used : Finset Wire) : RawCache :=
  QueryCache.ofFn fun q => if q ∈ used then some (f q) else c q

theorem save_apply (c : RawCache) (f : Wire → Digest) (used : Finset Wire) (q : Wire) :
    save c f used q = if q ∈ used then some (f q) else c q := rfl

theorem save_zero (c : RawCache) (f : Wire → Digest) : save c f ∅ = c := by
  apply QueryCache.ext
  intro q
  simp [save_apply]

theorem save_step (c : RawCache) (f : Wire → Digest) (q : Wire) (used : Finset Wire) :
    save c f (insert q used) = save (c.cacheQuery q (f q)) f used := by
  apply QueryCache.ext
  intro x
  by_cases same : x = q
  · subst x
    simp [save_apply]
  · simp [save_apply,same]

def result (c : RawCache) (f : Wire → Digest) (fuel : ℕ) (q : Wire) (pending : Tape) : Result :=
  (run f fuel q pending, save c f (RefillTrace.visited f fuel q pending))

def complete (c : RawCache) (w : World) : Wire → Digest := fixed (project c) w

private theorem as_index (q : Wire) : digestEquiv (unpack q) = RefillTrace.index q := rfl

theorem hit (c : RawCache) (q : Wire) (len : q.length = 32) (d : Digest)
    (h : c q = some d) (w : World) : complete c w q = d := by
  simp [complete,fixed,len,as_index,project_at c q len,h]

theorem already (c : RawCache) (q : Wire) (d : Digest) (h : c q = some d) :
    c.cacheQuery q d = c := by
  apply QueryCache.ext
  intro x
  by_cases same : x = q
  · subst x
    simp [h]
  · exact QueryCache.cacheQuery_of_ne _ _ same

/-- An independent refresh of one previously hidden cell supplies
exactly the completion of the updated lazy cache. -/
theorem update (c : RawCache) (q : Wire) (len : q.length = 32) (d : Digest)
    (missing : c q = none) (b : D) (g : Table) :
    complete (c.cacheQuery q d) (b,g) =
      complete c (b, Function.update g (RefillTrace.index q) (digestEquiv d)) := by
  funext x
  simp only [complete,fixed,project_update c q len,as_index]
  by_cases same : RefillTrace.index x = RefillTrace.index q
  · simp [same,project_at c q len,missing]
  · simp [same]

def after (c : RawCache) (fuel : ℕ) (q : Wire) (pending : Tape) (d : Digest) (w : World) :
    Result :=
  let next := c.cacheQuery q d
  match five d (pending ++ words d) with
  | some r => (some r,next)
  | none => result next (complete next w) fuel (wire d.toList) (pending ++ words d)

theorem advance (c : RawCache) (fuel : ℕ) (q : Wire) (pending : Tape) (d : Digest)
    (w : World) (f : Wire → Digest) (at_q : f q = d)
    (same : complete (c.cacheQuery q d) w = f) :
    after c fuel q pending d w = result c f (fuel + 1) q pending := by
  subst d
  simp only [after,result,step,RefillTrace.visited,save_step,same]
  cases hf : five (f q) (pending ++ words (f q)) <;> simp [save_zero]

theorem fixed_hit (c : RawCache) (fuel : ℕ) (q : Wire) (pending : Tape)
    (len : q.length = 32) (d : Digest) (h : c q = some d) (w : World) :
    after c fuel q pending d w = result c (complete c w) (fuel + 1) q pending :=
  advance c fuel q pending d w _ (hit c q len d h w) (by rw [already _ _ _ h])

theorem fixed_miss (c : RawCache) (fuel : ℕ) (q : Wire) (pending : Tape)
    (len : q.length = 32) (d : Digest) (missing : c q = none) (b : D) (g : Table) :
    after c fuel q pending d (b,g) =
      result c (complete c (b,Function.update g (RefillTrace.index q) (digestEquiv d)))
        (fuel + 1) q pending := by
  refine advance _ _ _ _ _ _ _ ?_ (update c q len d missing b g)
  simp [complete,fixed,len,as_index,project_at c q len,missing]

theorem fixed_prefix (c : RawCache) (fuel : ℕ) (q : Wire) (pending : Tape)
    (len : q.length ≠ 32) (d : Digest) (g : Table) :
    after c fuel q pending d (digestEquiv d,g) =
      result c (complete c (digestEquiv d,g)) (fuel + 1) q pending := by
  refine advance _ _ _ _ _ _ _ ?_ ?_
  · simp [complete,fixed,len]
  · simp only [complete,project_prefix c q len]

/-- Sampling a hidden cell and overwriting that cell of an independent
uniform table leaves the table uniform. Here the answers are transported
from the verifier's 32 bytes to the field-independent digest index. -/
theorem resample {α : Type} (i : D) (f : Table → α) :
    (($ᵗ Digest) >>= fun d =>
      (fun g => f (Function.update g i (digestEquiv d))) <$> ($ᵗ Table)) =ᵈ
      f <$> ($ᵗ Table) := by
  have move := (SampleableType.map_uniformSample_evalDistEq_of_bijective
    digestEquiv.bijective).bind_left
    (fun y => (fun g => f (Function.update g i y)) <$> ($ᵗ Table))
  simp only [bind_map_left] at move
  refine move.trans ?_
  let : MeasurableSpace D := ⊤
  let : MeasurableSpace α := ⊤
  apply evalDistEq_iff_evalDist_eq.mpr
  simp only [map_eq_bind_pure_comp,Function.comp_def]
  exact evalDist_bind_bind_update_map ($ᵗ D) ($ᵗ Table)
    SampleableType.evalDist_uniformSample SampleableType.evalDist_uniformSample i f

theorem paired :
    (($ᵗ Digest) >>= fun d => ($ᵗ Table) >>= fun g => pure (digestEquiv d,g)) =ᵈ
      ($ᵗ World) := by
  apply SampleableType.evalDistEq_uniformSample_pair_of_bijective
  exact (Equiv.prodCongr digestEquiv (Equiv.refl Table)).bijective

theorem unused (a : Result) : (pure a : ProbComp Result) =ᵈ ((fun _ : Table => a) <$> ($ᵗ Table)) := by
  let : MeasurableSpace Result := ⊤
  apply EvalDistEq.symm
  apply evalDistEq_iff_evalDist_eq.mpr
  rw [map_eq_bind_pure_comp]
  exact OracleComp.evalDist_bind_const _ _

def lazyDraw (c : RawCache) (fuel : ℕ) (q : Wire) (pending : Tape) : ProbComp Result :=
  (simulateQ MerkleSpec.randomOracle (draw fuel q pending)).run c

def resume (fuel : ℕ) (pending : Tape) (p : Digest × RawCache) : ProbComp Result :=
  match five p.1 (pending ++ words p.1) with
  | some r => pure (some r,p.2)
  | none => lazyDraw p.2 fuel (wire p.1.toList) (pending ++ words p.1)

theorem split_draw (c : RawCache) (fuel : ℕ) (q : Wire) (pending : Tape) :
    lazyDraw c (fuel+1) q pending = (MerkleSpec.randomOracle q).run c >>= resume fuel pending := by
  simp only [lazyDraw,draw,simulateQ_bind,StateT.run_bind,simulateQ_spec_query]
  apply bind_congr
  intro x
  simp only [resume]
  cases h : five x.1 (pending ++ words x.1) <;> simp [lazyDraw]

def RefillLaw (fuel : ℕ) : Prop :=
  ∀ (c : RawCache) (q : Wire) (pending : Tape) (_ : q.length = 32) (b : D),
    lazyDraw c fuel q pending =ᵈ
      (fun g => result c (complete c (b,g)) fuel q pending) <$> ($ᵗ Table)

theorem resume_law (c : RawCache) (fuel : ℕ) (q : Wire) (pending : Tape) (d : Digest)
    (b : D) (ih : RefillLaw fuel) :
    resume fuel pending (d,c.cacheQuery q d) =ᵈ
      (fun g => after c fuel q pending d (b,g)) <$> ($ᵗ Table) := by
  cases h : five d (pending ++ words d) with
  | some r =>
    simp only [resume,after,h]
    exact unused _
  | none =>
    simp only [resume,after,h]
    exact ih _ _ _ (by simp [wire]) b

/-- Uniform refill answers can be sampled as one finite table, even
with repeats or self-loops and an arbitrary prefix of cached answers.
Only the keys actually consumed are visible in the returned cache. -/
theorem refills (fuel : ℕ) : RefillLaw fuel := by
  induction fuel with
  | zero =>
    intro c q pending _ b
    simp only [lazyDraw,draw,simulateQ_pure,StateT.run_pure,result,RefillTrace.visited,save_zero]
    have endzero : ∀ f, run f 0 q pending = none := by intro f; simp [run,draw]
    simp only [endzero]
    exact unused _
  | succ fuel ih =>
    intro c q pending len b
    rw [split_draw,randomOracle.run_eq]
    cases h : c q with
    | some d =>
      simp only [pure_bind]
      have law := resume_law c fuel q pending d b ih
      simp only [fixed_hit c fuel q pending len d h,already _ _ _ h] at law
      exact law
    | none =>
      simp only [bind_assoc,pure_bind]
      refine EvalDistEq.trans (EvalDistEq.bind_right _ fun d => resume_law c fuel q pending d b ih) ?_
      simp only [fixed_miss c fuel q pending len _ h]
      exact resample (RefillTrace.index q)
        (fun g => result c (complete c (b,g)) (fuel+1) q pending)

/-- A fresh prefix uses one independent digest and then only 32-byte
requests. The law includes the exact residual state of the real oracle. -/
theorem fresh (c : RawCache) (fuel : ℕ) (q : Wire) (pending : Tape)
    (len : q.length ≠ 32) (new : c q = none) :
    lazyDraw c (fuel+1) q pending =ᵈ
      (fun w => result c (complete c w) (fuel+1) q pending) <$> ($ᵗ World) := by
  rw [split_draw,randomOracle.run_eq,new]
  simp only [bind_assoc,pure_bind]
  refine EvalDistEq.trans (EvalDistEq.bind_right _ fun d =>
    resume_law c fuel q pending d (digestEquiv d) (refills fuel)) ?_
  simp only [fixed_prefix c fuel q pending len]
  have both := paired.bind_left (fun w => pure (result c (complete c w) (fuel+1) q pending) :
    World → ProbComp Result)
  simp only [bind_assoc,pure_bind] at both
  simpa only [map_eq_bind_pure_comp,Function.comp_def] using both

theorem refill_mem (used : Finset Wire) (d : D) :
    d ∈ RefillTrace.refills used ↔ refill d ∈ used := by
  rw [RefillTrace.refills,Finset.mem_image]
  constructor
  · rintro ⟨x,h,rfl⟩
    obtain ⟨mem,len⟩ := Finset.mem_filter.mp h
    rwa [refill_index x len]
  · intro h
    exact ⟨refill d, Finset.mem_filter.mpr ⟨h,by simp [refill,wire]⟩,index_refill d⟩

/-- Projection forgets exactly the non-refill keys. The residual lazy
state induces the same sparse cache as the online simulator. -/
theorem project_save (c : RawCache) (w : World) (used : Finset Wire) :
    project (save c (complete c w) used) =
      RefillTrace.retain (project c) w (RefillTrace.refills used) := by
  funext d
  by_cases h : refill d ∈ used
  · simp only [RefillTrace.retain,refill_mem,ite_eq_left h]
    rw [project,save_apply,ite_eq_left h]
    simp [complete,refill,on_refill]
  · simp [RefillTrace.retain,refill_mem,h,project,save_apply]

theorem project_result (c : RawCache) (w : World) (fuel : ℕ) (q : Wire) :
    project (result c (complete c w) fuel q []).2 =
      (RefillTrace.publish (project c) w fuel q).cache :=
  project_save c w _

theorem first (c : RawCache) (w : World) (fuel : ℕ) (q : Wire)
    (len : q.length ≠ 32) :
    (result c (complete c w) (fuel+1) q []).2 q = some (digestEquiv.symm w.1) := by
  simp [result,save_apply,RefillTrace.visited,complete,fixed,len]

theorem shape (f : Wire → Digest) (fuel : ℕ) (q : Wire) (t : Tape) (x : Wire)
    (mem : x ∈ RefillTrace.visited f fuel q t) :
    x = q ∨ x.length = 32 := by
  induction fuel generalizing q t with
  | zero => simp [RefillTrace.visited] at mem
  | succ n ih =>
    rw [RefillTrace.visited,Finset.mem_insert] at mem
    rcases mem with same | tail
    · exact .inl same
    · split at tail
      · simp at tail
      · rcases ih _ _ tail with rfl | len
        · exact .inr (by simp [wire])
        · exact .inr len

theorem other (c : RawCache) (f : Wire → Digest) (fuel : ℕ) (q : Wire)
    (x : Wire) (ne : x ≠ q) (len : x.length ≠ 32) :
    (result c f fuel q []).2 x = c x := by
  exact ite_eq_right (fun mem => (shape f fuel q [] x mem).elim ne len)

/-- A saved trace replays against every consistent extension of the
cache, with no new digest draws and no writes. -/
def Stored (c : RawCache) (f : Wire → Digest) (fuel : ℕ) (q : Wire) (t : Tape) : Prop :=
  ∀ x ∈ RefillTrace.visited f fuel q t, c x = some (f x)

def Extends (c next : RawCache) : Prop :=
  ∀ x d, c x = some d → next x = some d

theorem Stored.mono {c next : RawCache} {f : Wire → Digest} {fuel : ℕ} {q : Wire}
    {t : Tape} (stored : Stored c f fuel q t) (more : Extends c next) :
    Stored next f fuel q t :=
  fun x mem => more x _ (stored x mem)

theorem stored (c : RawCache) (f : Wire → Digest) (fuel : ℕ) (q : Wire) (t : Tape) :
    Stored (result c f fuel q t).2 f fuel q t := by
  intro x mem
  exact ite_eq_left mem

theorem grows (c : RawCache) (w : World) (fuel : ℕ) (q : Wire)
    (new : c q = none) :
    Extends c (result c (complete c w) fuel q []).2 := by
  intro x d old
  by_cases len : x.length = 32
  · simp [result,save_apply,hit c x len d old,old]
  · have ne : x ≠ q := by rintro rfl; simp [old] at new
    rw [other _ _ _ _ _ ne len,old]

theorem replay {c : RawCache} {f : Wire → Digest} {fuel : ℕ} {q : Wire} {t : Tape}
    (ready : Stored c f fuel q t) :
    lazyDraw c fuel q t = pure (run f fuel q t,c) := by
  induction fuel generalizing q t with
  | zero => simp [lazyDraw,draw,run]
  | succ n ih =>
    have old := ready q (by simp [RefillTrace.visited])
    rw [split_draw,randomOracle.run_eq,old,pure_bind,SamplerReply.step]
    simp only [resume]
    cases h : five (f q) (t ++ words (f q)) with
    | some a => rfl
    | none =>
      apply ih
      intro x mem
      apply ready
      rw [RefillTrace.visited,h]
      exact Finset.mem_insert_of_mem mem

/-- Recover the entire resulting oracle state from the previous state,
the single first answer, and the sparse refill cache. This also works
when the sampler exhausted its fuel. -/
def restore (c : RawCache) (q : Wire) (v : RefillTrace.View) : RawCache :=
  QueryCache.ofFn fun x =>
    if x.length = 32 then (v.cache (RefillTrace.index x)).map digestEquiv.symm
    else if x = q then some (digestEquiv.symm v.first) else c x

theorem restore_short (cache : RawCache) (q : Wire) (v : RefillTrace.View) (w : Wire)
    (len : w.length = 32) :
    restore cache q v w = (v.cache (RefillTrace.index w)).map AlphaPrefix.digestEquiv.symm :=
  ite_eq_left len

theorem project_restore (cache : RawCache) (q : Wire) (v : RefillTrace.View) :
    project (restore cache q v) = v.cache := by
  funext x
  have len : (refill x).length = 32 := by simp [refill,wire]
  rw [project, restore_short _ _ _ _ len, index_refill]
  simp [Function.comp_def]

theorem restored (c : RawCache) (w : World) (fuel : ℕ) (q : Wire) (len : q.length ≠ 32) :
    restore c q (RefillTrace.publish (project c) w (fuel+1) q) =
      (result c (complete c w) (fuel+1) q []).2 := by
  apply QueryCache.ext
  intro x
  let v := RefillTrace.publish (project c) w (fuel+1) q
  change (if x.length = 32 then (v.cache (RefillTrace.index x)).map digestEquiv.symm
    else if x = q then some (digestEquiv.symm v.first) else c x) = _
  by_cases size : x.length = 32
  · dsimp only [v]
    rw [ite_eq_left size,← project_result,project_at _ x size]
    simp [Function.comp_def]
  · rw [ite_eq_right size]
    by_cases e : x = q
    · subst x
      rw [ite_eq_left rfl,first _ _ _ q len]
      rfl
    · rw [ite_eq_right e,other _ _ _ _ _ e size]

open KoalaBear (Ext5)

def view (c : RawCache) (q : Wire) (z : Option Ext5) (v : RefillTrace.View) :
    Response × RawCache :=
  (z.map (fun a => (a, v.tail.getD (0,0))), restore c q v)

def publicResult (r : Result) : Response × RawCache := (report r.1,r.2)

theorem factor (q : FlushKey) (extra : ℕ) (c : RawCache) (w : World) :
    view c q.val (ChallengeView.sample q extra (project c) w)
      (RefillTrace.publish (project c) w (3 + extra) q.val) =
    publicResult (result c (complete c w) (3 + extra) q.val []) := by
  apply Prod.ext
  · simp only [view,ChallengeView.sample,RefillTrace.publish,publicResult,result,complete]
    cases report (run (fixed (project c) w) (3 + extra) q.val []) <;> rfl
  · rw [show 3 + extra = (2 + extra) + 1 by omega]
    exact restored c w (2 + extra) q.val q.property

theorem observed (q : FlushKey) (extra : ℕ) (c : RawCache)
    (new : c q.val = none) {α : Type} (next : Response × RawCache → ProbComp α) :
    (lazyDraw c (3 + extra) q.val [] >>= fun r => next (publicResult r)) =ᵈ
      (($ᵗ World) >>= fun w => next
        (view c q.val (ChallengeView.sample q extra (project c) w)
          (RefillTrace.publish (project c) w (3 + extra) q.val))) := by
  have h := fresh c (2 + extra) q.val [] q.property new
  rw [show 2 + extra + 1 = 3 + extra by omega] at h
  have law := h.bind_left (fun r => next (publicResult r))
  simp only [bind_map_left] at law
  simp only [factor]
  exact law

local instance : SampleableType Ext5 := SampleableType.ofFintype _

/-- The real lazy random oracle against conditional sampling, for any
observer of the encoded reply and the entire remaining digest cache.
The observer has access to every answer from before the fresh call. -/
theorem direct (q : FlushKey) (extra : ℕ) (c : RawCache)
    (new : c q.val = none) (seen : Finset D)
    (outside : ∀ d ∉ seen, project c d = none)
    {α : Type} (next : Response × RawCache → ProbComp α) :
    discreteTVDist
      (lazyDraw c (3 + extra) q.val [] >>= fun r => next (publicResult r))
      (($ᵗ Ext5) >>= fun z => RefillTrace.program q extra (project c) z >>= fun v =>
        next (view c q.val (some z) v)) ≤
    1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 := by
  have cost := RefillTrace.direct q extra (project c) seen outside
    (fun z v => next (view c q.val z v))
  have exactLaw := discreteTVDist.eq_zero_of_evalDistEq (observed q extra c new next)
  exact (discreteTVDist.triangle _ _ _).trans
    ((add_le_add (le_of_eq exactLaw) cost).trans (by rw [zero_add]))

end
end SealStark.LazyDraw
