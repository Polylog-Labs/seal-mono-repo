module

public import SealStark.RootButterfly
public import SealStark.RootLinear

/-! Addition, subtraction and base-field scaling in the shared field.yul, which every
generated verifier includes. State each routine on field elements: it maps canonical
packed words to the canonical packed word of the result. -/

@[expose] public section

namespace SealStark.FieldLinear

open KoalaBear PackedProduct KeccakSampling CompPoly.Extension

/-- Coefficient i of X^i, over the base field. -/
def coeff (x : Ext5) (i : Fin 5) : KoalaBear.Field := Ext.coeff (P := ext5Params) x i

private theorem coeff_add (x y : Ext5) (i : Fin 5) : coeff (x + y) i = coeff x i + coeff y i :=
  Ext.coeff_add (P := ext5Params) x y i
private theorem coeff_sub (x y : Ext5) (i : Fin 5) : coeff (x - y) i = coeff x i - coeff y i :=
  Ext.coeff_sub (P := ext5Params) x y i
private theorem coeff_smul (c : KoalaBear.Field) (x : Ext5) (i : Fin 5) :
    coeff (c • x) i = c * coeff x i := Ext.coeff_smul (P := ext5Params) c x i

/-- The canonical coefficients of a field element, and the word that packs them. -/
def lanes (x : Ext5) : Coeffs := fun i => ⟨(coeff x i).val, ZMod.val_lt _⟩
def enc (x : Ext5) : YulWord.Word := word (pack (lanes x))

/-- Reduced lanes pack x as soon as they agree with its coefficients in the base field. -/
theorem enc_of (c : Fin 5 → ℕ) (x : Ext5)
    (h : ∀ i, (c i : KoalaBear.Field) = coeff x i) :
    word (pack fun i => lane (c i)) = enc x := by
  unfold enc
  congr 2
  funext i
  apply Fin.ext
  change c i % fieldSize = (coeff x i).val
  rw [← h i]
  exact (ZMod.val_natCast fieldSize _).symm

theorem cast_lanes (x : Ext5) (i : Fin 5) : ((lanes x i).val : KoalaBear.Field) = coeff x i :=
  ZMod.natCast_zmod_val (n := fieldSize) (coeff x i)

theorem coeff_value (a : Coeffs) (i : Fin 5) : coeff (value a) i = (a i).val := by
  rw [value_eq]
  exact Ext.coeff_ofFn (P := ext5Params) _ i

theorem lanes_value (a : Coeffs) : lanes (value a) = a := by
  funext i
  apply Fin.ext
  change (coeff (value a) i).val = _
  rw [coeff_value]
  exact ZMod.val_cast_of_lt (a i).isLt

theorem value_lanes (x : Ext5) : value (lanes x) = x := by
  apply Ext.ext (P := ext5Params)
  intro i
  exact (coeff_value (lanes x) i).trans (cast_lanes x i)

def reduce (s : YulWord.Word) : YulWord.Word :=
  (yulWord% "ef_red" (include_str "../../../../crates/seal-core/src/evm/templates/field.yul")
    with [EF_K32, EF_L1, P] []) s (RootLinear.repeatLane (2^32-fieldSize)) (RootLinear.repeatLane 1)
      (word fieldSize)

def add (a b : YulWord.Word) : YulWord.Word :=
  (yulWord% "ef_add" (include_str "../../../../crates/seal-core/src/evm/templates/field.yul")
    with [] [ef_red]) a b reduce

def sub (a b : YulWord.Word) : YulWord.Word :=
  (yulWord% "ef_sub" (include_str "../../../../crates/seal-core/src/evm/templates/field.yul")
    with [EF_PL] [ef_red]) a b (RootLinear.repeatLane fieldSize) reduce

def mulb (a c : YulWord.Word) : YulWord.Word :=
  (yulWord% "ef_mulb" (include_str "../../../../crates/seal-core/src/evm/templates/field.yul")
    with [P] []) a c (word fieldSize)

theorem ef_add_correct (x y : Ext5) : add (enc x) (enc y) = enc (x + y) := by
  change RootLinear.add _ _ = _
  unfold enc
  rw [RootLinear.add_correct]
  apply enc_of
  intro i
  rw [coeff_add, Nat.cast_add, one_mul, cast_lanes, cast_lanes]

theorem ef_sub_correct (x y : Ext5) : sub (enc x) (enc y) = enc (x - y) := by
  change RootLinear.sub _ _ = _
  unfold enc
  rw [RootLinear.sub_correct]
  apply enc_of
  intro i
  have neg : ((fieldSize - 1 : ℕ) : KoalaBear.Field) = -1 := by
    rw [Nat.cast_sub (by decide), CharP.cast_eq_zero, Nat.cast_one, zero_sub]
  rw [coeff_sub, Nat.cast_add, Nat.cast_mul, neg, cast_lanes, cast_lanes]
  ring

private theorem scale (v : Fin fieldSize) (c : YulWord.Word) :
    YulWord.mulmod (word v.val) c (word fieldSize) = word (lane (v.val * c.toNat)).val := by
  have fit : v.val < 2^256 := v.isLt.trans_le (by decide)
  unfold YulWord.mulmod
  rw [ite_eq_right (by decide), BitVec.toNat_ofNat, BitVec.toNat_ofNat, Nat.mod_eq_of_lt fit,
    Nat.mod_eq_of_lt (by decide : fieldSize < 2^256)]
  rfl

private theorem mulb_source (a c : YulWord.Word) : mulb a c =
    packWords (YulWord.mulmod (slice a 0) c (word fieldSize))
      (YulWord.mulmod (slice a 1) c (word fieldSize)) (YulWord.mulmod (slice a 2) c (word fieldSize))
      (YulWord.mulmod (slice a 3) c (word fieldSize))
      (YulWord.mulmod (a >>> 204) c (word fieldSize)) := by
  have first : slice a 0 = a &&& 0x7ffffffffffff := by
    change (a >>> (0 : ℕ) &&& _) = _
    rw [BitVec.ushiftRight_zero]
  rw [first]
  rfl

/-- The scalar may be any word. Only its residue matters. -/
theorem ef_mulb_correct (x : Ext5) (c : YulWord.Word) :
    mulb (enc x) c = enc ((c.toNat : KoalaBear.Field) • x) := by
  rw [mulb_source]
  unfold enc
  rw [slice_pack, slice_pack, slice_pack, slice_pack, packed_top, scale, scale, scale, scale, scale,
    ← pack_words fun i => lane ((lanes x i).val * c.toNat)]
  apply enc_of
  intro i
  rw [coeff_smul, Nat.cast_mul, cast_lanes, mul_comm]

end SealStark.FieldLinear
