import SealStark.SparseRounds

/-! Compose the checks on the columns of one optimized Poseidon1 row.
The intermediate changes of coordinates are only proof witnesses. The
trace predicate uses the optimized round constants and the input matrix. -/

namespace SealStark.SparseRounds

open ShareGates (F)
open NoteCommitments (Input)
open PoseidonRows (Kind Round Constants mdsColumn Satisfies)

/-- The partial rounds read one committed word each. Continue directly
into the final full rounds using the state after the last sparse mix. -/
def checks (row : Nat → F) (rest : List Round) : List Sparse → Nat → Input → Prop
  | [], off, z => Satisfies mdsColumn row rest off z
  | s :: ss, off, z => z 0 ^ 3 - row off = 0 ∧
    checks row rest ss (off + 1) (s.advance z (row off))

theorem dense {n : Nat} (row : Nat → F) (rest : List Round)
    (a : Fin (n + 1) → Cut) (s : Fin n → Sparse) (rc : Fin n → Input)
    (ok : ∀ i, Valid (a i.castSucc) (a i.succ) (s i) (rc i))
    (last : a (Fin.last n) = finish) (off : Nat) (x : Input)
    (h : checks row rest (List.ofFn s) off ((a 0).encode x)) :
    Satisfies mdsColumn row
      ((List.ofFn fun i => (Kind.partialRound, rc i)) ++ rest) off x := by
  induction n generalizing off x with
  | zero =>
    have endCut : a 0 = finish := last
    rw [endCut, finish_encode] at h
    exact h
  | succ n ih =>
    rw [List.ofFn_succ, checks] at h
    rw [List.ofFn_succ, List.cons_append, Satisfies]
    obtain ⟨cube, more⟩ := h
    have step : Valid (a 0) (a (Fin.succ 0)) (s 0) (rc 0) := ok 0
    rw [step.first] at cube
    rw [step.advance] at more
    exact ⟨cube, ih (fun i => a i.succ) (fun i => s i.succ) (fun i => rc i.succ)
      (fun i => ok i.succ) last _ _ more⟩

structure Profile where
  raw : Constants
  initial : Cut
  sparse : Fin 20 → Sparse

namespace Profile

variable (p : Profile)

def finalRounds : List Round :=
  [(.full, p.raw 24), (.full, p.raw 25), (.full, p.raw 26), (.full, p.raw 27)]

/-- Eight full rounds commit all lanes. The last state of the first four
rounds is in columns 64–79. The twenty cubes start at column 80. -/
structure Checks (row : Nat → F) : Prop where
  beginning : Satisfies mdsColumn row
    [(.full, p.raw 0), (.full, p.raw 1), (.full, p.raw 2), (.full, p.raw 3)]
    16 (PermutationRows.inputs row)
  partials : checks row p.finalRounds (List.ofFn p.sparse)
    80 (p.initial.encode (PoseidonRows.readState row 64))

def partialConstants (i : Fin 20) : Input := p.raw ⟨4 + i.val, by omega⟩

structure Certificate (a : Fin 21 → Cut) : Prop where
  first : a 0 = p.initial
  last : a 20 = finish
  step : ∀ i : Fin 20, Valid (a i.castSucc) (a i.succ) (p.sparse i) (p.partialConstants i)

variable {p} {a : Fin 21 → Cut} {row : Nat → F}

theorem satisfies (ok : p.Certificate a) (h : p.Checks row) :
    Satisfies mdsColumn row (PoseidonRows.rounds p.raw) 16 (PermutationRows.inputs row) := by
  obtain ⟨⟨g0, g1, g2, g3, _⟩, tail⟩ := h
  rw [← ok.first] at tail
  exact ⟨g0, g1, g2, g3, dense row p.finalRounds a p.sparse p.partialConstants
    ok.step ok.last 80 _ tail⟩

theorem output (ok : p.Certificate a) (h : p.Checks row) :
    PoseidonRows.readState row 148 =
      PoseidonRows.permute mdsColumn p.raw (PermutationRows.inputs row) :=
  PoseidonRows.output_eq_permutation _ _ _ (satisfies ok h)

theorem digest (ok : p.Certificate a) (h : p.Checks row) :
    PermutationRows.digest row =
      NoteCommitments.left (PoseidonRows.permute mdsColumn p.raw (PermutationRows.inputs row)) :=
  PoseidonRows.digest_eq_hash _ _ _ (satisfies ok h)

end Profile
end SealStark.SparseRounds
