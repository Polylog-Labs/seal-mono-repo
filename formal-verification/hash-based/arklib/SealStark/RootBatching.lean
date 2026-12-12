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

/-- In root-key order: const, public, alu, poseidon1, recompose, statement. -/
def tables : Fin 6 → Table :=
  ![⟨11,36,34407⟩,⟨7,31,2151⟩,⟨16,245,1101005⟩,
    ⟨14,603,275252⟩,⟨12,91,68813⟩,⟨0,207,17⟩]

def size (i : Fin 6) := 2^((tables i).logHeight+8)
def degree (i : Fin 6) := 2^(tables i).logHeight
/-- Coordinates before physical bit reversal, including the generator shift. -/
def domain (i : Fin 6) : Fin (size i) ↪ Ext5 :=
  KoalaDomains.lde ⟨(tables i).logHeight+8, by fin_cases i <;> decide⟩

def bits : Fin 6 → ℕ := ![111,115,103,104,108,132]

noncomputable local instance : DecidableEq Ext5 := Classical.typeDecidableEq _

private theorem perTable (i : Fin 6) :
    CurveBudget (bits i) (size i) (degree i) (tables i).lastPower (tables i).threshold := by
  fin_cases i <;> norm_num [tables, size, degree, bits, Matrix.cons_val] <;> first
    | apply constantBudget; norm_num [Nat.choose_two_right]
    | apply johnsonBudget (r := 1/16) (η := 1/320) (m := 10) <;> norm_num [johnsonRhoMinus]

abbrev Domains := (i : Fin 6) → Fin (size i) ↪ Ext5
abbrev Words := (i : Fin 6) → Fin ((tables i).lastPower+1) → Fin (size i) → Ext5

/-- Each agreeing polynomial lifts at its own height. All six implications
hold for the same alpha and simultaneously for every candidate polynomial. -/
def agrees (D : Domains) (U : Words) (α : Ext5) : Prop :=
  ∀ (i : Fin 6) (P : Ext5[X]), P.degree < degree i →
    (tables i).threshold ≤ (polynomialAgreementSet (D i) (powerBatchedWord (U i) α) P).card →
    HasExactPowerAgreement (D i) (U i) (RingHom.id Ext5) (degree i) α P

theorem shared_challenge (D : Domains) (U : Words) :
    ∃ bad : Finset Ext5, (bad.card : ℝ) / Fintype.card Ext5 ≤ 1/2^102 ∧
      ∀ α ∉ bad, agrees D U α := by
  classical
  have single (i : Fin 6) : ∃ b : Finset Ext5, (b.card : ℝ) ≤ exceptionalBudget (bits i) ∧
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
    norm_num [Fin.sum_univ_succ,bits,exceptionalBudget,fieldSize]
  · intro α ha i
    exact good i α (fun h => ha (Finset.mem_biUnion.mpr ⟨i,Finset.mem_univ _,h⟩))

end SealStark.RootBatching
