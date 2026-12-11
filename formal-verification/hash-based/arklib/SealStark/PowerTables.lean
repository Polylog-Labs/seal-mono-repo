module

public import SealStark.AgreementQueries

/-! Connect the generated direct-verifier power tables and their parsed Yul
lookup routines to the KoalaBear root used by the opening and soundness proofs. -/

@[expose] public section

namespace SealStark.PowerTables

open CalldataField VerifierMul QueryDomain KoalaDomains KoalaBear

abbrev radix := 2^32

/-- Digit i of the table, in its physical order. Each digit was read as four
big-endian bytes of the generated runtime code after its leading STOP. -/
def entry (d : ℕ) : ℕ → ℕ
  | 0 => d % radix
  | n+1 => entry (d / radix) n

private def encode (n a step : ℕ) : ℕ :=
  match n with
  | 0 => 0
  | k+1 => a + radix * encode k ((a*step) % fieldSize) step

private theorem entry_encode {n i : ℕ} (a step : KoalaBear.Field) (hi : i < n) :
    entry (encode n a.val step.val) i = (a*step^i).val := by
  induction i generalizing n a with
  | zero =>
    cases n with
    | zero => omega
    | succ n =>
      have small := (ZMod.val_lt a).trans (by decide : fieldSize < radix)
      simp [entry,encode, Nat.add_mul_mod_self_left, Nat.mod_eq_of_lt small]
  | succ i ih =>
    cases n with
    | zero => omega
    | succ n =>
      have small := (ZMod.val_lt a).trans (by decide : fieldSize < radix)
      simp only [entry,encode, Nat.add_mul_div_left _ _ (by decide : 0 < radix),
        Nat.div_eq_of_lt small, zero_add, ← ZMod.val_mul]
      rw [ih (a := a*step) (by omega), pow_succ']
      simp only [mul_assoc]

def generator (c : Bool) : KoalaBear.Field := root (client c).ldeLog

def stride (high : Bool) : ℕ := if high then 1024 else 1

set_option maxRecDepth 65536 in
set_option maxHeartbeats 1600000 in
private theorem bytes_eq (c high : Bool) : (powerTable c high).digits =
    encode (powerRows c high) (1 : KoalaBear.Field).val (generator c ^ stride high).val := by
  cases c <;> cases high <;> rfl

/-- Every generated table entry for both circuits is the canonical KoalaBear
encoding of the required root power, including all high-table exponents. -/
theorem stored (c high : Bool) (i : ℕ) (hi : i < powerRows c high) :
    entry (powerTable c high).digits i = (generator c ^ (stride high*i)).val := by
  rw [bytes_eq, entry_encode _ _ hi, one_mul, pow_mul]

abbrev Load := U256 → U256

/-- MLOAD at an aligned table entry starts with the four copied runtime bytes.
Its remaining 28 bytes are unrestricted, including at the end of a table. -/
def Copied (c : Bool) (load : Load) : Prop :=
  ∀ h i, i < powerRows c h →
    (load (word (memoryBase c + powerOffset c h + 4*i))).toNat >>> 224 = entry (powerTable c h).digits i

abbrev Cell := Fin radix

theorem entry_lt (d i : ℕ) : entry d i < radix := by
  induction i generalizing d with
  | zero => exact Nat.mod_lt _ (by decide)
  | succ i ih => exact ih _

/-- Absolute four-byte slot of the first table entry. Both byte ranges are
aligned in the memory area filled by EXTCODECOPY. -/
def start (c h : Bool) := (memoryBase c + powerOffset c h)/4

/-- Install the two literal tables in their actual memory slots. The caller
supplies every other four-byte cell of memory. -/
def cells (c : Bool) (other : ℕ → Cell) (j : ℕ) : Cell :=
  if start c false ≤ j ∧ j < start c false + powerRows c false then
    ⟨entry (powerTable c false).digits (j-start c false), entry_lt ..⟩
  else if start c true ≤ j ∧ j < start c true + powerRows c true then
    ⟨entry (powerTable c true).digits (j-start c true), entry_lt ..⟩
  else other j

private theorem cells_eq (c h : Bool) (other : ℕ → Cell) (i : ℕ) (hi : i < powerRows c h) :
    (cells c other (start c h+i)).val = entry (powerTable c h).digits i := by
  have adj : start c false + powerRows c false = start c true := by cases c <;> decide
  cases h
  · simp [cells,hi]
  · have disjoint : ¬ (start c false ≤ start c true+i ∧ start c true+i < start c false+powerRows c false) := by omega
    simp [cells,disjoint,hi]

/-- Big-endian concatenation of n consecutive u32 cells. -/
def bigEndian (mem : ℕ → Cell) (j : ℕ) : ℕ → ℕ
  | 0 => 0
  | n+1 => (mem j).val * radix^n + bigEndian mem (j+1) n

private theorem bigEndian_lt (mem : ℕ → Cell) (j n : ℕ) : bigEndian mem j n < radix^n := by
  induction n generalizing j with
  | zero => simp [bigEndian]
  | succ n ih =>
    rw [bigEndian,pow_succ']
    calc
      _ < (mem j).val * radix^n + radix^n := Nat.add_lt_add_left (ih _) _
      _ = ((mem j).val+1) * radix^n := (Nat.succ_mul ..).symm
      _ ≤ _ := Nat.mul_le_mul_right _ (mem j).isLt

/-- MLOAD at aligned addresses, combining eight physical big-endian cells. -/
def alignedLoad (mem : ℕ → Cell) (addr : U256) : U256 := word (bigEndian mem (addr.toNat/4) 8)

theorem literal_copied (c : Bool) (other : ℕ → Cell) :
    Copied c (alignedLoad (cells c other)) := by
  intro h i hi
  let a := memoryBase c + powerOffset c h + 4*i
  have small : a < 2^256 := by
    dsimp [a]
    cases c <;> cases h <;> simp [powerRows, memoryBase, powerOffset] at * <;> omega
  have slot : a/4 = start c h + i := by
    dsimp [a,start]
    omega
  change (word (bigEndian _ ((word a).toNat/4) 8)).toNat >>> 224 = _
  rw [BitVec.toNat_ofNat,Nat.mod_eq_of_lt (by exact bigEndian_lt _ _ 8 : _ < 2^256),
    BitVec.toNat_ofNat,Nat.mod_eq_of_lt small,slot, Nat.shiftRight_eq_div_pow]
  change ((cells c other (start c h+i)).val * 2^224 + bigEndian _ _ 7) / 2^224 = _
  rw [Nat.mul_comm _ (2^224), Nat.add_comm, Nat.add_mul_div_left _ _ (by decide),
    Nat.div_eq_of_lt (show bigEndian (cells c other) (start c h+i+1) 7 < 2^224 from bigEndian_lt _ _ 7), zero_add, cells_eq c h other i hi]

def read (c : Bool) (load : Load) (off i : U256) : U256 :=
  tableRead off i (word (memoryBase c)) load

private theorem address (c h : Bool) (i : ℕ) :
    word (memoryBase c) + word (powerOffset c h) + (word i <<< 2) =
    word (memoryBase c + powerOffset c h + 4*i) := by
  rw [BitVec.shiftLeft_eq_mul_twoPow]
  change _ + word i * word 4 = _
  rw [← BitVec.ofNat_add, ← BitVec.ofNat_mul, ← BitVec.ofNat_add, Nat.mul_comm i 4]

theorem read_eq (c : Bool) (load : Load) (copied : Copied c load) (h : Bool)
    (i : ℕ) (hi : i < powerRows c h) :
    read c load (word (powerOffset c h)) (word i) = word (generator c ^ (stride h*i)).val := by
  change load (word (memoryBase c) + word (powerOffset c h) + (word i <<< 2)) >>> 224 = _
  rw [address]
  apply BitVec.eq_of_toNat_eq
  have small := (ZMod.val_lt (generator c ^ (stride h*i))).trans (by decide : fieldSize < 2^256)
  rw [BitVec.toNat_ushiftRight, copied h i hi, stored c h i hi, BitVec.toNat_ofNat, Nat.mod_eq_of_lt small]

private theorem mul_field (a b : KoalaBear.Field) :
    YulWord.mulmod (word a.val) (word b.val) 2130706433 = word (a*b).val := by
  have bound (x : KoalaBear.Field) : x.val < 2^256 := (ZMod.val_lt x).trans (by decide : fieldSize < 2^256)
  simp only [YulWord.mulmod, word, ite_eq_right (by decide : (2130706433 : U256) ≠ 0),
    BitVec.toNat_ofNat, Nat.mod_eq_of_lt (bound a), Nat.mod_eq_of_lt (bound b), ZMod.val_mul]
  rfl

def power (c : Bool) (load : Load) (n : U256) : U256 :=
  generatorPower n (word (powerOffset c false)) (word (powerOffset c true)) (read c load)

theorem power_eq (c : Bool) (load : Load) (copied : Copied c load)
    (n : ℕ) (hn : n < 2^(client c).ldeLog.val) : power c load (word n) = word (generator c ^ n).val := by
  have size : n < 2^256 := hn.trans_le (by cases c <;> decide)
  have lo : word n &&& (1023 : U256) = word (n%1024) := by
    apply BitVec.eq_of_toNat_eq
    change ((word n).toNat &&& (2^10-1)) = (word (n%1024)).toNat
    simp only [BitVec.toNat_ofNat, Nat.mod_eq_of_lt size, Nat.and_two_pow_sub_one_eq_mod]
    omega
  have hi : word n >>> (10 : ℕ) = word (n/1024) := by
    apply BitVec.eq_of_toNat_eq
    simp only [BitVec.toNat_ushiftRight,BitVec.toNat_ofNat,Nat.mod_eq_of_lt size,Nat.shiftRight_eq_div_pow]
    omega
  have lowBound : n % 1024 < powerRows c false := Nat.mod_lt _ (by decide)
  have highBound : n / 1024 < powerRows c true := by
    apply (Nat.div_lt_iff_lt_mul (by decide)).mpr
    exact hn.trans_le (by cases c <;> decide)
  change YulWord.mulmod (read c load (word (powerOffset c false)) (word n &&& 1023))
    (read c load (word (powerOffset c true)) (word n >>> (10 : ℕ))) 2130706433 = _
  rw [lo,hi,read_eq _ _ copied _ _ lowBound,read_eq _ _ copied _ _ highBound,mul_field, ← pow_add]
  congr 2
  congr 1
  simpa only [stride, Bool.false_eq_true, ↓reduceIte, one_mul] using Nat.mod_add_div n 1024

/-- The generated DEEP point for any sampled word equals the base-field
coordinate used in the adaptive data-opening theorem. -/
theorem query_point (c : Bool) (load : Load) (copied : Copied c load) (raw : Fin (2^32)) :
    let n := QuerySampling.lowBits _ (directLeaves c).logLde raw
    YulWord.mulmod 3 (power c load (reverseIndex (word n.val) (word (directLeaves c).logLde))) 2130706433 =
      word (primitiveRoot * generator c ^ (exponent c raw).val).val := by
  intro n
  rw [reverses_draw, power_eq c load copied _ (exponent c raw).isLt]
  exact mul_field primitiveRoot _

/-- The exponent mask in gipow maps zero to zero and every other in-range
exponent to its additive inverse modulo the subgroup order. -/
theorem inverse_power (c : Bool) (load : Load) (copied : Copied c load)
    (n : ℕ) (hn : n < 2^(client c).ldeLog.val) :
    inverseExponent (word n) (word (directLeaves c).logLde) (power c load) =
      word ((generator c ^ n)⁻¹).val := by
  let w := (client c).ldeLog.val
  let size := 2^w
  have pos : 0 < size := by dsimp [size]; positivity
  have fits : size < 2^256 := by cases c <;> decide
  have sh : (1 : U256) <<< (word (directLeaves c).logLde).toNat = word size := by cases c <;> decide
  have p : generator c ^ size = 1 := (primitive (client c).ldeLog).pow_eq_one
  have split : (word size - word n) &&& (word size - 1) = word ((size-n)%size) := by
    rw [BitVec.ofNat_sub_ofNat_of_le _ _ (hn.trans fits) hn.le,
      show word size - 1 = word (size-1) from
        BitVec.ofNat_sub_ofNat_of_le _ _ (by decide) pos]
    apply BitVec.eq_of_toNat_eq
    have d : size-n < 2^256 := (Nat.sub_le _ _).trans_lt fits
    have m : size-1 < 2^256 := (Nat.sub_le _ _).trans_lt fits
    change ((size-n)%2^256 &&& (size-1)%2^256) = ((size-n)%size)%2^256
    rw [Nat.mod_eq_of_lt d,Nat.mod_eq_of_lt m,Nat.mod_eq_of_lt ((Nat.mod_lt _ pos).trans fits)]
    exact Nat.and_two_pow_sub_one_eq_mod _ _
  change power c load ((((1 : U256) <<< (word (directLeaves c).logLde).toNat) - word n) &&&
    (((1 : U256) <<< (word (directLeaves c).logLde).toNat) - 1)) = _
  rw [sh,split,power_eq _ _ copied _ (Nat.mod_lt _ pos)]
  congr 2
  have periodic (k : ℕ) : generator c ^ (k % size) = generator c ^ k := by
    rw [show size = orderOf (generator c) from (primitive (client c).ldeLog).eq_orderOf, pow_mod_orderOf]
  change generator c ^ ((size-n)%size) = (generator c ^ n)⁻¹
  rw [periodic]
  apply eq_inv_of_mul_eq_one_left
  rw [← pow_add,Nat.sub_add_cancel hn.le]
  exact p

/-- The literal table image fixes the direct verifier's DEEP evaluation point
for every choice of the other memory cells. -/
theorem literal_query (c : Bool) (other : ℕ → Cell) (raw : Fin (2^32)) :
    let n := QuerySampling.lowBits _ (directLeaves c).logLde raw
    let load := alignedLoad (cells c other)
    YulWord.mulmod 3 (power c load (reverseIndex (word n.val) (word (directLeaves c).logLde))) 2130706433 =
      word (primitiveRoot * generator c ^ (exponent c raw).val).val :=
  query_point c _ (literal_copied c other) raw

/-- Base-field decoding of the point computed at the generated query_open call site. -/
def evaluationPoint (c : Bool) (other : ℕ → Cell) (raw : Fin (2^32)) : KoalaBear.Field :=
  let idx := QuerySampling.lowBits _ (directLeaves c).logLde raw
  let e := reverseIndex (word idx.val) (word (directLeaves c).logLde)
  (YulWord.mulmod 3 (power c (alignedLoad (cells c other)) e) 2130706433).toNat

theorem point_eq (c : Bool) (other : ℕ → Cell) (raw : Fin (2^32)) :
    evaluationPoint c other raw = primitiveRoot * generator c ^ (exponent c raw).val := by
  dsimp only [evaluationPoint]
  rw [literal_query c other raw, BitVec.toNat_ofNat, Nat.mod_eq_of_lt
    ((ZMod.val_lt _).trans (by decide : fieldSize < 2^256)), ZMod.natCast_zmod_val]

/-- The polynomial values counted by the single-trial agreement theorem are
evaluated at exactly the points computed from the copied Solidity data tables. -/
theorem candidate_test (c : Bool) (other : ℕ → Cell) (v : AgreementQueries.Index c → Ext5)
    (f : Polynomial Ext5) (b : HashRefill.Blocks KeccakSampling.Digest) :
    AgreementQueries.consistent c v f b ↔
      QuerySampling.lowBits _ 22 (HashRefill.words b 0) = 0 ∧ ∀ i : Fin 17,
        let raw := HashRefill.words b ⟨i.val+1,by omega⟩
        v (exponent c raw) = f.eval (algebraMap KoalaBear.Field Ext5 (evaluationPoint c other raw)) := by
  simp only [point_eq]
  rfl

open CompPoly.CPolynomial.NTT.Transform

/-- Interpret the shift and mask at query_fri's gipow call. -/
def roundIndex (c : Bool) (e : U256) (hi k : ℕ) : U256 :=
  (e &&& (((1 : U256) <<< (word hi).toNat) - 1)) <<<
    (word (directLeaves c).logLde - word hi - word k).toNat

private theorem round_index_eq (c : Bool) (prev k hi e : ℕ)
    (height : (k+hi)+prev = (client c).ldeLog.val) (he : e < 2^(client c).ldeLog.val) :
    roundIndex c (word e) hi k = word (2^prev*(e % 2^hi)) := by
  have w : (directLeaves c).logLde = (client c).ldeLog.val := by cases c <;> decide
  have lim : (client c).ldeLog.val ≤ 20 := by cases c <;> decide
  have small : e < 2^256 := he.trans_le (by cases c <;> decide)
  have shifted : (1 : U256) <<< (word hi).toNat = word (2^hi) := by
    apply BitVec.eq_of_toNat_eq
    simp only [BitVec.toNat_shiftLeft, BitVec.toNat_ofNat, Nat.mod_eq_of_lt (by omega : hi < 2^256),
      Nat.shiftLeft_eq]
    change (1*2^hi)%2^256 = (2^hi)%2^256
    rw [Nat.one_mul]
  have bits : word (directLeaves c).logLde - word hi - word k = word prev := by
    rw [w, ← height]
    rw [BitVec.ofNat_sub_ofNat_of_le _ _ (by omega) (by omega),
      BitVec.ofNat_sub_ofNat_of_le _ _ (by omega) (by omega)]
    congr 1
    omega
  have mask : word e &&& (word (2^hi)-1) = word (e % 2^hi) := by
    have pos : 0 < 2^hi := by positivity
    have bound : 2^hi ≤ 2^20 := Nat.pow_le_pow_right (by decide) (by omega)
    rw [show word (2^hi)-1 = word (2^hi-1) from BitVec.ofNat_sub_ofNat_of_le _ _ (by decide) pos]
    apply BitVec.eq_of_toNat_eq
    change e%2^256 &&& ((2^hi-1)%2^256) = (e%2^hi)%2^256
    rw [Nat.mod_eq_of_lt small, Nat.mod_eq_of_lt (by omega : 2^hi-1 < 2^256),
      Nat.mod_eq_of_lt ((Nat.mod_lt _ pos).trans (by omega))]
    exact Nat.and_two_pow_sub_one_eq_mod _ _
  rw [roundIndex,shifted,mask,bits,BitVec.toNat_ofNat,Nat.mod_eq_of_lt (by omega : prev < 2^256)]
  apply BitVec.eq_of_toNat_eq
  simp only [BitVec.toNat_shiftLeft, BitVec.toNat_ofNat,Nat.shiftLeft_eq]
  rw [Nat.mod_eq_of_lt ((Nat.mod_le e _).trans_lt small), Nat.mul_comm]

/-- At any direct FRI round the field word used by the coset fold decodes
to the inverse start point of ArkLib's contiguous folding block. -/
theorem fold_point (c : Bool) (other : ℕ → Cell) (prev k hi : ℕ)
    (height : (k+hi)+prev = (client c).ldeLog.val)
    (slot : Fin (2^hi)) (suffix : Fin (2^(prev+k))) :
    let e := bitRevNat ((prev+k)+hi) (slot.val*2^(prev+k)+suffix.val)
    let load := alignedLoad (cells c other)
    let point := inverseExponent (roundIndex c (word e) hi k) (word (directLeaves c).logLde) (power c load)
    ClientFri.emb (point.toNat : KoalaBear.Field) =
      (ClientFri.generator ⟨k+hi, by have := (client c).ldeLog.isLt; omega⟩ ^ bitRevNat hi slot.val)⁻¹ := by
  intro e load point
  have height' : (prev+k)+hi = (client c).ldeLog.val := by omega
  have he : e < 2^(client c).ldeLog.val := height' ▸ bitRevNat_lt _ _
  have bound : 2^prev*(e%2^hi) < 2^(client c).ldeLog.val := by
    calc
      _ < 2^prev*2^hi := Nat.mul_lt_mul_of_pos_left (Nat.mod_lt _ (by positivity)) (by positivity)
      _ ≤ _ := by rw [← pow_add]; exact Nat.pow_le_pow_right (by decide) (by omega)
  dsimp only [point]
  rw [round_index_eq c prev k hi e height he, inverse_power c load (literal_copied c other) _ bound,
    BitVec.toNat_ofNat, Nat.mod_eq_of_lt ((ZMod.val_lt _).trans (by decide : fieldSize < 2^256)),
    ZMod.natCast_zmod_val, map_inv₀, map_pow]
  have ok : (k+hi)+prev ≤ twoAdicity := by rw [height]; have := (client c).ldeLog.isLt; omega
  have same : (⟨(k+hi)+prev, by omega⟩ : Height) = (client c).ldeLog := Fin.ext height
  simpa only [same,ClientFri.generator,generator,e] using ClientFri.inverseStart k hi prev ok slot suffix

end SealStark.PowerTables
