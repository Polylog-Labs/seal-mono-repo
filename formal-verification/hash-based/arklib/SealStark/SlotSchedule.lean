import SealStark.PathSchedule

/-!
# Which direct permutation rows an input uses

Count the two commitment rows, the nullifier key and nullifier, and
the 32 Merkle steps. The order below is logical. The physical order
of the commitment and key rows differs between the two AIRs.
-/

namespace SealStark.PathSchedule.Schedule

variable {n : Nat} {d : Schedule n} {s : Fin n}

/-- Positions 0 and 1 are CM1 and CM, position 2 is NK, position 3 is NF.
Positions 4 through 35 are the hash rows of this input's path. -/
def selected (d : Schedule n) (s : Fin n) (i : Fin 36) : Nat :=
  if i.val = 0 then d.input.cm s - 1
  else if i.val = 1 then d.input.cm s
  else if i.val = 2 then d.input.key s
  else d.nf s + (i.val - 3)

/-- Check the layout against the indices exported from Rust. -/
structure DisjointInputs (d : Schedule n) : Prop where
  order : ∀ a, 0 < d.input.cm a ∧ d.input.cm a < d.nf a ∧
    d.input.key a < d.nf a ∧
    (d.input.key a + 1 < d.input.cm a ∨ d.input.cm a < d.input.key a)
  gaps : ∀ a b, a < b → d.input.root.row a < d.input.key b ∧
    d.input.root.row a + 1 < d.input.cm b

theorem transact_disjoint : transact.DisjointInputs := by
  constructor <;> decide

theorem consolidate_disjoint : consolidate.DisjointInputs := by
  constructor <;> decide

theorem selected_le (ok : d.Correct) (separate : d.DisjointInputs) (i : Fin 36) :
    d.selected s i ≤ d.input.root.row s := by
  have bounds := (ok.bounds s).2
  have earlier := separate.order s
  unfold selected
  split_ifs <;> omega

theorem selected_lt (ok : d.Correct) (separate : d.DisjointInputs) (s : Fin n) (i : Fin 36) :
    d.selected s i < d.input.rows :=
  lt_of_le_of_lt (selected_le ok separate i) (ok.profile.bounds s).2

private theorem earlier (ok : d.Correct) (separate : d.DisjointInputs)
    {a b : Fin n} (h : a < b) (i j : Fin 36) : d.selected a i < d.selected b j := by
  refine lt_of_le_of_lt (selected_le ok separate i) ?_
  have gaps := separate.gaps a b h
  have ordered := separate.order b
  unfold selected
  split_ifs <;> omega

/-- No two of the 36 rows coincide, even across different input slots. -/
theorem selected_injective (ok : d.Correct) (separate : d.DisjointInputs)
    {a b : Fin n} {i j : Fin 36} (h : d.selected a i = d.selected b j) :
    a = b ∧ i = j := by
  rcases lt_trichotomy a b with lt | eq | gt
  · exact False.elim ((earlier ok separate lt i j).ne h)
  · subst b
    have order := separate.order a
    refine ⟨rfl, Fin.ext ?_⟩
    unfold selected at h
    split_ifs at h <;> omega
  · exact False.elim ((earlier ok separate gt j i).ne h.symm)

end SealStark.PathSchedule.Schedule
