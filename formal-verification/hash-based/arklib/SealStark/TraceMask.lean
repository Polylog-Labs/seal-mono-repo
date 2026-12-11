module

public import Mathlib.RingTheory.Polynomial.Basic
public import Mathlib.Algebra.Polynomial.Div
public import Mathlib.Tactic.Ring
public import Mathlib.Tactic.LinearCombination

/-! ZK §5 L2: translating a uniformly sampled degree-bounded trace mask
couples two witness columns at all observations encoded in the modulus M.
The observation modulus must be monic and coprime to the trace vanishing
polynomial Z. Repeated observations need only one factor in M. -/

public section

namespace SealStark

open Polynomial

theorem traceMaskCoupling {F : Type*} [Field F] (N : ℕ) (M Z w₁ w₂ : F[X])
    (monic : M.Monic) (budget : M.degree ≤ N) (coprime : IsCoprime Z M) :
    ∃ e : degreeLT F N ≃ degreeLT F N, ∀ r : degreeLT F N,
      (w₁ + Z * (r : F[X])) %ₘ M = (w₂ + Z * (e r : F[X])) %ₘ M := by
  obtain ⟨u, v, hBez⟩ := coprime
  let d := u * (w₁ - w₂)
  let shift : degreeLT F N := ⟨d %ₘ M,
    mem_degreeLT.mpr ((degree_modByMonic_lt d monic).trans_le budget)⟩
  refine ⟨Equiv.addRight shift, fun r => ?_⟩
  apply modByMonic_eq_of_dvd_sub monic
  change M ∣ w₁ + Z * (r : F[X]) - (w₂ + Z * ((r : F[X]) + d %ₘ M))
  use v * (w₁ - w₂) + Z * (d /ₘ M)
  have hmod := modByMonic_add_div d M
  calc
    _ = (u * Z + v * M) * (w₁ - w₂) - Z * (d %ₘ M) := by rw [hBez]; ring
    _ = M * (v * (w₁ - w₂) + Z * (d /ₘ M)) := by
      dsimp [d] at hmod ⊢
      linear_combination -Z * hmod

end SealStark
