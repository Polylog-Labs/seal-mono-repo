module

public import SealStark.KStatement
public import VCVio.Algorithms.Keccak

/-! K absorbs 68 little-endian limbs per Keccak-f call. This connects the
limb-level padding, XOR and squeeze to the byte-level sponge used for a
settlement statement. A permutation row must implement the chosen Keccak-f
permutation, and the absorbed message limbs must come from the serializer. -/

@[expose] public section

namespace SealStark.KAbsorb

open BatchStatement CalldataField
open KStatement (Limb)

abbrev LimbState := Fin 100 → BitVec 16
abbrev ByteState := Vector (BitVec 8) 200

private theorem get_ofFn {α : Type} {n : ℕ} (f : Fin n → α) (i : Fin n) :
    (Vector.ofFn f).get i = f i :=
  Vector.getElem_ofFn i.isLt

def blocks (slots : ℕ) : ℕ := 304*slots/136+1

private theorem block_count (n : ℕ) : blocks n = 304*n/136+1 := rfl

theorem batch_blocks : blocks 8 = 18 ∧ blocks 16 = 36 := by decide

/-- The even byte lengths in K place the leading pad byte in the low half
of a limb, and the trailing pad bit in the high half of the last rate limb. -/
def paddedLimb {n : ℕ} (wires : Fin (152*n) → Limb) (i : ℕ) : BitVec 16 :=
  if h : i < 152*n then BitVec.ofFin (wires ⟨i,h⟩)
  else if i = 152*n then 1
  else if i+1 = 68*blocks n then 32768
  else 0

def paddedByte (message : List Byte) (i : ℕ) : BitVec 8 :=
  match message[i]? with
  | some b => BitVec.ofFin b
  | none =>
    (if i = message.length then 1 else 0) |||
      (if i+1 = 136*(message.length/136+1) then 128 else 0)

def byteOf (w : BitVec 16) (i : ℕ) : BitVec 8 := w.extractLsb' (8*(i%2)) 8

private theorem byteOf_limb (w : Limb) (i : ℕ) :
    byteOf (.ofFin w) i = .ofFin (KStatement.limbByte w ⟨i%2, by omega⟩) := by
  apply BitVec.eq_of_toNat_eq
  change (w.val >>> (8*(i%2))) % 2^8 = w.val / 256^(i%2) % 256
  rw [Nat.shiftRight_eq_div_pow, pow_mul]
  rfl

private theorem padded_split {n : ℕ} (wires : Fin (152*n) → Limb) (i : ℕ) :
    byteOf (paddedLimb wires (i/2)) i = paddedByte (KStatement.bytes wires) i := by
  have cap : 152*n+1 < 68*blocks n := by unfold blocks; omega
  unfold paddedLimb paddedByte
  simp only [KStatement.bytes, List.getElem?_ofFn, List.length_ofFn, ← block_count]
  by_cases data : i < 304*n
  · have half : i/2 < 152*n := by omega
    simp only [data, half, dite_true]
    exact byteOf_limb _ _
  · have half : ¬ i/2 < 152*n := by omega
    simp only [data, half, dite_false]
    by_cases start : i/2 = 152*n
    · have stop : i+1 ≠ 136*blocks n := by omega
      rw [ite_eq_left start, ite_eq_right stop]
      by_cases even : i%2 = 0
      · have atStart : i = 304*n := by omega
        rw [ite_eq_left atStart]
        simp [byteOf, even]
      · have later : i ≠ 304*n := by omega
        have odd : i%2 = 1 := by omega
        simp [later, byteOf, odd]
    · have noStart : i ≠ 304*n := by omega
      rw [ite_eq_right start, ite_eq_right noStart]
      by_cases endLimb : i/2+1 = 68*blocks n
      · rw [ite_eq_left endLimb]
        by_cases even : i%2 = 0
        · have noEnd : i+1 ≠ 136*blocks n := by omega
          simp [noEnd, byteOf, even]
        · have atEnd : i+1 = 136*blocks n := by omega
          have odd : i%2 = 1 := by omega
          simp [atEnd, byteOf, odd]
      · have noEnd : i+1 ≠ 136*blocks n := by omega
        simp [endLimb, noEnd, byteOf]

def unpack (s : LimbState) : ByteState :=
  Vector.ofFn fun i : Fin 200 => byteOf (s ⟨i.val/2, by have := i.isLt; omega⟩) i.val

/-- The first block fills zeros, and every subsequent block XORs into the
rate. Copying an absent zero limb is covered by the same XOR equation. -/
def absorbLimbs {n : ℕ} (wires : Fin (152*n) → Limb) (r : ℕ) (s : LimbState) : LimbState :=
  fun i => if i.val < 68 then s i ^^^ paddedLimb wires (68*r+i.val) else s i

def absorbBytes (message : List Byte) (r : ℕ) (s : ByteState) : ByteState :=
  Vector.ofFn fun i : Fin 200 =>
    if i.val < 136 then s.get i ^^^ paddedByte message (136*r+i.val) else s.get i

theorem unpack_absorb {n : ℕ} (wires : Fin (152*n) → Limb) (r : ℕ) (s : LimbState) :
    unpack (absorbLimbs wires r s) =
      absorbBytes (KStatement.bytes wires) r (unpack s) := by
  apply Vector.ext
  intro index bound
  let i : Fin 200 := ⟨index, bound⟩
  change (unpack (absorbLimbs wires r s)).get i = (absorbBytes (KStatement.bytes wires) r (unpack s)).get i
  simp only [unpack, absorbBytes, get_ofFn, absorbLimbs]
  by_cases inRate : i.val < 136
  · have half : i.val/2 < 68 := by omega
    rw [ite_eq_left half, ite_eq_left inRate]
    unfold byteOf
    rw [BitVec.extractLsb'_xor]
    have idx : (136*r+i.val)/2 = 68*r+i.val/2 := by omega
    have parity : (136*r+i.val)%2 = i.val%2 := by omega
    have eq := padded_split wires (136*r+i.val)
    unfold byteOf at eq
    simpa only [idx, parity] using congrArg (_ ^^^ ·) eq
  · have half : ¬ i.val/2 < 68 := by omega
    rw [ite_eq_right half, ite_eq_right inRate]

/-- State assignments in a circuit that starts from zero and constrains
one permutation after each absorb. Step semantics make the assumed
permutation specification explicit at the limb/byte boundary. -/
structure Run {n : ℕ} (wires : Fin (152*n) → Limb)
    (permutation : ByteState → ByteState) (states : ℕ → LimbState) : Prop where
  start : states 0 = (fun _ => 0)
  step : ∀ r < blocks n, unpack (states (r+1)) =
    permutation (unpack (absorbLimbs wires r (states r)))

def byteRun (message : List Byte) (permutation : ByteState → ByteState) : ℕ → ByteState
  | 0 => Vector.replicate 200 0
  | r+1 => permutation (absorbBytes message r (byteRun message permutation r))

private theorem states_eq {n : ℕ} {wires : Fin (152*n) → Limb}
    {permutation : ByteState → ByteState} {states : ℕ → LimbState}
    (run : Run wires permutation states) (r : ℕ) (bound : r ≤ blocks n) :
    unpack (states r) = byteRun (KStatement.bytes wires) permutation r := by
  induction r with
  | zero =>
    rw [run.start]
    apply Vector.ext
    intro i hi
    simp [unpack, byteOf, byteRun]
  | succ r ih =>
    rw [run.step r (by omega), unpack_absorb, ih (by omega)]
    rfl

/-- Glue the Montgomery serializer's actual wires to all the Keccak calls.
The returned byte state is the reference sponge on the exact ordered slot
bytes. Its first 32 bytes are the sixteen output limbs exported by K. -/
theorem statement_state {n : ℕ} (slots : Fin n → Slot)
    (wires : Fin (152*n) → Limb) (bits : Fin n → Fin 76 → KStatement.Bits 31)
    (serialized : ∀ s j, KStatement.WordGates (slots s j) (bits s j)
      (KStatement.piecesAt wires s j))
    {permutation : ByteState → ByteState} {states : ℕ → LimbState}
    (run : Run wires permutation states) :
    unpack (states (blocks n)) = byteRun (encode slots) permutation (blocks n) := by
  rw [← KStatement.preimage slots wires bits serialized]
  exact states_eq run _ le_rfl

/-- Selecting the first 16 limb indices retains the first 32 state bytes in
little-endian order. These are the bytes compared by the pool. -/
theorem statement_digest_bytes {n : ℕ} (slots : Fin n → Slot)
    (wires : Fin (152*n) → Limb) (bits : Fin n → Fin 76 → KStatement.Bits 31)
    (serialized : ∀ s j, KStatement.WordGates (slots s j) (bits s j)
      (KStatement.piecesAt wires s j))
    {permutation : ByteState → ByteState} {states : ℕ → LimbState}
    (run : Run wires permutation states) (j : Fin 32) :
    byteOf (states (blocks n) ⟨j.val/2, by have := j.isLt; omega⟩) j.val =
      (byteRun (encode slots) permutation (blocks n)).get (j.castLE (by decide)) := by
  have e := congrArg (fun s : ByteState => s.get (j.castLE (by decide)))
    (statement_state slots wires bits serialized run)
  simpa only [unpack, get_ofFn, Fin.val_castLE] using e


def packBytes : (n : ℕ) → (Fin n → BitVec 8) → BitVec (n*8)
  | 0, _ => 0
  | n+1, b => (BitVec.append (packBytes n (fun j => b j.succ)) (b 0)).cast (by omega)

private theorem packBytes_byte (n : ℕ) (b : Fin n → BitVec 8) (j : Fin n) :
    (packBytes n b).extractLsb' (8*j.val) 8 = b j := by
  induction n with
  | zero => exact Fin.elim0 j
  | succ n ih =>
    refine Fin.cases ?_ (fun i => ?_) j
    · rw [packBytes, BitVec.extractLsb'_cast]
      exact BitVec.extractLsb'_append_eq_right
    · rw [packBytes, BitVec.extractLsb'_cast]
      have bound : 8 ≤ 8*i.succ.val := by rw [Fin.val_succ]; omega
      have slice := BitVec.extractLsb'_append_eq_of_le (xhi := packBytes n (fun j => b j.succ))
        (xlo := b 0) (len := 8) bound
      refine slice.trans ?_
      have offset : 8*i.succ.val-8 = 8*i.val := by rw [Fin.val_succ]; omega
      rw [offset]
      exact ih _ i

/-- Keccak's internal state has 25 little-endian 64-bit lanes. -/
def packLanes (s : ByteState) (i : Fin 25) : BitVec 64 :=
  packBytes 8 fun j => s.get ⟨8*i.val+j.val, by have := i.isLt; have := j.isLt; omega⟩

def unpackLanes (s : Fin 25 → BitVec 64) : ByteState :=
  Vector.ofFn fun i : Fin 200 =>
    (s ⟨i.val/8, by have := i.isLt; omega⟩).extractLsb' (8*(i.val%8)) 8

theorem unpack_pack_lanes (s : ByteState) : unpackLanes (packLanes s) = s := by
  apply Vector.ext
  intro index bound
  let i : Fin 200 := ⟨index, bound⟩
  let l : Fin 25 := ⟨i.val/8, by have := i.isLt; omega⟩
  let b : Fin 8 := ⟨i.val%8, by omega⟩
  let lane (j : Fin 8) := s.get ⟨8*l.val+j.val, by have := l.isLt; have := j.isLt; omega⟩
  rw [unpackLanes, Vector.getElem_ofFn]
  change (packBytes 8 lane).extractLsb' (8*b.val) 8 = s.get i
  rw [packBytes_byte]
  exact congrArg s.get (Fin.ext (by dsimp [l,b]; omega))

/-- Instantiate the byte-state permutation with VCVio's executable
Keccak-f[1600]. Correctness of the circuit's permutation AIR relative to
this specification is a separate premise of the absorb theorem. -/
def keccakPermutation (s : ByteState) : ByteState :=
  let out := VCVio.Algorithms.Keccak.f1600 (Array.ofFn fun i => UInt64.ofBitVec (packLanes s i))
  unpackLanes (fun i => out[i.val]!.toBitVec)

/-- The byte-level sponge with the given 1600-bit permutation, returning
exactly the first 32 bytes of its last state. -/
def referenceHash (permutation : ByteState → ByteState) : Hash := fun message =>
  let last := byteRun message permutation (message.length/136+1)
  fun j => (last.get (j.castLE (by decide))).toFin

/-- K exposes the first sixteen little-endian limbs of the byte sponge on
the same preimage as the pool. W and R have to preserve this output vector. -/
theorem statement_digest {n : ℕ} (slots : Fin n → Slot)
    (wires : Fin (152*n) → Limb) (bits : Fin n → Fin 76 → KStatement.Bits 31)
    (serialized : ∀ s j, KStatement.WordGates (slots s j) (bits s j)
      (KStatement.piecesAt wires s j))
    {permutation : ByteState → ByteState} {states : ℕ → LimbState}
    (run : Run wires permutation states) (j : Fin 16) :
    (states (blocks n) (j.castLE (by decide))).toNat =
      limbs (referenceHash permutation (encode slots)) j := by
  let lo : Fin 32 := ⟨2*j.val, by omega⟩
  let hi : Fin 32 := ⟨2*j.val+1, by omega⟩
  have lowEq := congrArg BitVec.toNat (statement_digest_bytes slots wires bits serialized run lo)
  have highEq := congrArg BitVec.toNat (statement_digest_bytes slots wires bits serialized run hi)
  have loIndex : (⟨lo.val/2, by have := lo.isLt; omega⟩ : Fin 100) = j.castLE (by decide) :=
    Fin.ext (by dsimp [lo]; omega)
  have hiIndex : (⟨hi.val/2, by have := hi.isLt; omega⟩ : Fin 100) = j.castLE (by decide) :=
    Fin.ext (by dsimp [hi]; omega)
  have lowOffset : lo.val%2 = 0 := by dsimp [lo]; omega
  have highOffset : hi.val%2 = 1 := by dsimp [hi]; omega
  simp only [loIndex, hiIndex, byteOf, lowOffset, highOffset, Nat.mul_zero, Nat.mul_one,
    BitVec.extractLsb', BitVec.toNat_ofNat, Nat.shiftRight_eq_div_pow] at lowEq highEq
  change (states _ _).toNat =
    (referenceHash permutation (encode slots) lo).val +
      256*(referenceHash permutation (encode slots) hi).val
  simp only [referenceHash, show (encode slots).length = 304*n by simp [encode], ← block_count]
  change _ = ((byteRun (encode slots) permutation (blocks n)).get (lo.castLE (by decide))).toNat +
    256*((byteRun (encode slots) permutation (blocks n)).get (hi.castLE (by decide))).toNat
  rw [← lowEq, ← highEq]
  have bound := (states (blocks n) (j.castLE (by decide))).isLt
  omega

/-- If the pool compares against K's exported limbs, every canonical packed
prefix value equals the corresponding slot and lane in K or the two
settlement preimages collide under the reference sponge. -/
theorem packed_binding {n m : ℕ} (hn : n ≤ m) (slots : Fin m → Slot)
    (wires : Fin (152*m) → Limb) (bits : Fin m → Fin 76 → KStatement.Bits 31)
    (serialized : ∀ s j, KStatement.WordGates (slots s j) (bits s j)
      (KStatement.piecesAt wires s j))
    {permutation : ByteState → ByteState} {states : ℕ → LimbState}
    (run : Run wires permutation states)
    (raw : Fin (304*n) → Byte) (canon : ∀ s j, (readWord raw s j).val < KoalaBear.fieldSize)
    (padding : List Byte)
    (accepted : ∀ j, limbs (referenceHash permutation (List.ofFn raw ++ padding)) j =
      (states (blocks m) (j.castLE (by decide))).toNat) :
    (∀ s j, decode raw s j = slots (Fin.castLE hn s) j) ∨
    (List.ofFn raw ++ padding ≠ encode slots ∧
      referenceHash permutation (List.ofFn raw ++ padding) = referenceHash permutation (encode slots)) := by
  apply BatchStatement.packed_binding hn raw canon slots padding
  funext j
  exact (accepted j).trans (statement_digest slots wires bits serialized run j)

end SealStark.KAbsorb
