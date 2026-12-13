import SealStark.SlotSchedule
import SealStark.PathNullifier
import SealStark.SparseProfile

/-!
# Check an input against the sparse direct permutation

Use the same 36 trace rows for the note, nullifier key, nullifier,
and path. The selected lanes below are the active note equations, after
removing their selectors. The slot profile connects the share and asset
registers to the trace. This result assumes the equations hold on a trace.
-/

namespace SealStark.PathSchedule.Schedule

open NoteCommitments
open DirectRootGate (Trace Words)
open PermutationRows (digest inputs)
open SparseRounds.Direct (profile)

variable {n : Nat} {d : Schedule n} {s : Fin n} {t : Trace}

/-- Use the normal, dense permutation for the meaning of each digest. -/
def directHash (x : Input) : Digest :=
  left (PoseidonRows.permute PoseidonRows.mdsColumn profile.raw x)

def SparseChecks (d : Schedule n) (s : Fin n) (t : Trace) : Prop :=
  ∀ i, profile.Checks (t (d.selected s i))

theorem SparseChecks.path (h : d.SparseChecks s t) (ok : d.Correct) :
    d.HashRows s t directHash := by
  intro i lo hi
  have stop := (ok.bounds s).2
  let j : Fin 36 := ⟨i - d.nf s + 3, by omega⟩
  have row : d.selected s j = i := by
    have ge : 3 < j.val := by dsimp [j]; omega
    rw [selected, ite_eq_right (show j.val ≠ 0 by omega), ite_eq_right (show j.val ≠ 1 by omega),
      ite_eq_right (show j.val ≠ 2 by omega)]
    dsimp only [j]
    rw [Nat.add_sub_cancel, Nat.add_sub_of_le lo.le]
  have atRow := h j
  rw [row] at atRow
  exact SparseRounds.Direct.digest atRow

theorem SparseChecks.commitment (h : d.SparseChecks s t) (ok : d.Correct) :
    d.input.commitment (t (d.input.cm s)) = directHash (inputs (t (d.input.cm s))) := by
  unfold InputCommitment.Profile.commitment
  rw [ok.digest]
  exact SparseRounds.Direct.digest (h 1)

/-- The key and publication gates see columns 148 through 155. -/
theorem SparseChecks.route (h : d.SparseChecks s t) {published : Digest} {k : ShareGates.F}
    (wires : OrdinaryNullifier.Route (digest (t (d.input.key s))) (inputs (t (d.nf s)))
      (digest (t (d.nf s))) published k) :
    OrdinaryNullifier.Route (directHash (inputs (t (d.input.key s)))) (inputs (t (d.nf s)))
      (directHash (inputs (t (d.nf s)))) published k := by
  have key : digest (t (d.input.key s)) = directHash (inputs (t (d.input.key s))) :=
    SparseRounds.Direct.digest (h 2)
  have nf : digest (t (d.nf s)) = directHash (inputs (t (d.nf s))) :=
    SparseRounds.Direct.digest (h 3)
  rw [← key, ← nf]
  exact wires

/-- Local and next-row equalities from the two note rows. The next row
is defined by incrementing the CM1 row, as in the emitted constraint. -/
structure Opening (d : Schedule n) (s : Fin n) (t : Trace) (r : Words) (asset : Asset) : Prop where
  tag : t (d.input.cm s - 1) 0 - 0x4e4f5434 = 0
  assetLane : ∀ i : Fin 6, t (d.input.cm s - 1) (9 + i.val) - asset i = 0
  pad : t (d.input.cm s - 1) 15 = 0
  chain : ∀ i : Fin 8,
    t (d.input.cm s - 1 + 1) i.val - t (d.input.cm s - 1) (148 + i.val) = 0
  shares : ∀ i : Fin 8, t (d.input.cm s) (8 + i.val) - r i.val = 0

theorem SparseChecks.note (h : d.SparseChecks s t) (separate : d.DisjointInputs)
    {r : Words} {asset : Asset} (g : d.Opening s t r asset) :
    NoteCommitments.Rows directHash (inputs (t (d.input.cm s - 1)))
      (inputs (t (d.input.cm s))) r asset where
  tag := sub_eq_zero.mp g.tag
  assetLane i := sub_eq_zero.mp (g.assetLane i)
  pad := g.pad
  chain := by
    have first : digest (t (d.input.cm s - 1)) =
        directHash (inputs (t (d.input.cm s - 1))) :=
      SparseRounds.Direct.digest (h 0)
    rw [← first]
    funext i
    have copy := sub_eq_zero.mp (g.chain i)
    rw [Nat.sub_add_cancel (separate.order s).1] at copy
    exact copy
  amountLane := funext fun i => sub_eq_zero.mp (g.shares i)

end SealStark.PathSchedule.Schedule
