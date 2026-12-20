module

public import SealStark.FieldFrobenius
public import Mathlib.FieldTheory.Finite.GaloisField

/-! Inversion in the quintic extension, as ef_inv in field.yul computes it. The Frobenius
map gives the product of the other four conjugates. Multiplied by the input this is the
norm, a base field element, which finv inverts with Fermat's little theorem. -/

@[expose] public section

namespace SealStark.FieldInverse

open KoalaBear PackedProduct KeccakSampling CompPoly.Extension FieldLinear FieldFrobenius

/-! ## Base field inversion -/

/-- The loop of finv, for at most n rounds. The exponent loses one bit per round, so 256
rounds are enough for any word. The source check pins the Yul text this models. -/
def loop : ℕ → YulWord.Word → YulWord.Word → YulWord.Word → YulWord.Word
  | 0, _, y, _ => y
  | n+1, x, y, e =>
    if e = 0 then y
    else loop n (YulWord.mulmod x x (word fieldSize))
      (if e &&& 1 = 0 then y else YulWord.mulmod y x (word fieldSize)) (e >>> 1)

def finv (x : YulWord.Word) : YulWord.Word := loop 256 x 1 (word fieldSize - 2)

private theorem mulmod_nat (a b : YulWord.Word) :
    (YulWord.mulmod a b (word fieldSize)).toNat = a.toNat * b.toNat % fieldSize := by
  unfold YulWord.mulmod
  rw [ite_eq_right (by decide), BitVec.toNat_ofNat, BitVec.toNat_ofNat,
    Nat.mod_eq_of_lt (by decide : fieldSize < 2^256)]
  exact Nat.mod_eq_of_lt ((Nat.mod_lt _ (by decide)).trans (by decide))

private theorem loop_spec (n : ℕ) : ∀ x y e : YulWord.Word, e.toNat < 2^n → y.toNat < fieldSize →
    (loop n x y e).toNat < fieldSize ∧ ((loop n x y e).toNat : KoalaBear.Field) =
      (y.toNat : KoalaBear.Field) * (x.toNat : KoalaBear.Field) ^ e.toNat := by
  induction n with
  | zero =>
    intro x y e small hy
    have z : e.toNat = 0 := by simpa using small
    exact ⟨hy, by rw [z, pow_zero, mul_one]; rfl⟩
  | succ n ih =>
    intro x y e small hy
    unfold loop
    split
    · rename_i z
      subst z
      exact ⟨hy, by simp⟩
    · have half : (e >>> 1).toNat = e.toNat / 2 := by
        rw [BitVec.toNat_ushiftRight, Nat.shiftRight_eq_div_pow, pow_one]
      have low : (e &&& 1).toNat = e.toNat % 2 := by
        rw [BitVec.toNat_and]
        exact Nat.and_one_is_mod _
      have split := Nat.div_add_mod e.toNat 2
      have square : ((x.toNat * x.toNat % fieldSize : ℕ) : KoalaBear.Field) =
          (x.toNat : KoalaBear.Field) ^ 2 := by rw [ZMod.natCast_mod, Nat.cast_mul, pow_two]
      have next := ih (YulWord.mulmod x x (word fieldSize))
        (if e &&& 1 = 0 then y else YulWord.mulmod y x (word fieldSize)) (e >>> 1)
        (by rw [half, Nat.div_lt_iff_lt_mul (by decide), ← pow_succ]; exact small)
        (by split
            · exact hy
            · rw [mulmod_nat]; exact Nat.mod_lt _ (by decide))
      refine ⟨next.1, next.2.trans ?_⟩
      rw [mulmod_nat, square, half, ← pow_mul]
      split
      · rename_i even
        have z : e.toNat % 2 = 0 := by rw [← low, even]; rfl
        rw [show 2 * (e.toNat / 2) = e.toNat by omega]
      · rename_i odd
        have o : e.toNat % 2 = 1 := by
          rcases Nat.mod_two_eq_zero_or_one e.toNat with z | o
          · exact absurd (BitVec.eq_of_toNat_eq (by rw [low, z]; rfl)) odd
          · exact o
        rw [mulmod_nat, ZMod.natCast_mod, Nat.cast_mul, mul_assoc, ← pow_succ',
          show 2 * (e.toNat / 2) + 1 = e.toNat by omega]

/-- On a word that is nonzero in the base field, finv returns the canonical inverse. -/
theorem finv_correct (x : YulWord.Word) (nonzero : (x.toNat : KoalaBear.Field) ≠ 0) :
    finv x = word ((x.toNat : KoalaBear.Field)⁻¹).val := by
  have exponent : (word fieldSize - 2 : YulWord.Word).toNat = fieldSize - 2 := by decide
  obtain ⟨small, spec⟩ := loop_spec 256 x 1 (word fieldSize - 2) (BitVec.isLt _) (by decide)
  have eq : ((finv x).toNat : KoalaBear.Field) = (x.toNat : KoalaBear.Field)⁻¹ := by
    apply eq_inv_of_mul_eq_one_left
    unfold finv
    rw [spec, exponent, show (1 : YulWord.Word).toNat = 1 from rfl, Nat.cast_one, one_mul, ← pow_succ,
      show fieldSize - 2 + 1 = fieldSize - 1 by decide]
    exact ZMod.pow_card_sub_one_eq_one nonzero
  rw [← eq, ZMod.val_cast_of_lt (show (finv x).toNat < fieldSize from small)]
  apply BitVec.eq_of_toNat_eq
  rw [BitVec.toNat_ofNat, Nat.mod_eq_of_lt (finv x).isLt]

/-! ## Extension field inversion -/

/-- Leave the last two calls abstract so the proof can observe the input to finv. -/
def invWith (a : YulWord.Word) (invert : YulWord.Word → YulWord.Word)
    (scale : YulWord.Word → YulWord.Word → YulWord.Word) : YulWord.Word :=
  (yulWord2% "ef_inv" (include_str "../../../../crates/seal-core/src/evm/templates/field.yul")
    with [] [ef_frob, finv] [ef_mul, ef_mulb]) a frob invert mul scale

def inv (a : YulWord.Word) : YulWord.Word := invWith a finv mulb

/-- The input times the product of its other four conjugates is its norm. -/
private theorem conjugates {K L : Type*} [Field K] [Field L] [Algebra K L] [Finite L] (p : ℕ)
    (big : 1 < p) (base : Nat.card K = p) (extension : Nat.card L = p^5) (x : L) :
    x * (x ^ p * (x ^ p) ^ p * (((x ^ p * (x ^ p) ^ p) ^ p) ^ p)) =
      algebraMap K L (Algebra.norm K x) := by
  have quotient : (p^5 - 1) / (p - 1) = 1 + p + p^2 + p^3 + p^4 := by
    obtain ⟨q, rfl⟩ : ∃ q, p = q + 1 := ⟨p - 1, by omega⟩
    apply Nat.div_eq_of_eq_mul_right (by omega)
    rw [Nat.add_sub_cancel]
    apply Nat.sub_eq_of_eq_add
    ring
  rw [FiniteField.algebraMap_norm_eq_pow, base, extension, quotient]
  ring

private theorem divide {K L : Type*} [Field K] [Field L] [Algebra K L] {x r : L} {n : K}
    (norm : x * r = algebraMap K L n) (nonzero : n ≠ 0) : n⁻¹ • r = x⁻¹ := by
  apply eq_inv_of_mul_eq_one_right
  rw [mul_smul_comm, norm, Algebra.smul_def, ← map_mul, inv_mul_cancel₀ nonzero, map_one]

private theorem card_base : Nat.card KoalaBear.Field = fieldSize := Nat.card_zmod _
private theorem card_extension : Nat.card Ext5 = fieldSize^5 :=
  (Nat.card_eq_fintype_card).trans card_ext5

private theorem low_base (c : KoalaBear.Field) :
    enc (algebraMap KoalaBear.Field Ext5 c) &&& 0x7ffffffffffff = word c.val := by
  have h := slice_pack (lanes (algebraMap KoalaBear.Field Ext5 c)) 0
  change (enc _ >>> (0 : ℕ) &&& _) = _ at h
  rw [BitVec.ushiftRight_zero] at h
  refine h.trans ?_
  congr 2

private def cofactor (x : Ext5) : Ext5 :=
  let t := x ^ fieldSize
  let s := t * t ^ fieldSize
  s * (s ^ fieldSize) ^ fieldSize

private theorem norm_eq (x : Ext5) :
    x * cofactor x = algebraMap KoalaBear.Field Ext5 (Algebra.norm KoalaBear.Field x) :=
  conjugates fieldSize (by decide) card_base card_extension x

/-- The parsed routine passes the canonical norm to finv, even for zero. -/
private theorem inv_steps (x : Ext5) (invert : YulWord.Word → YulWord.Word)
    (scale : YulWord.Word → YulWord.Word → YulWord.Word) :
    invWith (enc x) invert scale =
      scale (enc (cofactor x)) (invert (word (Algebra.norm KoalaBear.Field x).val)) := by
  simp only [invWith, ef_frob_correct, mul_enc]
  change scale (enc (cofactor x)) (invert (enc (x * cofactor x) &&& 0x7ffffffffffff)) = _
  rw [norm_eq, low_base]

/-- ef_inv returns the canonical encoding of the inverse of every nonzero element. -/
theorem ef_inv_correct (x : Ext5) (nonzero : x ≠ 0) : inv (enc x) = enc x⁻¹ := by
  let n := Algebra.norm KoalaBear.Field x
  have hn : n ≠ 0 := Algebra.norm_ne_zero_iff.mpr nonzero
  have read : ((word n.val).toNat : KoalaBear.Field) = n := by
    rw [BitVec.toNat_ofNat, Nat.mod_eq_of_lt ((ZMod.val_lt n).trans (by decide))]
    exact ZMod.natCast_zmod_val n
  rw [inv, inv_steps, finv_correct _ (by rw [read]; exact hn), read, ef_mulb_correct]
  apply congrArg enc
  rw [BitVec.toNat_ofNat, Nat.mod_eq_of_lt ((ZMod.val_lt n⁻¹).trans (by decide))]
  exact (congrArg (· • cofactor x) (ZMod.natCast_zmod_val n⁻¹)).trans (divide (norm_eq x) hn)

/-- Project the argument of finv from ef_inv. The pinned Yul rejects this word. -/
theorem zero_rejected (invert : YulWord.Word → YulWord.Word) :
    invWith (enc 0) invert (fun _ n => n) = invert 0 := by
  rw [inv_steps, Algebra.norm_zero, ZMod.val_zero]
  rfl

end SealStark.FieldInverse
