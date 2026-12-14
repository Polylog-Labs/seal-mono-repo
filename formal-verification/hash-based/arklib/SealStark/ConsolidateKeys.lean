import SealStark.ConsolidateOwner

/-!
# One ordinary key for the eight inputs and the consolidated output

Carry the eight secret lanes across the actual trace transitions. This
connects each input's NK row to the output PK row at 54. The next two
rows give the ownership block absorbed by the output commitment.
-/

namespace SealStark.PathSchedule.Schedule.ConsolidateOwner

open NoteCommitments (Digest preimage)
open OwnerData.Consolidate
open PermutationRows (inputs)
open DirectRootGate (Trace)

variable {t : Trace}

def secret (t : Trace) : Digest := read (t 0)

structure Continuity (t : Trace) : Prop where
  copy : ∀ r, r + 1 < consolidate.input.rows → ∀ j,
    secretCopy j (consolidate.transition r) (t r) (t (r + 1)) = 0
  output : KeyChecks 54 t

theorem Continuity.same (g : Continuity t) (r : Nat) (room : r < consolidate.input.rows) :
    read (t r) = secret t := by
  induction r with
  | zero => rfl
  | succ r ih => exact (copied room (g.copy r room)).trans (ih (by omega))

theorem Continuity.input (g : Continuity t) {s : Fin 8} (h : Checks s t) :
    consolidate.ordinarySecret s t = secret t := by
  have room : ∀ i, consolidate.input.key i < consolidate.input.rows := by decide
  exact (ordinary h).trans (g.same _ (room s))

def owner (t : Trace) := OwnerRows.Owner.ordinary (OwnerRows.pk directHash (secret t))

theorem Continuity.opens (g : Continuity t) :
    ∃ blind, preimage (inputs (t 56)) =
      directHash (OwnerRows.block directHash (owner t) blind) := by
  have rows := keyRows g.output (by decide) (by decide)
  rw [g.same 54 (by decide)] at rows
  obtain ⟨o, blind, kind, allowed, pre⟩ := OwnerRows.opens rows
  cases o with
  | ordinary pk =>
    change pk = _ at allowed
    subst pk
    exact ⟨blind, pre⟩
  | pending => exact (one_ne_zero kind).elim

end SealStark.PathSchedule.Schedule.ConsolidateOwner
