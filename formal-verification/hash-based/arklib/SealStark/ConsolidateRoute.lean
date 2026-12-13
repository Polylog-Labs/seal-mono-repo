import SealStark.InputRouting

/-! On consolidation the NK row feeds NF immediately. The coefficients
used for publication also occur in pairwise inequality checks on other
rows, so the single nonzero coefficient must be checked at NF. -/

namespace SealStark.PathSchedule.Schedule

open ShareGates (F)
open DirectRootGate (Trace Words)
open PermutationRows (digest)
open RouteData.Consolidate

namespace ConsolidateRoute

def table (s : Fin 8) (column : Nat) : Nat :=
  if column = (consolidate.first s).column then
    consolidate.table s (consolidate.nf s) column
  else coefficient (consolidate.nf s) column

def atNF (s : Fin 8) : Words := fun c => table s c

structure Checks (s : Fin 8) (t : Trace) (v : Words) : Prop where
  absorb : ∀ i, key i (consolidate.input.periodic (consolidate.input.key s))
    (t (consolidate.input.key s)) (t (consolidate.input.key s + 1)) = 0
  publish : ∀ i, publish i (atNF s) (t (consolidate.nf s)) v = 0

end ConsolidateRoute

def consolidatePublication : Publication consolidate where
  base := publicColumn
  pending := fun _ _ => 0
  checks := ConsolidateRoute.Checks

namespace ConsolidateRoute

set_option maxRecDepth 4096 in
theorem active (s j : Fin 8) : atNF s (alphaColumn + j.val) = if j = s then 1 else 0 := by
  have values : ∀ a b : Fin 8,
      table a (alphaColumn + b.val) = if b = a then 1 else 0 := by decide
  simp only [atNF, values, Nat.cast_ite, Nat.cast_zero, Nat.cast_one]

private theorem select (i : Fin 8) (a r v : Words) :
    publish i a r v = a PathData.Consolidate.first0Selector *
      (digest r i - ∑ j : Fin 8, a (alphaColumn + j.val) * consolidatePublication.value j v i) := by
  simp only [Fin.sum_univ_succ, Finset.univ_eq_empty, Finset.sum_empty, add_zero, ← add_assoc]
  fin_cases i <;> rfl

theorem correct : consolidatePublication.Correct := by
  intro s t v g
  change ConsolidateRoute.Checks s t v at g
  have next : ∀ j, consolidate.nf j = consolidate.input.key j + 1 := by decide
  have keyOn : consolidate.input.periodic (consolidate.input.key s)
      consolidate.input.keySelect.column = 1 := by
    rw [InputCommitment.Profile.periodic, consolidate_correct.profile.keyOn, Nat.cast_one]
  have nfOn : atNF s PathData.Consolidate.first0Selector = 1 := by
    change atNF s (consolidate.first s).column = 1
    rw [atNF, table, ite_eq_left rfl, consolidate_correct.firstOn, Nat.cast_one]
  have read : ∀ i a r u, key i a r u =
      a consolidate.input.keySelect.column * (u (8 + i.val) - digest r i) := by
    intro i a r u; fin_cases i <;> rfl
  refine .consolidate (fun j => consolidatePublication.value j v) s
    (fun j => atNF s (alphaColumn + j.val)) (active s) ?_ ?_ rfl
  · intro i
    have eq := g.publish i
    rw [select, nfOn, one_mul] at eq
    exact sub_eq_zero.mp eq
  · funext i
    have eq := g.absorb i
    rw [read, keyOn, one_mul] at eq
    rw [next]
    exact sub_eq_zero.mp eq

end ConsolidateRoute

end SealStark.PathSchedule.Schedule
