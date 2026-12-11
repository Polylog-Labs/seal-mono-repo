module

public import SealStark.PackedProduct

/-! Decode field elements from the bytes returned by EVM CALLDATALOAD.
Byte zero is at the most significant end of the 256-bit word. -/

@[expose] public section

namespace SealStark.CalldataField

open KoalaBear KeccakSampling VerifierMul
abbrev U256 := YulWord.Word
abbrev word := BitVec.ofNat 256

/-- Unsigned byte at offset i from the beginning of the loaded word. -/
def byteAt (x : U256) (i : Fin 32) : U256 := (x >>> (8*(31-i.val))) &&& (255 : U256)

def assembleLE (b : Fin 4 → U256) : U256 :=
  b 0 ||| (b 1 <<< 8) ||| (b 2 <<< 16) ||| (b 3 <<< 24)

/-- The value encoded by four successive calldata bytes, least significant first. -/
def little32 (x : U256) (i : Fin 8) : U256 :=
  assembleLE fun j => byteAt x ⟨4*i.val+j.val, by omega⟩

def lane32 (x : U256) (i : Fin 8) : U256 :=
  (x >>> (32*(7-i.val))) &&& (0xffffffff : U256)

def Distributes (f : U256 → U256) : Prop := ∀ x y, f (x ||| y) = f x ||| f y

/-- Agreement on single bits below a width extends to every value of that width. -/
theorem bits_ext_below (w : ℕ) (f g : U256 → U256) (hf : Distributes f) (hg : Distributes g)
    (z : f 0 = g 0) (one : ∀ i : Fin w, f (word (2^i.val)) = g (word (2^i.val)))
    (x : ℕ) (small : x < 2^w) : f (word x) = g (word x) := by
  have aux (k : ℕ) (hk : k ≤ w) (n : ℕ) (hn : n < 2^k) : f (word n) = g (word n) := by
    induction k generalizing n with
    | zero =>
      obtain rfl : n = 0 := by simpa using hn
      exact z
    | succ k ih =>
      by_cases low : n < 2^k
      · exact ih (by omega) n low
      · have split : n = (n-2^k) + 2^k := by omega
        rw [pow_succ] at hn
        have tail : n-2^k < 2^k := by omega
        have join : n = 2^k ||| (n-2^k) := by
          rw [Nat.or_comm, Nat.or_two_pow_eq_add_of_lt tail]
          exact split
        have eq : word n = word (2^k) ||| word (n-2^k) :=
          (congrArg word join).trans (BitVec.ofNat_or ..)
        rw [eq, hf, hg, ih (by omega) _ tail]
        exact congrArg (· ||| g (word (n-2^k))) (one ⟨k, by omega⟩)
  exact aux w (le_refl _) x small

/-- An OR-preserving word map is determined by zero and the 256 individual bits. -/
theorem bits_ext (f g : U256 → U256) (hf : Distributes f) (hg : Distributes g)
    (z : f 0 = g 0) (one : ∀ i : Fin 256, f (word (2^i.val)) = g (word (2^i.val)))
    (x : U256) : f x = g x := by
  simpa only [word, BitVec.ofNat_toNat, BitVec.setWidth_eq] using bits_ext_below 256 f g hf hg z one x.toNat x.isLt

private theorem merge (a b c d : U256) :
    (a ||| b) ||| (c ||| d) = (a ||| c) ||| (b ||| d) := by ac_rfl

theorem identity_or : Distributes id := by intro _ _; rfl
theorem shiftL_or (f : U256 → U256) (n : ℕ) (h : Distributes f) :
    Distributes (fun x => f x <<< n) := by
  intro x y
  exact (congrArg (fun v : U256 => v <<< n) (h x y)).trans (BitVec.shiftLeft_or_distrib (f x) (f y) n)
theorem shiftR_or (f : U256 → U256) (n : ℕ) (h : Distributes f) :
    Distributes (fun x => f x >>> n) := by
  intro x y
  exact (congrArg (fun v : U256 => v >>> n) (h x y)).trans (BitVec.ushiftRight_or_distrib (f x) (f y) n)
theorem mask_or (f : U256 → U256) (m : U256) (h : Distributes f) :
    Distributes (fun x => f x &&& m) := by
  intro x y
  exact (congrArg (· &&& m) (h x y)).trans BitVec.and_or_distrib_right
theorem both_or (f g : U256 → U256) (hf : Distributes f) (hg : Distributes g) :
    Distributes (fun x => f x ||| g x) := by
  intro x y
  exact (congrArg₂ (· ||| ·) (hf x y) (hg x y)).trans (merge ..)
theorem compose_or (f g : U256 → U256) (hf : Distributes f) (hg : Distributes g) :
    Distributes (fun x => f (g x)) := by
  intro x y
  exact (congrArg f (hg x y)).trans (hf (g x) (g y))

def stage (k : ℕ) (m : U256) (x : U256) := ((x &&& m) <<< k) ||| ((x >>> k) &&& m)
theorem stage_or (k m) : Distributes (stage k m) :=
  both_or _ _ (shiftL_or _ _ (mask_or _ _ identity_or)) (mask_or _ _ (shiftR_or _ _ identity_or))

theorem swap_distrib : Distributes swapWord :=
  compose_or (stage 16 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff)
    (stage 8 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff)
    (stage_or _ _) (stage_or _ _)

private theorem byte_or (i : Fin 32) : Distributes (byteAt · i) :=
  mask_or _ _ (shiftR_or _ _ identity_or)
theorem little_distrib (i : Fin 8) : Distributes (little32 · i) :=
  both_or _ _ (both_or _ _ (both_or _ _ (byte_or _) (shiftL_or _ 8 (byte_or _)))
    (shiftL_or _ 16 (byte_or _))) (shiftL_or _ 24 (byte_or _))

theorem lane_distrib (i : Fin 8) : Distributes (lane32 · i) :=
  mask_or _ _ (shiftR_or _ _ identity_or)

set_option maxRecDepth 8192 in
set_option maxHeartbeats 1600000 in
private theorem swap_bits : ∀ (i : Fin 8) (j : Fin 256),
    lane32 (swapWord (word (2^j.val))) i = little32 (word (2^j.val)) i := by decide

/-- All eight lanes of the parsed bswapw reproduce the little-endian u32s in physical order. -/
theorem swap_lanes (x : U256) (i : Fin 8) : lane32 (swapWord x) i = little32 x i := by
  apply bits_ext _ _ _ (little_distrib i) _ (swap_bits i) x
  · exact compose_or _ _ (lane_distrib i) swap_distrib
  · exact (by decide : ∀ j : Fin 8, lane32 (swapWord 0) j = little32 0 j) i

private def first32 (x : U256) := swap32 (x >>> (224 : ℕ))

private theorem swap32_distrib : Distributes swap32 :=
  both_or _ _ (both_or _ _ (shiftL_or _ 24 (mask_or _ _ identity_or))
    (shiftL_or _ 8 (mask_or _ _ identity_or)))
    (both_or _ _ (mask_or _ _ (shiftR_or _ 8 identity_or)) (shiftR_or _ 24 identity_or))

set_option maxRecDepth 8192 in
/-- The scalar calldata reader agrees with the same byte-level specification. -/
theorem read32_correct (load : U256 → U256) (o : U256) : read32 o load = little32 (load o) 0 := by
  change first32 (load o) = _
  apply bits_ext _ _ _ (little_distrib 0) (by decide) (by decide)
  exact compose_or swap32 (fun x : U256 => x >>> (224 : ℕ)) swap32_distrib (shiftR_or id 224 identity_or)

abbrev Byte := Fin 256

/-- The 32 EVM calldata bytes starting at the given offset in big-endian order.
List lookup supplies the specified zero padding after the end of calldata. -/
def calldataLoad (data : List Byte) (o : U256) : U256 :=
  BitVec.ofNat 256 (finFunctionFinEquiv fun j : Fin 32 =>
    data[o.toNat + (31-j.val)]?.getD 0).val

theorem byte_load (data : List Byte) (o : U256) (i : Fin 32) :
    byteAt (calldataLoad data o) i = BitVec.ofNat 256 (data[o.toNat+i.val]?.getD 0).val := by
  let bytes (j : Fin 32) := data[o.toNat + (31-j.val)]?.getD (0 : Byte)
  let j : Fin 32 := ⟨31-i.val, by omega⟩
  have dig := congrArg (fun f : Fin 32 → Byte => (f j).val)
    (finFunctionFinEquiv.symm_apply_apply bytes)
  change (finFunctionFinEquiv bytes).val / 256^j.val % 256 = (bytes j).val at dig
  have rev : 31-j.val = i.val := by dsimp [j]; omega
  simp only [bytes, rev] at dig
  have h : (finFunctionFinEquiv bytes).val < 2^256 :=
    (finFunctionFinEquiv bytes).isLt.trans_le (by decide)
  have b := (data[o.toNat+i.val]?.getD (0 : Byte)).isLt
  apply BitVec.eq_of_toNat_eq
  change (((word (finFunctionFinEquiv bytes).val >>> (8*j.val)) &&& (255 : U256))).toNat = _
  simp only [BitVec.toNat_and, BitVec.toNat_ushiftRight, BitVec.toNat_ofNat, Nat.mod_eq_of_lt h,
    Nat.mod_eq_of_lt (b.trans_le (by decide : 256 ≤ 2^256))]
  change ((finFunctionFinEquiv bytes).val >>> (8*j.val)) &&& (2^8-1) = _
  rw [Nat.and_two_pow_sub_one_eq_mod, Nat.shiftRight_eq_div_pow, pow_mul]
  exact dig

/-- Unsigned little-endian u32 at an arbitrary byte address in the EVM input. -/
def u32At (data : List Byte) (offset : ℕ) : U256 :=
  assembleLE fun j => word (data[offset+j.val]?.getD 0).val

theorem little_load (data : List Byte) (o : U256) (i : Fin 8) :
    little32 (calldataLoad data o) i = u32At data (o.toNat+4*i.val) := by
  apply congrArg assembleLE
  funext j
  rw [byte_load]
  simp only [Nat.add_assoc, word]

theorem assemble_eq (f : Fin 4 → Byte) :
    assembleLE (fun j => word (f j).val) = word (finFunctionFinEquiv f).val := by
  have h0 := (f 0).isLt
  have h1 := (f 1).isLt
  have h2 := (f 2).isLt
  unfold assembleLE
  change (((PackedProduct.word (f 0).val ||| (PackedProduct.word (f 1).val <<< 8))
    ||| (PackedProduct.word (f 2).val <<< 16)) ||| (PackedProduct.word (f 3).val <<< 24)) = _
  rw [PackedProduct.join _ 8 (by omega), PackedProduct.join _ 16 (by omega),
    PackedProduct.join _ 24 (by omega), finFunctionFinEquiv_apply, Fin.sum_univ_four]
  change word ((f 0).val + (f 1).val * 256 + (f 2).val * 65536 + (f 3).val * 16777216) =
    word ((f 0).val * 1 + (f 1).val * 256 + (f 2).val * 65536 + (f 3).val * 16777216)
  rw [Nat.mul_one]

theorem u32At_injective (a b : List Byte) (o p : ℕ) (eq : u32At a o = u32At b p) (j : Fin 4) :
    a[o+j.val]?.getD 0 = b[p+j.val]?.getD 0 := by
  let f := fun i : Fin 4 => a[o+i.val]?.getD (0 : Byte)
  let g := fun i : Fin 4 => b[p+i.val]?.getD (0 : Byte)
  change assembleLE (fun i => word (f i).val) = assembleLE (fun i => word (g i).val) at eq
  rw [assemble_eq, assemble_eq] at eq
  have val := congrArg BitVec.toNat eq
  simp only [word, BitVec.toNat_ofNat,
    Nat.mod_eq_of_lt ((finFunctionFinEquiv f).isLt.trans_le (by decide : 256^4 ≤ 2^256)),
    Nat.mod_eq_of_lt ((finFunctionFinEquiv g).isLt.trans_le (by decide : 256^4 ≤ 2^256))] at val
  exact congrFun (finFunctionFinEquiv.injective (Fin.ext val) : f = g) j

/-- Remove the Montgomery factor from a serialized residue. -/
def fromMonty (n : ℕ) : Fin fieldSize :=
  ⟨n*1057030144 % fieldSize, Nat.mod_lt _ (by decide)⟩

def decode (x : U256) : PackedProduct.Coeffs := fun i =>
  fromMonty (little32 x ⟨i.val, by omega⟩).toNat

theorem first_lane (w : U256) : w >>> (224 : ℕ) = lane32 w 0 := by
  apply BitVec.eq_of_toNat_eq
  change _ = ((w >>> (224 : ℕ)) &&& (0xffffffff : U256)).toNat
  simp only [BitVec.toNat_and, BitVec.toNat_ushiftRight, Nat.shiftRight_eq_div_pow]
  change w.toNat / 2^224 = (w.toNat / 2^224) &&& (2^32-1)
  rw [Nat.and_two_pow_sub_one_eq_mod, Nat.mod_eq_of_lt]
  have := w.isLt
  omega

private theorem mulmod_inverse (n : U256) :
    YulWord.mulmod n 1057030144 2130706433 = word (fromMonty n.toNat).val := rfl

/-- Every calldata word, even one containing a noncanonical residue, produces
the canonical packed field representative after Montgomery reduction. -/
theorem readExt_correct (load : U256 → U256) (o : U256) :
    readExt o load = BitVec.ofNat 256 (pack (decode (load o))) := by
  let w := swapWord (load o)
  let f := fun n : U256 => YulWord.mulmod n 1057030144 2130706433
  change PackedProduct.packWords (f (w >>> (224 : ℕ))) (f (lane32 w 1)) (f (lane32 w 2))
    (f (lane32 w 3)) (f (lane32 w 4)) = _
  rw [first_lane]
  change _ = PackedProduct.word (pack (decode (load o)))
  rw [PackedProduct.pack_words]
  dsimp only [w, f]
  simp only [swap_lanes, mulmod_inverse]
  rfl

open CompPoly.Extension

/-- The parsed multiplication and square accept both decoded operands without
any hypothesis about their source bytes. -/
theorem decoded_arithmetic (load : U256 → U256) (o p : U256) :
    let element := fun w => Ext.ofFn (P := ext5Params) (fun i => ((decode w i).val : KoalaBear.Field))
    let packed := fun x : Ext5 => word (pack (fun i => ⟨(Ext.coeff x i).val, ZMod.val_lt _⟩))
    let x := element (load o)
    let y := element (load p)
    VerifierMul.mul (readExt o load) (readExt p load) (word fieldSize) (word 0x1f8080007f0000008) =
      packed (x*y) ∧
    VerifierMul.sqr (readExt o load) (word fieldSize) (word 0x1f8080007f0000008) = packed (x^2) := by
  dsimp only
  simp only [readExt_correct]
  exact ⟨PackedProduct.ef_mul_correct _ _, PackedProduct.ef_sqr_correct _⟩

private theorem rem_restore (n : ℕ) : (fromMonty n).val * 2^32 % fieldSize = n % fieldSize := by
  change (n*1057030144 % fieldSize)*2^32 % fieldSize = n % fieldSize
  rw [Nat.mod_mul_mod, Nat.mul_assoc, ← Nat.mul_mod_mod]
  have inv : 1057030144*2^32 % fieldSize = 1 := by decide
  rw [inv, Nat.mul_one]

/-- On checked Montgomery residues the packed encoding uniquely determines all
five input limbs, even though conversion itself accepts arbitrary u32s. -/
theorem canonical_injective (x y : U256)
    (hx : ∀ i : Fin 5, (little32 x ⟨i.val, by omega⟩).toNat < fieldSize)
    (hy : ∀ i : Fin 5, (little32 y ⟨i.val, by omega⟩).toNat < fieldSize)
    (eq : word (pack (decode x)) = word (pack (decode y))) :
    ∀ i : Fin 5, little32 x ⟨i.val, by omega⟩ = little32 y ⟨i.val, by omega⟩ := by
  have same := congrArg BitVec.toNat eq
  simp only [BitVec.toNat_ofNat, Nat.mod_eq_of_lt (packed_fits _)] at same
  intro i
  have coeff := congrArg (fun n : ℕ => (n >>> (51*i.val)) &&& (2^51-1)) same
  simp only [packed_lane] at coeff
  have back := congrArg (fun n => n*2^32 % fieldSize) coeff
  change ((fromMonty _).val * 2^32 % fieldSize) = ((fromMonty _).val * 2^32 % fieldSize) at back
  apply BitVec.eq_of_toNat_eq
  simpa only [rem_restore, Nat.mod_eq_of_lt (hx i), Nat.mod_eq_of_lt (hy i)] using back

end SealStark.CalldataField
