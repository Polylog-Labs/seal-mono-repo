module

public import SealStark.RootFoldBytes

/-! Serialization of the running Montgomery value into the root FRI leaf.
The constructor copies the siblings before the selected slot, stores one EVM
word, then copies the remaining siblings over the last twelve store bytes. -/

@[expose] public section

namespace SealStark.RootRowWrite

open PackedProduct (Coeffs packWords pack_words)
open CalldataField VerifierMul KoalaBear KeccakSampling RootQueryRows
open SealPool OpeningBinding

private abbrev readLane (i : Fin 5) (e : U256) :=
  little32 (rootStore e) ⟨i.val,by omega⟩

private def part (k off : ℕ) (x : U256) := ((x >>> k) &&& 0x7ffffffffffff) <<< off
private def high (x : U256) := ((x &&& 0x7ffffffffffff) <<< 224) ||| part 51 192 x ||| part 102 160 x
private def low (x : U256) := part 153 128 x ||| ((x >>> 204) <<< 96)

private theorem store_as : rootStore = fun x => swapWord (high x ||| low x) := rfl

private theorem part_or (k off : ℕ) : Distributes (part k off) :=
  shiftL_or _ off (mask_or _ _ (shiftR_or _ k identity_or))

private theorem high_or : Distributes high :=
  both_or _ _ (both_or _ _ (shiftL_or _ 224 (mask_or _ _ identity_or)) (part_or 51 192)) (part_or 102 160)

private theorem low_or : Distributes low :=
  both_or _ _ (part_or 153 128) (shiftL_or _ 96 (shiftR_or _ 204 identity_or))

private theorem store_or : Distributes rootStore := by
  rw [store_as]
  exact compose_or swapWord (fun x => high x ||| low x) swap_distrib (both_or high low high_or low_or)

private theorem read_or (i : Fin 5) : Distributes (readLane i) := by
  intro x y
  unfold readLane
  exact (congrArg (fun t => little32 t ⟨i.val,by omega⟩) (store_or x y)).trans
    (little_distrib ⟨i.val,by omega⟩ (rootStore x) (rootStore y))

set_option maxRecDepth 8192 in
set_option maxHeartbeats 2400000 in
private theorem single : ∀ (i j : Fin 5) (k : Fin 32),
    readLane i (word (2^k.val) <<< (51*j.val)) = if i = j then word (2^k.val) else 0 := by
  decide

private theorem contribution (i j : Fin 5) (x : Fin fieldSize) :
    readLane i (word x.val <<< (51*j.val)) = if i = j then word x.val else 0 := by
  apply bits_ext_below 32 (fun v => readLane i (v <<< (51*j.val)))
    (fun v => if i = j then v else 0)
  · exact compose_or _ _ (read_or _) (shiftL_or _ _ identity_or)
  · by_cases eq : i = j <;> simp [eq,Distributes]
  · have zero : ∀ i j : Fin 5, readLane i ((0 : U256) <<< (51*j.val)) =
        (if i = j then (0 : U256) else 0) := by decide
    exact zero i j
  · exact single i j
  · exact x.isLt.trans_le (by decide)

/-- All five Montgomery residues round-trip in the 20 bytes consumed by the
raw fold, for every canonical packed extension element. -/
theorem serialize (a : Coeffs) (i : Fin 5) :
    little32 (rootStore (word (pack a))) ⟨i.val,by omega⟩ = word (a i).val := by
  change readLane i (PackedProduct.word (pack a)) = _
  rw [pack_words]
  have h (j : Fin 5) := contribution i j (a j)
  have h0 : readLane i (word (a 0).val) = if i = 0 then word (a 0).val else 0 := by
    simpa only [Fin.val_zero,Nat.mul_zero,BitVec.shiftLeft_zero] using h 0
  have join (x y : U256) : readLane i (x ||| y) = readLane i x ||| readLane i y := read_or i x y
  simp only [packWords,join]
  change readLane i (word (a 0).val) ||| readLane i (word (a 1).val <<< (51*(1:Fin 5).val)) |||
    readLane i (word (a 2).val <<< (51*(2:Fin 5).val)) |||
    readLane i (word (a 3).val <<< (51*(3:Fin 5).val)) |||
    readLane i (word (a 4).val <<< (51*(4:Fin 5).val)) = _
  rw [h0,h 1,h 2,h 3,h 4]
  fin_cases i <;> simp

def monty (x : Fin fieldSize) : Fin fieldSize :=
  ⟨x.val * 33554430 % fieldSize, Nat.mod_lt _ (by decide)⟩

/-- The initial DEEP value goes through the generated to_monty routine before
being inserted. All five products are canonical Montgomery residues. -/
theorem to_monty (a : Coeffs) :
    rootToMonty (word (pack a)) = word (pack (fun i => monty (a i))) := by
  let m (x : U256) := YulWord.mulmod x 33554430 2130706433
  have mul (x : Fin fieldSize) : m (PackedProduct.word x.val) = PackedProduct.word (monty x).val := by
    simp only [m,YulWord.mulmod,show (2130706433 : U256) ≠ 0 by decide,ite_false,
      PackedProduct.word,BitVec.toNat_ofNat,Nat.mod_eq_of_lt (x.isLt.trans_le (by decide : fieldSize ≤ 2^256))]
    rfl
  let x := PackedProduct.word (pack a)
  have low : (x &&& 0x7ffffffffffff) = PackedProduct.word (a 0).val := by
    simpa only [PackedProduct.slice,Fin.val_zero,Nat.mul_zero,BitVec.ushiftRight_zero] using
      PackedProduct.slice_pack a 0
  change packWords (m (x &&& 0x7ffffffffffff)) (m (PackedProduct.slice x 1))
    (m (PackedProduct.slice x 2)) (m (PackedProduct.slice x 3)) (m (x >>> 204)) =
      PackedProduct.word _
  rw [low]
  dsimp only [x]
  rw [PackedProduct.slice_pack,PackedProduct.slice_pack,PackedProduct.slice_pack,PackedProduct.packed_top,
    pack_words]
  simp only [mul]

private theorem from_to_monty (x : Fin fieldSize) : fromMonty (monty x).val = x := by
  apply Fin.ext
  change (x.val*33554430 % fieldSize)*1057030144 % fieldSize = x.val
  rw [Nat.mod_mul_mod,Nat.mul_assoc,← Nat.mul_mod_mod,
    show 33554430*1057030144 % fieldSize = 1 by decide, Nat.mul_one, Nat.mod_eq_of_lt x.isLt]

abbrev Memory := ℕ → UInt8
def copyBytes (old src : Memory) (dst off len : ℕ) : Memory := fun j =>
  if dst ≤ j ∧ j < dst+len then src (off+(j-dst)) else old j

def storeBytes (e : U256) : Memory := fun j =>
  (byteAt (rootStore e) (Fin.ofNat 32 j)).toNat.toUInt8

/-- The three ordered memory writes, with addresses relative to M_ROW and sp.
The original memory and omitted-sibling calldata may contain arbitrary bytes. -/
def rebuild {n : ℕ} (p : Fin n) (old siblings : Memory) (e : U256) : Memory :=
  let start := 20*p.val
  let front := copyBytes old siblings 0 0 start
  let stored := copyBytes front (storeBytes e) start 0 32
  copyBytes stored siblings (start+20) start (20*(n-1-p.val))

/-- Each hashed byte belongs to its original sibling or to the twenty-byte
current element. The suffix restores all overwritten sibling bytes. -/
theorem byte_at {n : ℕ} (p i : Fin n) (k : Fin 20) (old src : Memory) (e : U256) :
    rebuild p old src e (20*i.val+k.val) =
      if i.val < p.val then src (20*i.val+k.val)
      else if i = p then storeBytes e k.val else src (20*(i.val-1)+k.val) := by
  have hp := p.isLt
  have hi := i.isLt
  have hk := k.isLt
  by_cases before : i.val < p.val
  · simp [rebuild,copyBytes,before,show 20*i.val+k.val < 20*p.val by omega,
      show ¬ 20*p.val ≤ 20*i.val+k.val by omega,
      show ¬ 20*p.val+20 ≤ 20*i.val+k.val by omega]
  by_cases same : i = p
  · subst i
    simp [rebuild,copyBytes,show ¬ 20*p.val+20 ≤ 20*p.val+k.val by omega,
      show 20*p.val+k.val < 20*p.val+32 by omega]
  have after : p.val < i.val := by
    have distinct : i.val ≠ p.val := fun e => same (Fin.ext e)
    omega
  simp only [rebuild,copyBytes,ite_eq_left (show 20*p.val+20 ≤ 20*i.val+k.val ∧
    20*i.val+k.val < 20*p.val+20+20*(n-1-p.val) by omega),before,same,ite_false]
  congr 1
  omega

def leaf {n : ℕ} (p : Fin n) (old src : Memory) (e : U256) : Bytes :=
  List.ofFn fun j : Fin (20*n) => rebuild p old src e j.val

private theorem stored_byte (x : U256) (k : Fin 32) :
    word (byteAt x k).toNat.toUInt8.toNat = byteAt x k := by
  have h : (byteAt x k).toNat < 256 := by
    simp only [byteAt, BitVec.toNat_and]
    exact lt_of_le_of_lt Nat.and_le_right (by decide)
  change word ((byteAt x k).toNat % 256) = byteAt x k
  rw [Nat.mod_eq_of_lt h]
  simp only [word,BitVec.ofNat_toNat,BitVec.setWidth_eq]

/-- Reading a little-endian coefficient from the selected slot of the hashed
leaf recovers that coefficient of the running value, at any slot position. -/
theorem selected {n : ℕ} (p : Fin n) (old src : Memory) (a : Coeffs) (j : Fin 5) :
    u32At ((leaf p old src (word (pack a))).map UInt8.toFin) (20*p.val+4*j.val) =
      word (a j).val := by
  rw [← serialize a j]
  apply congrArg assembleLE
  funext k
  let q : Fin 20 := ⟨4*j.val+k.val,by omega⟩
  have bound : 20*p.val+q.val < 20*n := by have := p.isLt; have := q.isLt; omega
  have h := byte_at p p q old src (word (pack a))
  simp only [lt_irrefl,ite_false,ite_true] at h
  simp only [List.getElem?_map,leaf,List.getElem?_ofFn]
  simp only [Nat.add_assoc, show 4*j.val+k.val = q.val from rfl, bound, dite_true,
    Option.map_some, Option.getD_some,h]
  have idx : Fin.ofNat 32 q.val = (⟨q.val,by omega⟩ : Fin 32) :=
    Fin.ext (Nat.mod_eq_of_lt (by omega))
  have val (x : UInt8) : x.toFin.val = x.toNat := rfl
  simpa only [storeBytes,idx,val] using stored_byte (rootStore (word (pack a))) ⟨q.val,by omega⟩

/-- At the initial fold, decoding the verifier's serialized Montgomery limb
recovers the original DEEP coefficient, independent of calldata siblings. -/
theorem initial {n : ℕ} (p : Fin n) (old src : Memory) (a : Coeffs) (j : Fin 5) :
    fromMonty (u32At ((leaf p old src (rootToMonty (word (pack a)))).map UInt8.toFin)
      (20*p.val+4*j.val)).toNat = a j := by
  rw [to_monty, selected]
  simp only [word,BitVec.toNat_ofNat,Nat.mod_eq_of_lt ((monty (a j)).isLt.trans_le
    (by decide : fieldSize ≤ 2^256)),from_to_monty]

/-- MSTORE may extend past the hashed leaf in the final slot. The 32 bytes
it writes are disjoint from the M_BW weights used by the subsequent fold. -/
theorem store_end (r : RootQueryRows.Round) (w : Fin (2^32)) :
    RootFoldBytes.rowBase + 20*(position w r).val + 32 ≤ VerifierMul.rootWeightsBase := by
  have h := (position w r).isLt
  have : 2^arity r ≤ 8 := by fin_cases r <;> decide
  unfold RootFoldBytes.rowBase VerifierMul.rootRowBase VerifierMul.rootWeightsBase
  omega

/-- Connect the byte slice used for Keccak to the memory load supplied to
fold2_raw. The surrounding memory is arbitrary, including beyond the leaf. -/
theorem fold_reads_current (r : RootQueryRows.Round) (p : Fin (2^arity r))
    (mem : RootFoldBytes.Memory) (old src : Memory) (a : Coeffs) (j : Fin 5)
    (image : RootFoldBytes.bytes mem r = leaf p old src (word (pack a))) :
    little32 (RootFoldBytes.load mem (word (RootFoldBytes.rowBase+20*p.val))) ⟨j.val,by omega⟩ =
      word (a j).val := by
  have ar : 2^arity r ≤ 8 := by fin_cases r <;> decide
  have hp := p.isLt
  have ptr : RootFoldBytes.rowBase+20*p.val < 2^256 := by unfold RootFoldBytes.rowBase VerifierMul.rootRowBase; omega
  rw [← selected p old src a j, ← image]
  simp only [RootFoldBytes.load,little_load,word,BitVec.toNat_ofNat,Nat.mod_eq_of_lt ptr]
  apply congrArg assembleLE
  funext k
  have inside : 20*p.val+4*j.val+k.val < RootFoldBytes.length r := by
    unfold RootFoldBytes.length
    omega
  simp only [RootFoldBytes.bytes,List.getElem?_map,List.getElem?_ofFn,inside,dite_true,
    Option.map_some,Option.getD_some,← Nat.add_assoc]
  cases mem[RootFoldBytes.rowBase+20*p.val+4*j.val+k.val]? <;> rfl

/-- Rows at the positions selected by the settlement queries. -/
def leaves (w : Draws) (old src : RootQueryRows.Round → RootQueryRows.Query → Memory)
    (a : RootQueryRows.Round → RootQueryRows.Query → Coeffs) (r : RootQueryRows.Round) (q : RootQueryRows.Query) :=
  leaf (position (w q) r) (old r q) (src r q) (word (pack (a r q)))

/-- Two accepted FRI suffixes that carry different canonical extension
values into the same slot of the same committed row give a hash collision. -/
theorem binding {w₁ w₂ : Draws} {hash roots₁ roots₂ s₁ s₂}
    {old₁ old₂ src₁ src₂ a₁ a₂}
    (ok₁ : verifyFri w₁ hash (leaves w₁ old₁ src₁ a₁) roots₁ s₁)
    (ok₂ : verifyFri w₂ hash (leaves w₂ old₂ src₂ a₂) roots₂ s₂)
    (r : RootQueryRows.Round) (q₁ q₂ : RootQueryRows.Query) (sameRoot : roots₁ r = roots₂ r)
    (sameRow : row (w₁ q₁) r = row (w₂ q₂) r)
    (sameSlot : position (w₁ q₁) r = position (w₂ q₂) r) (diff : a₁ r q₁ ≠ a₂ r q₂) :
    ∃ x y, x ≠ y ∧ hash x = hash y := by
  apply RootQueryRows.binding ok₁ ok₂ r q₁ q₂ sameRoot sameRow
  intro eq
  apply diff
  funext j
  have value := congrArg (fun bs : Bytes => u32At (bs.map UInt8.toFin)
    (20*(position (w₁ q₁) r).val+4*j.val)) eq
  unfold leaves at value
  rw [selected, sameSlot, selected] at value
  have fits (z : Fin fieldSize) : z.val < 2^256 := z.isLt.trans_le (by decide)
  apply Fin.ext
  simpa only [word,BitVec.toNat_ofNat,Nat.mod_eq_of_lt (fits _)] using congrArg BitVec.toNat value

end SealStark.RootRowWrite
