module

public import SealStark.LogUp

/-!
An additive column stores one field element for a whole group of fractions.
Relate the column pins and the running-sum equations to the signed trace,
including the case of a one-row table. The trace stays in the statement
so the caller can fix it before either challenge and supply the witnesses
for the accumulator equations afterward.
-/

@[expose] public section
namespace SealStark.RootLookupRows

open LogUp Polynomial Finset

variable {F : Type*} [Field F]

private theorem append (x y : Trace F) (β α : F) :
    fractions (x ++ y) β α = fractions x β α + fractions y β α := by
  simp only [fractions, List.map_append, List.sum_append]

private theorem byRow (rows : ℕ → Trace F) (n : ℕ) (β α : F) :
    fractions ((List.range n).flatMap rows) β α =
      ∑ i ∈ range n, fractions (rows i) β α := by
  induction n with
  | zero => simp [fractions]
  | succ n ih =>
    rw [List.range_succ, List.flatMap_append, append, ih, sum_range_succ]
    simp

/-- Only the additive pin is used here. A packed column may have multiple
entries, including repeated messages and entries of multiplicity zero.
Joining columns gives a row and joining tables gives the final total. -/
inductive Checked (β α : F) : Trace F → F → Prop
  | empty : Checked β α [] 0
  | column {n : ℕ} (entries : Fin n → F[X] × F) (frac : F)
      (pin : (∏ i : Fin n, (α - (entries i).1.eval β)) * frac -
        (∑ i : Fin n, (entries i).2 * ∏ j ∈ univ.erase i, (α - (entries j).1.eval β)) = 0) :
      Checked β α (List.ofFn entries) frac
  | join {x y : Trace F} {u v : F} (left : Checked β α x u) (right : Checked β α y v) :
      Checked β α (x ++ y) (u + v)
  | perm {x y : Trace F} {v : F} (same : x.Perm y) (checked : Checked β α x v) :
      Checked β α y v
  | table (last : ℕ) (entries : ℕ → Trace F) (acc row : ℕ → F) (terminal : F)
      (checked : ∀ i < last + 1, Checked β α (entries i) (row i))
      (first : acc 0 = 0)
      (step : ∀ i < last, acc (i+1) - acc i - row i = 0)
      (finish : terminal - acc last - row last = 0) :
      Checked β α ((List.range (last + 1)).flatMap entries) terminal

theorem Checked.total {β α : F} {t : Trace F} {v : F} (h : Checked β α t v)
    (regular : ∀ p ∈ t, α ≠ p.1.eval β) : fractions t β α = v := by
  induction h with
  | empty => simp [fractions]
  | column entries frac pin =>
    rw [fractions, List.map_ofFn, List.sum_ofFn]
    exact (additive_row (fun i => α - (entries i).1.eval β)
      (fun i => (entries i).2) frac
      (fun i => sub_ne_zero.mpr (regular _ (List.mem_ofFn.mpr ⟨i, rfl⟩))) pin).symm
  | join _ _ ihLeft ihRight =>
    rw [append, ihLeft (fun _ hp => regular _ (List.mem_append_left _ hp)),
        ihRight (fun _ hp => regular _ (List.mem_append_right _ hp))]
  | @perm x y v same _ ih =>
    have eq : fractions x β α = fractions y β α :=
      (same.map (fun (p : F[X] × F) => p.2 / (α - p.1.eval β))).sum_eq
    exact eq.symm.trans (ih fun p hp => regular p (same.mem_iff.mp hp))
  | table last entries acc row terminal _ first step finish ih =>
    rw [byRow, table_terminal last acc row terminal first step finish]
    apply sum_congr rfl
    intro i hi
    exact ih i (mem_range.mp hi) fun p hp =>
      regular p (List.mem_flatMap.mpr ⟨i, List.mem_range.mpr (mem_range.mp hi), hp⟩)

end SealStark.RootLookupRows
