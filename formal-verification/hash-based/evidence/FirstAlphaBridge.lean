import SealStark.NonceSearch
import SealStark.DigestRoute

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

private def isAlpha : IdealAPI.Domain → Bool
  | .inr (.inr _) => true
  | _ => false

/-- Required correspondence after instantiating the executable verifier's
alpha sampler and the typed cached challenge world. The concrete reply includes
the last digest and remaining word count so an observer can test the state
carried into later rounds. The simulator must work for observers that call the
shared byte oracle both before and after adaptively selected alpha keys. -/
def Obligation
    (runReal : OracleComp RealAPI Bool → ProbComp Bool)
    (runIdeal : OracleComp IdealAPI Bool → ProbComp Bool)
    (cost : Nat → Nat) (error : Nat → ℝ≥0∞) : Prop :=
  ∃ simulate : OracleComp RealAPI Bool → OracleComp IdealAPI Bool,
    ∀ (Q : Nat) (adv : OracleComp RealAPI Bool), IsQueryBoundP adv (fun q => isPublic q = true) Q →
      IsQueryBoundP (simulate adv) (fun q => isAlpha q = true) (cost Q) ∧
      Pr{let b ← runReal adv}[b = true] ≤
        Pr{let b ← runIdeal (simulate adv)}[b = true] + error Q

end SealStark.FirstAlphaBridge
