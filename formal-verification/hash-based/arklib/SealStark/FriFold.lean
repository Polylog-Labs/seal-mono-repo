module

public import SealStark.KoalaDomains
public import ArkLib.ProofSystem.Fri.RoundConsistency
public import CompPoly.Univariate.NTT.Transform

/-! A radix-two tree interpolates one FRI coset. The row can contain arbitrary
extension values. In particular the interpolation identity is unconditional
on the row coming from a low-degree word. -/

@[expose] public section

namespace SealStark.FriFold

open Polynomial

variable {K : Type*} [Field K]

/-- Unnormalized butterflies. The two recursive halves enumerate the even
and odd coset exponents. At the parent, square the challenge once per level. -/
noncomputable def tree : ℕ → K → K → (ℕ → K) → K[X]
  | 0, _, _, row => C (row 0)
  | k+1, s, w, row =>
    let l := tree k s (w^2) (fun i => row (2*i))
    let r := tree k (s*w) (w^2) (fun i => row (2*i+1))
    l + r + C ((s^(2^k))⁻¹) * (Polynomial.X^(2^k) * (l-r))

private theorem tree_degree (k : ℕ) (s w : K) (row : ℕ → K) :
    (tree k s w row).natDegree < 2^k := by
  induction k generalizing s w row with
  | zero => simp [tree]
  | succ k ih =>
    let l := tree k s (w^2) (fun i => row (2*i))
    let r := tree k (s*w) (w^2) (fun i => row (2*i+1))
    have hl : l.natDegree < 2^k := ih _ _ _
    have hr : r.natDegree < 2^k := ih _ _ _
    have hd := natDegree_sub_le l r
    have ha := natDegree_add_le l r
    have hm := natDegree_mul_le (p := (Polynomial.X^(2^k) : K[X])) (q := l-r)
    rw [natDegree_X_pow] at hm
    have hc := natDegree_C_mul_le ((s^(2^k))⁻¹) (Polynomial.X^(2^k) * (l-r))
    have h := natDegree_add_le (l+r) (C ((s^(2^k))⁻¹) * (Polynomial.X^(2^k) * (l-r)))
    change _ < 2^(k+1)
    rw [pow_succ]
    change (l+r+C _ * (Polynomial.X^_ * (l-r))).natDegree < _
    omega

theorem tree_node (k : ℕ) (s w : K) (hs : s ≠ 0) (hw : IsPrimitiveRoot w (2^k))
    (row : ℕ → K) (j : ℕ) (hj : j < 2^k) :
    (tree k s w row).eval (s*w^j) = (2:K)^k * row j := by
  induction k generalizing s w row j with
  | zero =>
    have : j = 0 := by simpa using hj
    simp [tree, this]
  | succ k ih =>
    let n := 2^k
    have hn : 0 < n := by dsimp [n]; positivity
    have sq : IsPrimitiveRoot (w^2) n := by
      simpa [pow_succ, n] using hw.pow_of_dvd (p := 2) (by decide) (by simp [pow_succ])
    have half : w^n = -1 := by
      have hp := hw.pow_of_dvd (p := n) hn.ne' (by simp [pow_succ, n])
      have : IsPrimitiveRoot (w^n) 2 := by simpa [pow_succ, n] using hp
      exact this.eq_neg_one_of_two_right
    have step (x : K) : (tree (k+1) s w row).eval x =
        let a := (tree k s (w^2) (fun i => row (2*i))).eval x
        let b := (tree k (s*w) (w^2) (fun i => row (2*i+1))).eval x
        a+b+((s^n)⁻¹*x^n)*(a-b) := by simp [tree, n, mul_assoc]
    rw [pow_succ] at hj
    let i := j / 2
    have hi : i < n := by dsimp [i,n]; omega
    have ev := ih s (w^2) hs sq (fun i => row (2*i)) i hi
    have od := ih (s*w) (w^2) (mul_ne_zero hs (hw.ne_zero (by positivity))) sq
      (fun i => row (2*i+1)) i hi
    have wt : ((w^2)^i)^n = 1 := by rw [← pow_mul, Nat.mul_comm i n, pow_mul, sq.pow_eq_one, one_pow]
    have sn := pow_ne_zero n hs
    rcases (show j = 2*i ∨ j = 2*i+1 by dsimp [i]; omega) with eq | eq
    · rw [eq, pow_mul, step]
      dsimp only
      rw [mul_pow, wt, mul_one, inv_mul_cancel₀ sn, one_mul]
      rw [pow_succ (2:K) k]
      linear_combination 2*ev
    · have pt : s*w^(2*i+1) = s*w*(w^2)^i := by rw [pow_succ, pow_mul]; ring
      have scale : (s*w*(w^2)^i)^n = -(s^n) := by rw [mul_pow, mul_pow, wt, half]; ring
      rw [eq, pt, step]
      dsimp only
      rw [scale, mul_neg, inv_mul_cancel₀ sn, neg_one_mul, pow_succ (2:K) k]
      linear_combination 2*od

/-- One final division by the arity gives the Lagrange interpolant on the
actual coset for all challenges, including challenges equal to a node. -/
theorem tree_interpolates (k : ℕ) (s w : K) (hs : s ≠ 0) (hw : IsPrimitiveRoot w (2^k))
    (two : (2:K) ≠ 0) (row : ℕ → K) :
    C (((2:K)^k)⁻¹) * tree k s w row =
      Lagrange.interpolate Finset.univ (fun i : Fin (2^k) => s*w^i.val) (fun i => row i.val) := by
  apply Lagrange.eq_interpolate_of_eval_eq
  · intro i _ j _ h
    exact Fin.ext (hw.pow_inj i.isLt j.isLt (mul_left_cancel₀ hs h))
  · simp only [Finset.card_univ, Fintype.card_fin]
    apply degree_le_natDegree.trans_lt
    exact_mod_cast ((natDegree_C_mul_le _ _).trans_lt (tree_degree k s w row))
  · intro i _
    simp [tree_node k s w hs hw row i i.isLt, pow_ne_zero k two]

open CompPoly.CPolynomial.NTT.Transform in
def naturalRow (k : ℕ) (stored : Fin (2^k) → K) (j : ℕ) : K :=
  stored ⟨bitRevNat k j, bitRevNat_lt k j⟩

private theorem eval_zero (β s w : K) (row : ℕ → K) :
    (tree 0 s w row).eval β = row 0 := eval_C

def butterfly (β u a b : K) : K := a+b+β*u*(a-b)

/-- Field operations in fri.yul after decoding the extension elements. -/
def fold2 (β t : K) (v : Fin 2 → K) : K :=
  butterfly β t (v 0) (v 1) * (2:K)⁻¹

def fold4 (β t wInv : K) (v : Fin 4 → K) : K :=
  let a := butterfly β t (v 0) (v 1)
  let b := butterfly β (t*wInv) (v 2) (v 3)
  butterfly (β^2) (t^2) a b * (4:K)⁻¹

def fold8 (β t wInv : K) (v : Fin 8 → K) : K :=
  let a := butterfly β t (v 0) (v 1)
  let b := butterfly β (t*wInv^2) (v 2) (v 3)
  let c := butterfly β (t*wInv) (v 4) (v 5)
  let d := butterfly β (t*wInv^3) (v 6) (v 7)
  let l := butterfly (β^2) (t^2) a b
  let r := butterfly (β^2) (t^2*wInv^2) c d
  butterfly (β^4) (t^4) l r * (8:K)⁻¹

private theorem eval_succ (k : ℕ) (β s w : K) (row : ℕ → K) :
    (tree (k+1) s w row).eval β = butterfly (β^(2^k)) ((s^(2^k))⁻¹)
      ((tree k s (w^2) (fun i => row (2*i))).eval β)
      ((tree k (s*w) (w^2) (fun i => row (2*i+1))).eval β) := by
  simp only [tree, eval_add, eval_mul, eval_C, eval_pow, eval_X, eval_sub, butterfly]
  ring

noncomputable def reference (k : ℕ) (β s w : K) (stored : Fin (2^k) → K) : K :=
  (Lagrange.interpolate Finset.univ (fun i : Fin (2^k) => s*w^i.val)
    (fun i => naturalRow k stored i.val)).eval β

private theorem normalized (k : ℕ) (β s w : K) (hs : s ≠ 0) (hw : IsPrimitiveRoot w (2^k))
    (two : (2:K) ≠ 0) (v : Fin (2^k) → K) : reference k β s w v =
      (tree k s w (naturalRow k v)).eval β * ((2:K)^k)⁻¹ := by
  unfold reference
  rw [← tree_interpolates k s w hs hw two, eval_mul, eval_C, mul_comm]

theorem fold2_correct (β s w : K) (hs : s ≠ 0) (hw : IsPrimitiveRoot w 2)
    (two : (2:K) ≠ 0) (v : Fin 2 → K) :
    fold2 β s⁻¹ v = reference 1 β s w v := by
  rw [normalized _ _ _ _ hs hw two]
  rw [eval_succ 0]
  simp only [eval_zero, fold2, pow_zero, pow_one]
  rfl

theorem fold4_correct (β s w : K) (hs : s ≠ 0) (hw : IsPrimitiveRoot w 4)
    (two : (2:K) ≠ 0) (v : Fin 4 → K) :
    fold4 β s⁻¹ w⁻¹ v = reference 2 β s w v := by
  rw [normalized _ _ _ _ hs hw two]
  rw [eval_succ 1]
  simp only [eval_succ 0]
  simp only [eval_zero, fold4, pow_zero, pow_one]
  norm_num1
  simp only [mul_inv, ← inv_pow]
  rfl

theorem fold8_correct (β s w : K) (hs : s ≠ 0) (hw : IsPrimitiveRoot w 8)
    (two : (2:K) ≠ 0) (v : Fin 8 → K) :
    fold8 β s⁻¹ w⁻¹ v = reference 3 β s w v := by
  rw [normalized _ _ _ _ hs hw two]
  rw [eval_succ 2]
  simp only [eval_succ 1]
  simp only [eval_succ 0]
  simp only [eval_zero, fold8, pow_zero, pow_one]
  norm_num1
  rw [show s*w*w^2 = s*w^3 by ring]
  simp only [mul_inv, ← inv_pow, mul_pow]
  rfl

end SealStark.FriFold
