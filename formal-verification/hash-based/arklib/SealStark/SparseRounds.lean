import SealStark.PoseidonRows

/-!
# Sparse Poseidon1 partial rounds

Only the first cube is committed in a partial round. At each cut between
rounds the optimized state is a change of coordinates and a translation of
the dense state. Prove the identity for an arbitrary committed word. The
cube need only be checked once, on the common first lane.
-/

namespace SealStark.SparseRounds

open ShareGates (F)
open NoteCommitments (Input)
open PoseidonRows (mdsColumn mix addConstants)
open scoped Matrix

abbrev Lane := Fin 16
abbrev Mat := Matrix Lane Lane F

def mds : Mat := Matrix.circulant mdsColumn

structure Cut where
  basis : Mat
  shift : Input

def Cut.encode (a : Cut) (x : Input) : Input := a.basis *ᵥ (x + a.shift)

def finish : Cut := ⟨1, 0⟩

@[simp] theorem finish_encode (x : Input) : finish.encode x = x := by
  simp [finish, Cut.encode]

/-- The sparse matrix is specified by its first row and the tail of
its first column. The lower right block is the identity. -/
structure Sparse where
  first : Input
  below : Input
  offset : F

def Sparse.matrix (s : Sparse) : Mat :=
  Matrix.of fun i j =>
    if i = 0 then s.first j
    else if j = 0 then s.below (i - 1)
    else if i = j then 1 else 0

def Sparse.advance (s : Sparse) (z : Input) (y : F) : Input :=
  s.matrix *ᵥ Function.update z 0 (y + s.offset)

theorem Sparse.head (s : Sparse) (z : Input) (y : F) :
    s.advance z y 0 = s.first ⬝ᵥ Function.update z 0 (y + s.offset) := by
  rfl

theorem Sparse.tail (s : Sparse) (z : Input) (y : F) (i : Lane) (hi : i ≠ 0) :
    s.advance z y i = z i + (y + s.offset) * s.below (i - 1) := by
  have h : s.matrix i = Pi.single i 1 + Pi.single 0 (s.below (i - 1)) := by
    funext j
    by_cases h0 : j = 0
    · subst j
      simp [matrix, hi, Ne.symm hi]
    by_cases hj : j = i
    · subst j
      simp [matrix, hi]
    simp [matrix, hi, h0, hj, Ne.symm hj]
  rw [advance, Matrix.mulVec, h, add_dotProduct, single_dotProduct, single_dotProduct]
  simp [Function.update_of_ne hi, mul_comm]

/-- The compiler's change of basis must preserve the read and write
of lane zero. The last two equalities commute the linear and constant
parts of one round separately. -/
structure Valid (a b : Cut) (s : Sparse) (rc : Input) : Prop where
  read : ∀ j, a.basis 0 j = if j = 0 then 1 else 0
  write : ∀ i, a.basis i 0 = if i = 0 then 1 else 0
  constant : a.shift 0 = rc 0
  linear : s.matrix * a.basis = b.basis * mds
  carry : mds *ᵥ Function.update (a.shift - rc) 0 s.offset = b.shift

namespace Valid

variable {a b : Cut} {s : Sparse} {rc : Input}

private theorem basis_zero (h : Valid a b s rc) (x : Input) :
    (a.basis *ᵥ x) 0 = x 0 := by
  have row : a.basis 0 = Pi.single 0 1 := by
    funext j
    rw [h.read]
    by_cases hj : j = 0 <;> simp [hj]
  rw [Matrix.mulVec, row, single_dotProduct, one_mul]

theorem first (h : Valid a b s rc) (x : Input) :
    a.encode x 0 = x 0 + rc 0 := by
  rw [Cut.encode, h.basis_zero, Pi.add_apply, h.constant]

private theorem split (x : Input) (y : F) :
    Function.update x 0 y = x + Pi.single 0 (y - x 0) := by
  funext i
  by_cases hi : i = 0 <;> simp [hi]

private theorem update_basis (h : Valid a b s rc) (x : Input) (y : F) :
    Function.update (a.basis *ᵥ x) 0 y = a.basis *ᵥ Function.update x 0 y := by
  rw [split, split, h.basis_zero, Matrix.mulVec_add]
  congr 1
  funext i
  change Pi.single (M := fun _ : Lane => F) 0 (y - x 0) i =
    a.basis i ⬝ᵥ Pi.single 0 (y - x 0)
  rw [dotProduct_single, h.write]
  by_cases hi : i = 0 <;> simp [hi]

theorem advance (h : Valid a b s rc) (x : Input) (y : F) :
    s.advance (a.encode x) y =
      b.encode (mix mdsColumn (Function.update (addConstants x rc) 0 y)) := by
  have split_input : Function.update (x + a.shift) 0 (y + s.offset) =
      Function.update (addConstants x rc) 0 y +
      Function.update (a.shift - rc) 0 s.offset := by
    funext i
    by_cases hi : i = 0
    · simp [hi]
    simp [hi, addConstants]
  rw [Sparse.advance, Cut.encode, h.update_basis, split_input, Matrix.mulVec_mulVec, h.linear,
    ← Matrix.mulVec_mulVec, Matrix.mulVec_add, h.carry]
  rfl

end Valid

end SealStark.SparseRounds
