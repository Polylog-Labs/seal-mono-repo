import SealStark.NoteCommitments

/-! Functional determination of the Poseidon1-16 columns in a direct AIR row.
Each of its first 148 assertions subtracts the next committed column from
an expression in earlier columns. The Rust structural test checks this shape
on the original symbolic expressions of both direct circuits. -/
namespace SealStark.PermutationRows

open ShareGates (F)
open NoteCommitments (Input Digest)

inductive Expr where
  | const (value : F)
  | localCol (index : Nat)
  | add (x y : Expr)
  | sub (x y : Expr)
  | mul (x y : Expr)
  | neg (x : Expr)

def Expr.eval (row : Nat → F) : Expr → F
  | .const v => v
  | .localCol k => row k
  | .add x y => x.eval row + y.eval row
  | .sub x y => x.eval row - y.eval row
  | .mul x y => x.eval row * y.eval row
  | .neg x => -x.eval row

/-- Only local columns strictly below the specified column may be read. -/
def Expr.before (limit : Nat) : Expr → Prop
  | .const _ => True
  | .localCol k => k < limit
  | .add x y | .sub x y | .mul x y => x.before limit ∧ y.before limit
  | .neg x => x.before limit

theorem Expr.eval_eq {r s : Nat → F} {limit : Nat} (agree : ∀ k < limit, r k = s k)
    (e : Expr) (bound : e.before limit) : e.eval r = e.eval s := by
  induction e with
  | const => rfl
  | localCol k => exact agree k bound
  | add x y hx hy => exact congrArg₂ (· + ·) (hx bound.1) (hy bound.2)
  | sub x y hx hy => exact congrArg₂ (· - ·) (hx bound.1) (hy bound.2)
  | mul x y hx hy => exact congrArg₂ (· * ·) (hx bound.1) (hy bound.2)
  | neg x hx => exact congrArg Neg.neg (hx bound)

abbrev Gates := Fin 148 → Expr

def Satisfies (g : Gates) (row : Nat → F) : Prop :=
  ∀ i, (g i).eval row - row (16 + i.val) = 0

def inputs (row : Nat → F) : Input := fun i => row i.val

/-- Columns 148..155 are the published half of the final 16-lane state. -/
def digest (row : Nat → F) : Digest := fun i => row (148 + i.val)

theorem determined (g : Gates) (shape : ∀ i, (g i).before (16+i.val))
    {r s : Nat → F} (hr : Satisfies g r) (hs : Satisfies g s) (same : inputs r = inputs s) :
    ∀ k < 164, r k = s k := by
  intro k
  induction k using Nat.strong_induction_on with
  | ind k ih =>
    intro hk
    by_cases first : k < 16
    · exact congrFun same ⟨k,first⟩
    · let i : Fin 148 := ⟨k-16,by omega⟩
      have col : 16+i.val = k := by dsimp [i]; omega
      have eq := (g i).eval_eq (r := r) (s := s) (limit := 16+i.val)
        (fun j hj => ih j (col ▸ hj) (by omega)) (shape i)
      have a := sub_eq_zero.mp (hr i)
      have b := sub_eq_zero.mp (hs i)
      rw [col] at a b
      exact a.symm.trans (eq.trans b)

/-- Solve the row in column order, starting at the sixteen inputs. -/
def build (g : Gates) (x : Input) (k : Nat) : F :=
  if first : k < 16 then x ⟨k,first⟩
  else if post : k-16 < 148 then
    (g ⟨k-16,post⟩).eval (fun j => if _prev : j < k then build g x j else 0)
  else 0
termination_by k

theorem build_inputs (g : Gates) (x : Input) : inputs (build g x) = x := by
  funext j
  simp [inputs,build,j.isLt]

theorem build_valid (g : Gates) (shape : ∀ i, (g i).before (16+i.val)) (x : Input) :
    Satisfies g (build g x) := by
  intro i
  apply sub_eq_zero.mpr
  have first : ¬ 16+i.val < 16 := by omega
  have post : 16+i.val-16 < 148 := by omega
  conv_rhs => rw [build]
  simp only [first,post,dite_true,dite_false]
  have id : (⟨16+i.val-16,post⟩ : Fin 148) = i := by ext; simp
  rw [id]
  exact (g i).eval_eq (limit := 16+i.val) (fun j hj => by simp [hj]) (shape i)

/-- The emitted row equations determine a total digest function of the
input. No assumption about an honest prover is needed for this statement. -/
theorem canonical_digest (g : Gates) (shape : ∀ i, (g i).before (16+i.val))
    {row : Nat → F} (ok : Satisfies g row) :
    digest row = digest (build g (inputs row)) := by
  have eq := determined g shape ok (build_valid g shape _) (build_inputs g _).symm
  funext i
  exact eq (148+i.val) (by omega)

/-- To refine the AIR output to an independently specified hash it suffices
to prove the reference row satisfies the equations for every input and
returns that hash. Functional determination then covers every satisfying row. -/
theorem refines (g : Gates) (shape : ∀ i, (g i).before (16+i.val))
    (reference : Input → Nat → F) (h : Input → Digest)
    (initial : ∀ x, inputs (reference x) = x) (valid : ∀ x, Satisfies g (reference x))
    (result : ∀ x, digest (reference x) = h x)
    {row : Nat → F} (ok : Satisfies g row) : digest row = h (inputs row) := by
  have eq := determined g shape ok (valid (inputs row)) (initial _).symm
  apply Eq.trans _ (result _)
  funext i
  exact eq (148+i.val) (by omega)

end SealStark.PermutationRows
