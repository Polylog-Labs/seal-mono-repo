module

public import SealStark.DigestState
public import VCVio.OracleComp.EvalDist.DiscreteTVDistBind

/-! Adaptive comparison for the withdrawal first challenge in the shared random oracle. -/

@[expose] public section

namespace SealStark.DigestExperiment

open OracleComp OracleSpec LeafCache LeafOracle
open FirstAlphaBridge FirstAlphaBridge.Online
open scoped Classical ProbabilityTheory

noncomputable section

variable {α : Type} (seeds : DigestRoute.Seeds) (extra : ℕ)

def ideal (client : OracleComp RealAPI α) (s : Tables) (d : PublicCache) : ProbComp α :=
  (fun p => p.1.1) <$> Online.execute (seeds false) extra client s d

theorem ideal_pure (a : α) (s : Tables) (d : PublicCache) :
    ideal seeds extra (pure a) s d = pure a := by
  simp [ideal,Online.execute,evaluate_pure]

theorem ideal_step (q : RealAPI.Domain) (next : RealAPI q → OracleComp RealAPI α)
    (s : Tables) (d : PublicCache) :
    ideal seeds extra ((liftM (RealAPI.query q) : OracleComp RealAPI _) >>= next) s d =
      evaluate (((simulator (seeds false) extra).step q).run s) d >>= fun p =>
        ideal seeds extra (next p.1.1) p.1.2 p.2 := by
  simp only [ideal,Online.execute,simulateQ_bind,simulateQ_spec_query,StateT.run_bind,
    evaluate_bind,map_bind]

theorem ideal_coins (i : unifSpec.Domain) (next : unifSpec i → OracleComp RealAPI α)
    (s : Tables) (d : PublicCache) :
    ideal seeds extra ((liftM (RealAPI.query (.inl i)) : OracleComp RealAPI _) >>= next) s d =
      (liftM (unifSpec.query i) : ProbComp _) >>= fun x => ideal seeds extra (next x) s d := by
  rw [ideal_step]
  simp only [Simulator.step,StateT.run_monadLift]
  rfl

theorem ideal_raw (bs : List UInt8) (next : Digest → OracleComp RealAPI α)
    (s : Tables) (d : PublicCache) :
    ideal seeds extra ((liftM (RealAPI.query (.inr (.inl bs))) : OracleComp RealAPI _) >>= next) s d =
      evaluate ((Online.raw (seeds false) extra bs).run s) d >>= fun p =>
        ideal seeds extra (next p.1.1) p.1.2 p.2 := by
  rw [ideal_step]
  rfl

theorem ideal_prefix (k : AlphaKey) (next : Digest → OracleComp RealAPI α)
    (s : Tables) (d : PublicCache) :
    ideal seeds extra ((liftM (RealAPI.query
      (.inr (.inl (prefixBytes (seeds false) k)))) : OracleComp RealAPI _) >>= next) s d =
      evaluate (dispatch (seeds false) extra k s) d >>= fun p =>
        ideal seeds extra (next p.1.1.2.first) p.1.2 p.2 := by
  rw [ideal_raw,prefix_route,evaluate_map,bind_map_left]
  rfl

theorem ideal_typed (k : AlphaKey) (next : AlphaReply → OracleComp RealAPI α)
    (s : Tables) (d : PublicCache) :
    ideal seeds extra ((liftM (RealAPI.query (.inr (.inr k))) : OracleComp RealAPI _) >>= next) s d =
      evaluate (dispatch (seeds false) extra k s) d >>= fun p =>
        ideal seeds extra (next (some (p.1.1.1,p.1.1.2.tail))) p.1.2 p.2 := by
  rw [ideal_step,typed_route,evaluate_map,bind_map_left]
  rfl

open AlphaPrefix (digestEquiv)

variable {seeds extra} {c : Cache} {s : Tables} {d : PublicCache}
  {n : ℕ} {bs : List UInt8}

local instance : SampleableType Quintic := SampleableType.ofFintype _
local instance : SampleableType SealPool.OpeningBinding.Digest := SampleableType.ofFintype _

theorem Related.ideal_hit (h : Related seeds extra c s d)
    (away : prefixKey (seeds false) bs = none) (x : SealPool.OpeningBinding.Digest)
    (old : c (wire bs) = some x) (next : Digest → OracleComp RealAPI α) :
    ideal seeds extra ((liftM (RealAPI.query (.inr (.inl bs))) : OracleComp RealAPI _) >>= next) s d =
      ideal seeds extra (next (digestEquiv x)) s d := by
  rw [ideal_raw]
  simp only [Online.raw,StateT.run,away]
  by_cases len : bs.length = 32
  · rw [ite_eq_left len,h.short bs len,old]
    simp [evaluate_pure]
  · rw [ite_eq_right len,evaluate_map,Online.forward,evaluate_query,randomOracle.run_eq,
      h.other bs away len,old]
    simp

theorem Related.ideal_miss (h : Related seeds extra c s d)
    (away : prefixKey (seeds false) bs = none) (miss : c (wire bs) = none)
    (next : Digest → OracleComp RealAPI α) :
    ideal seeds extra ((liftM (RealAPI.query (.inr (.inl bs))) : OracleComp RealAPI _) >>= next) s d =
      ($ᵗ Digest) >>= fun y => ideal seeds extra (next y) (reserveRaw s bs y)
        (d.cacheQuery (.inl bs) y) := by
  rw [ideal_raw]
  simp only [Online.raw,StateT.run,away]
  by_cases len : bs.length = 32
  · rw [ite_eq_left len,h.short bs len,miss]
    simp only [Option.map_none]
    rw [evaluate_map,Online.forward,evaluate_query,randomOracle.run_eq,h.unseen bs away miss]
    simp only [bind_assoc,bind_map_left,pure_bind,reserveRaw,ite_eq_left len]
    rfl
  · rw [ite_eq_right len,evaluate_map,Online.forward,evaluate_query,randomOracle.run_eq,h.unseen bs away miss]
    simp only [bind_assoc,bind_map_left,pure_bind,reserveRaw,ite_eq_right len]
    rfl

/-- The induction hypothesis after one public query. -/
def Tail {β : Type} (seeds : DigestRoute.Seeds) (extra n : ℕ) (ε : ℝ)
    (next : β → OracleComp RealAPI α) : Prop :=
  ∀ y c s d, Related seeds extra c s d → Good (seeds false) extra s (n + (2 + extra)) →
    discreteTVDist (real seeds extra (next y) c) (ideal seeds extra (next y) s d) ≤ ε

theorem Related.reserved (h : Related seeds extra c s d) (good : Good (seeds false) extra s n)
    (miss : c (wire bs) = none) (x : Digest) :
    Good (seeds false) extra (reserveRaw s bs x) (n + (2 + extra)) := by
  unfold reserveRaw
  split
  next len =>
    have missing : s.refills (RefillTrace.index (wire bs)) = none := by
      rw [h.short bs len,miss]
      rfl
    exact (reserve good _ x missing).2.mono (by omega)
  next => exact good.mono (by omega)

variable {ε : ℝ}

theorem Related.ordinary (h : Related seeds extra c s d) (good : Good (seeds false) extra s n)
    (away : prefixKey (seeds false) bs = none) (next : Digest → OracleComp RealAPI α)
    (ih : Tail seeds extra n ε next) :
    let client := (liftM (RealAPI.query (.inr (.inl bs))) : OracleComp RealAPI _) >>= next
    discreteTVDist (real seeds extra client c) (ideal seeds extra client s d) ≤ ε := by
  dsimp only
  rw [real_raw,randomOracle.run_eq]
  cases prior : c (wire bs) with
  | some x =>
    rw [pure_bind,h.ideal_hit away _ prior]
    exact ih _ _ _ _ h (good.mono (by omega))
  | none =>
    rw [h.ideal_miss away prior]
    have move := (SampleableType.map_uniformSample_evalDistEq_of_bijective
      digestEquiv.bijective).bind_left (fun y =>
        ideal seeds extra (next y) (reserveRaw s bs y) (d.cacheQuery (.inl bs) y))
    simp only [bind_map_left] at move
    rw [discreteTVDist.congr_evalDistEq (EvalDistEq.refl _) move.symm]
    simp only [bind_assoc,pure_bind]
    refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun x _ => ?_
    exact ih _ _ _ _ (h.forward bs away prior x) (h.reserved good prior _)

def cost (n : ℕ) : ℝ := 1/(2:ℝ)^126 + (2*n+1)/(2:ℝ)^256

theorem cost_nonneg (n : ℕ) : 0 ≤ cost n := by unfold cost; positivity

theorem cost_mono : Monotone cost := by
  intro n m le
  unfold cost
  gcongr

theorem Related.joint_le (h : Related seeds extra c s d) (good : Good (seeds false) extra s n)
    (k : AlphaKey) (cont : Observation → ProbComp α) :
    discreteTVDist (joint seeds extra k c >>= cont)
      (evaluate (dispatch (seeds false) extra k s) d >>= fun out =>
        cont (mirror seeds k c out)) ≤ cost n := by
  have read := h.keys k
  cases prior : s.keys k with
  | none =>
    rw [prior,Option.map_none] at read
    exact fresh_joint seeds extra k c h.agree good prior read h.refills cont
  | some a =>
    rw [prior,Option.map_some] at read
    obtain ⟨f,trace,hit⟩ := h.replay k a prior
    rw [cached_joint seeds extra k c h.agree prior read h.refills trace hit,bind_map_left,
      discreteTVDist.self]
    exact cost_nonneg n

/-- Charge for this observation once. In the second comparison both runs use
the same ideal dispatch, so we need the induction hypothesis only for its
reachable outputs. -/
theorem Related.projected {β : Type} (h : Related seeds extra c s d)
    (good : Good (seeds false) extra s n) (k : AlphaKey)
    (view : Digest × AlphaReply → β) (next : β → OracleComp RealAPI α)
    (ih : Tail seeds extra n ε next) :
    discreteTVDist
      (joint seeds extra k c >>= fun p => real seeds extra (next (view p.1)) p.2)
      (evaluate (dispatch (seeds false) extra k s) d >>= fun out =>
        ideal seeds extra (next (view (mirror seeds k c out).1)) out.1.2 out.2) ≤
      cost n + ε := by
  have first := h.joint_le good k (fun p => real seeds extra (next (view p.1)) p.2)
  refine (discreteTVDist.triangle _ _ _).trans (add_le_add first ?_)
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun out hit => ?_
  obtain ⟨related,bounded⟩ := h.dispatch_step good k out hit
  exact ih _ _ _ _ related bounded

theorem Related.raw_step (h : Related seeds extra c s d) (good : Good (seeds false) extra s n)
    (bs : List UInt8) (next : Digest → OracleComp RealAPI α) (ih : Tail seeds extra n ε next) :
    let client := (liftM (RealAPI.query (.inr (.inl bs))) : OracleComp RealAPI _) >>= next
    discreteTVDist (real seeds extra client c) (ideal seeds extra client s d) ≤ cost n + ε := by
  cases e : prefixKey (seeds false) bs with
  | none =>
    exact (h.ordinary good e next ih).trans (le_add_of_nonneg_left (cost_nonneg _))
  | some k =>
    have eq := (recognizes _ _ _).mp e
    subst bs
    dsimp only
    rw [ideal_prefix,discreteTVDist.congr_evalDistEq (raw_prefix seeds extra k next c)
      (EvalDistEq.refl _)]
    exact h.projected good k Prod.fst next ih

theorem Related.typed_step (h : Related seeds extra c s d) (good : Good (seeds false) extra s n)
    (k : AlphaKey) (next : AlphaReply → OracleComp RealAPI α) (ih : Tail seeds extra n ε next) :
    let client := (liftM (RealAPI.query (.inr (.inr k))) : OracleComp RealAPI _) >>= next
    discreteTVDist (real seeds extra client c) (ideal seeds extra client s d) ≤ cost n + ε := by
  dsimp only
  rw [typed,ideal_typed]
  exact h.projected good k Prod.snd next ih

/-- The cap covers reservations already present and the remaining public
calls. Private coins can change the continuation but use no part of it. -/
theorem adaptive_from (client : OracleComp RealAPI α) (cap Q : ℕ)
    (h : Related seeds extra c s d) (good : Good (seeds false) extra s n)
    (room : n + (2 + extra) * Q ≤ cap)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    discreteTVDist (real seeds extra client c) (ideal seeds extra client s d) ≤
      Q * cost cap := by
  induction client using OracleComp.inductionOn generalizing Q n c s d with
  | pure x =>
    rw [real_pure,ideal_pure,discreteTVDist.self]
    exact mul_nonneg (Nat.cast_nonneg _) (cost_nonneg _)
  | query_bind q next ih =>
    rw [isQueryBoundP_query_bind_iff] at bound
    cases q with
    | inl i =>
      rw [real_coins,ideal_coins]
      refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun x _ => ?_
      exact ih x Q h good room (bound.2 x)
    | inr pub =>
      have pos : 0 < Q := bound.1.resolve_left (not_not.mpr rfl)
      cases Q with
      | zero => omega
      | succ q =>
        rw [Nat.mul_succ] at room
        have available : n + (2 + extra) + (2 + extra) * q ≤ cap := by omega
        have rest : Tail seeds extra n (q * cost cap) next := by
          intro y c' s' d' related valid
          exact ih y q related valid available (bound.2 y)
        rw [Nat.cast_succ,add_mul,one_mul,add_comm]
        refine le_trans ?_ (add_le_add (cost_mono (show n ≤ cap by omega)) le_rfl)
        cases pub with
        | inl bs => exact h.raw_step good bs next rest
        | inr k => exact h.typed_step good k next rest

theorem distance (seeds : DigestRoute.Seeds) (extra Q : ℕ) (client : OracleComp RealAPI α)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    discreteTVDist (runReal seeds extra client)
      (runIdeal ((simulator (seeds false) extra).apply client)) ≤ allowance extra Q := by
  rw [experiment,Online.experiment]
  have room : 0 + (2 + extra) * Q ≤ (3 + extra) * Q := by
    rw [zero_add]
    exact Nat.mul_le_mul_right Q (by omega)
  exact adaptive_from client _ Q (empty_related seeds extra) (initial _ _) room bound

/-- One online simulator works simultaneously at every public-call budget
and for every result type, including the full adaptive transcript. -/
theorem bridge (seeds : DigestRoute.Seeds) (extra : ℕ) : Obligation seeds extra := by
  refine ⟨simulator (seeds false) extra, ?_⟩
  intro Q α client bound
  exact ⟨budget _ _ Q client bound,distance seeds extra Q client bound⟩

theorem bounded_distance (seeds : DigestRoute.Seeds) {extra Q : ℕ}
    (fuel : 3 + extra ≤ 2^64) (calls : Q ≤ 2^64) (client : OracleComp RealAPI α)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    discreteTVDist (runReal seeds extra client)
      (runIdeal ((simulator (seeds false) extra).apply client)) < 1/(2:ℝ)^61 :=
  (distance seeds extra Q client bound).trans_lt (allowance_small fuel calls)

open scoped ENNReal

/-- Transfer any event on the client's output. The ideal event can, for
example, test the result of a computation chosen after the raw answers. -/
theorem event_bound (seeds : DigestRoute.Seeds) (extra Q : ℕ) (client : OracleComp RealAPI α)
    (bound : IsQueryBoundP client (fun q => isPublic q = true) Q) (event : α → Prop) :
    Pr{let x ← runReal seeds extra client}[event x] ≤
      Pr{let x ← runIdeal ((simulator (seeds false) extra).apply client)}[event x] +
        ENNReal.ofReal (allowance extra Q) :=
  prEvent_le_of_discreteTVDist_le _ _ event (distance seeds extra Q client bound) le_rfl

/-- Concrete adaptive client. Use the first raw answer as a refill input,
then ask for the typed response at the original key. Return everything. -/
def probe (seed : TraceAlpha.Seed) (k : AlphaKey) :
    OracleComp RealAPI (Digest × Digest × AlphaReply) := do
  let a ← liftM (RealAPI.query (.inr (.inl (prefixBytes seed k))))
  let bs := (digestEquiv.symm a).toList
  let b ← liftM (RealAPI.query (.inr (.inl bs)))
  let r ← request k
  return (a,b,r)

theorem probe_count (seed : TraceAlpha.Seed) (k : AlphaKey) :
    IsQueryBoundP (probe seed k) (fun q => isPublic q = true) 3 ∧
    ¬ IsQueryBoundP (probe seed k) (fun q => isPublic q = true) 2 := by
  simp [probe,request,isQueryBoundP_query_bind_iff,isPublic]

theorem probe_distance (seeds : DigestRoute.Seeds) (k : AlphaKey) :
    let client := probe (seeds false) k
    discreteTVDist (runReal seeds 0 client)
      (runIdeal ((simulator (seeds false) 0).apply client)) < 1/(2:ℝ)^124 := by
  exact (distance seeds 0 3 _ (probe_count (seeds false) k).1).trans_lt
    (by norm_num [allowance])

end
end SealStark.DigestExperiment
