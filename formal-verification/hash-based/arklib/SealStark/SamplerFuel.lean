module

public import SealStark.AdaptiveChallenge
public import VCVio.EvalDist.ProbabilityBounds

/-! Stopping at the first exhaustion of a withdrawal challenge. -/

@[expose] public section

namespace SealStark.SamplerFuel

open OracleComp OracleSpec LeafCache LeafOracle
open FirstAlphaBridge FirstAlphaBridge.Online DigestExperiment
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

variable {α : Type}

def stop : (q : RealAPI.Domain) → RealAPI q → Bool
  | .inl _, _ => false
  | .inr (.inl _), _ => false
  | .inr (.inr _), r => r.isNone

def checked : QueryImpl RealAPI (OptionT (OracleComp RealAPI)) :=
  fun q => OptionT.mk do
    let a ← liftM (RealAPI.query q)
    return if stop q a then none else some a

/-- Keep the same queries and answers, but return an outer `none` as soon
as a typed query exhausts, even if the caller would ignore that answer. -/
def monitor (client : OracleComp RealAPI α) : OracleComp RealAPI (Option α) :=
  (simulateQ checked client).run

theorem monitor_pure (a : α) : monitor (pure a) = pure (some a) := by
  simp [monitor]

theorem monitor_step (q : RealAPI.Domain) (next : RealAPI q → OracleComp RealAPI α) :
    monitor ((liftM (RealAPI.query q) : OracleComp RealAPI _) >>= next) =
    ((liftM (RealAPI.query q) : OracleComp RealAPI _) >>= fun a =>
      if stop q a then pure none else monitor (next a)) := by
  simp only [monitor,simulateQ_bind,simulateQ_spec_query,OptionT.run_bind,
    Option.elimM,checked,OptionT.run_mk,bind_assoc,pure_bind]
  apply bind_congr
  intro a
  split <;> rfl

theorem monitor_cost (client : OracleComp RealAPI α) (Q : ℕ)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    IsQueryBoundP (monitor client) (fun q => isPublic q = true) Q := by
  induction client using OracleComp.inductionOn generalizing Q with
  | pure x => simp [monitor_pure]
  | query_bind q next ih =>
    rw [isQueryBoundP_query_bind_iff] at bound
    rw [monitor_step,isQueryBoundP_query_bind_iff]
    refine ⟨bound.1,fun a => ?_⟩
    split
    · exact isQueryBoundP_pure _ _ _
    · exact ih a _ (bound.2 a)

variable (seeds : DigestRoute.Seeds) (extra : ℕ)

/-- Every typed ideal dispatch provides an answer, so the monitor
preserves the entire output, including any deliberate client failure. -/
theorem ideal_monitor (client : OracleComp RealAPI α) (s : Tables) (d : PublicCache) :
    ideal seeds extra (monitor client) s d = some <$> ideal seeds extra client s d := by
  induction client using OracleComp.inductionOn generalizing s d with
  | pure a => simp [monitor_pure,ideal_pure]
  | query_bind q next ih =>
    rw [monitor_step]
    rcases q with i | bs | k
    · rw [ideal_coins,ideal_coins,map_bind]
      exact bind_congr fun y => ih y s d
    · rw [ideal_raw,ideal_raw,map_bind]
      exact bind_congr fun p => ih p.1.1 p.1.2 p.2
    · rw [ideal_typed,ideal_typed,map_bind]
      exact bind_congr fun p => ih (some (p.1.1.1,p.1.1.2.tail)) p.1.2 p.2

theorem ideal_total (client : OracleComp RealAPI α) :
    runIdeal ((simulator (seeds false) extra).apply (monitor client)) =
      some <$> runIdeal ((simulator (seeds false) extra).apply client) := by
  rw [Online.experiment,Online.experiment]
  exact ideal_monitor seeds extra client empty ∅

theorem exhaustion (client : OracleComp RealAPI α) (Q : ℕ)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    Pr{let r ← runReal seeds extra (monitor client)}[r = none] ≤
      ENNReal.ofReal (allowance extra Q) := by
  have h := event_bound seeds extra Q (monitor client) (monitor_cost client Q bound) (· = none)
  rw [ideal_total] at h
  simpa using h

def permits (event : α → Prop) : Option α → Prop
  | none => True
  | some x => event x

/-- Compare a longer draw to the monitored draw without a fresh-query
assumption. Both read the same cache until the first successful block or
the cutoff. At the cutoff the monitored run grants the event. -/
theorem draw_le (event : α → Prop) (fuel more : ℕ) (q : Wire)
    (pending : SamplerReply.Tape) (c : Cache) (f : LazyDraw.Result → ProbComp α)
    (g : LazyDraw.Result → ProbComp (Option α))
    (cutoff : ∀ u, g (none,u) = pure none)
    (success : ∀ r u, Pr{let x ← f (some r,u)}[event x] ≤
      Pr{let x ← g (some r,u)}[permits event x]) :
    Pr{let x ← (LazyDraw.lazyDraw c (fuel + more) q pending >>= f)}[event x] ≤
    Pr{let x ← (LazyDraw.lazyDraw c fuel q pending >>= g)}[permits event x] := by
  induction fuel generalizing q pending c with
  | zero =>
    have empty : LazyDraw.lazyDraw c 0 q pending = pure (none,c) := by
      simp [LazyDraw.lazyDraw,TraceAlpha.draw]
    rw [empty,pure_bind,cutoff]
    simp [permits]
  | succ fuel ih =>
    rw [Nat.succ_add,LazyDraw.split_draw,LazyDraw.split_draw,bind_assoc,bind_assoc]
    refine prEvent_bind_mono_of_forall_le _ _ _ _ _ ?_
    rintro ⟨digest,u⟩
    simp only [LazyDraw.resume]
    split
    · simp only [pure_bind]
      exact success _ _
    · exact ih _ _ _

/-- For a public challenge that succeeds at the shorter cutoff the two
real games take the same branch with the same cache. This argument also
covers every raw query and private coin before or after that call. -/
theorem longer_le (more : ℕ) (client : OracleComp RealAPI α) (c : Cache) (event : α → Prop) :
    Pr{let x ← real seeds (extra + more) client c}[event x] ≤
      Pr{let x ← real seeds extra (monitor client) c}[permits event x] := by
  induction client using OracleComp.inductionOn generalizing c with
  | pure x => simp [real_pure,monitor_pure,permits]
  | query_bind q next ih =>
    rw [monitor_step]
    rcases q with i | bs | k
    · rw [real_coins,real_coins]
      exact prEvent_bind_mono_of_forall_le _ _ _ _ _ fun x => ih x c
    · rw [real_raw,real_raw]
      exact prEvent_bind_mono_of_forall_le _ _ _ _ _ fun p => ih _ p.2
    · rw [real_typed,real_typed,← Nat.add_assoc]
      refine draw_le _ _ _ _ _ _ _ _ ?_ ?_
      · intro u
        exact real_pure _ _ _ _
      · intro r u
        cases SamplerReply.report (some r) with
        | none => simp [stop,real_pure,permits]
        | some a =>
          simp only [stop,Option.isNone_some,Bool.false_eq_true,ite_false]
          exact ih _ u

/-- A *single* comparison to the shorter monitored experiment suffices.
The ideal game always continues, so its probability of the granted event
is precisely that of the original client. -/
theorem transfer (more : ℕ) (client : OracleComp RealAPI α) (Q : ℕ)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) (event : α → Prop) :
    Pr{let x ← runReal seeds (extra + more) client}[event x] ≤
      Pr{let x ← runIdeal ((simulator (seeds false) extra).apply client)}[event x] +
        ENNReal.ofReal (allowance extra Q) := by
  have low := event_bound seeds extra Q (monitor client)
    (monitor_cost client Q bound) (permits event)
  rw [ideal_total,DigestExperiment.experiment] at low
  rw [DigestExperiment.experiment]
  refine (longer_le seeds extra more client ∅ event).trans ?_
  simpa [permits,Function.comp_def] using low

/-- The distance bound uses the monitored cutoff only, independently of
how many additional blocks the real sampler is allowed to read. -/
theorem distance_longer (more : ℕ) (client : OracleComp RealAPI α) (Q : ℕ)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    discreteTVDist (runReal seeds (extra + more) client)
      (runIdeal ((simulator (seeds false) extra).apply client)) ≤ allowance extra Q := by
  have nonneg : 0 ≤ allowance extra Q := by unfold allowance; positivity
  refine ChallengeView.distance _ _ nonneg fun event => ?_
  have finite := ENNReal.add_ne_top.mpr
    ⟨prEvent_ne_top (event <$> runIdeal ((simulator (seeds false) extra).apply client)),
      ENNReal.ofReal_ne_top (r := allowance extra Q)⟩
  have h := ENNReal.toReal_mono finite (transfer seeds extra more client Q bound event)
  rwa [ENNReal.toReal_add (prEvent_ne_top _) ENNReal.ofReal_ne_top,ENNReal.toReal_ofReal nonneg] at h

/-- One simulator with three blocks of fuel works for all larger finite
limits and all adaptive clients. The actual digest work is counted
separately from the number of typed ideal queries. -/
theorem common_simulator (seeds : DigestRoute.Seeds) :
    ∃ sim : Simulator, ∀ (more Q : ℕ) {α : Type} (client : OracleComp RealAPI α),
      IsQueryBoundP client (fun q => isPublic q = true) Q →
        IsQueryBoundP (sim.apply client) (fun q => isAlpha q = true) Q ∧
        discreteTVDist (runReal seeds more client) (runIdeal (sim.apply client)) ≤
          allowance 0 Q := by
  refine ⟨simulator (seeds false) 0, ?_⟩
  intro more Q α client bound
  refine ⟨budget _ _ Q client bound, ?_⟩
  have result := distance_longer seeds 0 more client Q bound
  rw [Nat.zero_add] at result
  exact result

/-- The bound at cutoff three is uniform in the real finite retry limit. -/
theorem uniform_distance (seeds : DigestRoute.Seeds) (more Q : ℕ) (client : OracleComp RealAPI α)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) (calls : Q ≤ 2^64) :
    discreteTVDist (runReal seeds more client)
      (runIdeal ((simulator (seeds false) 0).apply client)) < 1/(2:ℝ)^61 := by
  have h := distance_longer seeds 0 more client Q bound
  rw [Nat.zero_add] at h
  exact h.trans_lt (allowance_small (by decide) calls)

open SamplerReply (Tape World)
open TraceAlpha (words five)
open AlphaPrefix (digestEquiv)

/-- A possible finite table in the model in which every candidate is
rejected. The monitor must account for outcomes of this kind. -/
def rejected : SealPool.OpeningBinding.Digest := digestEquiv.symm RefillTrace.rejectedBlock

theorem reject_all (fuel : ℕ) (q : Wire) (pending : Tape)
    (bad : ∀ tail, KeccakSampling.readField (pending ++ tail) = KeccakSampling.readField tail) :
    SamplerReply.run (fun _ => rejected) fuel q pending = none := by
  induction fuel generalizing q pending with
  | zero => rfl
  | succ fuel ih =>
    have skip (ws : Tape) :
        KeccakSampling.readField (0x7fffffff :: ws) = KeccakSampling.readField ws := by
      rw [KeccakSampling.readField, dite_eq_right (by rw [QuerySampling.lowBits_eq]; decide)]
    have more (tail : Tape) :
        KeccakSampling.readField ((pending ++ words rejected) ++ tail) =
          KeccakSampling.readField tail := by
      rw [List.append_assoc,bad,AlphaPrefix.words_agree]
      simp only [rejected,Equiv.apply_symm_apply,RefillTrace.rejectedBlock,List.ofFn_succ,
        List.ofFn_zero,List.cons_append,List.nil_append,skip]
    have no := more []
    rw [List.append_nil] at no
    have decline : five rejected (pending ++ words rejected) = none := by
      simp only [five,no]
      rfl
    rw [SamplerReply.step,decline]
    exact ih _ _ more

theorem exhaustion_possible (k : AlphaKey) :
    none ∈ support (runReal seeds extra (monitor (request k))) := by
  let q := prefixInput seeds k
  let w : World := (RefillTrace.rejectedBlock,fun _ => RefillTrace.rejectedBlock)
  have total : LazyDraw.complete ∅ w = fun _ => rejected := by
    funext x
    simp [LazyDraw.complete,SamplerReply.fixed,w,LazyDraw.project,rejected]
  have run : SamplerReply.run (LazyDraw.complete ∅ w) (3 + extra) q [] = none := by
    rw [total]
    exact reject_all _ _ _ (fun _ => rfl)
  have first := LazyDraw.fresh ∅ (2+extra) q [] (AlphaPrefix.not_refill _ _) rfl
  rw [show 2+extra+1 = 3+extra by omega] at first
  let out := LazyDraw.result ∅ (LazyDraw.complete ∅ w) (3+extra) q []
  have possible : out ∈ support (LazyDraw.lazyDraw ∅ (3+extra) q []) := by
    rw [support_eq_of_evalDistEq first,support_map]
    exact ⟨w,by simp,rfl⟩
  have reported : SamplerReply.report out.1 = none := by
    change SamplerReply.report (SamplerReply.run _ _ _ _) = none
    rw [run]
    rfl
  have step : request k =
      (liftM (RealAPI.query (.inr (.inr k))) : OracleComp RealAPI _) >>= pure := by
    simp [request]
  rw [DigestExperiment.experiment,step,monitor_step,real_typed,mem_support_bind_iff]
  refine ⟨out,possible,?_⟩
  simp [reported,stop,real_pure]

/-- Exhaustion is genuinely possible in the lazy random oracle, and its
probability stays within the one-call allowance for every finite limit. -/
theorem one_call (k : AlphaKey) :
    0 < Pr{let r ← runReal seeds extra (monitor (request k))}[r = none] ∧
    Pr{let r ← runReal seeds extra (monitor (request k))}[r = none] ≤
      ENNReal.ofReal (allowance extra 1) :=
  ⟨pos_iff_ne_zero.mpr (prEvent_ne_zero_of_mem_support (exhaustion_possible seeds extra k)),
    exhaustion seeds extra _ 1 (request_public k)⟩

/-- Account separately for the real byte calls, the typed ideal calls
and the statistical loss, with one fixed ideal simulator. -/
theorem accounting (more Q : ℕ) (client : OracleComp RealAPI Bool)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    let routed := DigestRoute.requests seeds (3 + more) (client.mapLens directLens)
    let simulated := (simulator (seeds false) 0).apply client
    IsQueryBoundP routed DigestRoute.charged Q ∧
      IsQueryBoundP routed DigestRoute.digest (Q * (3 + more)) ∧
      IsQueryBoundP simulated (fun q => isAlpha q = true) Q ∧
      discreteTVDist (runReal seeds more client) (runIdeal simulated) ≤ allowance 0 Q := by
  obtain ⟨recognized,all⟩ := concrete_cost seeds (3 + more) Q client bound
  rw [max_eq_right (by omega : 1 ≤ 3 + more)] at all
  have h := distance_longer seeds 0 more client Q bound
  rw [Nat.zero_add] at h
  exact ⟨recognized,all,budget _ _ _ client bound,h⟩

/-- A client that discards the answer cannot hide exhaustion from the
monitor. Its ordinary result is the same constant in every execution. -/
def discard (k : AlphaKey) : OracleComp RealAPI Bool := request k >>= fun _ => pure false

theorem discard_control (k : AlphaKey) :
    (runReal seeds extra (discard k) =ᵈ (pure false : ProbComp Bool)) ∧
      0 < Pr{let r ← runReal seeds extra (monitor (discard k))}[r = none] ∧
      Pr{let r ← runReal seeds extra (monitor (discard k))}[r = none] ≤
        ENNReal.ofReal (allowance extra 1) := by
  have raw : runReal seeds extra (discard k) =ᵈ (pure false : ProbComp Bool) := by
    let : MeasurableSpace Bool := ⊤
    apply evalDistEq_iff_evalDist_eq.mpr
    rw [DigestExperiment.experiment,discard,request,real_typed]
    simp only [real_pure]
    exact OracleComp.evalDist_bind_const _ _
  have cost : IsQueryBoundP (discard k) (fun q => isPublic q = true) 1 := by
    simp [discard,request]
  refine ⟨raw,?_,exhaustion seeds extra _ 1 cost⟩
  have loss := exhaustion_possible seeds extra k
  have step : request k =
      (liftM (RealAPI.query (.inr (.inr k))) : OracleComp RealAPI _) >>= pure := by
    simp [request]
  rw [DigestExperiment.experiment,step,monitor_step,real_typed,mem_support_bind_iff] at loss
  obtain ⟨p,hp,stops⟩ := loss
  apply pos_iff_ne_zero.mpr
  apply prEvent_ne_zero_of_mem_support
  rw [DigestExperiment.experiment,discard,request,monitor_step,real_typed,mem_support_bind_iff]
  refine ⟨p,hp,?_⟩
  split at stops
  next yes => simp [yes,real_pure]
  next => simp [monitor_pure,real_pure] at stops

end
end SealStark.SamplerFuel
