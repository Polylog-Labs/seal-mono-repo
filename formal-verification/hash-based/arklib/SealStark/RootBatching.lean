module

public import SealStark.FriSoundness
public import Mathlib.Algebra.BigOperators.Fin

/-! A single challenge batches all six reduced opening tables of a settlement
root. The powers restart at each height. Take the union of exceptional sets
in the same quintic field, retaining each table's own agreement threshold. -/

@[expose] public section

namespace SealStark.RootBatching

open KoalaBear FriSoundness Polynomial ReedSolomon ReedSolomon.HiddenDerivative

structure Table where
  logHeight : ℕ
  lastPower : ℕ
  threshold : ℕ

/-- The Rust eight-slot reference uses analysis multiplicity 10. -/
def referenceTables : Fin 6 → Table :=
  ![⟨11,36,34407⟩,⟨7,31,2151⟩,⟨16,245,1101005⟩,
    ⟨14,603,275252⟩,⟨12,91,68813⟩,⟨0,207,17⟩]

/-- In root-key order: const, public, alu, poseidon1, recompose, statement. -/
def tables : Fin 6 → Table :=
  ![⟨11,36,38230⟩,⟨7,31,2390⟩,⟨16,245,1223339⟩,
    ⟨14,603,305835⟩,⟨12,91,76459⟩,⟨0,207,19⟩]

def size (i : Fin 6) := 2^((tables i).logHeight+8)
def degree (i : Fin 6) := 2^(tables i).logHeight
/-- Coordinates before physical bit reversal, including the generator shift. -/
def domain (i : Fin 6) : Fin (size i) ↪ Ext5 :=
  KoalaDomains.lde ⟨(tables i).logHeight+8, by fin_cases i <;> decide⟩

/-- Round each count up to a whole field element before summing. Rounding to
whole bits per table would lose precision at the shared 107-bit bound. -/
def limit : Fin 6 → ℕ :=
  ![552710046401, 29966133372, 120311028040386, 74031501096269, 2793573987609, 6756480]

noncomputable local instance : DecidableEq Ext5 := Classical.typeDecidableEq _

theorem referenceBudget (i : Fin 6) :
    CurveBudget (![111,115,103,104,108,132] i) (size i) (degree i) (referenceTables i).lastPower (referenceTables i).threshold := by
  fin_cases i <;> norm_num [referenceTables, tables, size, degree, Matrix.cons_val] <;> first
    | apply constantBudget; norm_num [Nat.choose_two_right]
    | apply johnsonBudget (r := 1/16) (η := 1/320) (m := 10) <;> norm_num [johnsonRhoMinus]

private def GroupBudget (bound n d ℓ A : ℕ) :=
  ∀ (D : Fin n ↪ Ext5) (U : Fin (ℓ+1) → Fin n → Ext5),
  ∃ b : Finset Ext5, (b.card : ℝ) ≤ bound ∧ ∀ z ∉ b, ∀ P : Ext5[X], P.degree < d →
    A ≤ (polynomialAgreementSet D (powerBatchedWord U z) P).card →
    HasExactPowerAgreement D U (RingHom.id Ext5) d z P

private theorem positiveDegree {bound n d ℓ A : ℕ}
    (pos : 1 ≤ d) (room : d ≤ n-2) (rate : johnsonRhoMinus n d ≤ (1/16:ℝ)^2)
    (threshold : (7/96:ℝ)*n ≤ A)
    (budget : (ℓ:ℝ) * ((8/3:ℝ)*n*((3:ℝ)+1/2)^3/johnsonRhoMinus n d) ≤ bound) :
    GroupBudget bound n (d+1) ℓ A := by
  intro D U
  apply curveBound (r := 1/16) (η := 1/96) (m := 3) D U pos room
    (by norm_num) (by norm_num) rate _ (by decide) (by norm_num) budget
  simpa only [show (1/16:ℝ) + 1/96 = 7/96 by norm_num] using threshold

private theorem constantDegree {bound n ℓ A : ℕ} (budget : ℓ*n.choose 2 ≤ bound) :
    GroupBudget bound n 1 ℓ A := by
  intro D U
  obtain ⟨bad, h, good⟩ := uniformExactPowerAgreement_constantCode D U A
  have hc : bad.card ≤ ℓ*n.choose 2 := by
    simpa only [Fintype.card_fin] using h.trans (Nat.div_le_self _ _)
  exact ⟨bad, by exact_mod_cast hc.trans budget, good⟩

private theorem perTable (i : Fin 6) :
    GroupBudget (limit i) (size i) (degree i) (tables i).lastPower (tables i).threshold := by
  fin_cases i <;> norm_num [tables, size, degree, limit, Matrix.cons_val] <;> first
    | apply constantDegree; norm_num [Nat.choose_two_right]
    | apply positiveDegree <;> norm_num [johnsonRhoMinus]

abbrev Domains := (i : Fin 6) → Fin (size i) ↪ Ext5
abbrev Words := (i : Fin 6) → Fin ((tables i).lastPower+1) → Fin (size i) → Ext5

/-- Each agreeing polynomial lifts at its own height. All six implications
hold for the same alpha and simultaneously for every candidate polynomial. -/
def agrees (D : Domains) (U : Words) (α : Ext5) : Prop :=
  ∀ (i : Fin 6) (P : Ext5[X]), P.degree < degree i →
    (tables i).threshold ≤ (polynomialAgreementSet (D i) (powerBatchedWord (U i) α) P).card →
    HasExactPowerAgreement (D i) (U i) (RingHom.id Ext5) (degree i) α P

theorem shared_challenge (D : Domains) (U : Words) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1/2^107 ∧
      ∀ α ∉ bad, agrees D U α := by
  classical
  have single (i : Fin 6) : ∃ b : Finset Ext5, (b.card : ℝ) ≤ limit i ∧
      ∀ α ∉ b, ∀ P : Ext5[X], P.degree < degree i →
        (tables i).threshold ≤ (polynomialAgreementSet (D i) (powerBatchedWord (U i) α) P).card →
        HasExactPowerAgreement (D i) (U i) (RingHom.id Ext5) (degree i) α P := by
    exact perTable i (D i) (U i)
  choose b bound good using single
  refine ⟨Finset.univ.biUnion b,?_,?_⟩
  · have hc : ((Finset.univ.biUnion b).card : ℝ) ≤ ∑ i, ((b i).card : ℝ) := by
      exact_mod_cast Finset.card_biUnion_le (s := Finset.univ) (t := b)
    have sum := hc.trans (Finset.sum_le_sum fun i _ => bound i)
    rw [card_ext5]
    apply (div_le_iff₀ (by positivity)).mpr
    apply sum.trans
    norm_num [Fin.sum_univ_succ,limit,fieldSize]
  · intro α ha i
    exact good i α (fun h => ha (Finset.mem_biUnion.mpr ⟨i,Finset.mem_univ _,h⟩))

end SealStark.RootBatching
