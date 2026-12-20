module

public import SealStark.FieldLinear
public import SealStark.FieldConstants

/-! The Frobenius map of the quintic extension, as ef_frob in field.yul computes it.
X^p is computed here with the verified multiplication and compared with the generated
constants, so a wrong constant fails the build. -/

@[expose] public section

namespace SealStark.FieldFrobenius

open KoalaBear PackedProduct KeccakSampling CompPoly.Extension FieldLinear RootButterfly

def mul (a b : YulWord.Word) : YulWord.Word :=
  VerifierMul.mul a b (word fieldSize) (word 0x1f8080007f0000008)
def sqr (a : YulWord.Word) : YulWord.Word :=
  VerifierMul.sqr a (word fieldSize) (word 0x1f8080007f0000008)

theorem elt_lanes (x : Ext5) : Ext.ofFn (P := ext5Params)
    (fun i => ((lanes x i).val : KoalaBear.Field)) = x := by
  rw [← value_eq, value_lanes]

theorem mul_enc (x y : Ext5) : mul (enc x) (enc y) = enc (x * y) := by
  have h := ef_mul_correct (lanes x) (lanes y)
  simp only [elt_lanes] at h
  exact h

theorem sqr_enc (x : Ext5) : sqr (enc x) = enc (x ^ 2) := by
  have h := ef_sqr_correct (lanes x)
  simp only [elt_lanes] at h
  exact h

theorem enc_injective {x y : Ext5} (h : enc x = enc y) : x = y := by
  rw [← value_lanes x, ← value_lanes y]
  congr 1
  funext i
  apply Fin.ext
  have s := congrArg (fun w => (slice w i).toNat) h
  simp only [enc, slice_pack, BitVec.toNat_ofNat] at s
  rwa [Nat.mod_eq_of_lt ((lanes x i).isLt.trans_le (by decide)),
    Nat.mod_eq_of_lt ((lanes y i).isLt.trans_le (by decide))] at s

/-- Coefficients j = 0, 1, 2 of X^(ip) in A, j = 3, 4 in B, each in an 85-bit lane.
The source check compares these words with the constants of every generated verifier. -/
def column (a b : ℕ) : Coeffs :=
  ![lane (a % base), lane (a / base % base), lane (a / base^2), lane (b % base), lane (b / base)]

def table : Fin 5 → Coeffs :=
  let c := FieldConstants.frobenius
  ![![1, 0, 0, 0, 0], column (c 0) (c 1), column (c 2) (c 3), column (c 4) (c 5),
    column (c 6) (c 7)]

def wideReduce (a b : YulWord.Word) : YulWord.Word :=
  (yulWord% "wide_red" (include_str "../../../../crates/seal-core/src/evm/templates/field.yul")
    with [P] []) a b 2130706433

def frob (a : YulWord.Word) : YulWord.Word :=
  let c := fun i => word (FieldConstants.frobenius i)
  (yulWord2% "ef_frob" (include_str "../../../../crates/seal-core/src/evm/templates/field.yul")
    with [FROB_A1, FROB_B1, FROB_A2, FROB_B2, FROB_A3, FROB_B3, FROB_A4, FROB_B4] [] [wide_red])
    a (c 0) (c 1) (c 2) (c 3) (c 4) (c 5) (c 6) (c 7) wideReduce

private theorem table_words (i : Fin 4) :
    FieldConstants.frobenius ⟨2*i.val, by omega⟩ = first (fun j => (table i.succ j).val) ∧
    FieldConstants.frobenius ⟨2*i.val+1, by omega⟩ = last (fun j => (table i.succ j).val) := by
  revert i
  decide +kernel

private theorem frob_source (a : YulWord.Word) :
    frob a = wideReduce
      (slice a 0 + slice a 1 * word (FieldConstants.frobenius 0) +
        slice a 2 * word (FieldConstants.frobenius 2) + slice a 3 * word (FieldConstants.frobenius 4) +
        (a >>> 204) * word (FieldConstants.frobenius 6))
      (slice a 1 * word (FieldConstants.frobenius 1) + slice a 2 * word (FieldConstants.frobenius 3) +
        slice a 3 * word (FieldConstants.frobenius 5) + (a >>> 204) * word (FieldConstants.frobenius 7)) := by
  have first : slice a 0 = a &&& 0x7ffffffffffff := by
    change (a >>> (0 : ℕ) &&& _) = _
    rw [BitVec.ushiftRight_zero]
  rw [first]
  rfl

private abbrev sums (a : Coeffs) : Digits := total (fun _ => 0) (fun i => (a i).val) table

private theorem sums_bound (a : Coeffs) (j : Fin 5) : sums a j < base := by
  have mul (i : Fin 5) : (a i).val * (table i j).val ≤ fieldSize * fieldSize :=
    Nat.mul_le_mul (a i).isLt.le (table i j).isLt.le
  have := mul 0
  have := mul 1
  have := mul 2
  have := mul 3
  have := mul 4
  unfold sums total
  norm_num [fieldSize] at *
  omega

private theorem frob_lanes (a : Coeffs) :
    frob (word (pack a)) = word (pack fun j => lane (sums a j)) := by
  rw [← reduce_digits _ (sums_bound a), frob_source, slice_pack, slice_pack, slice_pack, slice_pack,
    packed_top]
  change VerifierMul.rootWideReduce _ _ = _
  have h0 := table_words 0
  have h1 := table_words 1
  have h2 := table_words 2
  have h3 := table_words 3
  change FieldConstants.frobenius 0 = first (fun j => (table 1 j).val) ∧
    FieldConstants.frobenius 1 = last (fun j => (table 1 j).val) at h0
  change FieldConstants.frobenius 2 = first (fun j => (table 2 j).val) ∧
    FieldConstants.frobenius 3 = last (fun j => (table 2 j).val) at h1
  change FieldConstants.frobenius 4 = first (fun j => (table 3 j).val) ∧
    FieldConstants.frobenius 5 = last (fun j => (table 3 j).val) at h2
  change FieldConstants.frobenius 6 = first (fun j => (table 4 j).val) ∧
    FieldConstants.frobenius 7 = last (fun j => (table 4 j).val) at h3
  have u0 : (table 0 0).val = 1 := by decide +kernel
  have u1 : (table 0 1).val = 0 := by decide +kernel
  have u2 : (table 0 2).val = 0 := by decide +kernel
  have u3 : (table 0 3).val = 0 := by decide +kernel
  have u4 : (table 0 4).val = 0 := by decide +kernel
  rw [h0.1, h0.2, h1.1, h1.2, h2.1, h2.2, h3.1, h3.2]
  simp only [BitVec.ofNat_mul_ofNat, BitVec.ofNat_add_ofNat]
  apply congrArg₂ VerifierMul.rootWideReduce
  all_goals
    congr 1
    simp only [first, last, sums, total, u0, u1, u2, u3, u4]
    ring

private theorem gen_word : enc ext5Gen = word (2^51) := by
  have h : lanes ext5Gen = ![0, 1, 0, 0, 0] := by
    funext i
    apply Fin.ext
    refine (congrArg ZMod.val (Ext.coeff_gen (P := ext5Params) i)).trans ?_
    fin_cases i <;> rfl
  rw [enc, h]
  decide +kernel

private theorem run_square (x : Ext5) (n : ℕ) : sqr^[n] (enc x) = enc (x ^ 2^n) := by
  induction n with
  | zero => simp
  | succ n ih => rw [Function.iterate_succ_apply', ih, sqr_enc, ← pow_mul, ← pow_succ 2 n]

private theorem run_odd (x : Ext5) (n : ℕ) :
    (fun w => mul (sqr w) (enc x))^[n] (enc x) = enc (x ^ (2^(n+1)-1)) := by
  induction n with
  | zero => simp
  | succ n ih =>
    rw [Function.iterate_succ_apply', ih, sqr_enc, mul_enc, ← pow_mul, ← pow_succ]
    congr 2
    have := Nat.one_le_two_pow (n := n+1)
    rw [pow_succ 2 (n+1)]
    omega

/-- p = 127·2^24 + 1. Run the verified word operations in the kernel. -/
private theorem gen_frob : enc (ext5Gen ^ fieldSize) = word (pack (table 1)) := by
  have h : mul (sqr^[24] ((fun w => mul (sqr w) (word (2^51)))^[6] (word (2^51)))) (word (2^51)) =
      word (pack (table 1)) := by decide +kernel
  rw [← gen_word, run_odd, run_square, mul_enc, ← pow_mul, ← pow_succ] at h
  exact h

private theorem value_word {x : Ext5} {a : Coeffs} (h : enc x = word (pack a)) : value a = x :=
  enc_injective ((congrArg (fun l => word (pack l)) (lanes_value a)).trans h.symm)

/-- The table holds the powers of X^p, named here by y. -/
private theorem table_value : ∃ y : Ext5, ext5Gen ^ fieldSize = y ∧ value (table 0) = 1 ∧
    value (table 1) = y ∧ value (table 2) = y * y ∧ value (table 3) = y * y * y ∧
    value (table 4) = y * y * y * y := by
  have v1 : value (table 1) = ext5Gen ^ fieldSize := value_word gen_frob
  generalize ext5Gen ^ fieldSize = y at v1 ⊢
  have w (a b c : Coeffs) (x z : Ext5) (ha : value a = x) (hb : value b = z)
      (h : mul (word (pack a)) (word (pack b)) = word (pack c)) : value c = x * z := by
    apply value_word
    have pack_enc (a : Coeffs) : word (pack a) = enc (value a) := by rw [enc, lanes_value]
    rw [← h, pack_enc a, pack_enc b, mul_enc, ha, hb]
  have v0 : value (table 0) = 1 := value_word (by decide +kernel)
  have v2 := w _ _ (table 2) _ _ v1 v1 (by decide +kernel)
  have v3 := w _ _ (table 3) _ _ v2 v1 (by decide +kernel)
  have v4 := w _ _ (table 4) _ _ v3 v1 (by decide +kernel)
  exact ⟨y, rfl, v0, v1, v2, v3, v4⟩

instance : CharP Ext5 fieldSize :=
  charP_of_injective_algebraMap (algebraMap KoalaBear.Field Ext5).injective fieldSize

private theorem image_pow (n : ℕ) : image n ^ fieldSize = image n := by
  unfold image
  rw [← map_pow, ZMod.pow_card]

/-- ef_frob raises every field element to the p-th power. -/
theorem ef_frob_correct (x : Ext5) : frob (enc x) = enc (x ^ fieldSize) := by
  have h : value (fun j => lane (sums (lanes x) j)) = x ^ fieldSize := by
    have expand : value (fun j => lane (sums (lanes x) j)) =
        image (lanes x 0).val * value (table 0) + image (lanes x 1).val * value (table 1) +
        image (lanes x 2).val * value (table 2) + image (lanes x 3).val * value (table 3) +
        image (lanes x 4).val * value (table 4) := by
      have plus (a b : ℕ) : image (a+b) = image a + image b := by
        simp only [image, Nat.cast_add, map_add]
      have times (a b : ℕ) : image (a*b) = image a * image b := by
        simp only [image, Nat.cast_mul, map_mul]
      have zero : image 0 = 0 := by simp [image]
      simp only [value, image_mod, sums, total, plus, times, zero, atGen]
      ring
    obtain ⟨y, gen, t0, t1, t2, t3, t4⟩ := table_value
    have root : frobenius Ext5 fieldSize ext5Gen = y := gen
    have fixed (n : ℕ) : frobenius Ext5 fieldSize (image n) = image n := image_pow n
    have e : x ^ fieldSize = frobenius Ext5 fieldSize (value (lanes x)) := by
      rw [value_lanes, frobenius_def]
    rw [e, expand, t0, t1, t2, t3, t4]
    simp only [value, atGen, map_add, map_mul, map_pow, root, fixed]
    ring
  change frob (word (pack (lanes x))) = _
  rw [frob_lanes, ← h]
  apply enc_of
  intro i
  rw [coeff_value]
  exact (ZMod.natCast_mod _ fieldSize).symm

end SealStark.FieldFrobenius
