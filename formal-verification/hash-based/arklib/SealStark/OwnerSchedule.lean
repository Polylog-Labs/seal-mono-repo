import SealStark.TransactOwner
import SealStark.ConsolidateOwner

/-!
# Counting the extra input permutations

There are three owner hashes in transact and two in consolidation.
Check their positions against all 36 rows of every input, even when
the two sets of rows appear in different orders.
-/

namespace SealStark.PathSchedule.Schedule

variable {n m : Nat} {d : Schedule n} {first : Fin n → Nat}

/-- An owner block lies strictly before CM1. NK may be on either side.
The preceding input ends before this block starts. -/
structure OwnerSchedule (d : Schedule n) (first : Fin n → Nat) (m : Nat) : Prop where
  stop : ∀ a, first a + m < d.input.cm a
  key : ∀ a, d.input.key a < first a ∨ first a + m ≤ d.input.key a
  gap : ∀ a b, a < b → d.input.root.row a < first b

namespace OwnerSchedule

theorem transact_rows : OwnerSchedule transact (fun a => TransactOwner.nk a + 1) 3 := by
  constructor <;> decide

theorem consolidate_rows : OwnerSchedule consolidate ConsolidateOwner.pk 2 := by
  constructor <;> decide

private theorem before (g : OwnerSchedule d first m) (ok : d.Correct)
    (a : Fin n) (i : Fin m) : first a + i.val < d.input.root.row a := by
  have := (ok.profile.bounds a).1
  have := g.stop a
  omega

theorem in_bounds (g : OwnerSchedule d first m) (ok : d.Correct)
    (a : Fin n) (i : Fin m) : first a + i.val < d.input.rows :=
  lt_trans (before g ok a i) (ok.profile.bounds a).2

theorem injective (g : OwnerSchedule d first m) (ok : d.Correct)
    {a b : Fin n} {i j : Fin m} (h : first a + i.val = first b + j.val) :
    a = b ∧ i = j := by
  rcases lt_trichotomy a b with lt | eq | gt
  · have ha := before g ok a i
    have hb := g.gap a b lt
    omega
  · subst b
    exact ⟨rfl, Fin.ext (Nat.add_left_cancel h)⟩
  · have ha := before g ok b j
    have hb := g.gap b a gt
    omega

theorem disjoint (g : OwnerSchedule d first m) (ok : d.Correct)
    (separate : d.DisjointInputs) (a b : Fin n) (i : Fin m) (j : Fin 36) :
    first a + i.val ≠ d.selected b j := by
  rcases lt_trichotomy a b with lt | eq | gt
  · have bound := before g ok a i
    have gap := separate.gaps a b lt
    have ord := separate.order b
    unfold selected
    split_ifs <;> omega
  · subst b
    have key := g.key a
    have stop := g.stop a
    have ord := separate.order a
    unfold selected
    split_ifs <;> omega
  · have early := selected_le (s := b) ok separate j
    have gap := g.gap b a gt
    omega

end OwnerSchedule

end SealStark.PathSchedule.Schedule
