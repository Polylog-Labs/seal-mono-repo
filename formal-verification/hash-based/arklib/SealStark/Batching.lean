module

public import ArkLib.Data.CodingTheory.ReedSolomon.MutualCorrelatedAgreement.Johnson.Curves
public import Mathlib.Tactic.NormNum
public import Mathlib.Tactic.Linarith

/-! The client DEEP batching rounds of SOUNDNESS §4.3. Each circuit
supplies its reduced opening words on a common domain. The domain embedding
and the uniform sampling of an extension-field challenge belong to the caller. -/

public section

namespace SealStark

open Polynomial ReedSolomon ReedSolomon.HiddenDerivative

open Classical in
/-- Bound ArkLib's exceptional set using a rational upper bound on the square root of the rate and
the circuit's own domain, multiplicity, opening count and agreement threshold. -/
theorem curveBound {F : Type*} [Field F] {n D ℓ A m : ℕ} {η r limit : ℝ}
    (domain : Fin n ↪ F) (values : Fin (ℓ+1) → Fin n → F)
    (degPos : 1 ≤ D) (room : D ≤ n - 2) (etaPos : 0 < η)
    (rpos : 0 ≤ r) (rate : johnsonRhoMinus n D ≤ r^2)
    (threshold : (r + η) * n ≤ A)
    (floorM : 3 ≤ m) (gap : r ≤ (m : ℝ) * (2 * η))
    (budget : (ℓ : ℝ) * ((8 / 3 : ℝ) * n * ((m : ℝ) + 1/2)^3 /
      johnsonRhoMinus n D) ≤ limit) :
    ∃ exceptional : Finset F,
      (exceptional.card : ℝ) ≤ limit ∧
      ∀ z ∉ exceptional, ∀ P : F[X], P.degree < D + 1 →
        A ≤ (polynomialAgreementSet domain (powerBatchedWord values z) P).card →
        HasExactPowerAgreement domain values (RingHom.id F) (D+1) z P := by
  have hs := (Real.sqrt_le_iff).2 ⟨rpos, rate⟩
  have ha : johnsonAgreement n D η * n ≤ A :=
    (mul_le_mul_of_nonneg_right (add_le_add_left hs η) (Nat.cast_nonneg n)).trans threshold
  have hm : johnsonM n D η ≤ m :=
    max_le (Nat.ceil_le.mpr ((div_le_iff₀ (by positivity)).mpr (hs.trans gap))) floorM
  have ht : johnsonT n D η ≤ (m : ℝ) + 1/2 := by
    unfold johnsonT
    gcongr
  obtain ⟨bad, hcard, hgood⟩ := exists_johnson_curve_exactPowerAgreement_closed
    domain values degPos room etaPos ha
  refine ⟨bad, ?_, hgood⟩
  apply le_trans _ budget
  have hr : 0 ≤ johnsonRhoMinus n D := by unfold johnsonRhoMinus; positivity
  have ht0 : 0 ≤ johnsonT n D η := by unfold johnsonT; positivity
  exact hcard.trans (by gcongr)

open Classical in
/-- Specialization to a power-of-two probability budget in the quintic field. -/
theorem clientCurveBound {F : Type*} [Field F] {n D ℓ A m bits : ℕ} {η r : ℝ}
    (domain : Fin n ↪ F) (values : Fin (ℓ+1) → Fin n → F)
    (degPos : 1 ≤ D) (room : D ≤ n - 2) (etaPos : 0 < η)
    (rpos : 0 ≤ r) (rate : johnsonRhoMinus n D ≤ r^2)
    (threshold : (r + η) * n ≤ A)
    (floorM : 3 ≤ m) (gap : r ≤ (m : ℝ) * (2 * η))
    (budget : (ℓ : ℝ) * ((8 / 3 : ℝ) * n * ((m : ℝ) + 1/2)^3 /
      johnsonRhoMinus n D) * 2^bits ≤ (2130706433 : ℝ)^5) :
    ∃ exceptional : Finset F,
      (exceptional.card : ℝ) * 2^bits ≤ (2130706433 : ℝ)^5 ∧
      ∀ z ∉ exceptional, ∀ P : F[X], P.degree < D + 1 →
        A ≤ (polynomialAgreementSet domain (powerBatchedWord values z) P).card →
        HasExactPowerAgreement domain values (RingHom.id F) (D+1) z P := by
  have hp : (0:ℝ) < 2^bits := by positivity
  obtain ⟨bad, h, good⟩ := curveBound domain values degPos room etaPos rpos rate threshold
    floorM gap ((le_div_iff₀ hp).mpr budget)
  exact ⟨bad, (le_div_iff₀ hp).mp h, good⟩

open Classical in
theorem transactBatching {F : Type*} [Field F]
    (domain : Fin 524288 ↪ F) (values : Fin 514 → Fin 524288 → F) :
    ∃ exceptional : Finset F,
      (exceptional.card : ℝ) * 2 ^ 105 ≤ (2130706433 : ℝ) ^ 5 ∧
      ∀ z ∉ exceptional, ∀ P : F[X], P.degree < 512 →
        17295 ≤ (polynomialAgreementSet domain (powerBatchedWord values z) P).card →
        HasExactPowerAgreement domain values (RingHom.id F) 512 z P := by
  have result := clientCurveBound (bits := 105) (r := 1/32) (D := 511) (ℓ := 513) (A := 17295) (m := 9) (η := 1/576)
    domain values (by decide) (by decide) (by norm_num) (by norm_num) (by norm_num [johnsonRhoMinus])
    (by norm_num) (by decide) (by norm_num) (by norm_num [johnsonRhoMinus])
  norm_num at result ⊢
  exact result

open Classical in
theorem consolidateBatching {F : Type*} [Field F]
    (domain : Fin 1048576 ↪ F) (values : Fin 512 → Fin 1048576 → F) :
    ∃ exceptional : Finset F,
      (exceptional.card : ℝ) * 2 ^ 105 ≤ (2130706433 : ℝ) ^ 5 ∧
      ∀ z ∉ exceptional, ∀ P : F[X], P.degree < 1024 →
        35109 ≤ (polynomialAgreementSet domain (powerBatchedWord values z) P).card →
        HasExactPowerAgreement domain values (RingHom.id F) 1024 z P := by
  have result := clientCurveBound (bits := 105) (r := 1/32) (D := 1023) (ℓ := 511) (A := 35109) (m := 7) (η := 1/448)
    domain values (by decide) (by decide) (by norm_num) (by norm_num) (by norm_num [johnsonRhoMinus])
    (by norm_num) (by decide) (by norm_num) (by norm_num [johnsonRhoMinus])
  norm_num at result ⊢
  exact result

open Classical in
/-- P100 inner transact batches 514 reductions at log blowup nine. The rational
181/4096 bounds the square root of 511/262144 tightly enough at threshold 13034. -/
theorem batchClientBatching {F : Type*} [Field F]
    (domain : Fin 262144 ↪ F) (values : Fin 514 → Fin 262144 → F) :
    ∃ exceptional : Finset F,
      (exceptional.card : ℝ) * 2 ^ 105 ≤ (2130706433 : ℝ) ^ 5 ∧
      ∀ z ∉ exceptional, ∀ P : F[X], P.degree < 512 →
        13034 ≤ (polynomialAgreementSet domain (powerBatchedWord values z) P).card →
        HasExactPowerAgreement domain values (RingHom.id F) 512 z P := by
  have result := clientCurveBound (bits := 105) (r := 181/4096) (D := 511) (ℓ := 513) (A := 13034)
    (m := 4) (η := (181/4096)/8) domain values (by decide) (by decide)
    (by norm_num) (by norm_num) (by norm_num [johnsonRhoMinus])
    (by norm_num) (by decide) (by norm_num) (by norm_num [johnsonRhoMinus])
  norm_num at result ⊢
  exact result

end SealStark
