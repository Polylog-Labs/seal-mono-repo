module

public import SealStark.KeccakSampling
public import SealVerifierMul

/-! Packed quintic multiplication in the generated direct, constraint and
settlement verifiers. Each input has five canonical 51-bit coefficient lanes.
The even and odd coefficients are multiplied in radix 2^64. -/

@[expose] public section

namespace SealStark.PackedProduct

open KoalaBear KeccakSampling

abbrev Coeffs := Fin 5 → Fin fieldSize
private abbrev B : ℕ := 2^64
private abbrev W : ℕ := 2^256
private abbrev M : ℕ := (fieldSize-1)^2

private def four (x y z t : ℕ) := x+B*(y+B*(z+B*t))
private def digit (x k : ℕ) := (x >>> (64*k)) &&& (2^64-1)

private theorem digits {x y z t : ℕ} (hx : x < B) (hy : y < B) (hz : z < B) (ht : t < B) :
    let v := four x y z t
    v < W ∧ digit v 0 = x ∧ digit v 1 = y ∧ digit v 2 = z ∧ v >>> 192 = t := by
  dsimp only [four, digit]
  simp only [Nat.and_two_pow_sub_one_eq_mod, Nat.shiftRight_eq_div_pow]
  norm_num at *
  omega

private def prod (a b : Coeffs) (i j : Fin 5) := (a i).val * (b j).val

private theorem term_le (a b : Coeffs) (i j : Fin 5) : prod a b i j ≤ M := by
  have ha := (a i).isLt
  have hb := (b j).isLt
  unfold M prod
  rw [pow_two]
  exact Nat.mul_le_mul (by omega) (by omega)

private def even (a : Coeffs) := (a 0).val + B*((a 2).val + B*(a 4).val)
private def odd (a : Coeffs) := (a 1).val + B*(a 3).val

private def ee (a b : Coeffs) :=
  four (prod a b 0 0) (prod a b 0 2 + prod a b 2 0)
    (prod a b 0 4 + prod a b 2 2 + prod a b 4 0) (prod a b 2 4 + prod a b 4 2)
private def oo (a b : Coeffs) :=
  four (prod a b 1 1) (prod a b 1 3 + prod a b 3 1) (prod a b 3 3) 0
private def cross (a b : Coeffs) :=
  four (prod a b 0 1 + prod a b 1 0)
    (prod a b 0 3 + prod a b 2 1 + prod a b 1 2 + prod a b 3 0)
    (prod a b 2 3 + prod a b 4 1 + prod a b 1 4 + prod a b 3 2)
    (prod a b 4 3 + prod a b 3 4)

private theorem small {a b : Coeffs} (i j k l m n s t : Fin 5) :
    prod a b i j + prod a b k l + prod a b m n + prod a b s t < B := by
  have h := Nat.add_le_add (Nat.add_le_add (Nat.add_le_add
    (term_le a b i j) (term_le a b k l)) (term_le a b m n)) (term_le a b s t)
  exact lt_of_le_of_lt h (by decide)

private theorem small₁ {a b : Coeffs} (i j : Fin 5) : prod a b i j < B := by
  have := small (a := a) (b := b) i j i j i j i j
  omega
private theorem small₂ {a b : Coeffs} (i j k l : Fin 5) : prod a b i j + prod a b k l < B := by
  have := small (a := a) (b := b) i j k l i j i j
  omega
private theorem small₃ {a b : Coeffs} (i j k l m n : Fin 5) :
    prod a b i j + prod a b k l + prod a b m n < B := by
  have := small (a := a) (b := b) i j k l m n i j
  omega

private theorem even_digits (a b : Coeffs) :
    ee a b < W ∧
    digit (ee a b) 0 = prod a b 0 0 ∧
    digit (ee a b) 1 = prod a b 0 2 + prod a b 2 0 ∧
    digit (ee a b) 2 = prod a b 0 4 + prod a b 2 2 + prod a b 4 0 ∧
    ee a b >>> 192 = prod a b 2 4 + prod a b 4 2 :=
  digits (small₁ (a := a) (b := b) 0 0) (small₂ 0 2 2 0)
    (small₃ 0 4 2 2 4 0) (small₂ 2 4 4 2)
private theorem odd_digits (a b : Coeffs) :
    oo a b < W ∧
    digit (oo a b) 0 = prod a b 1 1 ∧
    digit (oo a b) 1 = prod a b 1 3 + prod a b 3 1 ∧
    digit (oo a b) 2 = prod a b 3 3 ∧
    oo a b >>> 192 = 0 :=
  digits (small₁ (a := a) (b := b) 1 1) (small₂ 1 3 3 1)
    (small₁ 3 3) (show 0 < B by decide)
private theorem cross_digits (a b : Coeffs) :
    cross a b < W ∧
    digit (cross a b) 0 = prod a b 0 1 + prod a b 1 0 ∧
    digit (cross a b) 1 = prod a b 0 3 + prod a b 2 1 + prod a b 1 2 + prod a b 3 0 ∧
    digit (cross a b) 2 = prod a b 2 3 + prod a b 4 1 + prod a b 1 4 + prod a b 3 2 ∧
    cross a b >>> 192 = prod a b 4 3 + prod a b 3 4 :=
  digits (small₂ (a := a) (b := b) 0 1 1 0) (small 0 3 2 1 1 2 3 0)
    (small 2 3 4 1 1 4 3 2) (small₂ 4 3 3 4)

/-- The three 256-bit arithmetic results contain all their intended digits.
The sole lost term is the coefficient of X^8, computed separately in Yul. -/
private theorem products (a b : Coeffs) :
    (even a * even b) % W = ee a b ∧
    (odd a * odd b) % W = oo a b ∧
    ((even a * odd b) % W + (odd a * even b) % W) % W = cross a b := by
  have e : even a * even b = ee a b + W * prod a b 4 4 := by
    unfold even ee four prod
    ring
  have o : odd a * odd b = oo a b := by unfold odd oo four prod; ring
  have c : even a * odd b + odd a * even b = cross a b := by unfold even odd cross four prod; ring
  rw [e, o, Nat.add_mul_mod_self_left, ← Nat.add_mod, c]
  exact ⟨Nat.mod_eq_of_lt (even_digits a b).1,
    Nat.mod_eq_of_lt (odd_digits a b).1, Nat.mod_eq_of_lt (cross_digits a b).1⟩


private abbrev off : ℕ := 0x1f8080007f0000008

def lane (n : ℕ) : Fin fieldSize := ⟨n % fieldSize, Nat.mod_lt _ (by decide)⟩
private def reduce (d0 d1 d2 d3 d4 d5 d6 d7 d8 : ℕ) : Coeffs :=
  ![lane (d0+d5+(off-d8)), lane (d1+d6), lane (d2+(off-d5)+(d7+d8)),
    lane (d3+d8+(off-d6)), lane (d4+(off-d7))]

private def coeffProduct (a b : Coeffs) : Coeffs :=
  let t := prod a b
  reduce (t 0 0) (t 0 1+t 1 0) (t 0 2+t 2 0+t 1 1)
    (t 0 3+t 2 1+t 1 2+t 3 0) (t 0 4+t 2 2+t 4 0+(t 1 3+t 3 1))
    (t 2 3+t 4 1+t 1 4+t 3 2) (t 2 4+t 4 2+t 3 3) (t 4 3+t 3 4) (t 4 4)

def image (n : ℕ) : Ext5 := algebraMap KoalaBear.Field Ext5 (n : KoalaBear.Field)

theorem image_mod (n : ℕ) : image (lane n).val = image n :=
  congrArg (algebraMap KoalaBear.Field Ext5) (CharP.cast_eq_mod KoalaBear.Field fieldSize n).symm

private theorem image_off : image off = 0 := by
  have z : (off : KoalaBear.Field) = 0 := (CharP.cast_eq_zero_iff _ fieldSize off).mpr (by decide)
  simp only [image, z, map_zero]

private theorem image_sub {d : ℕ} (h : d ≤ off) : image (off-d) = -image d := by
  unfold image
  rw [Nat.cast_sub h, map_sub, ← image, image_off, zero_sub]

def atGen {R : Type*} [CommRing R] (g a b c d e : R) :=
  a + b*g + c*g^2 + d*g^3 + e*g^4

/-- Interpret the five lanes as a polynomial in CompPoly's adjoined quintic root. -/
def value (a : Coeffs) : Ext5 :=
  atGen ext5Gen (image (a 0).val) (image (a 1).val) (image (a 2).val)
    (image (a 3).val) (image (a 4).val)

private theorem algebra {R : Type*} [CommRing R] (g a b c d e u v w x y : R)
    (h : g^5 + g^2 - 1 = 0) :
    atGen g (a*u + (c*x+e*v+b*y+d*w) - e*y)
      (a*v+b*u+(c*y+e*w+d*x))
      (a*w+c*u+b*v-(c*x+e*v+b*y+d*w)+(e*x+d*y+e*y))
      (a*x+c*v+b*w+d*u+e*y-(c*y+e*w+d*x))
      (a*y+c*w+e*u+(b*x+d*v)-(e*x+d*y)) =
    atGen g a b c d e * atGen g u v w x y := by
  unfold atGen
  linear_combination -(c*x+e*v+b*y+d*w + (c*y+e*w+d*x)*g + (e*x+d*y)*g^2 + e*y*(g^3-1)) * h

private theorem value_reduce (d0 d1 d2 d3 d4 d5 d6 d7 d8 : ℕ)
    (h5 : d5 ≤ off) (h6 : d6 ≤ off) (h7 : d7 ≤ off) (h8 : d8 ≤ off) :
    value (reduce d0 d1 d2 d3 d4 d5 d6 d7 d8) = atGen ext5Gen
      (image d0 + image d5 - image d8) (image d1 + image d6)
      (image d2 - image d5 + (image d7 + image d8)) (image d3 + image d8 - image d6)
      (image d4 - image d7) := by
  change atGen ext5Gen (image (lane (d0+d5+(off-d8))).val) (image (lane (d1+d6)).val)
    (image (lane (d2+(off-d5)+(d7+d8))).val) (image (lane (d3+d8+(off-d6))).val)
    (image (lane (d4+(off-d7))).val) = _
  have plus (x y) : image (x+y) = image x + image y := by simp only [image, Nat.cast_add, map_add]
  simp only [image_mod, plus, image_sub h5, image_sub h6, image_sub h7, image_sub h8, sub_eq_add_neg]

private theorem coeff_correct (a b : Coeffs) : value (coeffProduct a b) = value a * value b := by
  have lower (n : ℕ) (h : n < B) : n ≤ off := le_trans (Nat.le_of_lt h) (by decide)
  have h8 := lower _ (small₁ (a := a) (b := b) 4 4)
  have h7 := lower _ (small₂ (a := a) (b := b) 4 3 3 4)
  have h6 := lower _ (small₃ (a := a) (b := b) 2 4 4 2 3 3)
  have h5 := lower _ (small (a := a) (b := b) 2 3 4 1 1 4 3 2)
  have plus (x y) : image (x+y) = image x + image y := by simp only [image, Nat.cast_add, map_add]
  have times (i j) : image (prod a b i j) = image (a i).val * image (b j).val := by simp only [image, prod, Nat.cast_mul, map_mul]
  unfold coeffProduct
  rw [value_reduce _ _ _ _ _ _ _ _ _ h5 h6 h7 h8]
  simp only [plus, times, value]
  apply algebra
  rw [ext5Gen_pow_five, CompPoly.Extension.Ext.ofBase_one]
  ring


abbrev word := BitVec.ofNat 256

private theorem packed_low (a : Coeffs) (i : Fin 5) :
    ((word (pack a) >>> (51*i.val)) &&& 0x7fffffff) = word (a i).val := by
  apply BitVec.eq_of_toNat_eq
  have h := packed_lane a i
  rw [Nat.and_two_pow_sub_one_eq_mod] at h
  simp only [BitVec.toNat_and, BitVec.toNat_ushiftRight, BitVec.toNat_ofNat,
    Nat.mod_eq_of_lt (packed_fits a)]
  change (pack a >>> (51*i.val)) &&& (2^31-1) = (a i).val % W
  rw [Nat.and_two_pow_sub_one_eq_mod, ← Nat.mod_mod_of_dvd _ (by decide : 2^31 ∣ 2^51), h]
  have lt := (a i).isLt
  rw [Nat.mod_eq_of_lt (lt.trans_le (by decide : fieldSize ≤ 2^31)),
    Nat.mod_eq_of_lt (lt.trans_le (by decide : fieldSize ≤ W))]

theorem packed_top (a : Coeffs) : word (pack a) >>> 204 = word (a 4).val := by
  have h := packed_lane a 4
  have lim := (pack_spec a).2
  rw [Nat.and_two_pow_sub_one_eq_mod, Nat.shiftRight_eq_div_pow] at h
  apply BitVec.eq_of_toNat_eq
  simp only [BitVec.toNat_ushiftRight, BitVec.toNat_ofNat, Nat.mod_eq_of_lt (packed_fits a),
    Nat.shiftRight_eq_div_pow]
  change pack a / 2^204 % 2^51 = (a 4).val at h
  have lt := (a 4).isLt
  norm_num [fieldSize] at lt lim h ⊢
  omega

theorem shift_word (n k : ℕ) : word n <<< k = word (n <<< k) := by
  apply BitVec.eq_of_toNat_eq
  simp only [BitVec.toNat_shiftLeft, BitVec.toNat_ofNat, Nat.shiftLeft_eq, Nat.mod_mul_mod]

theorem join {lo : ℕ} (hi k : ℕ) (h : lo < 2^k) :
    word lo ||| (word hi <<< k) = word (lo + hi*2^k) := by
  rw [shift_word, ← BitVec.ofNat_or, Nat.or_comm, ← Nat.sum_of_and_eq_zero_is_or
    (Nat.and_shl_eq_zero_of_lt_two_pow (a := hi) h), Nat.shiftLeft_eq, Nat.add_comm]

private def evenWord (x : YulWord.Word) : YulWord.Word :=
  ((x &&& (0x7fffffff : YulWord.Word)) ||| (((x >>> 102) &&& (0x7fffffff : YulWord.Word)) <<< 64)) ||| ((x >>> 204) <<< 128)
private def oddWord (x : YulWord.Word) : YulWord.Word :=
  (((x >>> 51) &&& (0x7fffffff : YulWord.Word)) ||| (((x >>> 153) &&& (0x7fffffff : YulWord.Word)) <<< 64))

private theorem repack (a : Coeffs) :
    evenWord (word (pack a)) = word (even a) ∧ oddWord (word (pack a)) = word (odd a) := by
  have lo := packed_low a 0
  change (word (pack a) >>> (0 : ℕ) &&& 0x7fffffff) = word (a 0).val at lo
  rw [BitVec.ushiftRight_zero] at lo
  have mid := packed_low a 2
  change (word (pack a) >>> (102 : ℕ) &&& 0x7fffffff) = word (a 2).val at mid
  have h0 := (a 0).isLt
  have h1 := (a 1).isLt
  have h2 := (a 2).isLt
  norm_num [fieldSize] at h0 h1 h2
  constructor
  · rw [evenWord, lo, mid, packed_top, join _ 64 (by omega), join _ 128 (by omega)]
    congr 1
    unfold even
    ring
  · unfold oddWord
    rw [show (word (pack a) >>> 51 &&& 0x7fffffff) = word (a 1).val from packed_low a 1,
        show (word (pack a) >>> 153 &&& 0x7fffffff) = word (a 3).val from packed_low a 3,
        join _ 64 (by omega)]
    rw [odd, Nat.mul_comm]

def packWords (a b c d e : YulWord.Word) :=
  (((a ||| (b <<< 51)) ||| (c <<< 102)) ||| (d <<< 153)) ||| (e <<< 204)

theorem pack_words (a : Coeffs) : word (pack a) =
    packWords (word (a 0).val) (word (a 1).val) (word (a 2).val) (word (a 3).val)
      (word (a 4).val) := by
  change word (((((0 ||| ((a 0).val <<< 0)) ||| ((a 1).val <<< 51)) ||| ((a 2).val <<< 102))
    ||| ((a 3).val <<< 153)) ||| ((a 4).val <<< 204)) = _
  simp only [Nat.shiftLeft_zero, Nat.zero_or, BitVec.ofNat_or, ← shift_word, packWords]

def remP (x : YulWord.Word) :=
  if word fieldSize = 0 then 0 else x % word fieldSize

private theorem rem_word {x : ℕ} (h : x < W) : remP (word x) = word (lane x).val := by
  unfold remP
  rw [ite_eq_right (by decide)]
  apply BitVec.eq_of_toNat_eq
  simp only [BitVec.toNat_umod, BitVec.toNat_ofNat, Nat.mod_eq_of_lt h,
    Nat.mod_eq_of_lt (show fieldSize < W by decide),
    Nat.mod_eq_of_lt ((lane x).isLt.trans_le (by decide : fieldSize ≤ W))]
  rfl

theorem reduce_word {x : ℕ} (h : x < 2^256) : remP (word x) = word (lane x).val := rem_word h

private def wordReduce (d0 d1 d2 d3 d4 d5 d6 d7 d8 : YulWord.Word) :=
  packWords (remP (d0+d5+(word off-d8))) (remP (d1+d6))
    (remP (d2+(word off-d5)+(d7+d8))) (remP (d3+d8+(word off-d6)))
    (remP (d4+(word off-d7)))

private theorem word_reduce {d0 d1 d2 d3 d4 d5 d6 d7 d8 : ℕ}
    (h0 : d0 < 2*B) (h1 : d1 < 2*B) (h2 : d2 < 2*B) (h3 : d3 < 2*B) (h4 : d4 < 2*B)
    (h5 : d5 ≤ off) (h6 : d6 ≤ off) (h7 : d7 ≤ off) (h8 : d8 ≤ off) :
    wordReduce (word d0) (word d1) (word d2) (word d3) (word d4) (word d5) (word d6)
      (word d7) (word d8) = word (pack (reduce d0 d1 d2 d3 d4 d5 d6 d7 d8)) := by
  have sub (v : ℕ) (hv : v ≤ off) : word off - word v = word (off-v) :=
    BitVec.ofNat_sub_ofNat_of_le _ _ (lt_of_le_of_lt hv (by decide)) hv
  unfold wordReduce
  rw [sub _ h5, sub _ h6, sub _ h7, sub _ h8]
  simp only [BitVec.ofNat_add_ofNat]
  have lim : 8*off + 8*B < W := by decide
  rw [rem_word (by omega), rem_word (by omega), rem_word (by omega),
    rem_word (by omega), rem_word (by omega), pack_words]
  rfl

private def wordDigit (x : YulWord.Word) (k : ℕ) :=
  (x >>> (64*k)) &&& 0xffffffffffffffff
private def wordCombine (e o c hi : YulWord.Word) :=
  wordReduce (wordDigit e 0) (wordDigit c 0) (wordDigit e 1 + wordDigit o 0) (wordDigit c 1)
    (wordDigit e 2 + wordDigit o 1) (wordDigit c 2)
    ((e >>> 192) + (o >>> 128)) (c >>> 192) hi

private theorem word_digit {n : ℕ} (hn : n < W) (k : ℕ) :
    wordDigit (word n) k = word (digit n k) := by
  apply BitVec.eq_of_toNat_eq
  simp only [wordDigit, digit, BitVec.toNat_and, BitVec.toNat_ushiftRight, BitVec.toNat_ofNat,
    Nat.mod_eq_of_lt hn]
  change (n >>> (64*k) &&& (2^64-1)) = (n >>> (64*k) &&& (2^64-1)) % W
  rw [Nat.and_two_pow_sub_one_eq_mod]
  exact (Nat.mod_eq_of_lt ((Nat.mod_lt _ (by decide : 0 < 2^64)).trans_le (by decide))).symm

private theorem word_shr {n : ℕ} (hn : n < W) (k : ℕ) :
    word n >>> k = word (n >>> k) := by
  apply BitVec.eq_of_toNat_eq
  simp only [BitVec.toNat_ushiftRight, BitVec.toNat_ofNat, Nat.mod_eq_of_lt hn,
    Nat.mod_eq_of_lt ((Nat.shiftRight_le _ _).trans_lt hn)]

/-- This is definitional equality against the parsed Yul source, including the
unmasked top odd digit, operand order of shifts and order of modular reductions. -/
private theorem source (x y : YulWord.Word) :
    VerifierMul.mul x y (word fieldSize) (word off) =
      wordCombine (evenWord x * evenWord y) (oddWord x * oddWord y)
        (evenWord x * oddWord y + oddWord x * evenWord y) ((x >>> 204) * (y >>> 204)) := by
  simp only [wordCombine, wordDigit, Nat.mul_zero, BitVec.ushiftRight_zero]
  rfl

private theorem word_mod (v : ℕ) : word (v%W) = word v := by
  apply BitVec.eq_of_toNat_eq
  simp only [BitVec.toNat_ofNat, Nat.mod_mod]

private theorem finish_product (a b : Coeffs) :
    let t := prod a b
    wordReduce (word (t 0 0)) (word (t 0 1+t 1 0)) (word (t 0 2+t 2 0+t 1 1))
      (word (t 0 3+t 2 1+t 1 2+t 3 0)) (word (t 0 4+t 2 2+t 4 0+(t 1 3+t 3 1)))
      (word (t 2 3+t 4 1+t 1 4+t 3 2)) (word (t 2 4+t 4 2+t 3 3)) (word (t 4 3+t 3 4))
      (word (t 4 4)) = word (pack (coeffProduct a b)) := by
  dsimp only
  apply word_reduce
  · exact (small₁ 0 0).trans_le (by decide)
  · exact (small₂ 0 1 1 0).trans_le (by decide)
  · exact (small₃ 0 2 2 0 1 1).trans_le (by decide)
  · exact (small 0 3 2 1 1 2 3 0).trans_le (by decide)
  · have l := small₃ (a := a) (b := b) 0 4 2 2 4 0
    have r := small₂ (a := a) (b := b) 1 3 3 1
    omega
  · exact (small 2 3 4 1 1 4 3 2).le.trans (by decide)
  · exact (small₃ 2 4 4 2 3 3).le.trans (by decide)
  · exact (small₂ 4 3 3 4).le.trans (by decide)
  · exact (small₁ 4 4).le.trans (by decide)

private theorem run (a b : Coeffs) :
    VerifierMul.mul (word (pack a)) (word (pack b)) (word fieldSize) (word off) =
      word (pack (coeffProduct a b)) := by
  obtain ⟨ea,oa⟩ := repack a
  obtain ⟨eb,ob⟩ := repack b
  obtain ⟨e,o,c⟩ := products a b
  rw [← Nat.add_mod] at c
  have E := congrArg word e
  have O := congrArg word o
  have C := congrArg word c
  simp only [word_mod] at E O C
  rw [source, ea, oa, eb, ob, packed_top, packed_top]
  simp only [BitVec.ofNat_mul_ofNat, BitVec.ofNat_add_ofNat]
  change wordCombine (word (even a * even b)) (word (odd a * odd b))
    (word (even a * odd b + odd a * even b)) (word (prod a b 4 4)) = _
  rw [E, O, C]
  obtain ⟨es,e0,e1,e2,e3⟩ := even_digits a b
  obtain ⟨os,o0,o1,o2,o3⟩ := odd_digits a b
  obtain ⟨cs,c0,c1,c2,c3⟩ := cross_digits a b
  have top : oo a b >>> 128 = prod a b 3 3 := by
    rw [Nat.shiftRight_eq_div_pow] at o3 ⊢
    simp only [digit, Nat.and_two_pow_sub_one_eq_mod, Nat.shiftRight_eq_div_pow] at o2
    norm_num at o3 o2 ⊢
    omega
  unfold wordCombine
  simp only [word_digit es, word_digit os, word_digit cs, word_shr es, word_shr os, word_shr cs,
    e0,e1,e2,e3,o0,o1,top,c0,c1,c2,c3,BitVec.ofNat_add_ofNat]
  change wordReduce _ _ _ _ _ _ _ _ (word (prod a b 4 4)) = _
  exact finish_product a b

open CompPoly.Extension in
private theorem value_eq (a : Coeffs) :
    value a = Ext.ofFn (P := ext5Params) (fun i => ((a i).val : KoalaBear.Field)) := by
  apply Ext.toQuot_injective
  conv_rhs => rw [Ext.toQuot]
  simp only [value, atGen, image, Ext.algebraMap_eq_ofBase, Ext.toQuot_add, Ext.toQuot_mul,
    Ext.toQuot_pow, Ext.toQuot_ofBase, toQuot_ext5Gen, Ext.coeff_ofFn]
  rw [show (∑ i : Fin ext5Params.d, _) = ∑ i : Fin 5,
    algebraMap KoalaBear.Field _ ((a i).val : KoalaBear.Field) * Ext.rt ext5Params ^ i.val from rfl,
    Fin.sum_univ_five]
  simp

open CompPoly.Extension in
/-- On every pair of canonical inputs, the word returned by the parsed ef_mul
is the canonical five-lane encoding of their product in CompPoly's field. -/
theorem ef_mul_correct (a b : Coeffs) :
    let x := Ext.ofFn (P := ext5Params) (fun i => ((a i).val : KoalaBear.Field))
    let y := Ext.ofFn (P := ext5Params) (fun i => ((b i).val : KoalaBear.Field))
    VerifierMul.mul (word (pack a)) (word (pack b)) (word fieldSize) (word 0x1f8080007f0000008) =
      word (pack (fun i => ⟨(Ext.coeff (x*y) i).val, ZMod.val_lt _⟩)) := by
  intro x y
  rw [run]
  congr 2
  funext i
  apply Fin.ext
  have eq := coeff_correct a b
  rw [value_eq, value_eq, value_eq] at eq
  have coeff := congrArg (fun v : Ext5 => (Ext.coeff v i).val) eq
  have read := congrArg ZMod.val (Ext.coeff_ofFn (P := ext5Params)
    (fun j => ((coeffProduct a b j).val : KoalaBear.Field)) i)
  exact (Nat.mod_eq_of_lt ((coeffProduct a b i).isLt)).symm.trans
    ((ZMod.val_natCast fieldSize _).symm.trans (read.symm.trans coeff))

def slice (x : YulWord.Word) (i : Fin 5) :=
  (x >>> (51*i.val)) &&& (0x7ffffffffffff : YulWord.Word)

theorem slice_pack (a : Coeffs) (i : Fin 5) :
    slice (word (pack a)) i = word (a i).val := by
  apply BitVec.eq_of_toNat_eq
  simp only [slice, BitVec.toNat_and, BitVec.toNat_ushiftRight, BitVec.toNat_ofNat,
    Nat.mod_eq_of_lt (packed_fits a), Nat.mod_eq_of_lt ((a i).isLt.trans_le (by decide : fieldSize ≤ W))]
  exact packed_lane a i

private def squareTerms (u v w x y : YulWord.Word) :=
  wordReduce (u*u) ((u*v) <<< 1) (((u*w) <<< 1) + v*v) ((u*x+v*w) <<< 1)
    (((u*y+v*x) <<< 1) + w*w) ((v*y+w*x) <<< 1) (((w*y) <<< 1) + x*x) ((x*y) <<< 1) (y*y)

private theorem reverseOr (u v w x y : YulWord.Word) :
    (((y ||| x) ||| w) ||| v) ||| u = (((u ||| v) ||| w) ||| x) ||| y := by ac_rfl

private theorem reassociate (x y z : YulWord.Word) : x+y+z = x+z+y := by ac_rfl

/-- Squaring doubles off-diagonal products and writes the output lanes in reverse order. -/
private theorem square_source (a : YulWord.Word) :
    VerifierMul.sqr a (word fieldSize) (word off) =
      squareTerms (slice a 0) (slice a 1) (slice a 2) (slice a 3) (a >>> 204) := by
  let u := slice a 0
  let v := slice a 1
  let w := slice a 2
  let x := slice a 3
  let y := a >>> (204 : ℕ)
  let d0 := u*u
  let d1 := (u*v) <<< (1 : ℕ)
  let d2 := ((u*w) <<< (1 : ℕ)) + v*v
  let d3 := (u*x+v*w) <<< (1 : ℕ)
  let d4 := ((u*y+v*x) <<< (1 : ℕ)) + w*w
  let d5 := (v*y+w*x) <<< (1 : ℕ)
  let d6 := ((w*y) <<< (1 : ℕ)) + x*x
  let d7 := (x*y) <<< (1 : ℕ)
  let d8 := y*y
  have first : slice a 0 = a &&& 0x7ffffffffffff := by
    change (a >>> (0 : ℕ) &&& _) = _
    rw [BitVec.ushiftRight_zero]
  have body : VerifierMul.sqr a (word fieldSize) (word off) =
      ((((remP (d4+(word off-d7)) <<< 204) ||| (remP (d3+d8+(word off-d6)) <<< 153)) |||
        (remP (d2+(d7+d8)+(word off-d5)) <<< 102)) ||| (remP (d1+d6) <<< 51)) |||
        remP (d0+d5+(word off-d8)) := by
    dsimp only [d0,d1,d2,d3,d4,d5,d6,d7,d8,u]
    rw [first]
    rfl
  rw [body]
  change _ = wordReduce d0 d1 d2 d3 d4 d5 d6 d7 d8
  unfold wordReduce packWords
  rw [reassociate d2 (d7+d8) (word off-d5)]
  exact reverseOr _ _ _ _ _

private theorem square_run (a : Coeffs) :
    VerifierMul.sqr (word (pack a)) (word fieldSize) (word off) = word (pack (coeffProduct a a)) := by
  rw [square_source, slice_pack, slice_pack, slice_pack, slice_pack, packed_top]
  unfold squareTerms
  have double (n : ℕ) : word n <<< (1 : ℕ) = word (n*2) := by rw [shift_word, Nat.shiftLeft_eq]
  simp only [BitVec.ofNat_mul_ofNat, BitVec.ofNat_add_ofNat, double]
  convert finish_product a a using 2 <;> unfold prod <;> congr 1 <;> ring

open CompPoly.Extension in
/-- The separately optimized square returns the canonical encoding of the
field square, for every canonical packed input. -/
theorem ef_sqr_correct (a : Coeffs) :
    let x := Ext.ofFn (P := ext5Params) (fun i => ((a i).val : KoalaBear.Field))
    VerifierMul.sqr (word (pack a)) (word fieldSize) (word 0x1f8080007f0000008) =
      word (pack (fun i => ⟨(Ext.coeff (x^2) i).val, ZMod.val_lt _⟩)) := by
  intro x
  rw [square_run, ← run a a, pow_two]
  exact ef_mul_correct a a

/-- A full round adds the previous accumulator to 32 products before reducing.
Each product contributes five terms to a lane. Direct wide multipliers allow
coefficients up to 3p because subtraction uses an offset. -/
theorem full_round_lane (terms : Fin 165 → ℕ)
    (h : ∀ i, terms i ≤ 3 * fieldSize^2) :
    (∑ i, terms i) < 2^85 := by
  calc
    _ ≤ ∑ _ : Fin 165, 3 * fieldSize^2 := Finset.sum_le_sum fun i _ => h i
    _ = 165 * (3 * fieldSize^2) := by simp
    _ < _ := by decide

/-- Four mac8 calls on u32 coefficients and one wide product fit without carry. -/
theorem periodic_lane (terms : Fin 32 → ℕ) (acc : ℕ)
    (h : ∀ i, terms i ≤ 2^32 * fieldSize) (ha : acc ≤ 15 * fieldSize^2) :
    (∑ i, terms i) + acc < 2^85 := by
  calc
    _ ≤ (∑ _ : Fin 32, 2^32 * fieldSize) + 15 * fieldSize^2 :=
      Nat.add_le_add (Finset.sum_le_sum fun i _ => h i) ha
    _ = 32 * (2^32 * fieldSize) + 15 * fieldSize^2 := by simp
    _ < _ := by decide

/-- One modular reduction of a sum gives the same lane as two separate reductions. -/
theorem fused_lane (a b : ℕ) :
    (a + b) % fieldSize = (a % fieldSize + b % fieldSize) % fieldSize :=
  Nat.add_mod a b fieldSize

/-- Combine two adjacent 16-term blocks of a periodic column. -/
theorem periodic_block (y low high acc : Ext5) :
    (low + y^16 * high) + y^32 * acc = low + y^16 * (high + y^16 * acc) := by ring

/-- OP_LIN selects alternate coefficients without moving them to 85-bit lanes. -/
theorem linear_masks (x : BitVec 256) :
    x &&& 0x0001ffffffffffffc0000000000007ffffffffffff =
      (x &&& 0x7ffffffffffff) ||| (((x >>> 102) &&& 0x7ffffffffffff) <<< 102) ∧
    x &&& 0xffffffffffffe0000000000003ffffffffffff8000000000000 =
      (((x >>> 51) &&& 0x7ffffffffffff) <<< 51) ||| (((x >>> 153) &&& 0x7ffffffffffff) <<< 153) := by
  have shift (n : Nat) (m : BitVec 256) :
      ((x >>> n &&& m) <<< n) = (x &&& (m <<< n)) := by
    apply BitVec.eq_of_getLsbD_eq
    intro i hi
    by_cases lt : i < n
    · simp [hi, lt]
    · simp [hi, lt, Nat.add_sub_of_le (Nat.le_of_not_gt lt)]
  constructor
  · rw [shift, ← BitVec.and_or_distrib_left]
    rfl
  · rw [shift, shift, ← BitVec.and_or_distrib_left]
    rfl

/-- OP_LIN rounds the 16-bit term count up to an even length. The bound
also covers every prefix of a padded sum. -/
theorem linear_sum_bound {n : ℕ} (hn : n ≤ 2^16) (c : Fin n → Fin (2^32))
    (x : Fin n → Fin (2^51)) :
    (∑ i, (c i).val * (x i).val) < 2^99 := by
  calc
    _ ≤ ∑ _ : Fin n, (2^32 - 1 : ℕ) * (2^51 - 1) := by
      apply Finset.sum_le_sum
      intro i _
      exact Nat.mul_le_mul (Nat.le_sub_one_of_lt (c i).isLt) (Nat.le_sub_one_of_lt (x i).isLt)
    _ = n * ((2^32 - 1) * (2^51 - 1)) := by simp
    _ ≤ 2^16 * ((2^32 - 1) * (2^51 - 1)) := Nat.mul_le_mul_right _ hn
    _ < 2^99 := by decide

/-- The three packed dot products fit in EVM words. Decoding before reduction
recovers all five ordinary dot products. -/
theorem linear_lanes {n : ℕ} (hn : n ≤ 2^16) (c : Fin n → Fin (2^32))
    (x : Fin 5 → Fin n → Fin (2^51)) :
    let s := fun j => ∑ i, (c i).val * (x j i).val
    let even := ∑ i, (c i).val * ((x 0 i).val + (x 2 i).val * 2^102)
    let odd := ∑ i, (c i).val * ((x 1 i).val * 2^51 + (x 3 i).val * 2^153)
    even < 2^256 ∧ odd < 2^256 ∧ s 4 < 2^256 ∧
    (even &&& (2^102 - 1)) = s 0 ∧ ((odd >>> 51) &&& (2^102 - 1)) = s 1 ∧
    even >>> 102 = s 2 ∧ odd >>> 153 = s 3 := by
  have h := fun j => linear_sum_bound hn c (x j)
  have h0 := h 0
  have h1 := h 1
  have h2 := h 2
  have h3 := h 3
  have h4 := h 4
  simp only [Nat.mul_add, ← Nat.mul_assoc, Finset.sum_add_distrib, ← Finset.sum_mul,
    Nat.and_two_pow_sub_one_eq_mod, Nat.shiftRight_eq_div_pow]
  omega

/-- Reduce and pack the three OP_LIN accumulators into the five 51-bit lanes
written to the destination word. -/
def linearReduce (e o z : YulWord.Word) :=
  let mask : YulWord.Word := 0x3fffffffffffffffffffffffff
  packWords (remP (e &&& mask)) (remP ((o >>> 51) &&& mask))
    (remP (e >>> 102)) (remP (o >>> 153)) (remP z)

theorem linear_result {n : ℕ} (hn : n ≤ 2^16) (c : Fin n → Fin (2^32))
    (x : Fin 5 → Fin n → Fin (2^51)) :
    let s := fun j => ∑ i, (c i).val * (x j i).val
    let e := ∑ i, (c i).val * ((x 0 i).val + (x 2 i).val * 2^102)
    let o := ∑ i, (c i).val * ((x 1 i).val * 2^51 + (x 3 i).val * 2^153)
    linearReduce (word e) (word o) (word (s 4)) = word (pack (fun j => lane (s j))) := by
  intro s e o
  obtain ⟨he, ho, hz, h0, h1, h2, h3⟩ := linear_lanes hn c x
  have bound (j : Fin 5) : s j < 2^256 :=
    (linear_sum_bound hn c (x j)).trans (by decide)
  have mask (a : ℕ) :
      word a &&& (0x3fffffffffffffffffffffffff : YulWord.Word) = word (a &&& (2^102-1)) := by
    exact (BitVec.ofNat_and (w := 256) (x := a) (y := 2^102-1)).symm
  unfold linearReduce
  dsimp only
  rw [word_shr ho, word_shr he, word_shr ho, mask, mask, h0, h1, h2, h3,
    reduce_word (bound 0), reduce_word (bound 1), reduce_word (bound 2),
    reduce_word (bound 3), reduce_word hz, pack_words]

end SealStark.PackedProduct
