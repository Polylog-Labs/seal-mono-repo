module

public import CompPoly.Fields.KoalaBear.Ext5
public import SealStark.Batching

/-! Instantiate the direct batching bounds in the deployed challenge field
and on its embedded KoalaBear LDE cosets. The quotient domains use the same
generator table, at heights log₂(8N) for trace heights N = 256 and 512. -/

public section

namespace SealStark.KoalaDomains

open KoalaBear Polynomial ReedSolomon

abbrev Height := Fin (twoAdicity + 1)

@[expose] def root (log : Height) : KoalaBear.Field := twoAdicGenerators[log]

theorem root_square (i : ℕ) (h : i < twoAdicity) :
    root ⟨i+1, by omega⟩ ^ 2 = root ⟨i, by omega⟩ :=
  twoAdicGenerators_succ_square_eq i h

theorem primitive (log : Height) : IsPrimitiveRoot (root log) (2^log.val) := by
  rw [← twoAdicGenerators_order log]
  exact IsPrimitiveRoot.orderOf _

private theorem gen_ne_zero : primitiveRoot ≠ 0 := by decide

/-- Field coordinates of the generator-shifted LDE, before its storage
permutation. The batching agreement counts are invariant under reindexing. -/
@[expose] def lde (log : Height) : Fin (2^log.val) ↪ Ext5 where
  toFun i := algebraMap KoalaBear.Field Ext5 (primitiveRoot * root log ^ i.val)
  inj' := by
    intro i j h
    have eq := (algebraMap KoalaBear.Field Ext5).injective h
    exact Fin.ext ((primitive log).pow_inj i.isLt j.isLt (mul_left_cancel₀ gen_ne_zero eq))

/-- Nth powers of the eight quotient coset shifts from split_domains. -/
@[expose] def chunkNodes (log : Height) (N : ℕ) (i : Fin 8) : KoalaBear.Field :=
  (primitiveRoot * root log ^ i.val)^N

theorem chunkNodes_valid (log : Height) (N : ℕ) (pos : 0 < N) (size : 2^log.val = 8*N) :
    Function.Injective (chunkNodes log N) ∧ ∀ i, chunkNodes log N i ≠ 0 := by
  have h := (primitive log).pow_of_dvd pos.ne' (show N ∣ 2^log.val by simp [size])
  have period : IsPrimitiveRoot (root log ^ N) 8 := by
    simpa [size, Nat.mul_div_cancel _ pos] using h
  constructor
  · intro i j eq
    simp only [chunkNodes, mul_pow] at eq
    have peq := mul_left_cancel₀ (pow_ne_zero N gen_ne_zero) eq
    exact Fin.ext (period.pow_inj i.isLt j.isLt (by
      simpa only [← pow_mul, Nat.mul_comm N] using peq))
  · intro i
    exact pow_ne_zero _ (mul_ne_zero gen_ne_zero (pow_ne_zero _ ((primitive log).ne_zero (by positivity))))

theorem transactNodes : Function.Injective (chunkNodes 11 256) ∧ ∀ i, chunkNodes 11 256 i ≠ 0 :=
  chunkNodes_valid 11 256 (by decide) (by decide)

theorem consolidateNodes : Function.Injective (chunkNodes 12 512) ∧ ∀ i, chunkNodes 12 512 i ≠ 0 :=
  chunkNodes_valid 12 512 (by decide) (by decide)

private theorem fraction (bad : Finset Ext5)
    (h : (bad.card : ℝ) * 2^105 ≤ (2130706433 : ℝ)^5) :
    (bad.card : ℝ) / Fintype.card Ext5 ≤ 1 / 2^105 := by
  rw [card_ext5]
  apply (div_le_div_iff₀ (by positivity) (by positivity)).mpr
  norm_num [fieldSize] at h ⊢
  exact h

/-- P100T transact LDE has 2^19 positions. -/
def transactDomain : Fin 524288 ↪ Ext5 := lde 19

/-- P100T consolidation LDE has 2^20 positions. -/
def consolidateDomain : Fin 1048576 ↪ Ext5 := lde 20

/-- Batch client P100 transact LDE has 2^18 positions. -/
def batchClientDomain : Fin 262144 ↪ Ext5 := lde 18

-- Match the equality instance used in the generic ArkLib statement.
noncomputable local instance : DecidableEq Ext5 := Classical.typeDecidableEq _

open Classical in
theorem transact (values : Fin 514 → Fin 524288 → Ext5) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1 / 2^105 ∧
      ∀ z ∉ bad, ∀ P : Ext5[X], P.degree < 512 →
        17295 ≤ (polynomialAgreementSet transactDomain (powerBatchedWord values z) P).card →
        HasExactPowerAgreement transactDomain values (RingHom.id Ext5) 512 z P := by
  obtain ⟨bad, h, ok⟩ := transactBatching (F := Ext5) transactDomain values
  exact ⟨bad, fraction bad h, ok⟩

open Classical in
theorem consolidate (values : Fin 512 → Fin 1048576 → Ext5) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1 / 2^105 ∧
      ∀ z ∉ bad, ∀ P : Ext5[X], P.degree < 1024 →
        35109 ≤ (polynomialAgreementSet consolidateDomain (powerBatchedWord values z) P).card →
        HasExactPowerAgreement consolidateDomain values (RingHom.id Ext5) 1024 z P := by
  obtain ⟨bad, h, ok⟩ := consolidateBatching (F := Ext5) consolidateDomain values
  exact ⟨bad, fraction bad h, ok⟩

open Classical in
theorem batchClient (values : Fin 514 → Fin 262144 → Ext5) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1 / 2^105 ∧
      ∀ z ∉ bad, ∀ P : Ext5[X], P.degree < 512 →
        13034 ≤ (polynomialAgreementSet batchClientDomain (powerBatchedWord values z) P).card →
        HasExactPowerAgreement batchClientDomain values (RingHom.id Ext5) 512 z P := by
  obtain ⟨bad, h, ok⟩ := batchClientBatching (F := Ext5) batchClientDomain values
  exact ⟨bad, fraction bad h, ok⟩

end SealStark.KoalaDomains
