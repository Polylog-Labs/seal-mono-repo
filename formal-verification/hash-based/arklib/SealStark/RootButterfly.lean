module

public import SealStark.RootFoldBytes

/-! Arithmetic of the settlement verifier's first FRI butterfly. Wide
accumulators group five KoalaBear coordinates into three and two radix-2^85
digits. Raw leaf limbs may be any u32. -/

@[expose] public section

namespace SealStark.RootButterfly

open KoalaBear KeccakSampling PackedProduct VerifierMul RootFoldBytes
abbrev Digits := Fin 5 → ℕ
abbrev base := 2^85
def first (d : Digits) := d 0 + d 1 * base + d 2 * base^2
def last (d : Digits) := d 3 + d 4 * base

/-- One four-entry block of horner_v accumulates four products, each with
five canonical terms per lane, and one canonical constant. -/
theorem horner_lane : fieldSize + 20 * fieldSize^2 < base := by decide

theorem horner_block (α v₀ v₁ v₂ v₃ r : Ext5) :
    v₀ + α*v₁ + α^2*v₂ + α^3*v₃ + α^4*r =
      v₀ + α*(v₁ + α*(v₂ + α*(v₃ + α*r))) := by ring

/-- Model the four-at-a-time loop on values read from highest to lowest.
The last zero to three entries use the one-at-a-time tail. -/
def hornerGroups (α : Ext5) : List Ext5 → Ext5 → Ext5
  | v₃ :: v₂ :: v₁ :: v₀ :: rest, r =>
    hornerGroups α rest (v₀ + α*v₁ + α^2*v₂ + α^3*v₃ + α^4*r)
  | tail, r => tail.foldl (fun acc v => v + α*acc) r

theorem horner_groups (α : Ext5) (xs : List Ext5) (r : Ext5) :
    hornerGroups α xs r = xs.foldl (fun acc v => v + α*acc) r := by
  match xs with
  | [] | [_] | [_, _] | [_, _, _] => rfl
  | v₃ :: v₂ :: v₁ :: v₀ :: rest =>
    rw [hornerGroups, horner_block]
    simp only [List.foldl_cons]
    exact horner_groups α rest _
termination_by structural xs

/-- Ten consecutive words, two per column of the challenge multiplication matrix. -/
def table (cols : Fin 5 → Coeffs) : Fin 10 → YulWord.Word :=
  let a i := word (first fun j => (cols i j).val)
  let b i := word (last fun j => (cols i j).val)
  ![a 0,b 0,a 1,b 1,a 2,b 2,a 3,b 3,a 4,b 4]

def total (s d : Digits) (cols : Fin 5 → Coeffs) (j : Fin 5) :=
  s j + d 0 * (cols 0 j).val + d 1 * (cols 1 j).val + d 2 * (cols 2 j).val +
    d 3 * (cols 3 j).val + d 4 * (cols 4 j).val

private theorem digits_bound (s d : Digits) (cols : Fin 5 → Coeffs)
    (hs : ∀ j, s j < 2^33) (hd : ∀ i, d i < fieldSize) (j : Fin 5) :
    total s d cols j < base := by
  have mul (i : Fin 5) : d i * (cols i j).val ≤ fieldSize * fieldSize :=
    Nat.mul_le_mul (hd i).le (cols i j).isLt.le
  have := hs j
  have := mul 0
  have := mul 1
  have := mul 2
  have := mul 3
  have := mul 4
  unfold total
  norm_num [fieldSize] at *
  omega

/-- Split the EVM accumulators back into canonical packed field coefficients.
The digit bound also puts each entire accumulator below 2^256. -/
theorem reduce_digits (a : Digits) (bound : ∀ j, a j < base) :
    rootWideReduce (word (first a)) (word (last a)) = word (pack fun j => lane (a j)) := by
  have h0 := bound 0
  have h1 := bound 1
  have h2 := bound 2
  have h3 := bound 3
  have h4 := bound 4
  have part (n v k : ℕ) (fit : n < 2^256) (want : n / 2^k % base = v) :
      ((word n >>> k) &&& (0x1fffffffffffffffffffff : YulWord.Word)) = word v := by
    subst v
    apply BitVec.eq_of_toNat_eq
    simp only [word,BitVec.toNat_and,BitVec.toNat_ushiftRight,BitVec.toNat_ofNat,
      Nat.mod_eq_of_lt fit,Nat.shiftRight_eq_div_pow]
    change (n / 2^k) &&& (2^85-1) = _ % 2^256
    rw [Nat.and_two_pow_sub_one_eq_mod,Nat.mod_eq_of_lt ((Nat.mod_lt _ (by decide : 0 < base)).trans_le (by decide : base ≤ 2^256))]
  have top (n v k : ℕ) (fit : n < 2^256) (want : n / 2^k = v) :
      word n >>> k = word v := by
    subst v
    apply BitVec.eq_of_toNat_eq
    simp only [word,BitVec.toNat_ushiftRight,BitVec.toNat_ofNat,Nat.mod_eq_of_lt fit,
      Nat.shiftRight_eq_div_pow,Nat.mod_eq_of_lt ((Nat.div_le_self ..).trans_lt fit)]
  simp only [base] at h0 h1 h2 h3 h4
  have fa : first a < 2^256 := by simp only [first,base]; omega
  have fb : last a < 2^256 := by simp only [last,base]; omega
  have a0 : word (first a) &&& 0x1fffffffffffffffffffff = word (a 0) := by
    simpa only [BitVec.ushiftRight_zero] using part _ _ 0 fa (by simp only [first,base]; omega)
  have a1 := part _ (a 1) 85 fa (by simp only [first,base]; omega)
  have a2 := top _ (a 2) 170 fa (by simp only [first,base]; omega)
  have a3 : word (last a) &&& 0x1fffffffffffffffffffff = word (a 3) := by
    simpa only [BitVec.ushiftRight_zero] using part _ _ 0 fb (by simp only [last,base]; omega)
  have a4 := top _ (a 4) 85 fb (by simp only [last,base]; omega)
  let x := word (first a)
  let y := word (last a)
  change packWords (remP (x &&& _)) (remP ((x >>> 85) &&& _)) (remP (x >>> 170))
    (remP (y &&& _)) (remP (y >>> 85)) = _
  dsimp only [x,y]
  rw [a0,a1,a2,a3,a4,pack_words]
  simp only [reduce_word ((bound _).trans_le (by decide : base ≤ 2^256))]

/-- Distribution of the actual weighted accumulations across all five lanes. -/
theorem accumulate_values (s d : Digits) (cols : Fin 5 → Coeffs)
    (hs : ∀ j, s j < 2^33) (hd : ∀ i, d i < fieldSize) :
    accumulate (fun j => word (s j)) (fun i => word (d i)) (table cols) =
      word (pack fun j => lane (total s d cols j)) := by
  rw [← reduce_digits _ (digits_bound s d cols hs hd)]
  have add (x y : ℕ) : word x + word y = word (x+y) := (BitVec.ofNat_add ..).symm
  have mul (x y : ℕ) : word x * word y = word (x*y) := (BitVec.ofNat_mul ..).symm
  apply congrArg₂ rootWideReduce
  all_goals
    dsimp only [accumulate,table,Matrix.cons_val,first,last,total]
    simp only [shift_word,Nat.shiftLeft_eq,mul,add]
    congr 1; ring

/-- The two actual stores in each iteration of store_wide5. -/
theorem store_column (c : Coeffs) :
    ((word (c 0).val ||| (word (c 1).val <<< 85)) ||| (word (c 2).val <<< 170)) =
      word (first fun j => (c j).val) ∧
    (word (c 3).val ||| (word (c 4).val <<< 85)) = word (last fun j => (c j).val) := by
  have narrow (j : Fin 5) : (c j).val < 2^85 := (c j).isLt.trans_le (by decide)
  constructor
  · rw [join _ 85 (narrow 0),join _ 170 (by have := narrow 0; have := narrow 1; omega)]
    rfl
  · exact join _ 85 (narrow 3)

/-- One column update after the two weight stores in the settlement verifier. -/
def rotate (a : Coeffs) : Coeffs :=
  ![a 4,a 0,lane ((a 1).val + (fieldSize-(a 4).val)),a 2,a 3]

private theorem img_add (x y : ℕ) : image (x+y) = image x + image y := by
  simp only [image,Nat.cast_add,map_add]
private theorem img_mul (x y : ℕ) : image (x*y) = image x * image y := by
  simp only [image,Nat.cast_mul,map_mul]
private theorem img_p : image fieldSize = 0 := by simp [image,CharP.cast_eq_zero]
private theorem img_sub (a b : ℕ) (h : b ≤ a) : image (a-b) = image a - image b := by
  simp only [image,Nat.cast_sub h,map_sub]

/-- The update is multiplication by the generator of the quintic extension. -/
theorem rotate_value (a : Coeffs) : value (rotate a) = value a * ext5Gen := by
  simp only [value,rotate,Matrix.cons_val,image_mod,img_add,img_sub _ _ (a 4).isLt.le,img_p,atGen]
  have root := ext5Gen_pow_five
  rw [CompPoly.Extension.Ext.ofBase_one] at root
  linear_combination -(image (a 4).val) * root

def columns (β : Coeffs) (i : Fin 5) := rotate^[i.val] β

theorem column_value (β : Coeffs) (i : Fin 5) :
    value (columns β i) = value β * ext5Gen^i.val := by
  have h (n : ℕ) : value (rotate^[n] β) = value β * ext5Gen^n := by
    induction n with
    | zero => simp
    | succ n ih => rw [Function.iterate_succ_apply',rotate_value,ih,pow_succ,mul_assoc]
  exact h i.val

abbrev Raw := Fin 5 → Fin (2^32)
def sums (x y : Raw) (i : Fin 5) := (x i).val+(y i).val
def differences (x y : Raw) (u : Fin fieldSize) (i : Fin 5) :=
  lane (((x i).val+(3*fieldSize-(y i).val))*u.val)

def output (x y : Raw) (u : Fin fieldSize) (β : Coeffs) : Coeffs :=
  fun j => lane (total (sums x y) (fun i => (differences x y u i).val) (columns β) j)

private theorem offset_diff (x y : Fin (2^32)) (u : Fin fieldSize) (off : ℕ)
    (hy : y.val ≤ off) (limit : off ≤ 3*fieldSize) :
    YulWord.mulmod (word x.val+(word off-word y.val)) (word u.val) 2130706433 =
      word (lane ((x.val+(off-y.val))*u.val)).val := by
  have sub := BitVec.ofNat_sub_ofNat_of_le (w := 256) off y.val
    (y.isLt.trans_le (by decide : 2^32 ≤ 2^256)) hy
  rw [sub, BitVec.ofNat_add_ofNat]
  have fit : x.val + (off-y.val) < 2^256 := by have := x.isLt; unfold fieldSize at limit; omega
  simp only [YulWord.mulmod,show (2130706433 : YulWord.Word) ≠ 0 by decide,ite_false,
    BitVec.toNat_ofNat,word,Nat.mod_eq_of_lt fit,
    Nat.mod_eq_of_lt (u.isLt.trans_le (by decide : fieldSize ≤ 2^256))]
  rfl

private theorem raw_diff (x y : Fin (2^32)) (u : Fin fieldSize) :
    YulWord.mulmod (word x.val+(0x17d000003-word y.val)) (word u.val) 2130706433 =
      word (lane ((x.val+(3*fieldSize-y.val))*u.val)).val :=
  offset_diff x y u _ (y.isLt.le.trans (by decide : 2^32 ≤ 3*fieldSize)) (le_refl _)

/-- Concrete EVM result, even for input limbs in [p, 2^32). -/
theorem butterfly_output (x y : Raw) (u : Fin fieldSize) (β : Coeffs) :
    butterfly (fun j => word (x j).val) (fun j => word (y j).val) (word u.val) (table (columns β)) =
      word (pack (output x y u β)) := by
  unfold butterfly output
  simp_rw [raw_diff]
  have sum (i : Fin 5) : word (x i).val+word (y i).val = word (sums x y i) :=
    (BitVec.ofNat_add ..).symm
  simp_rw [sum]
  apply accumulate_values
  · intro i; have := (x i).isLt; have := (y i).isLt; unfold sums; omega
  · exact fun i => (differences x y u i).isLt

def rowValue (x : Digits) : Ext5 :=
  atGen ext5Gen (image (x 0)) (image (x 1)) (image (x 2)) (image (x 3)) (image (x 4))

private theorem total_value (s d : Digits) (cols : Fin 5 → Coeffs) :
    value (fun j => lane (total s d cols j)) = rowValue s + image (d 0)*value (cols 0) +
      image (d 1)*value (cols 1) + image (d 2)*value (cols 2) +
      image (d 3)*value (cols 3) + image (d 4)*value (cols 4) := by
  simp only [rowValue,value,image_mod,total,img_mul,img_add,atGen]
  ring

/-- The output represents the unnormalized FRI butterfly x+y+β·u·(x−y)
on the supplied raw residues. A Montgomery input retains its common scale. -/
theorem field_output (x y : Raw) (u : Fin fieldSize) (β : Coeffs) :
    value (output x y u β) =
      rowValue (fun j => (x j).val) + rowValue (fun j => (y j).val) +
      value β * image u.val * (rowValue (fun j => (x j).val) - rowValue (fun j => (y j).val)) := by
  have off : image (3*fieldSize) = 0 := by rw [img_mul,img_p,mul_zero]
  have delta (i : Fin 5) : image (differences x y u i).val =
      (image (x i).val - image (y i).val)*image u.val := by
    have hy : (y i).val ≤ 3*fieldSize := (y i).isLt.le.trans (by decide)
    simp only [differences,image_mod,img_mul,img_add,img_sub _ _ hy,off]
    ring
  unfold output
  rw [total_value]
  simp only [column_value,delta,rowValue,sums,img_add,atGen]
  norm_num [Fin.val_natCast]
  ring

/-- The first five little-endian u32s of one 32-byte memory load. -/
def rawAt (v : YulWord.Word) : Raw := fun j =>
  let i : Fin 8 := ⟨j.val,by omega⟩
  ⟨(CalldataField.little32 v i).toNat, by
    rw [← CalldataField.swap_lanes]
    simp only [CalldataField.lane32,BitVec.toNat_and]
    exact lt_of_le_of_lt Nat.and_le_right (by decide)⟩

/-- The parsed first-pass routine, with the ten words for the current challenge
column table at wp, returns the canonical packing of the verified field output. -/
theorem raw_result (load : YulWord.Word → YulWord.Word) (pa wp : YulWord.Word)
    (u : Fin fieldSize) (β : Coeffs) (hw : weights load wp = table (columns β)) :
    rootFoldPair pa (word u.val) wp load =
      word (pack (output (rawAt (load pa)) (rawAt (load (pa+20))) u β)) := by
  rw [RootFoldBytes.fold_pair,hw,← butterfly_output]
  simp only [rawAt,word,BitVec.ofNat_toNat,BitVec.setWidth_eq]

def asRaw (a : Coeffs) : Raw := fun i => ⟨(a i).val,(a i).isLt.trans_le (by decide)⟩

private theorem canonical_diff (x y : Fin fieldSize) (u : Fin fieldSize) :
    YulWord.mulmod (word x.val+(2130706433-word y.val)) (word u.val) 2130706433 =
      word (lane ((x.val+(3*fieldSize-y.val))*u.val)).val := by
  have hx : x.val < 2^32 := x.isLt.trans_le (by decide)
  have hy : y.val < 2^32 := y.isLt.trans_le (by decide)
  have step := offset_diff ⟨x.val,hx⟩ ⟨y.val,hy⟩ u fieldSize y.isLt.le (by decide)
  refine step.trans ?_
  have add : x.val+(3*fieldSize-y.val) = x.val+(fieldSize-y.val)+2*fieldSize := by
    have := y.isLt
    omega
  simp only [add,lane,Nat.add_mul]
  rw [show 2*fieldSize*u.val = (2*u.val)*fieldSize by ring,Nat.add_mul_mod_self_right]

private def coord (a : YulWord.Word) (i : Fin 5) :=
  if i = 0 then a &&& 0x7ffffffffffff else if i = 4 then a >>> 204 else slice a i

private theorem coord_pack (a : Coeffs) (i : Fin 5) : coord (word (pack a)) i = word (a i).val := by
  unfold coord
  split
  · subst i
    simpa only [slice,Fin.val_zero,Nat.mul_zero,BitVec.ushiftRight_zero] using slice_pack a 0
  · split
    · subst i; exact packed_top a
    · exact slice_pack a i

/-- The later levels of fri_fold use fold2 with two packed canonical inputs. -/
theorem packed_result (load : YulWord.Word → YulWord.Word) (wp : YulWord.Word)
    (a b β : Coeffs) (u : Fin fieldSize) (hw : weights load wp = table (columns β)) :
    rootPackedPair (word (pack a)) (word (pack b)) (word u.val) wp load =
      word (pack (output (asRaw a) (asRaw b) u β)) := by
  let x := word (pack a)
  let y := word (pack b)
  have parsed : rootPackedPair x y (word u.val) wp load = accumulate
      (fun j => coord x j + coord y j)
      (fun j => YulWord.mulmod (coord x j + (2130706433-coord y j)) (word u.val) 2130706433)
      (weights load wp) := by
    simp only [rootPackedPair,accumulate,weights]
    rw [show wp + CalldataField.word (32*(0:Fin 10).val) = wp from BitVec.add_zero wp]
    rfl
  rw [parsed,hw]
  dsimp only [x,y]
  simp_rw [coord_pack,canonical_diff]
  have sum (i : Fin 5) : word (a i).val+word (b i).val = word (sums (asRaw a) (asRaw b) i) :=
    (BitVec.ofNat_add ..).symm
  simp_rw [sum]
  apply accumulate_values
  · intro i
    have := (asRaw a i).isLt
    have := (asRaw b i).isLt
    unfold sums
    omega
  · exact fun i => (differences (asRaw a) (asRaw b) u i).isLt

end SealStark.RootButterfly
