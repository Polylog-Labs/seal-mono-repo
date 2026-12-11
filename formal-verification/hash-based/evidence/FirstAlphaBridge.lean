import SealStark.NonceSearch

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
