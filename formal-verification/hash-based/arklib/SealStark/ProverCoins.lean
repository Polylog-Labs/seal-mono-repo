module

public import VCVio.CryptoFoundations.PRG

/-! Finite randomness streams consumed by a fresh direct or batch-client
prover. A root stream may supply both child seeds and words used directly.
The PRG game leaves ChaCha12 security as a computational assumption. -/
@[expose] public section

namespace SealStark.ProverCoins

open OracleComp OracleSpec PRGScheme
open scoped ENNReal

variable {S T A B : Type}

def chain (g : PRGScheme S T) (h : PRGScheme T A) : PRGScheme S A :=
  ⟨h.gen ∘ g.gen⟩

def both (g : PRGScheme S A) (h : PRGScheme T B) : PRGScheme (S × T) (A × B) :=
  ⟨fun p => (g.gen p.1, h.gen p.2)⟩

private theorem chain_bound [SampleableType S] [SampleableType T] [SampleableType A]
    (g : PRGScheme S T) (h : PRGScheme T A) (d : PRGAdversary A) :
    (chain g h).prgAdvantage d ≤ g.prgAdvantage (d ∘ h.gen) + h.prgAdvantage d :=
  MeasureTheory.Measure.boolDist_triangle _ _ _

private theorem both_bound [SampleableType S] [SampleableType T] [SampleableType A]
    [SampleableType B] (g : PRGScheme S A) (h : PRGScheme T B) (d : PRGAdversary (A × B)) :
    ∃ l : PRGAdversary A, ∃ r : PRGAdversary B,
      (both g h).prgAdvantage d ≤ g.prgAdvantage l + h.prgAdvantage r := by
  let l : PRGAdversary A := fun a => do let t ← $ᵗ T; d (a, h.gen t)
  let r : PRGAdversary B := fun b => do let a ← $ᵗ A; d (a, b)
  refine ⟨l, r, ?_⟩
  have real : (both g h).prgRealExperiment d = g.prgRealExperiment l := by
    simp [both, prgRealExperiment, l, SampleableType.uniformSample_prod_eq_bind]
  have mid : 𝒟[prgIdealExperiment l] = 𝒟[h.prgRealExperiment r] :=
    OracleComp.evalDist_bind_bind_swap _ _ _
  have ideal : 𝒟[prgIdealExperiment d] = 𝒟[prgIdealExperiment r] := by
    simp only [prgIdealExperiment, SampleableType.uniformSample_prod_eq_bind, bind_assoc, pure_bind]
    exact OracleComp.evalDist_bind_bind_swap _ _ _
  unfold prgAdvantage
  rw [real, ideal, ← mid]
  exact MeasureTheory.Measure.boolDist_triangle _ _ _

def keep (g : PRGScheme S A) (B : Type) : PRGScheme (S × B) (A × B) :=
  both g ⟨id⟩

private theorem keep_bound [SampleableType S] [SampleableType A] [SampleableType B]
    (g : PRGScheme S A) (d : PRGAdversary (A × B)) :
    ∃ l, (keep g B).prgAdvantage d ≤ g.prgAdvantage l := by
  obtain ⟨l, r, bound⟩ := both_bound g (⟨id⟩ : PRGScheme B B) d
  have same : (⟨id⟩ : PRGScheme B B).prgAdvantage r = 0 := by
    unfold prgAdvantage
    exact MeasureTheory.Measure.boolDist_self _
  rw [same, add_zero] at bound
  exact ⟨l, bound⟩

/-- Five finite output streams. The mask root yields two child seeds followed
by randomizer words. The salt root yields one FRI seed followed by input
tree salt words. The two root seeds come from independent entropy calls. -/
def prover {Seed Trace Quotient Randomizer InputSalt FriSalt : Type}
    (mask : PRGScheme Seed ((Seed × Seed) × Randomizer))
    (salt : PRGScheme Seed (Seed × InputSalt))
    (trace : PRGScheme Seed Trace) (quotient : PRGScheme Seed Quotient)
    (fri : PRGScheme Seed FriSalt) :=
  both (chain mask (keep (both trace quotient) Randomizer)) (chain salt (keep fri InputSalt))

/-- A distinguisher on all five tapes gives single-stream distinguishers.
The continuations in the reduction can run the prover and any transcript
observer using the supplied words. No independence of the real tapes is assumed. -/
theorem prover_advantage {Seed Trace Quotient Randomizer InputSalt FriSalt : Type}
    [SampleableType Seed] [SampleableType Trace] [SampleableType Quotient]
    [SampleableType Randomizer] [SampleableType InputSalt] [SampleableType FriSalt]
    (mask : PRGScheme Seed ((Seed × Seed) × Randomizer))
    (salt : PRGScheme Seed (Seed × InputSalt))
    (trace : PRGScheme Seed Trace) (quotient : PRGScheme Seed Quotient)
    (fri : PRGScheme Seed FriSalt) (d : PRGAdversary (((Trace × Quotient) × Randomizer) × (FriSalt × InputSalt))) :
    ∃ dm ds dt dq df, (prover mask salt trace quotient fri).prgAdvantage d ≤
      (mask.prgAdvantage dm + (trace.prgAdvantage dt + quotient.prgAdvantage dq)) +
      (salt.prgAdvantage ds + fri.prgAdvantage df) := by
  obtain ⟨l, r, top⟩ := both_bound (chain mask (keep (both trace quotient) Randomizer))
    (chain salt (keep fri InputSalt)) d
  obtain ⟨tq, inner⟩ := keep_bound (both trace quotient) l
  obtain ⟨dt, dq, leaves⟩ := both_bound trace quotient tq
  obtain ⟨df, salts⟩ := keep_bound fri r
  let m := keep (both trace quotient) Randomizer
  let s := keep fri InputSalt
  refine ⟨l ∘ m.gen, r ∘ s.gen, dt, dq, df, top.trans ?_⟩
  exact add_le_add
    ((chain_bound mask m l).trans (add_le_add_right (inner.trans leaves) _))
    ((chain_bound salt s r).trans (add_le_add_right salts _))

/-- A finite-prefix observer can return false or true on exhaustion to
bracket any behavior of the uncapped prover. Only the ideal exhaustion
mass is needed in addition to the two finite-prefix PRG advantages. -/
theorem uncapped_bound [SampleableType S] [SampleableType A]
    (g : PRGScheme S A) (lo hi : PRGAdversary A) (real ideal : ProbComp Bool) (ε : ℝ≥0∞)
    (realLo : 𝒟[g.prgRealExperiment lo] {true} ≤ 𝒟[real] {true})
    (realHi : 𝒟[real] {true} ≤ 𝒟[g.prgRealExperiment hi] {true})
    (idealLo : 𝒟[prgIdealExperiment lo] {true} ≤ 𝒟[ideal] {true})
    (idealHi : 𝒟[ideal] {true} ≤ 𝒟[prgIdealExperiment hi] {true})
    (exhausted : 𝒟[prgIdealExperiment hi] {true} ≤ 𝒟[prgIdealExperiment lo] {true} + ε) :
    𝒟[real].boolDist 𝒟[ideal] ≤ ε + max (g.prgAdvantage lo) (g.prgAdvantage hi) := by
  let gap := fun d : PRGAdversary A =>
    ENNReal.absDiff_le_iff.mp (le_refl (g.prgAdvantage d))
  apply ENNReal.absDiff_le_iff.mpr
  constructor
  · calc
      _ ≤ _ := realHi.trans (gap hi).1
      _ ≤ (𝒟[ideal] {true} + ε) + g.prgAdvantage hi :=
        add_le_add (exhausted.trans (add_le_add idealLo le_rfl)) le_rfl
      _ ≤ _ := by rw [add_assoc]; gcongr; exact le_max_right ..
  · calc
      _ ≤ _ := idealHi.trans exhausted
      _ ≤ (𝒟[real] {true} + g.prgAdvantage lo) + ε :=
        add_le_add ((gap lo).2.trans (add_le_add realLo le_rfl)) le_rfl
      _ ≤ _ := by rw [add_assoc, add_comm (g.prgAdvantage lo)]; gcongr; exact le_max_left ..

end SealStark.ProverCoins
