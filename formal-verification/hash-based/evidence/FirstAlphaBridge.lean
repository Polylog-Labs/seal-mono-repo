import SealStark.NonceSearch
import SealStark.RefillTrace

namespace SealStark.FirstAlphaBridge

open OracleComp OracleSpec
open scoped ProbabilityTheory ENNReal

abbrev Word := Fin KoalaBear.fieldSize
abbrev Digest := KeccakSampling.Digest
abbrev Quintic := KoalaBear.Ext5

-- The first challenge node consists of the trace commitment. The statement
-- consists of the 76 canonical public values for this profile.
abbrev AlphaKey := (Fin 76 → Word) × Digest
abbrev RawHash := List UInt8 →ₒ Digest
abbrev AlphaReply := Option (Quintic × Digest × Fin 9)
abbrev RealAPI := unifSpec + (RawHash + (AlphaKey →ₒ AlphaReply))
abbrev IdealAPI := unifSpec + (RawHash + (AlphaKey →ₒ Quintic))

def alphaKeyEquiv : AlphaPrefix.Key false ≃ AlphaKey := AlphaPrefix.wordKey false

/-- Recognize the actual typed key at a raw query, whether the query
happened before or after the first alpha request. -/
def prefixKey (seed : TraceAlpha.Seed) (bs : List UInt8) : Option AlphaKey :=
  (AlphaPrefix.decode false seed (LeafOracle.wire bs)).map alphaKeyEquiv

def prefixBytes (seed : TraceAlpha.Seed) (k : AlphaKey) : List UInt8 :=
  (AlphaPrefix.encode seed (alphaKeyEquiv.symm k)).map UInt8.ofFin

theorem recognizes (seed : TraceAlpha.Seed) (bs : List UInt8) (k : AlphaKey) :
    prefixKey seed bs = some k ↔ prefixBytes seed k = bs := by
  have inj : Function.Injective LeafOracle.wire := by
    have inv : Function.LeftInverse (fun w : LeafOracle.Wire => w.map UInt8.ofFin) LeafOracle.wire := by
      intro s
      simp [LeafOracle.wire,Function.comp_def]
    exact inv.injective
  have maps : prefixBytes seed k = bs ↔
      LeafOracle.wire (prefixBytes seed k) = LeafOracle.wire bs := inj.eq_iff.symm
  rw [maps]
  have reverse : LeafOracle.wire (prefixBytes seed k) =
      AlphaPrefix.encode seed (alphaKeyEquiv.symm k) := by
    simp [LeafOracle.wire,prefixBytes,Function.comp_def]
  rw [reverse, ← AlphaPrefix.decode_iff]
  unfold prefixKey
  rw [Option.map_eq_some_iff]
  constructor
  · rintro ⟨a,h,rfl⟩
    simpa using h
  · intro h
    exact ⟨_, h, Equiv.apply_symm_apply _ _⟩

#print axioms SealStark.AlphaPrefix.words_agree
#print axioms SealStark.AlphaPrefix.encode_injective
#print axioms SealStark.AlphaPrefix.decode_iff
#print axioms SealStark.AlphaPrefix.not_merkle_or_refill
#print axioms SealStark.AlphaPrefix.different_profile
#print axioms SealStark.AlphaPrefix.project_update
#print axioms SealStark.AlphaPrefix.project_other
#print axioms SealStark.AlphaPrefix.projected_query
#print axioms SealStark.AlphaPrefix.raw_cost
#print axioms SealStark.AlphaPrefix.typed_cost
#print axioms SealStark.DigestRoute.restore
#print axioms SealStark.DigestRoute.no_copy
#print axioms SealStark.DigestRoute.update
#print axioms SealStark.DigestRoute.adaptive
#print axioms SealStark.DigestRoute.adaptive_coins
#print axioms SealStark.DigestRoute.mixed
#print axioms SealStark.DigestRoute.typed_bound
#print axioms SealStark.DigestRoute.digest_bound
#print axioms SealStark.DigestRoute.needs_one
#print axioms SealStark.DigestRoute.stage_cost
#print axioms recognizes

private def isPublic : RealAPI.Domain → Bool
  | .inl _ => false
  | .inr _ => true

/-- Run the withdrawal probe against the executable two-profile
interface. Raw bytes and alpha requests use the same digest oracle.
The response includes the final digest and exactly the unused words. -/
noncomputable def directLens : PFunctor.Lens RealAPI.toPFunctor DigestRoute.API.toPFunctor where
  toFunA
    | .inl i => .inl i
    | .inr (.inl bs) => .inr (.inl (LeafOracle.wire bs))
    | .inr (.inr k) => .inr (.inr (.inl (alphaKeyEquiv.symm k)))
  toFunB
    | .inl _ => id
    | .inr (.inl _) => AlphaPrefix.digestEquiv
    | .inr (.inr _) => SamplerReply.report

theorem raw_and_alpha (seeds : DigestRoute.Seeds) (k : AlphaKey) :
    DigestRoute.slot seeds (LeafOracle.wire (prefixBytes (seeds false) k)) =
      .inl (.inl (alphaKeyEquiv.symm k)) := by
  have round : LeafOracle.wire (prefixBytes (seeds false) k) =
      AlphaPrefix.encode (seeds false) (alphaKeyEquiv.symm k) := by
    simp [LeafOracle.wire, prefixBytes, Function.comp_def]
  rw [round, DigestRoute.transact]

theorem concrete_cost (seeds : DigestRoute.Seeds) (fuel Q : ℕ) (client : OracleComp RealAPI Bool)
    (h : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    let routed := DigestRoute.requests seeds fuel (client.mapLens directLens)
    IsQueryBoundP routed DigestRoute.charged Q ∧
    IsQueryBoundP routed DigestRoute.digest (Q * max 1 fuel) := by
  have cost : IsQueryBoundP (client.mapLens directLens) DigestRoute.publicCall Q := by
    apply IsQueryBoundP.mapLens
    refine IsQueryBoundP.of_imp ?_ h
    rintro (i | bs | k) <;> simp [isPublic,directLens,DigestRoute.publicCall]
  exact ⟨DigestRoute.typed_bound _ _ _ _ cost,DigestRoute.digest_bound _ _ _ _ cost⟩

#print axioms SealStark.SamplerReply.report_exact
#print axioms SealStark.SamplerReply.parsed_run
#print axioms SealStark.SamplerReply.stream_three
#print axioms SealStark.SamplerReply.read_certified
#print axioms SealStark.SamplerReply.direct_bound
#print axioms SealStark.ChallengeView.marginal
#print axioms SealStark.ChallengeView.joint
#print axioms SealStark.ChallengeView.attainable
#print axioms SealStark.ChallengeView.consistent
#print axioms SealStark.ChallengeView.direct
#print axioms SealStark.RefillTrace.visited_le
#print axioms SealStark.RefillTrace.replay
#print axioms SealStark.RefillTrace.refills_le
#print axioms SealStark.RefillTrace.preserves
#print axioms SealStark.RefillTrace.untouched
#print axioms SealStark.RefillTrace.lookup
#print axioms SealStark.RefillTrace.stable
#print axioms SealStark.RefillTrace.footprint
#print axioms SealStark.RefillTrace.forces_refill
#print axioms SealStark.RefillTrace.consistent
#print axioms SealStark.RefillTrace.direct
#print axioms raw_and_alpha
#print axioms concrete_cost

private def isAlpha : IdealAPI.Domain → Bool
  | .inr (.inr _) => true
  | _ => false

abbrev IdealPublic := RawHash + (AlphaKey →ₒ Quintic)
abbrev IdealComp := OracleComp IdealAPI

noncomputable section

open LeafCache

local instance : SampleableType SealPool.OpeningBinding.Digest := SampleableType.ofFintype _
local instance : SampleableType Quintic := SampleableType.ofFintype _

/-- Both experiments start with an empty public cache. Client coins do
not enter that cache. A raw prefix query shares the sampler's first digest. -/
def runReal {α : Type} (seeds : DigestRoute.Seeds) (extra : ℕ)
    (client : OracleComp RealAPI α) : ProbComp α :=
  let coins := (unifSpec.passthrough : QueryImpl unifSpec ProbComp)
  (simulateQ (coins.liftTarget (StateT MerkleSpec.QueryCache ProbComp) +
    MerkleSpec.randomOracle)
      (simulateQ (DigestRoute.lower seeds (3 + extra)) (client.mapLens directLens))).run' ∅

/-- Raw responses and ideal quintics have disjoint keys. Every repeat
of a typed query receives the same uniformly sampled quintic. -/
def runIdeal {α : Type} (client : IdealComp α) : ProbComp α := by
  classical
  let coins := (unifSpec.passthrough : QueryImpl unifSpec ProbComp)
  exact (simulateQ (coins.liftTarget (StateT IdealPublic.QueryCache ProbComp) +
    IdealPublic.randomOracle) client).run' ∅

/-- One online simulator, chosen before the client. It may program raw
answers and complete the reply to a typed key, but cannot select the
ideal quintic, change client coins, inspect the continuation or replace
the output. -/
structure Simulator where
  State : Type
  start : State
  raw : List UInt8 → StateT State IdealComp Digest
  finish : AlphaKey → Quintic → StateT State IdealComp (Digest × Fin 9)

def Simulator.step (sim : Simulator) : QueryImpl RealAPI (StateT sim.State IdealComp)
  | .inl i => liftM (IdealAPI.query (.inl i))
  | .inr (.inl bs) => sim.raw bs
  | .inr (.inr k) => do
    let z ← liftM (IdealAPI.query (.inr (.inr k)))
    let tail ← sim.finish k z
    return some (z,tail)

def Simulator.apply (sim : Simulator) {α : Type} (client : OracleComp RealAPI α) : IdealComp α :=
  (simulateQ sim.step client).run' sim.start

theorem pure_real (seeds : DigestRoute.Seeds) (extra : ℕ) {α : Type} (b : α) :
    runReal seeds extra (pure b) = pure b := by
  simp [runReal, StateT.run'_eq]

theorem pure_ideal (sim : Simulator) {α : Type} (b : α) :
    runIdeal (sim.apply (pure b)) = pure b := by
  simp [runIdeal, Simulator.apply, StateT.run'_eq]

/-- The first effect of a typed call is the ideal query at the same key.
In particular, neither an arbitrary sample nor a constant can replace it. -/
theorem typed_step (sim : Simulator) (k : AlphaKey) (s : sim.State) :
    (sim.step (.inr (.inr k))).run s =
      (do
        let z ← liftM (IdealAPI.query (.inr (.inr k)))
        let (tail, s') ← (sim.finish k z).run s
        return (some (z, tail), s')) := by
  simp [Simulator.step, StateT.run_bind]

def request (k : AlphaKey) : OracleComp RealAPI AlphaReply :=
  liftM (RealAPI.query (.inr (.inr k)))

theorem one_query (sim : Simulator) (k : AlphaKey) :
    sim.apply (request k) =
      (do
        let z ← liftM (IdealAPI.query (.inr (.inr k)))
        let (tail, _) ← (sim.finish k z).run sim.start
        return some (z, tail)) := by
  simp [Simulator.apply, request, simulateQ_query, StateT.run'_eq, Simulator.step,
    StateT.run_bind]

theorem cannot_skip (sim : Simulator) (k : AlphaKey) :
    ¬ IsQueryBoundP (sim.apply (request k)) (fun q => isAlpha q = true) 0 := by
  rw [one_query, isQueryBoundP_query_bind_iff]
  simp [isAlpha]

theorem request_public (k : AlphaKey) :
    IsQueryBoundP (request k) (fun q => isPublic q = true) 1 := by
  simp [request]

/-- A budget control only. Forward the raw calls and return dummy
continuation data. No distributional claim is made about this simulator. -/
def control : Simulator where
  State := Unit
  start := ()
  raw bs := liftM (IdealAPI.query (.inr (.inl bs)))
  finish _ _ := pure (0, 0)

theorem control_one (k : AlphaKey) :
    IsQueryBoundP (control.apply (request k)) (fun q => isAlpha q = true) 1 := by
  rw [one_query, isQueryBoundP_query_bind_iff]
  simp [control]

/-- Candidate bound. Charge at most one new prefix per public call and
at most 3 + extra new digest entries per call. This is a target for the
adaptive proof, not a consequence of the fixed-prefix result. -/
def allowance (extra Q : ℕ) : ℝ :=
  Q * (1/(2:ℝ)^126 + (2*((3 + extra : ℕ) * Q : ℕ)+1)/(2:ℝ)^256)

def Obligation (seeds : DigestRoute.Seeds) (extra : ℕ) : Prop :=
  ∃ sim : Simulator, ∀ (Q : ℕ) {α : Type} (client : OracleComp RealAPI α),
    IsQueryBoundP client (fun q => isPublic q = true) Q →
      IsQueryBoundP (sim.apply client) (fun q => isAlpha q = true) Q ∧
      discreteTVDist (runReal seeds extra client) (runIdeal (sim.apply client)) ≤
        allowance extra Q

/-- The marginal of the first typed answer is exactly uniform even if
the simulator makes other calls while completing the transcript. -/
theorem ideal_first (sim : Simulator) (k : AlphaKey) :
    (Option.map Prod.fst <$> runIdeal (sim.apply (request k))) =ᵈ
      (some <$> ($ᵗ Quintic)) := by
  classical
  let : MeasurableSpace (Option Quintic) := ⊤
  rw [one_query, runIdeal]
  apply evalDistEq_iff_evalDist_eq.mpr
  simp only [simulateQ_bind, simulateQ_query, OracleQuery.input_query, OracleQuery.cont_query,
    id_map, QueryImpl.add_apply_inr, StateT.run'_eq, StateT.run_bind, randomOracle.run_eq,
    map_bind, simulateQ_pure, StateT.run_pure, map_pure]
  have empty : (∅ : IdealPublic.QueryCache) (.inr k) = none := rfl
  simp only [empty, bind_assoc, pure_bind, Option.map_some]
  rw [map_eq_bind_pure_comp]
  refine OracleComp.evalDist_bind_congr_of_support _ _ _ fun _ _ => ?_
  exact OracleComp.evalDist_bind_const _ _

theorem allowance_small {extra Q : ℕ} (fuel : 3 + extra ≤ 2^64) (calls : Q ≤ 2^64) :
    allowance extra Q < 1/(2:ℝ)^61 := by
  let m : ℕ := 2^64
  have h : (Q:ℝ) ≤ (m:ℝ) := Nat.cast_le.mpr calls
  have h' : (((3+extra)*Q:ℕ):ℝ) ≤ ((m*m:ℕ):ℝ) :=
    Nat.cast_le.mpr (Nat.mul_le_mul fuel calls)
  calc
    allowance extra Q ≤ (m:ℝ) * (1/(2:ℝ)^126 + (2*((m*m:ℕ):ℝ)+1)/(2:ℝ)^256) := by
      unfold allowance
      exact mul_le_mul h (add_le_add le_rfl (div_le_div_of_nonneg_right
        (add_le_add (mul_le_mul_of_nonneg_left h' (by norm_num)) le_rfl) (by positivity)))
        (by positivity) (by positivity)
    _ < 1/(2:ℝ)^61 := by norm_num [m]

#print axioms pure_real
#print axioms pure_ideal
#print axioms typed_step
#print axioms one_query
#print axioms request_public
#print axioms cannot_skip
#print axioms control_one
#print axioms ideal_first
#print axioms allowance_small

end
end SealStark.FirstAlphaBridge
