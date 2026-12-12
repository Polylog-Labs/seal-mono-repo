module

public import SealStark.CalldataField

/-! The two loops in check_canon validate the serialized Montgomery residues
before they are observed by the Fiat–Shamir transcript. -/

@[expose] public section

namespace SealStark.CalldataScan

open CalldataField VerifierMul KoalaBear

private abbrev B : ℕ := 2^64
private abbrev mask : U256 := 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff
private abbrev bias : U256 := 0x0000000080ffffff0000000080ffffff0000000080ffffff0000000080ffffff
private abbrev flags : U256 := 0x0000000100000000000000010000000000000001000000000000000100000000

private def half (x : U256) (odd : Bool) := (if odd then x >>> (32 : ℕ) else x) &&& mask
private def digit (w : U256) (i : Fin 4) : U256 :=
  (w >>> (64*i.val)) &&& (0xffffffffffffffff : U256)
private def idx (i : Fin 4) (odd : Bool) : Fin 8 :=
  ⟨7-(2*i.val+odd.toNat), by omega⟩

set_option maxRecDepth 8192 in
set_option maxHeartbeats 1600000 in
private theorem half_bits : ∀ (odd : Bool) (i : Fin 4) (j : Fin 256),
    digit (half (word (2^j.val)) odd) i = lane32 (word (2^j.val)) (idx i odd) := by decide

private theorem half_digit (x : U256) (odd : Bool) (i : Fin 4) :
    digit (half x odd) i = lane32 x (idx i odd) := by
  have d : Distributes (digit · i) := mask_or _ _ (shiftR_or _ _ identity_or)
  have halves : Distributes (half · odd) := by
    cases odd
    · exact mask_or _ _ identity_or
    · exact mask_or _ _ (shiftR_or id 32 identity_or)
  exact bits_ext _ _ (compose_or _ _ d halves) (lane_distrib _) (by
    exact (by decide : ∀ (b : Bool) (j : Fin 4), digit (half 0 b) j = lane32 0 (idx j b)) odd i)
    (half_bits odd i) x

private def digits (w : U256) : Fin 4 → Fin B :=
  finFunctionFinEquiv.symm ⟨w.toNat, w.isLt.trans_le (by decide)⟩

private theorem digit_nat (w : U256) (i : Fin 4) : (digit w i).toNat = (digits w i).val := by
  simp only [digit, BitVec.toNat_and, BitVec.toNat_ushiftRight]
  change (w.toNat >>> (64*i.val)) &&& (2^64-1) = w.toNat / (2^64)^i.val % (2^64)
  rw [Nat.and_two_pow_sub_one_eq_mod, Nat.shiftRight_eq_div_pow, pow_mul]

private theorem sum_digits (x y : U256) (room : ∀ i, (digits x i).val + (digits y i).val < B)
    (i : Fin 4) : (digits (x+y) i).val = (digits x i).val + (digits y i).val := by
  let d (j : Fin 4) : Fin B := ⟨_, room j⟩
  have repr (w : U256) : (finFunctionFinEquiv (digits w)).val = w.toNat :=
    congrArg Fin.val (finFunctionFinEquiv.apply_symm_apply _)
  have total : (finFunctionFinEquiv d).val = x.toNat+y.toNat := by
    rw [← repr x, ← repr y]
    simp only [finFunctionFinEquiv_apply, d, Nat.add_mul, Finset.sum_add_distrib]
  have bound : x.toNat+y.toNat < 2^256 :=
    total ▸ (finFunctionFinEquiv d).isLt.trans_le (by decide)
  have eq : (⟨(x+y).toNat, (x+y).isLt.trans_le (by decide)⟩ : Fin (B^4)) = finFunctionFinEquiv d :=
    Fin.ext (by
      change (x+y).toNat = (finFunctionFinEquiv d).val
      rw [BitVec.toNat_add, Nat.mod_eq_of_lt bound, total])
  change (finFunctionFinEquiv.symm _ i).val = (d i).val
  rw [eq, finFunctionFinEquiv.symm_apply_apply]

private theorem lane_bound (x : U256) (i : Fin 8) : (lane32 x i).toNat < 2^32 := by
  simp only [lane32, BitVec.toNat_and]
  change (_ &&& (2^32-1)) < 2^32
  rw [Nat.and_two_pow_sub_one_eq_mod]
  exact Nat.mod_lt _ (by decide)

private theorem biased (x : U256) (odd : Bool) (i : Fin 4) :
    (digit (half x odd + bias) i).toNat = (lane32 x (idx i odd)).toNat + (2^32-fieldSize) := by
  have bs : ∀ j : Fin 4, (digits bias j).val = 2^32-fieldSize := by decide
  have hd (j) : (digits (half x odd) j).val = (lane32 x (idx j odd)).toNat := by
    rw [← digit_nat, half_digit]
  rw [digit_nat, sum_digits, hd, bs]
  intro j
  rw [hd, bs]
  have := lane_bound x (idx j odd)
  norm_num [B, fieldSize] at *
  omega

set_option maxRecDepth 8192 in
private theorem flags_zero (x : U256) :
    x &&& flags = 0#256 ↔ ∀ i : Fin 4, (digit x i).getLsbD 32 = false := by
  have bit (i : Fin 4) : (digit x i).getLsbD 32 = x.getLsbD (64*i.val+32) := by
    simp only [digit, BitVec.getLsbD_and, BitVec.getLsbD_ushiftRight]
    exact Bool.and_true _
  constructor
  · intro eq i
    have read := congrArg (fun v : U256 => v.getLsbD (64*i.val+32)) eq
    have select := (by decide : ∀ j : Fin 4, flags.getLsbD (64*j.val+32) = true) i
    simpa only [BitVec.getLsbD_and, select, Bool.and_true, BitVec.getLsbD_zero, bit] using read
  · intro h
    apply BitVec.eq_of_getLsbD_eq
    intro j hj
    simp only [BitVec.getLsbD_and, BitVec.getLsbD_zero]
    cases eq : flags.getLsbD j with
    | false => exact Bool.and_false _
    | true =>
      obtain ⟨i, hi⟩ := (by decide : ∀ k : Fin 256, flags.getLsbD k.val = true →
        ∃ n : Fin 4, k.val = 64*n.val+32) ⟨j,hj⟩ eq
      simpa only [show j = 64*i.val+32 from hi, Bool.and_true, ← bit] using h i

private theorem carry (x : U256) (odd : Bool) :
    (half x odd + bias) &&& flags = 0#256 ↔ ∀ i : Fin 4, (lane32 x (idx i odd)).toNat < fieldSize := by
  rw [flags_zero]
  apply forall_congr'
  intro i
  rw [BitVec.getLsbD, Nat.testBit_eq_decide_div_mod_eq, biased]
  have := lane_bound x (idx i odd)
  simp only [decide_eq_false_iff_not]
  norm_num [fieldSize] at *
  omega

/-- The exact carry mask in the generated code is zero precisely when all
eight physical little-endian u32s are canonical. -/
theorem bulk_correct (x : U256) :
    carryMask (swapWord x) = 0 ↔ ∀ i : Fin 8, (little32 x i).toNat < fieldSize := by
  let w := swapWord x
  change (((half w false + bias) ||| (half w true + bias)) &&& flags = 0#256) ↔ _
  rw [BitVec.and_or_distrib_right, BitVec.or_eq_zero_iff, carry, carry]
  simp only [w, swap_lanes]
  constructor
  · intro h i
    obtain ⟨b,j,eq⟩ := (by decide : ∀ k : Fin 8, ∃ b : Bool, ∃ j : Fin 4, idx j b = k) i
    cases b
    · exact eq ▸ h.1 j
    · exact eq ▸ h.2 j
  · intro h
    exact ⟨fun j => h _, fun j => h _⟩

/-- Successful return from the four-byte tail loop. A depleted budget has to
be at the loop exit. -/
def scalarRun (load : U256 → U256) (stop : U256) : ℕ → U256 → Prop
  | 0, o => ¬ o < stop
  | fuel+1, o => if o < stop then
      read32 o load < word fieldSize ∧ scalarRun load stop fuel (o+4) else True

/-- Successful return from the 32-byte loop followed by at most seven tail
reads. The arithmetic in the two guards and both increments is word arithmetic. -/
def vectorRun (load : U256 → U256) (stop : U256) : ℕ → U256 → Prop
  | 0, o => ¬ o+32 ≤ stop ∧ scalarRun load stop 7 o
  | fuel+1, o => if o+32 ≤ stop then carryMask (swapWord (load o)) = 0 ∧
      vectorRun load stop fuel (o+32) else scalarRun load stop 7 o

def checkCanon (data : List Byte) (base size : U256) : Prop :=
  vectorRun (calldataLoad data) (base+size) (size.toNat/32) base

def canonicalRange (data : List Byte) (base count : ℕ) : Prop :=
  ∀ j < count, (u32At data (base+4*j)).toNat < fieldSize

private theorem append_range (data : List Byte) (base a b : ℕ) :
    canonicalRange data base (a+b) ↔
      canonicalRange data base a ∧ canonicalRange data (base+4*a) b := by
  constructor
  · intro h
    refine ⟨fun j hj => h j (by omega), ?_⟩
    intro j hj
    have eq : base+4*a+4*j = base+4*(a+j) := by omega
    rw [eq]
    exact h (a+j) (by omega)
  · rintro ⟨l,r⟩ j hj
    by_cases lt : j < a
    · exact l j lt
    · have eq : base+4*j = base+4*a+4*(j-a) := by omega
      rw [eq]
      exact r (j-a) (by omega)

private theorem one_range (data : List Byte) (base : ℕ) : canonicalRange data base 1 ↔
    (u32At data base).toNat < fieldSize := by simp [canonicalRange]

private theorem one_read (data : List Byte) (base : ℕ) (h : base < 2^256) :
    read32 (word base) (calldataLoad data) < word fieldSize ↔ canonicalRange data base 1 := by
  rw [one_range, read32_correct, little_load, BitVec.lt_def]
  simp only [BitVec.toNat_ofNat, Nat.mod_eq_of_lt h, Fin.val_zero, Nat.mul_zero,
    Nat.add_zero, Nat.mod_eq_of_lt (by decide : fieldSize < 2^256)]

private theorem eight_read (data : List Byte) (base : ℕ) (h : base < 2^256) :
    carryMask (swapWord (calldataLoad data (word base))) = 0 ↔ canonicalRange data base 8 := by
  rw [bulk_correct, Fin.forall_iff]
  simp only [little_load, BitVec.toNat_ofNat, Nat.mod_eq_of_lt h, canonicalRange]

private theorem move (base k : ℕ) : word base + word k = word (base+k) :=
  (BitVec.ofNat_add base k).symm

private theorem stop_lt (a b : ℕ) (ha : a < 2^256) (hb : b < 2^256) :
    word a < word b ↔ a < b := by
  rw [BitVec.lt_def]
  simp only [BitVec.toNat_ofNat, Nat.mod_eq_of_lt ha, Nat.mod_eq_of_lt hb]

private theorem stop_vec (base k : ℕ) (room : base+4*k+32 < 2^256) :
    word base + 32 ≤ word (base+4*k) ↔ 8 ≤ k := by
  rw [show word base + 32 = word (base+32) from move _ _, BitVec.le_def]
  simp only [BitVec.toNat_ofNat, Nat.mod_eq_of_lt (by omega : base+32 < 2^256),
    Nat.mod_eq_of_lt (by omega : base+4*k < 2^256)]
  omega

private theorem scalar_range (data : List Byte) (base k fuel : ℕ) (enough : k ≤ fuel)
    (room : base+4*k+32 < 2^256) :
    scalarRun (calldataLoad data) (word (base+4*k)) fuel (word base) ↔ canonicalRange data base k := by
  induction fuel generalizing k base with
  | zero =>
    obtain rfl : k = 0 := by omega
    simp [scalarRun, canonicalRange]
  | succ fuel ih =>
    cases k with
    | zero => simp [scalarRun, canonicalRange]
    | succ k =>
      have lt : word base < word (base+4*(k+1)) := (stop_lt _ _ (by omega) (by omega)).mpr (by omega)
      rw [scalarRun, ite_eq_left lt, one_read _ _ (by omega), show word base+4 = word (base+4) from move _ _,
        show base+4*(k+1) = base+4+4*k by omega, ih _ _ (by omega) (by omega)]
      simpa only [Nat.mul_one, Nat.add_comm 1 k] using (append_range data base 1 k).symm

private theorem vector_range (data : List Byte) (base k fuel : ℕ) (enough : k/8 ≤ fuel)
    (room : base+4*k+32 < 2^256) :
    vectorRun (calldataLoad data) (word (base+4*k)) fuel (word base) ↔ canonicalRange data base k := by
  induction fuel generalizing k base with
  | zero =>
    have exit : ¬word base+32 ≤ word (base+4*k) := by rw [stop_vec _ _ room]; omega
    simp only [vectorRun, exit, not_false_eq_true, true_and]
    exact scalar_range _ _ _ _ (by omega) room
  | succ fuel ih =>
    by_cases big : 8 ≤ k
    · have yes := (stop_vec _ _ room).mpr big
      rw [vectorRun, ite_eq_left yes, eight_read _ _ (by omega), show word base+32 = word (base+32) from move _ _,
        show base+4*k = base+32+4*(k-8) by omega, ih _ _ (by omega) (by omega)]
      simpa only [show 4*8=32 by decide, show 8+(k-8)=k by omega] using
        (append_range data base 8 (k-8)).symm
    · have exit : ¬word base+32 ≤ word (base+4*k) := fun h => big ((stop_vec _ _ room).mp h)
      rw [vectorRun, ite_eq_right exit]
      exact scalar_range _ _ _ _ (by omega) room

/-- Scanning 4*k bytes succeeds iff every encoded u32 is below the deployed
prime. The bound covers the extra addition in the final bulk-loop guard. -/
theorem checkCanon_iff (data : List Byte) (base k : ℕ) (room : base+4*k+32 < 2^256) :
    checkCanon data (word base) (word (4*k)) ↔ canonicalRange data base k := by
  unfold checkCanon
  rw [move, BitVec.toNat_ofNat, Nat.mod_eq_of_lt (by omega : 4*k < 2^256)]
  exact vector_range data base k _ (by omega) room

private theorem block_canonical (data : List Byte) (base k j : ℕ) (inside : j+5 ≤ k)
    (room : base+4*k+32 < 2^256) (ok : checkCanon data (word base) (word (4*k))) :
    ∀ i : Fin 5, (little32 (calldataLoad data (word (base+4*j))) ⟨i.val, i.isLt.trans (by decide)⟩).toNat < fieldSize := by
  have h := (checkCanon_iff data base k room).mp ok
  clear ok
  intro i
  rw [little_load, BitVec.toNat_ofNat, Nat.mod_eq_of_lt (by omega : base+4*j < 2^256)]
  change (u32At data (base+4*j+4*i.val)).toNat < fieldSize
  rw [show base+4*j+4*i.val = base+4*(j+i.val) by omega]
  exact h (j+i.val) (by omega)

private theorem address_lt {base j k : ℕ} (hi : j+5 ≤ k) (room : base+4*k+32 < 2^256) :
    base+4*j < 2^256 := by omega

/-- In two checked regions, equal decoded elements agree on all twenty bytes
read with EVM zero padding. Bytes outside the opening may differ. -/
theorem checked_opening_bytes (a b : List Byte) (ao bo ak bk aj bj : ℕ)
    (ai : aj+5 ≤ ak) (bi : bj+5 ≤ bk)
    (ar : ao+4*ak+32 < 2^256) (br : bo+4*bk+32 < 2^256)
    (ha : checkCanon a (word ao) (word (4*ak))) (hb : checkCanon b (word bo) (word (4*bk)))
    (eq : readExt (word (ao+4*aj)) (calldataLoad a) = readExt (word (bo+4*bj)) (calldataLoad b)) :
    ∀ t : Fin 20, a[ao+4*aj+t.val]?.getD 0 = b[bo+4*bj+t.val]?.getD 0 := by
  have boundA := address_lt ai ar
  have boundB := address_lt bi br
  rw [readExt_correct, readExt_correct] at eq
  have reads := canonical_injective (calldataLoad a (word (ao+4*aj))) (calldataLoad b (word (bo+4*bj)))
    (block_canonical a ao ak aj ai ar ha) (block_canonical b bo bk bj bi br hb) eq
  clear eq ha hb
  intro t
  let i : Fin 5 := ⟨t.val/4, by omega⟩
  let j : Fin 4 := ⟨t.val%4, Nat.mod_lt _ (by decide)⟩
  have four := reads i
  simp only [little_load, BitVec.toNat_ofNat,
    Nat.mod_eq_of_lt boundA, Nat.mod_eq_of_lt boundB] at four
  have bytes := u32At_injective a b (ao+4*aj+4*i.val) (bo+4*bj+4*i.val) four j
  have bind (n : ℕ) : n+4*i.val+j.val = n+t.val := by dsimp [i,j]; omega
  exact (congrArg (fun n => a[n]?.getD (0 : Byte)) (bind (ao+4*aj))).symm.trans
    (bytes.trans (congrArg (fun n => b[n]?.getD (0 : Byte)) (bind (bo+4*bj))))

inductive Section where | openings | finalPoly

/-- The first region includes any recursion terminals directly before the openings. -/
def sectionRange (p : Profile) : Section → ℕ × ℕ
  | .openings => (p.layout.start, p.layout.terminals+p.layout.opened)
  | .finalPoly => (p.layout.finalAt, p.layout.finalCount)

/-- For corresponding elements of either transcript region, equality after
decoding binds each input byte. Require the checked regions to be physically present. -/
theorem profile_opening_bytes (p : Profile) (s : Section) (a b : List Byte)
    (da db slot : ℕ) :
    let start := (sectionRange p s).1
    let count := (sectionRange p s).2
    let ao := da+start
    let bo := db+start
    slot < count → ao+20*count ≤ a.length → bo+20*count ≤ b.length →
    ao+20*count+32 < 2^256 → bo+20*count+32 < 2^256 →
    checkCanon a (word ao) (word (20*count)) → checkCanon b (word bo) (word (20*count)) →
    readExt (word (ao+20*slot)) (calldataLoad a) = readExt (word (bo+20*slot)) (calldataLoad b) →
    ∀ t : Fin 20, ∃ byte : Byte, a[ao+20*slot+t.val]? = some byte ∧
      b[bo+20*slot+t.val]? = some byte := by
  intro start count ao bo inside presentA presentB roomA roomB ha hb eq t
  have scale (k : ℕ) : 4*(5*k) = 20*k := by omega
  have same := checked_opening_bytes a b ao bo (5*count) (5*count) (5*slot) (5*slot)
    (by omega) (by omega) (by omega) (by omega)
    (by simpa only [scale] using ha) (by simpa only [scale] using hb)
    (by simpa only [scale] using eq) t
  simp only [scale] at same
  have atA : ao+20*slot+t.val < a.length := by omega
  have atB : bo+20*slot+t.val < b.length := by omega
  rw [List.getElem?_eq_getElem atA, List.getElem?_eq_getElem atB] at same ⊢
  exact ⟨_, rfl, congrArg some same.symm⟩

end SealStark.CalldataScan
