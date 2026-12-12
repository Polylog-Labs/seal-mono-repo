module

public import SealStark.BatchStatement

/-! K's Montgomery serialization. For KoalaBear, the top seven bits of
p - 1 are ones and its low 24 bits are zero. Thus the comparator emitted by
assert_bits_canonical is the product of the high bits times the sum of the low
bits. We relate that gate and the two limb reconstructions to the exact
settlement bytes. The boolean gate and equality of connected witness indices
belong to the generated circuit refinement. -/

@[expose] public section

namespace SealStark.KStatement

open KoalaBear BatchStatement CalldataField SaltQueries

abbrev Bits (n : ℕ) := Fin n → Fin 2
abbrev Limb := Fin (2^16)

def number {n : ℕ} (b : Bits n) : ℕ := (finFunctionFinEquiv b).val

private theorem number_lt {n : ℕ} (b : Bits n) : number b < 2^n :=
  (finFunctionFinEquiv b).isLt

private theorem number_append {m n : ℕ} (lo : Bits m) (hi : Bits n) :
    number (Fin.append lo hi) = number lo + 2^m * number hi := by
  simp only [number, finFunctionFinEquiv_apply, Fin.sum_univ_add, Fin.append_left,
    Fin.append_right, Fin.val_natAdd, pow_add, ← Nat.mul_assoc]
  congr 1
  rw [Finset.mul_sum]
  apply Finset.sum_congr rfl
  intro i _
  ac_rfl

def low {m n : ℕ} (b : Bits (m+n)) : Bits m := fun i => b (Fin.castAdd n i)
def high {m n : ℕ} (b : Bits (m+n)) : Bits n := fun i => b (Fin.natAdd m i)

private theorem append_parts {m n : ℕ} (b : Bits (m+n)) : Fin.append (low b) (high b) = b := by
  funext i
  refine Fin.addCases (motive := fun i => Fin.append (low b) (high b) i = b i) ?_ ?_ i
  · intro j
    exact Fin.append_left _ _ _
  · intro j
    exact Fin.append_right _ _ _

def flag (b : Fin 2) : Field := (b.val : Field)

/-- The nontrivial canonicality gate emitted for a 31-bit KoalaBear lane. -/
def canonicalGate (b : Bits 31) : Prop :=
  (∏ i : Fin 7, flag (high (m := 24) (n := 7) b i)) * (∑ i : Fin 24, flag (low (m := 24) (n := 7) b i)) = 0

private theorem number_zero_of_sum {n : ℕ} (hn : n < fieldSize) (b : Bits n)
    (h : ∑ i, flag (b i) = 0) : number b = 0 := by
  have bound : (∑ i, (b i).val) ≤ n := by
    calc
      _ ≤ ∑ _i : Fin n, 1 := Finset.sum_le_sum (fun i _ => by have := (b i).isLt; omega)
      _ = n := by simp
  have cast : ((∑ i, (b i).val : ℕ) : Field) = 0 := by
    simpa only [Nat.cast_sum, flag] using h
  have val := congrArg ZMod.val cast
  rw [ZMod.val_natCast, Nat.mod_eq_of_lt (bound.trans_lt hn), ZMod.val_zero] at val
  have each : ∀ i, (b i).val = 0 := fun i => by
    have le := Finset.single_le_sum (f := fun i => (b i).val) (fun _ _ => Nat.zero_le _) (Finset.mem_univ i)
    omega
  simp [number, each]

/-- A full-width bit decomposition accepted by the comparator is strictly
below p. In particular, carrying the same field value as a canonical word
does not make an out-of-range serialization admissible. -/
theorem canonical (b : Bits 31) (gate : canonicalGate b) : number b < fieldSize := by
  have eq := number_append (low (m := 24) (n := 7) b) (high (m := 24) (n := 7) b)
  rw [append_parts] at eq
  have lo := number_lt (low (m := 24) (n := 7) b)
  have hi := number_lt (high (m := 24) (n := 7) b)
  have ones : number (fun _ : Fin 7 => (1 : Fin 2)) = 127 := by decide
  by_cases max : number (high (m := 24) (n := 7) b) = 127
  · have all : high (m := 24) (n := 7) b = fun _ : Fin 7 => 1 :=
      finFunctionFinEquiv.injective (Fin.ext (max.trans ones.symm))
    unfold canonicalGate at gate
    rw [all] at gate
    have sum : ∑ i : Fin 24, flag (low (m := 24) (n := 7) b i) = 0 := by simpa [flag] using gate
    rw [number_zero_of_sum (by decide) _ sum, max] at eq
    change number b < 2130706433
    omega
  · change number b < 2130706433
    omega

def halves (b : Bits 31) (i : Fin 2) : ℕ :=
  if i = 0 then number (low (m := 16) (n := 15) b) else number (high (m := 16) (n := 15) b)

private theorem number_halves (b : Bits 31) :
    number b = halves b 0 + 65536 * halves b 1 := by
  have eq := number_append (low (m := 16) (n := 15) b) (high (m := 16) (n := 15) b)
  rw [append_parts] at eq
  simpa [halves] using eq

/-- The consequences of the bit uses in K's circuit. The same bits must
reconstruct the scaled field element and both little-endian output limbs. -/
structure WordGates (x : Value) (b : Bits 31) (pieces : Fin 2 → Limb) : Prop where
  range : canonicalGate b
  reconstruct : (number b : Field) = (x.val : Field) * (33554430 : Field)
  limbs : ∀ i, (pieces i).val = halves b i

private theorem split {x : Value} {b : Bits 31} {pieces : Fin 2 → Limb}
    (g : WordGates x b pieces) :
    (pieces 0).val = (montgomery x).val % 65536 ∧
    (pieces 1).val = (montgomery x).val / 65536 := by
  have sum : (pieces 0).val + 65536 * (pieces 1).val = number b := by
    rw [g.limbs, g.limbs, ← number_halves]
  apply canonical_split
  · rw [sum]
    exact canonical b g.range
  · rw [sum]
    have repr := congrArg ZMod.val g.reconstruct
    change ZMod.val (number b : Field) =
      ZMod.val ((x.val : Field) * ((33554430 : ℕ) : Field)) at repr
    rw [ZMod.val_natCast, ← Nat.cast_mul, ZMod.val_natCast] at repr
    refine repr.trans ?_
    change x.val * 33554430 % fieldSize = x.val * 2^32 % fieldSize
    have scale : 2^32 % fieldSize = 33554430 := by decide
    rw [← scale, Nat.mul_mod_mod]

/-- The low and high bytes that the byte hash reads from one 16-bit limb. -/
def limbByte (limb : Limb) (i : Fin 2) : Byte :=
  finFunctionFinEquiv.symm (show Fin (256^2) from limb) i

private theorem digit (x : Value) (i : Fin 4) :
    (word x i).val = (montgomery x).val / 256^i.val % 256 := rfl

/-- Every byte of the word is forced by the circuit equations, including
the high byte of the 15-bit top limb. -/
theorem word_bytes {x : Value} {b : Bits 31} {pieces : Fin 2 → Limb}
    (g : WordGates x b pieces) (i : Fin 4) :
    limbByte (pieces ⟨i.val/2, by have := i.isLt; omega⟩) ⟨i.val%2, by omega⟩ = word x i := by
  obtain ⟨hl, hh⟩ := split g
  apply Fin.ext
  rw [digit]
  generalize (montgomery x).val = y at hl hh ⊢
  fin_cases i
  · change (pieces 0).val / 256^0 % 256 = y / 256^0 % 256
    rw [hl]
    norm_num
  · change (pieces 0).val / 256^1 % 256 = y / 256^1 % 256
    rw [hl]
    norm_num
    omega
  · change (pieces 1).val / 256^0 % 256 = y / 256^2 % 256
    rw [hh]
    norm_num
  · change (pieces 1).val / 256^1 % 256 = y / 256^3 % 256
    rw [hh]
    norm_num
    omega

/-- Flatten the limb inputs of the Keccak gadget in their actual slot order. -/
def bytes {n : ℕ} (wires : Fin (152*n) → Limb) : List Byte :=
  List.ofFn fun i : Fin (304*n) => limbByte
    (wires ⟨i.val/2, by have := i.isLt; omega⟩) ⟨i.val%2, by omega⟩

def piecesAt {n : ℕ} (wires : Fin (152*n) → Limb) (slot : Fin n) (lane : Fin 76)
    (i : Fin 2) : Limb :=
  wires ⟨152*slot.val+2*lane.val+i.val,
    by have := slot.isLt; have := lane.isLt; have := i.isLt; omega⟩

/-- The exact preimage consumed by K, for any satisfying assignment of its
serializer's bits and output limbs. Neither an honest hint nor a hash premise
is needed for this equality. -/
theorem preimage {n : ℕ} (slots : Fin n → Slot) (wires : Fin (152*n) → Limb)
    (bits : Fin n → Fin 76 → Bits 31)
    (gates : ∀ s j, WordGates (slots s j) (bits s j) (piecesAt wires s j)) :
    bytes wires = encode slots := by
  apply congrArg List.ofFn
  funext i
  let s : Fin n := ⟨i.val/304, by have := i.isLt; omega⟩
  let j : Fin 76 := ⟨i.val/4%76, Nat.mod_lt _ (by decide)⟩
  let b : Fin 4 := ⟨i.val%4, Nat.mod_lt _ (by decide)⟩
  have index : 152*s.val + 2*j.val + b.val/2 = i.val/2 := by dsimp [s, j, b]; omega
  have parity : b.val%2 = i.val%2 := by dsimp [b]; omega
  have limbIdx : (⟨152*s.val + 2*j.val + b.val/2, by have := i.isLt; omega⟩ : Fin (152*n)) =
      ⟨i.val/2, by have := i.isLt; omega⟩ := Fin.ext index
  have byteIdx : (⟨b.val%2, by omega⟩ : Fin 2) = ⟨i.val%2, by omega⟩ := Fin.ext parity
  simpa only [piecesAt, limbIdx, byteIdx] using word_bytes (gates s j) b


def bitField (x : BitVec 16) (j : Fin 16) : Field :=
  if x.getLsbD j.val then 1 else 0

private theorem bit_digit (x : BitVec 16) (j : Fin 16) :
    bitField x j = flag (finFunctionFinEquiv.symm x.toFin j) := by
  unfold bitField flag
  change (if x.getLsbD j.val then 1 else 0) = ((x.toNat / 2^j.val % 2 : ℕ) : Field)
  rw [BitVec.getLsbD, Nat.testBit_eq_decide_div_mod_eq]
  by_cases set : x.toNat / 2^j.val % 2 = 1
  · simp [set]
  · have clear : x.toNat / 2^j.val % 2 = 0 := by omega
    simp [clear]

private theorem sum_bits (x : BitVec 16) :
    (∑ j : Fin 16, bitField x j * (2 : Field)^j.val) = (x.toNat : Field) := by
  have eq : number (finFunctionFinEquiv.symm x.toFin) = x.toNat := by
    rw [number, finFunctionFinEquiv.apply_symm_apply]
    rfl
  rw [← eq]
  simp only [number, finFunctionFinEquiv_apply, Nat.cast_sum, Nat.cast_mul, Nat.cast_pow,
    Nat.cast_ofNat, bit_digit, flag]

/-- K's XOR gadget decomposes both operands into boolean bits and packs
x + y − 2xy at each bit position. These equations reconstruct the XOR of
two 16-bit limbs in the base field. -/
theorem xor_limb_equations (a b : BitVec 16) :
    (∑ j : Fin 16,
        (bitField a j + bitField b j - 2 * bitField a j * bitField b j) * (2 : Field)^j.val) =
      ((a ^^^ b).toNat : Field) := by
  rw [← sum_bits]
  apply Finset.sum_congr rfl
  intro j _
  congr 1
  simp only [bitField, BitVec.getLsbD_xor]
  cases a.getLsbD j.val <;> cases b.getLsbD j.val <;> norm_num

end SealStark.KStatement
