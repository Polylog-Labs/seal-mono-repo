import SealStark.SparseTrace
import SealStark.SparseData

/-! The profile used by both P100T direct AIRs. The cut at index zero
contains the initial matrix and constants used by the AIR. All later
cuts are proof witnesses. No intermediate check is required from a trace. -/

namespace SealStark.SparseRounds.Direct

open NoteCommitments (Input)
open SparseData (Row)

private def words (v : Row) : Input := fun j => v.get j

private def basis (i : Fin 20) : Mat :=
  Matrix.of fun j k => ((SparseData.bases.get i).get j).get k

private def state (i : Fin 20) : Cut :=
  ⟨basis i, words (SparseData.shifts.get i)⟩

def profile : Profile where
  raw := fun i => words (SparseData.raw.get i)
  initial := state 0
  sparse := fun i => {
    first := words (SparseData.first.get i)
    below := words (SparseData.below.get i)
    offset := SparseData.offsets.get i }

def cut (i : Fin 21) : Cut := if h : i.val < 20 then state ⟨i.val, h⟩ else finish

set_option maxRecDepth 4096 in
set_option maxHeartbeats 18000000 in
theorem certificate : profile.Certificate cut where
  first := rfl
  last := rfl
  step := by
    intro i
    fin_cases i <;>
      (constructor
       · decide
       · decide
       · decide
       · ext j k
         revert j k
         decide +kernel
       · funext j
         revert j
         decide +kernel)

variable {row : Nat → ShareGates.F}

theorem satisfies (h : profile.Checks row) :
    PoseidonRows.Satisfies PoseidonRows.mdsColumn row (PoseidonRows.rounds profile.raw)
      16 (PermutationRows.inputs row) :=
  Profile.satisfies certificate h

theorem output (h : profile.Checks row) :
    PoseidonRows.readState row 148 =
      PoseidonRows.permute PoseidonRows.mdsColumn profile.raw (PermutationRows.inputs row) :=
  Profile.output certificate h

theorem digest (h : profile.Checks row) :
    PermutationRows.digest row =
      NoteCommitments.left
        (PoseidonRows.permute PoseidonRows.mdsColumn profile.raw (PermutationRows.inputs row)) :=
  Profile.digest certificate h

end SealStark.SparseRounds.Direct
