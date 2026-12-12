import SealStark.PermutationRows
import Mathlib.LinearAlgebra.Matrix.Circulant

/-! Reference semantics for the 4/20/4 Poseidon1-16 round schedule. The
direct AIRs commit a full state after a full round, but only the first
lane's cube inside a partial round. -/
namespace SealStark.PoseidonRows

open ShareGates (F)
open NoteCommitments (Input)

inductive Kind where
  | full
  | partialRound

abbrev Round := Kind × Input

def mix (column state : Input) := (Matrix.circulant column).mulVec state

def addConstants (state rc : Input) : Input := fun j => state j + rc j

def substitute : Kind → Input → Input
  | .full, x => fun j => (x j)^3
  | .partialRound, x => Function.update x 0 ((x 0)^3)

def step (col x : Input) (round : Round) : Input :=
  mix col (substitute round.1 (addConstants x round.2))

def width : Kind → Nat
  | .full => 16
  | .partialRound => 1

def readState (row : Nat → F) (off : Nat) : Input := fun j => row (off+j.val)

/-- Next state as a polynomial in the committed row columns. -/
def decoded (col : Input) (row : Nat → F) (off : Nat) (x : Input) : Round → Input
  | (.full, _) => readState row off
  | (.partialRound, rc) => mix col (Function.update (addConstants x rc) 0 (row off))

def gates (col : Input) (row : Nat → F) (off : Nat) (x : Input) : Round → Prop
  | (.full, rc) => ∀ j, step col x (.full, rc) j - readState row off j = 0
  | (.partialRound, rc) => (x 0 + rc 0)^3 - row off = 0

theorem decoded_eq_step (col : Input) (row : Nat → F) (off : Nat) (x : Input)
    (r : Round) (ok : gates col row off x r) : decoded col row off x r = step col x r := by
  obtain ⟨kind, rc⟩ := r
  cases kind with
  | full => exact funext fun j => (sub_eq_zero.mp (ok j)).symm
  | partialRound =>
    change mix col (Function.update _ 0 (row off)) = mix col (Function.update _ 0 _)
    rw [← sub_eq_zero.mp ok]
    rfl

def Satisfies (col : Input) (row : Nat → F) : List Round → Nat → Input → Prop
  | [], _, _ => True
  | r :: rs, off, x => gates col row off x r ∧
    Satisfies col row rs (off + width r.1) (decoded col row off x r)

private def columns (rs : List Round) := (rs.map (fun r => width r.1)).sum

/-- Remove any prefix of satisfied rounds and replace the state at the
cut by its independent dense evaluation on the original input. -/
theorem suffix_satisfies (col : Input) (row : Nat → F) (rs tail : List Round)
    (off : Nat) (x : Input) (ok : Satisfies col row (rs ++ tail) off x) :
    Satisfies col row tail (off + columns rs) (rs.foldl (step col) x) := by
  induction rs generalizing off x with
  | nil => simpa [columns] using ok
  | cons r rs ih =>
    obtain ⟨hr, rest⟩ := ok
    rw [decoded_eq_step col row off x r hr] at rest
    simpa [columns, Nat.add_assoc] using ih (off + width r.1) (step col x r) rest

abbrev Constants := Fin 28 → Input

def firstRounds (rc : Constants) : List Round :=
  (List.ofFn fun i : Fin 4 => (Kind.full, rc ⟨i.val, by omega⟩)) ++
  (List.ofFn fun i : Fin 20 => (Kind.partialRound, rc ⟨4+i.val, by omega⟩)) ++
  (List.ofFn fun i : Fin 3 => (Kind.full, rc ⟨24+i.val, by omega⟩))

def rounds (rc : Constants) := firstRounds rc ++ [(Kind.full, rc 27)]

def permute (col : Input) (rc : Constants) (x : Input) := (rounds rc).foldl (step col) x

private theorem last_full (col : Input) (row : Nat → F) (rs : List Round) (rc x : Input)
    (off : Nat) (ok : Satisfies col row (rs ++ [(Kind.full, rc)]) off x) :
    readState row (off + columns rs) = (rs ++ [(Kind.full, rc)]).foldl (step col) x := by
  have h := suffix_satisfies col row rs [(Kind.full, rc)] off x ok
  rw [List.foldl_append]
  exact funext fun j => (sub_eq_zero.mp (h.1 j)).symm

private theorem output_offset (rc : Constants) : 16 + columns (firstRounds rc) = 148 := by
  simp [columns, firstRounds, width]

theorem output_eq_permutation (col : Input) (rc : Constants) (row : Nat → F)
    (ok : Satisfies col row (rounds rc) 16 (PermutationRows.inputs row)) :
    readState row 148 = permute col rc (PermutationRows.inputs row) := by
  rw [← output_offset rc]
  exact last_full col row (firstRounds rc) (rc 27) _ 16 ok

theorem digest_eq_hash (col : Input) (rc : Constants) (row : Nat → F)
    (ok : Satisfies col row (rounds rc) 16 (PermutationRows.inputs row)) :
    PermutationRows.digest row = NoteCommitments.left (permute col rc (PermutationRows.inputs row)) :=
  congrArg NoteCommitments.left (output_eq_permutation col rc row ok)

/-- The first column of Plonky3's circulant KoalaBear MDS matrix at width 16. -/
def mdsColumn : Input := ![1, 3, 13, 22, 67, 2, 15, 63, 101, 1, 2, 17, 11, 1, 51, 1]

/-- A certificate for the inverse matrix. Its cyclic convolution with the
forward column is checked in the field by the kernel. -/
private def inverseColumn : Input :=
  ![42279168, 1637685621, 988028731, 1852440050, 1785335452, 308374300, 1660342423,
    2032488739, 146461275, 1721620690, 1517035692, 1416710004, 1963058845,
    1300147352, 574398183, 1413039041]

private theorem inverse_mix (x : Input) : mix inverseColumn (mix mdsColumn x) = x := by
  have cert : (Matrix.circulant inverseColumn).mulVec mdsColumn = Pi.single 0 1 := by
    funext i
    fin_cases i <;> decide
  rw [mix, mix, Matrix.mulVec_mulVec, Matrix.circulant_mul, cert, Matrix.circulant_single_one,
    Matrix.one_mulVec]

private theorem uncube (x : F) : (x^3)^1420470955 = x := by
  by_cases h : x = 0
  · simp [h]
  · rw [← pow_mul, show 3 * 1420470955 = (KoalaBear.fieldSize-1)*2+1 by decide,
      pow_succ, pow_mul, ZMod.pow_card_sub_one_eq_one h, one_pow, one_mul]

private theorem substitute_injective (k : Kind) : Function.Injective (substitute k) := by
  have undo {a b : F} (h : a^3 = b^3) : a = b := by
    calc
      a = (a^3)^1420470955 := (uncube a).symm
      _ = (b^3)^1420470955 := congrArg (fun x : F => x^1420470955) h
      _ = b := uncube b
  intro x y h
  funext j
  cases k with
  | full => exact undo (congrFun h j)
  | partialRound =>
    by_cases z : j = 0
    · subst j
      apply undo
      simpa [substitute] using congrFun h 0
    · simpa [substitute, Function.update_of_ne z] using congrFun h j

private theorem step_injective (r : Round) : Function.Injective (fun x => step mdsColumn x r) := by
  intro x y h
  have mixInj : Function.Injective (mix mdsColumn) :=
    Function.LeftInverse.injective inverse_mix
  have eq := substitute_injective r.1 (mixInj h)
  funext j
  exact add_right_cancel (congrFun eq j)

/-- Bijectivity of the full 16-lane state update, for arbitrary round
constants. The published digest projects this state onto eight lanes. -/
theorem permute_bijective (rc : Constants) : Function.Bijective (permute mdsColumn rc) := by
  apply Finite.injective_iff_bijective.mp
  have inj (rs : List Round) : Function.Injective (fun x => rs.foldl (step mdsColumn) x) := by
    induction rs with
    | nil => exact Function.injective_id
    | cons r rs ih => exact ih.comp (step_injective r)
  exact inj (rounds rc)

open NoteCommitments (Digest left right pair read_left read_right pair_ext)

/-- For an unrestricted 16-lane input, each fixed eight-lane digest has
one preimage per possible hidden half of the output state. -/
theorem digest_fiber_card (rc : Constants) (d : Digest) :
    Nat.card {x : Input // left (permute mdsColumn rc x) = d} = KoalaBear.fieldSize^8 := by
  let e := Equiv.ofBijective _ (permute_bijective rc)
  let fiber : {x : Input // left (e x) = d} ≃ Digest := {
    toFun := fun x => right (e x.val)
    invFun := fun b => ⟨e.symm (pair d b), by rw [e.apply_symm_apply, read_left]⟩
    left_inv := by
      intro x
      apply Subtype.ext
      apply e.injective
      rw [e.apply_symm_apply]
      exact pair_ext ((read_left _ _).trans x.property.symm) (read_right _ _)
    right_inv := by intro b; dsimp; rw [e.apply_symm_apply, read_right] }
  calc
    _ = Nat.card Digest := Nat.card_congr fiber
    _ = _ := by simp [Digest, Nat.card_eq_fintype_card, ZMod.card]

/-- A published output at CM opens to the asset at CM1 and to the integer
share amount range-checked by the AIR. Both hash results are obtained from
the committed permutation columns. -/
theorem output_note_opens (rc : Constants) (trace : ShareGates.Trace)
    (amountCol assetCol : Nat) (bits : ShareGates.Trace) (cm1 start : Nat) (published : Digest)
    (inner : Satisfies mdsColumn (trace cm1) (rounds rc) 16 (PermutationRows.inputs (trace cm1)))
    (outer : Satisfies mdsColumn (trace (cm1+1)) (rounds rc) 16
      (PermutationRows.inputs (trace (cm1+1))))
    (range : ShareGates.AmountGates (fun t j => trace t (amountCol+j)) bits (cm1+1) start)
    (tag : trace cm1 0 - 0x4e4f5434 = 0) (pad : trace cm1 15 = 0)
    (assets : ∀ j : Fin 6, trace cm1 (9+j.val) - trace cm1 (assetCol+j.val) = 0)
    (chain : ∀ j : Fin 8, trace (cm1+1) j.val - trace cm1 (148+j.val) = 0)
    (amount : ∀ j : Fin 8, trace (cm1+1) (8+j.val) - trace (cm1+1) (amountCol+j.val) = 0)
    (output : ∀ j : Fin 8, trace (cm1+1) (148+j.val) - published j = 0) :
    ∃ n : NoteCommitments.Note,
      n.asset = (fun j => trace cm1 (assetCol+j.val)) ∧
      (n.shares.val : Int) = SealPool.ShareCarries.netValue
        (fun j => ShareGates.rep (trace (cm1+1) (amountCol+j))) 0 8 ∧
      NoteCommitments.commit (fun x => left (permute mdsColumn rc x)) n = published := by
  let hash := fun x => left (permute mdsColumn rc x)
  have rows : NoteCommitments.Rows hash (PermutationRows.inputs (trace cm1))
      (PermutationRows.inputs (trace (cm1+1))) (fun j => trace (cm1+1) (amountCol+j))
      (fun j => trace cm1 (assetCol+j.val)) :=
    ⟨sub_eq_zero.mp tag, fun j => sub_eq_zero.mp (assets j), pad,
      (funext fun j => sub_eq_zero.mp (chain j)).trans (digest_eq_hash _ _ _ inner),
      funext fun j => sub_eq_zero.mp (amount j)⟩
  obtain ⟨n, ha, _, hs, _, hc⟩ := NoteCommitments.opens range rows
  exact ⟨n, ha, hs, hc.trans ((digest_eq_hash _ _ _ outer).symm.trans
    (funext fun j => sub_eq_zero.mp (output j)))⟩

end SealStark.PoseidonRows
