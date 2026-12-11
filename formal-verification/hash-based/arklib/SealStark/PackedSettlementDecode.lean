module

public import SealStark.BatchStatement

/-! Refine the four-at-a-time byte swaps in BatchSettlement._decode to the
canonical words used by the statement binding theorem. -/

@[expose] public section

namespace SealStark.PackedSettlementDecode

open CalldataField

def swap (w : U256) : U256 :=
  stage 16 0x0000ffff0000ffff0000ffff0000ffff
    (stage 8 0x00ff00ff00ff00ff00ff00ff00ff00ff (w >>> 128))

def lane (i : Fin 4) (w : U256) : U256 :=
  let x := swap w >>> (32*(3-i.val))
  if i.val = 0 then x else x &&& 0xffffffff

private theorem shift_left_half (x mask : U256) (k : ℕ) (fits : k ≤ 128)
    (mid : ∀ i : Fin k, mask.getLsbD ((128-k)+i.val) = false)
    (top : ∀ i : Fin k, mask.getLsbD ((256-k)+i.val) = false) :
    (((x >>> 128) &&& (mask >>> 128)) <<< k) = (((x &&& mask) <<< k) >>> 128) := by
  apply BitVec.eq_of_getLsbD_eq
  intro i bound
  simp only [BitVec.getLsbD_ushiftRight, BitVec.getLsbD_shiftLeft, BitVec.getLsbD_and]
  have above : ¬ 128+i < k := by omega
  by_cases small : i < k
  · have mask_zero : mask.getLsbD (128+i-k) = false := by
      simpa only [show 128-k+i = 128+i-k by omega] using mid ⟨i, small⟩
    simp [small, above, mask_zero]
  · have addr : 128+(i-k) = 128+i-k := by omega
    rw [addr]
    by_cases high : 128+i < 256
    · simp [bound, small, high, above]
    · by_cases out : 256 ≤ 128+i-k
      · rw [BitVec.getLsbD_of_ge mask _ out]
        simp [high]
      · have off : i-128 < k := by omega
        have mask_zero : mask.getLsbD (128+i-k) = false := by
          have location : 256-k+(i-128) = 128+i-k := by omega
          simpa only [location] using top ⟨i-128, off⟩
        simp [high, mask_zero]

private theorem stage_half (x mask : U256) (k : ℕ) (fits : k ≤ 128)
    (mid : ∀ i : Fin k, mask.getLsbD ((128-k)+i.val) = false)
    (top : ∀ i : Fin k, mask.getLsbD ((256-k)+i.val) = false) :
    stage k (mask >>> 128) (x >>> 128) = stage k mask x >>> 128 := by
  unfold stage
  rw [BitVec.ushiftRight_or_distrib, shift_left_half x mask k fits mid top,
    BitVec.ushiftRight_and_distrib, ← BitVec.shiftRight_add, ← BitVec.shiftRight_add,
    Nat.add_comm 128 k]

private def mask8 : U256 := 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff
private def mask16 : U256 := 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff

private theorem swap_half (w : U256) : swap w = VerifierMul.swapWord w >>> 128 := by
  change stage 16 (mask16 >>> 128) (stage 8 (mask8 >>> 128) (w >>> 128)) =
    stage 16 mask16 (stage 8 mask8 w) >>> 128
  rw [stage_half w mask8 8 (by decide) (by decide) (by decide),
    stage_half (stage 8 mask8 w) mask16 16 (by decide) (by decide) (by decide)]

theorem lane_eq (w : U256) (i : Fin 4) :
    lane i w = little32 w (Fin.castAdd 4 i) := by
  rw [← swap_lanes]
  unfold lane
  simp only [swap_half, ← BitVec.shiftRight_add]
  have off : 128+32*(3-i.val) = 32*(7-(Fin.castAdd 4 i).val) := by
    simp only [Fin.val_castAdd]
    omega
  rw [off]
  by_cases first : i.val = 0
  · obtain rfl : i = 0 := Fin.ext first
    exact CalldataField.first_lane _
  · simp only [ite_eq_right first, lane32]

def column (group : Fin 19) (i : Fin 4) : Fin 76 :=
  ⟨4*group.val+i.val, by omega⟩

def read {n : ℕ} (data : List Byte) (slot : Fin n) (group : Fin 19) (i : Fin 4) : U256 :=
  lane i (calldataLoad data (word (304*slot.val+16*group.val)))

private theorem readAt {n : ℕ} (data : List Byte) (slot : Fin n)
    (group : Fin 19) (i : Fin 4) (fits : 304*n < 2^256) :
    read data slot group i = u32At data (304*slot.val+4*(column group i).val) := by
  let a := 304*slot.val+16*group.val
  have pos : a < 304*n := by
    have hg := group.isLt
    have hs := slot.isLt
    dsimp only [a]
    omega
  have offset : (word a).toNat = a := Nat.mod_eq_of_lt (pos.trans fits)
  have addr : a + 4*(Fin.castAdd 4 i).val = 304*slot.val+4*(column group i).val := by
    simp only [a, Fin.val_castAdd, column]
    omega
  unfold read
  rw [lane_eq, little_load]
  exact congrArg (u32At data) ((congrArg (· + 4*(Fin.castAdd 4 i).val) offset).trans addr)

private theorem u32At_raw {n : ℕ} (raw : Fin (304*n) → Byte)
    (suffix : List Byte) (slot : Fin n) (j : Fin 76) :
    u32At (List.ofFn raw ++ suffix) (304*slot.val+4*j.val) =
      word (BatchStatement.readWord raw slot j).val := by
  let addr := 304*slot.val+4*j.val
  have fits (b : Fin 4) : addr+b.val < 304*n := by
    have hs := slot.isLt
    have hj := j.isLt
    have hb := b.isLt
    dsimp only [addr]
    omega
  have bytes (b : Fin 4) :
      (List.ofFn raw ++ suffix)[addr+b.val]?.getD 0 = raw ⟨addr+b.val, fits b⟩ := by
    rw [List.getElem?_append_left (by simpa only [List.length_ofFn] using fits b)]
    simp only [List.getElem?_ofFn, dite_eq_left (fits b), Option.getD_some]
  unfold u32At BatchStatement.readWord
  rw [assemble_eq]
  exact congrArg (fun f : Fin 4 → Byte => word (finFunctionFinEquiv f).val) (funext bytes)

private theorem wordNat (x : Fin (256^4)) : (word x.val).toNat = x.val := by
  have bounds : 2^(8*4) ≤ 2^256 := Nat.pow_le_pow_right Nat.zero_lt_two (by decide)
  rw [pow_mul] at bounds
  exact Nat.mod_eq_of_lt (x.isLt.trans_le bounds)

/-- For each group and lane, the EVM byte reader recovers the exact packed
Montgomery word. Calldata after the row cannot change the recovered word.
The address bound mirrors the EVM's calldata length bound. -/
theorem read_eq {n : ℕ} (raw : Fin (304*n) → Byte) (suffix : List Byte)
    (slot : Fin n) (group : Fin 19) (i : Fin 4)
    (fits : 304*n < 2^256) :
    (read (List.ofFn raw ++ suffix) slot group i).toNat =
      (BatchStatement.readWord raw slot (column group i)).val := by
  have eq := (readAt (List.ofFn raw ++ suffix) slot group i fits).trans
    (u32At_raw raw suffix slot (column group i))
  exact (congrArg (fun x : U256 => x.toNat) eq).trans (wordNat _)

private theorem mulmodVal (x : U256) :
    (YulWord.mulmod x 1057030144 2130706433).toNat = (fromMonty x.toNat).val := by
  change (word _).toNat = _
  rw [BitVec.toNat_ofNat]
  exact Nat.mod_eq_of_lt (Nat.mod_lt _ (by decide : 0 < KoalaBear.fieldSize) |>.trans (by decide))

/-- The same word drives the canonicality test and the Montgomery reduction
in the store. This describes each of the 76 values forwarded to the pool. -/
theorem decoded {n : ℕ} (raw : Fin (304*n) → Byte) (suffix : List Byte) (slot : Fin n)
    (group : Fin 19) (i : Fin 4) (fits : 304*n < 2^256) :
    ((read (List.ofFn raw ++ suffix) slot group i).toNat < KoalaBear.fieldSize ↔
      (BatchStatement.readWord raw slot (column group i)).val < KoalaBear.fieldSize) ∧
    (YulWord.mulmod (read (List.ofFn raw ++ suffix) slot group i) 1057030144 2130706433).toNat =
      (BatchStatement.decode raw slot (column group i)).val := by
  have same := read_eq raw suffix slot group i fits
  exact ⟨iff_of_eq (congrArg (· < KoalaBear.fieldSize) same),
    (mulmodVal _).trans (congrArg (fun k => (fromMonty k).val) same)⟩

def groupOf (j : Fin 76) : Fin 19 := ⟨j.val/4, by omega⟩
def laneOf (j : Fin 76) : Fin 4 := ⟨j.val%4, by omega⟩

theorem column_at (j : Fin 76) : column (groupOf j) (laneOf j) = j := by
  apply Fin.ext
  exact Nat.div_add_mod _ _

/-- If all loop guards pass, every canonical-model input word is in range. -/
theorem canonical_of_checked {n : ℕ} (raw : Fin (304*n) → Byte)
    (suffix : List Byte) (fits : 304*n < 2^256)
    (checked : ∀ (s : Fin n) g i, (read (List.ofFn raw ++ suffix) s g i).toNat < KoalaBear.fieldSize) :
    ∀ s j, (BatchStatement.readWord raw s j).val < KoalaBear.fieldSize := by
  intro s j
  simpa only [column_at] using
    (decoded raw suffix s (groupOf j) (laneOf j) fits).1.mp (checked s (groupOf j) (laneOf j))

end SealStark.PackedSettlementDecode
