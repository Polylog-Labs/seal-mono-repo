module

public import SealStark.Conditioning
public import SealStark.Randomizer
public import Mathlib.LinearAlgebra.Lagrange

/-! The direct prover opens its randomizer at one quintic point and at the
distinct base-field query positions. Their complete information is a residue
modulo the following base polynomial. Repeated query indices impose the same
equation and are counted only once. -/

@[expose] public section

namespace SealStark.RandomizerOpenings

open Polynomial KoalaBear

abbrev F := KoalaBear.Field
abbrev G := Ext5

noncomputable def queryFactors (queries : Finset F) : F[X] := ∏ x ∈ queries, (X - C x)

noncomputable def modulus (ζ : G) (queries : Finset F) : F[X] :=
  minpoly F ζ * queryFactors queries

theorem monic (ζ : G) (queries : Finset F) : (modulus ζ queries).Monic :=
  (minpoly.monic (Algebra.IsIntegral.isIntegral ζ)).mul
    (monic_prod_of_monic _ _ fun x _ => monic_X_sub_C x)

theorem size (ζ : G) (outside : ζ ∉ (algebraMap F G).range) (queries : Finset F) :
    (modulus ζ queries).natDegree = 5 + queries.card := by
  have hq : (queryFactors queries).Monic := monic_prod_of_monic _ _ fun x _ => monic_X_sub_C x
  rw [modulus, natDegree_mul (minpoly.monic (Algebra.IsIntegral.isIntegral ζ)).ne_zero hq.ne_zero]
  simp [queryFactors, Randomizer.challengeDegree ζ outside]

private theorem query_dvd_iff (queries : Finset F) (p : F[X]) :
    queryFactors queries ∣ p ↔ ∀ x ∈ queries, p.eval x = 0 := by
  constructor
  · intro h x hx
    exact dvd_iff_isRoot.mp ((Finset.dvd_prod_of_mem _ hx).trans h)
  · intro h
    exact Finset.prod_dvd_of_coprime (fun _ _ _ _ ne => isCoprime_X_sub_C_of_isUnit_sub
      (sub_ne_zero.mpr ne).isUnit) (fun x hx => dvd_iff_isRoot.mpr (h x hx))

/-- Evaluate two randomizers at exactly the points of a direct proof. -/
def sameOpenings (ζ : G) (queries : Finset F) (p q : F[X]) : Prop :=
  aeval ζ p = aeval ζ q ∧ ∀ x ∈ queries, p.eval x = q.eval x

theorem openings_iff (ζ : G) (outside : ζ ∉ (algebraMap F G).range) (queries : Finset F)
    (p q : F[X]) : sameOpenings ζ queries p q ↔ p %ₘ modulus ζ queries = q %ₘ modulus ζ queries := by
  let m := minpoly F ζ
  have irr := minpoly.irreducible (Algebra.IsIntegral.isIntegral (R := F) ζ)
  have noBaseRoot (x : F) : m.eval x ≠ 0 :=
    irr.not_isRoot_of_natDegree_ne_one (by rw [Randomizer.challengeDegree ζ outside]; decide)
  have hm := monic ζ queries
  rw [← sub_eq_zero (a := p %ₘ _) (b := q %ₘ _), ← sub_modByMonic, modByMonic_eq_zero_iff_dvd hm]
  constructor
  · rintro ⟨he, hx⟩
    obtain ⟨u, hu⟩ : m ∣ p - q := minpoly.dvd_iff.mpr (by simp [he])
    have huq : queryFactors queries ∣ u := (query_dvd_iff _ _).mpr fun x h => by
      have eq := congrArg (eval x) hu
      simp only [eval_sub, eval_mul, hx x h, sub_self, zero_eq_mul] at eq
      exact eq.resolve_left (noBaseRoot x)
    obtain ⟨v, hv⟩ := huq
    use v
    simp [hu, hv, modulus, m, mul_assoc]
  · intro h
    have hm' : m ∣ p-q := (dvd_mul_right m (queryFactors queries)).trans h
    have hq := (query_dvd_iff queries (p-q)).mp ((dvd_mul_left _ m).trans h)
    refine ⟨sub_eq_zero.mp (by simpa using (minpoly.dvd_iff.mp hm')), fun x hx => ?_⟩
    exact sub_eq_zero.mp (by simpa using hq x hx)

/-- Bijection on the ideal random input values on the interpolation domain.
The first output component captures all the revealed openings. The second
component is the exact free quotient at fixed openings. -/
noncomputable def splitSamples (ζ : G) (queries : Finset F) (n : ℕ)
    (rows : Finset F) (height : rows.card = (modulus ζ queries).natDegree + n) :
    (rows → F) ≃ degreeLT F (modulus ζ queries).natDegree × degreeLT F n :=
  ((Lagrange.funEquivDegreeLT (v := id) (s := rows) Function.injective_id.injOn).symm.toEquiv.trans
    (Equiv.cast (congrArg (fun h => ↥(degreeLT F h)) height))).trans
    (Conditioning.split _ (monic ζ queries) n)

/-- Fibre of a particular achievable vector of openings. Every residual is
represented exactly once among the bounded polynomials with these openings. -/
noncomputable def fibre (ζ : G) (outside : ζ ∉ (algebraMap F G).range) (queries : Finset F) (n : ℕ)
    (a : degreeLT F (modulus ζ queries).natDegree) :
    {r : degreeLT F ((modulus ζ queries).natDegree+n) // sameOpenings ζ queries r.val a.val}
      ≃ degreeLT F n := by
  let V := modulus ζ queries
  let e := Conditioning.split V (monic ζ queries) n
  have ha : a.val %ₘ V = a.val := (modByMonic_eq_self_iff (monic ζ queries)).mpr (by
    rw [degree_eq_natDegree (monic ζ queries).ne_zero]; exact mem_degreeLT.mp a.property)
  have fst (r : degreeLT F (V.natDegree+n)) : sameOpenings ζ queries r.val a.val ↔ (e r).1 = a := by
    rw [openings_iff ζ outside queries, ha]
    exact ⟨fun h => Subtype.ext h, fun h => congrArg Subtype.val h⟩
  exact {
    toFun r := (e r.val).2
    invFun b := ⟨e.symm (a,b), (fst _).mpr (by rw [e.apply_symm_apply])⟩
    left_inv r := Subtype.ext (by
      apply e.injective
      rw [e.apply_symm_apply]
      exact Prod.ext ((fst _).mp r.property).symm rfl)
    right_inv b := by change (e (e.symm (a,b))).2 = b; rw [e.apply_symm_apply] }

theorem fibre_reconstruct (ζ : G) (outside : ζ ∉ (algebraMap F G).range) (queries : Finset F)
    (n : ℕ) (a : degreeLT F (modulus ζ queries).natDegree)
    (r : {r : degreeLT F ((modulus ζ queries).natDegree+n) // sameOpenings ζ queries r.val a.val}) :
    r.val.val = a.val + modulus ζ queries * (fibre ζ outside queries n a r : F[X]) := by
  have hr := (openings_iff ζ outside queries _ _).mp r.property
  have ha := (modByMonic_eq_self_iff (monic ζ queries)).mpr (show a.val.degree < _ by
    rw [degree_eq_natDegree (monic ζ queries).ne_zero]; exact mem_degreeLT.mp a.property)
  change r.val.val = a.val + modulus ζ queries * (r.val.val /ₘ modulus ζ queries)
  have eq := modByMonic_add_div r.val.val (modulus ζ queries)
  rwa [hr, ha, eq_comm] at eq

end SealStark.RandomizerOpenings
