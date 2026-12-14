module

public import SealStark.ClientFri
public import SealStark.KeccakChallenge
public import ArkLib.ProofSystem.Fri.FoldingSoundness
public import ArkLib.Data.CodingTheory.ProximityGap.BCIKS20.CurveBridge
public import ArkLib.Data.CodingTheory.ReedSolomon.PowerAgreement.ConstantCode

/-! Agreement preservation for each scheduled client FRI fold. Challenges in
the interactive bounds are uniform KoalaBear quintics. The direct profiles
also have bounds for the shared random-oracle sampler. -/

@[expose] public section

namespace SealStark.FriSoundness

open KoalaBear ClientFri ReedSolomon Polynomial ReedSolomon.HiddenDerivative
open OracleComp
open scoped ProbabilityTheory

/-- Threshold counts coordinates on the output domain. Degree is the strict
RS degree bound after folding. -/
structure Round where
  arity : Arity
  height : ℕ
  degree : ℕ
  threshold : ℕ

/-- The three constructors identify operations. These thresholds use the BLAKE3
trace heights and do not depend on the legacy opening-layout constants. -/
def schedule : ClientOpenings.Profile → List Round
  | .transactP100T => [⟨.eight,18,2048,24458⟩, ⟨.eight,15,256,3058⟩,
      ⟨.eight,12,32,383⟩, ⟨.eight,9,4,48⟩, ⟨.four,7,1,12⟩]
  | .consolidateP100T => [⟨.eight,19,4096,49652⟩, ⟨.eight,16,512,6207⟩,
      ⟨.eight,13,64,776⟩, ⟨.eight,10,8,97⟩, ⟨.eight,7,1,13⟩]
  | .transactP100 => [⟨.eight,17,2048,18432⟩, ⟨.eight,14,256,2304⟩,
      ⟨.eight,11,32,288⟩, ⟨.eight,8,4,36⟩, ⟨.four,6,1,9⟩]

noncomputable local instance : DecidableEq Ext5 := Classical.typeDecidableEq _

noncomputable def exceptionalBudget (bits : ℕ) := (2130706433 : ℝ)^5 / 2^bits

def CurveBudget (bits n d ℓ A : ℕ) := ∀ (domain : Fin n ↪ Ext5) (values : Fin (ℓ+1) → Fin n → Ext5),
  ∃ bad : Finset Ext5, (bad.card : ℝ) ≤ exceptionalBudget bits ∧ ∀ z ∉ bad, ∀ P : Ext5[X], P.degree < d →
    A ≤ (polynomialAgreementSet domain (powerBatchedWord values z) P).card →
    HasExactPowerAgreement domain values (RingHom.id Ext5) d z P

theorem johnsonBudget {bits n d ℓ A m : ℕ} {r η : ℝ}
    (pos : 1 ≤ d) (room : d ≤ n-2) (gp : 0 < η) (rp : 0 ≤ r)
    (rate : johnsonRhoMinus n d ≤ r^2) (threshold : (r+η)*n ≤ A)
    (floor : 3 ≤ m) (gap : r ≤ m*(2*η))
    (budget : (ℓ:ℝ) * ((8/3:ℝ)*n*((m:ℝ)+1/2)^3/johnsonRhoMinus n d) * 2^bits ≤
        (2130706433:ℝ)^5) : CurveBudget bits n (d+1) ℓ A := by
  intro D U
  obtain ⟨bad, h, exactAgreement⟩ := clientCurveBound D U pos room gp rp rate threshold floor gap budget
  exact ⟨bad, (le_div_iff₀ (by positivity : (0:ℝ) < 2^bits)).mpr h, exactAgreement⟩

theorem constantBudget {bits n ℓ A : ℕ} (budget : ℓ*n.choose 2 * 2^bits ≤ 2130706433^5) :
    CurveBudget bits n 1 ℓ A := by
  intro D U
  obtain ⟨bad, h, exactAgreement⟩ := uniformExactPowerAgreement_constantCode D U A
  have hc : bad.card ≤ ℓ*n.choose 2 := by
    simpa only [Fintype.card_fin] using h.trans (Nat.div_le_self _ _)
  refine ⟨bad, (le_div_iff₀ (by positivity : (0:ℝ) < 2^bits)).mpr ?_, exactAgreement⟩
  exact_mod_cast (Nat.mul_le_mul_right _ hc).trans budget

private theorem allBudgets (p : ClientOpenings.Profile) (r : Round) (hr : r ∈ schedule p) :
    CurveBudget 114 (2^r.height) r.degree (2^r.arity.log-1) r.threshold := by
  cases p <;> simp only [schedule, List.mem_cons, List.not_mem_nil, or_false] at hr
  all_goals rcases hr with (rfl | rfl | rfl | rfl | rfl)
  all_goals dsimp only [Arity.log]
  all_goals solve
    | apply constantBudget; norm_num [Nat.choose_two_right]
    | apply johnsonBudget (r := 181/2048) (η := (181/2048)/18) (m := 9) <;> norm_num [johnsonRhoMinus]
    | apply johnsonBudget (r := 181/2048) (η := (181/2048)/14) (m := 7) <;> norm_num [johnsonRhoMinus]
    | apply johnsonBudget (r := 1/8) (η := 1/64) (m := 4) <;> norm_num [johnsonRhoMinus]

noncomputable local instance : SampleableType Ext5 := SampleableType.ofFintype Ext5

/-- A single folding challenge has probability at most 2^-114 of producing
agreement on a threshold-sized set that cannot be lifted to the whole input
blocks. The quantifier covers every choice of agreement set at once. -/
theorem roundFailure (p : ClientOpenings.Profile) (r : Round)
    (hr : r ∈ schedule p) (domain : Domain.SmoothCosetFftDomain (r.arity.log+r.height) Ext5)
    (f : Fin (2^(r.arity.log+r.height)) → Ext5) :
    let θ := 1 - (r.threshold:ℝ) / 2^r.height
    Pr{let β ←$ᵗ Ext5}[Fri.FoldingAgreementFailure domain f r.arity.log r.degree θ β] ≤
      ENNReal.ofReal (1 / (2:ℝ)^114) := by
  intro θ
  apply (Fri.foldingAgreementFailure_prob_le_powers domain f θ).trans
  let out := (r.arity.log+r.height)-r.arity.log
  have hout : out = r.height := by dsimp [out]; omega
  have nums : Fintype.card (Fin (2^out)) = 2^r.height := by simp [hout]
  have hth : r.threshold ≤ ⌈(Fintype.card (Fin (2^out)):ℝ) * (1-θ)⌉₊ := by
    rw [nums]
    have eq : (2:ℝ)^r.height * (1-θ) = r.threshold := by
      dsimp [θ]
      field_simp
      ring
    simp only [Nat.cast_pow, Nat.cast_ofNat, eq, Nat.ceil_natCast, le_refl]
  have good : CurveBudget 114 (2^out) r.degree (2^r.arity.log-1) r.threshold := by
    rw [hout]; exact allBudgets p r hr
  apply (ProximityGap.mcaError_powers_le_of_exactPowerAgreement r.degree
    (domain.subdomain r.arity.log) _ r.threshold (exceptionalBudget 114) θ hth (good _)).trans
  rw [card_ext5]
  apply ENNReal.ofReal_le_ofReal
  norm_num [exceptionalBudget, fieldSize]

open ProximityGap LinearCode CoreDefinitions in
def cannotLift (r : Round) (height : r.arity.log+r.height ≤ twoAdicity)
    (f : Fin (2^(r.arity.log+r.height)) → Ext5) (β : Ext5) : Prop :=
    let H : KoalaDomains.Height := ⟨r.arity.log+r.height, by omega⟩
    let d := FriDomain.subgroup _ (generator H) (primitiveGenerator H)
    ∃ T : Finset (Fin (2^(r.arity.log+r.height-r.arity.log))),
      r.threshold ≤ T.card ∧
      projectedWord (foldedRows r.arity r.height height f β) T ∈
        projectedCodeSubmod (code (d.subdomain r.arity.log) r.degree) T ∧
      ¬ ∃ u ∈ code d (2^r.arity.log*r.degree),
        ∀ i x, x ∈ T → d i^(2^r.arity.log) = d.subdomain r.arity.log x → u i = f i

open ProximityGap LinearCode CoreDefinitions in
/-- For the computed rows on the concrete domain, the bad event ranges over
all sets T, including a set chosen after seeing the challenge. A successful
lift agrees with the original word on every preimage of T. -/
theorem computedRoundFailure (p : ClientOpenings.Profile) (r : Round) (hr : r ∈ schedule p)
    (height : r.arity.log+r.height ≤ twoAdicity) (pos : 0 < r.height)
    (f : Fin (2^(r.arity.log+r.height)) → Ext5) :
    Pr{let β ←$ᵗ Ext5}[cannotLift r height f β] ≤ ENNReal.ofReal (1 / (2:ℝ)^114) := by
  let H : KoalaDomains.Height := ⟨r.arity.log+r.height, by omega⟩
  let d := FriDomain.subgroup _ (generator H) (primitiveGenerator H)
  apply le_trans _ (roundFailure p r hr d f)
  apply prEvent_mono
  rintro β ⟨T, size, agreement, failure⟩
  refine ⟨T, ?_, ?_, failure⟩
  · simp only [Fintype.card_fin, Nat.add_sub_cancel_left, Nat.cast_pow, Nat.cast_ofNat,
      sub_sub_cancel]
    rw [mul_comm, div_mul_cancel₀ _ (by positivity)]
    exact_mod_cast size
  · simpa only [foldedRows_eq r.arity r.height pos height] using agreement

private theorem ofUniformFailure {F : Type} [Fintype F] [SampleableType F]
    (event : F → Prop) (ε : ℝ) (pos : 0 ≤ ε)
    (bound : Pr{let β ←$ᵗ F}[event β] ≤ ENNReal.ofReal ε) :
    ∃ bad : Finset F, (bad.card : ℝ)/Fintype.card F ≤ ε ∧ ∀ β ∉ bad, ¬ event β := by
  classical
  refine ⟨Finset.univ.filter event, ?_, ?_⟩
  · rw [SampleableType.prEvent_uniformSample] at bound
    have hb := ENNReal.toReal_mono ENNReal.ofReal_ne_top bound
    simpa only [ENNReal.toReal_div, ENNReal.toReal_natCast, ENNReal.toReal_ofReal pos] using hb
  · intro β hb h
    exact hb (Finset.mem_filter.mpr ⟨Finset.mem_univ β, h⟩)

/-- The direct verifier starts its fold challenge after absorbing the round
commitment. The bound conditions on that initial hash query being fresh and
outside the 32-byte refill domain. -/
theorem direct_keccak_fold (consolidate : Bool) (r : Round)
    (hr : r ∈ schedule (if consolidate then .consolidateP100T else .transactP100T))
    (height : r.arity.log+r.height ≤ twoAdicity)
    (pos : 0 < r.height) (f : Fin (2^(r.arity.log+r.height)) → Ext5)
    (cache : KeccakSampling.Digest → Option KeccakSampling.Digest)
    (seen : Finset KeccakSampling.Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    KeccakChallenge.failure cache (fun β => ¬ cannotLift r height f β) ≤
      1/(2:ℝ)^114 + 1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 := by
  apply KeccakChallenge.transfer _ _ _ cache seen fresh
  exact ofUniformFailure _ _ (by positivity) (computedRoundFailure _ r hr height pos f)

end SealStark.FriSoundness
