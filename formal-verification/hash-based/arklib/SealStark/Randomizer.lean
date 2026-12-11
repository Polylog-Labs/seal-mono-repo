module

public import CompPoly.Fields.KoalaBear.Ext5
public import Mathlib.FieldTheory.IntermediateField.Adjoin.Basic
public import Mathlib.FieldTheory.Finiteness
public import Mathlib.RingTheory.Polynomial.Basic

/-! The coefficient mixing step of ZK §5 L4. The five independently masked
base columns contribute consecutive powers of the DEEP batching challenge.
The result describes only the free residual polynomials after conditioning
on their openings. -/

public section

namespace SealStark.Randomizer

open KoalaBear Polynomial

private theorem rank_of_card {K E : Type*} [Field K] [Field E] [Algebra K E]
    [Fintype K] [Fintype E] (h : Fintype.card E = Fintype.card K ^ 5) :
    Module.finrank K E = 5 := by
  apply Nat.pow_right_injective (Fintype.one_lt_card (α := K))
  exact (Module.card_eq_pow_finrank (K := K) (V := E)).symm.trans h

theorem quinticRank : Module.finrank KoalaBear.Field Ext5 = 5 := by
  apply rank_of_card (K := KoalaBear.Field) (E := Ext5)
  calc
    Fintype.card Ext5 = fieldSize^5 := card_ext5
    _ = Fintype.card KoalaBear.Field ^ 5 := congrArg (· ^ 5) (ZMod.card fieldSize).symm

theorem challengeDegree (α : Ext5) (outside : α ∉ (algebraMap KoalaBear.Field Ext5).range) :
    (minpoly KoalaBear.Field α).natDegree = 5 := by
  have dvd := minpoly.degree_dvd (Algebra.IsIntegral.isIntegral (R := KoalaBear.Field) α)
  rw [quinticRank] at dvd
  exact ((show Nat.Prime 5 by decide).eq_one_or_self_of_dvd _ dvd).resolve_left
    (fun h => outside (minpoly.natDegree_eq_one_iff.mp h))

/-- Uniform base-field coefficient vectors give uniform quintic coefficients,
including a common power offset from the opening schedule. -/
theorem mixCoefficient (α : Ext5) (outside : α ∉ (algebraMap KoalaBear.Field Ext5).range)
    (offset : ℕ) : ∃ e : (Fin 5 → KoalaBear.Field) ≃ Ext5,
      ∀ x, e x = ∑ j, algebraMap KoalaBear.Field Ext5 (x j) * α^(offset+j.val) := by
  have ind : LinearIndependent KoalaBear.Field (fun j : Fin 5 => α^j.val) := by
    let e := finCongr (challengeDegree α outside).symm
    exact (linearIndependent_pow (K := KoalaBear.Field) α).comp e e.injective
  let b := basisOfLinearIndependentOfCardEqFinrank ind (by simp [quinticRank])
  have nz : α ≠ 0 := fun h => outside ⟨0, (map_zero _).trans h.symm⟩
  refine ⟨b.equivFun.symm.toEquiv.trans (Equiv.mulLeft₀ (α^offset) (pow_ne_zero _ nz)), fun x => ?_⟩
  change α^offset * b.equivFun.symm x = _
  rw [Module.Basis.equivFun_symm_apply, Finset.mul_sum]
  apply Finset.sum_congr rfl
  intro j _
  simp [b, Algebra.smul_def, pow_add, mul_left_comm]

/-- The free polynomial mixed by the verifier is uniform over all quintic
polynomials of the given degree bound. The equivalence preserves the exact
power-weighted formula at every coefficient below that bound. -/
theorem mixPolynomial (α : Ext5) (outside : α ∉ (algebraMap KoalaBear.Field Ext5).range)
    (offset n : ℕ) : ∃ e : (Fin 5 → degreeLT KoalaBear.Field n) ≃ degreeLT Ext5 n,
      ∀ x (t : Fin n), ((e x : Ext5[X]).coeff t) =
        ∑ j, algebraMap KoalaBear.Field Ext5 ((x j : KoalaBear.Field[X]).coeff t) *
          α^(offset+j.val) := by
  obtain ⟨mix, h⟩ := mixCoefficient α outside offset
  let cols := Equiv.piCongrRight (fun _ : Fin 5 => (degreeLTEquiv KoalaBear.Field n).toEquiv)
  let rows := Equiv.piComm (fun (_ : Fin 5) (_ : Fin n) => KoalaBear.Field)
  let ext := Equiv.piCongrRight (fun _ : Fin n => mix)
  let build := degreeLTEquiv Ext5 n
  refine ⟨cols.trans (rows.trans (ext.trans build.symm.toEquiv)), fun x t => ?_⟩
  change build (build.symm (ext (rows (cols x)))) t = _
  rw [build.apply_symm_apply]
  exact h _

end SealStark.Randomizer
