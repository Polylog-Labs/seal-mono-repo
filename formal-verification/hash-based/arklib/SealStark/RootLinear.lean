module

public import SealStark.PackedProduct

/-! Two-term linear instructions in the recursive verifier. Parse the word
operations from the generated source and compare them with the original
linear combination on every pair of canonical extension elements. -/

@[expose] public section

namespace SealStark.RootLinear

open KoalaBear PackedProduct KeccakSampling

abbrev B := 2^51
abbrev Digits := Fin 5 → ℕ
def wide (f : Digits) := ∑ i, f i * B^i.val
private def embed (x : Coeffs) : Digits := fun i => (x i).val
def repeatLane (c : ℕ) := word (wide fun _ => c)

-- The source checks in SealVerifierMul pin these constants and both opcode handlers.
example : repeatLane 1 = word 0x1000000000000200000000000040000000000008000000000001 := by decide
example : repeatLane (2^32-fieldSize) = word 0x80ffffff0000101fffffe0000203fffffc0000407fffff8000080ffffff := by decide
example : repeatLane fieldSize = word 0x7f00000100000fe00000200001fc00000400003f800000800007f000001 := by decide

def reduce (s : YulWord.Word) : YulWord.Word :=
  (yulWord% "ef_red" (include_str "../../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol")
    with [EF_K32, EF_L1, P] []) s (repeatLane (2^32-fieldSize)) (repeatLane 1) (word fieldSize)

def add (a b : YulWord.Word) : YulWord.Word :=
  (yulWord% "ef_add" (include_str "../../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol")
    with [] [ef_red]) a b reduce

def sub (a b : YulWord.Word) : YulWord.Word :=
  (yulWord% "ef_sub" (include_str "../../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol")
    with [EF_PL] [ef_red]) a b (repeatLane fieldSize) reduce

private def digit (x : ℕ) (i : Fin 5) := (x >>> (51*i.val)) % B

private theorem digits (f : Digits) (room : ∀ i, f i < B) :
    wide f < B^5 ∧ ∀ i, digit (wide f) i = f i := by
  let d (i : Fin 5) : Fin B := ⟨f i, room i⟩
  have eq : wide f = (finFunctionFinEquiv d).val := rfl
  rw [eq]
  refine ⟨(finFunctionFinEquiv d).isLt, fun i => ?_⟩
  have h := congrArg (fun g : Fin 5 → Fin B => (g i).val)
    (finFunctionFinEquiv.symm_apply_apply d)
  unfold digit
  rw [Nat.shiftRight_eq_div_pow, pow_mul]
  exact h

private theorem wide_add (a b : Digits) :
    wide (fun i => a i + b i) = wide a + wide b := by
  simp only [wide, Nat.add_mul, Finset.sum_add_distrib]

private theorem wide_sub (a b : Digits) (le : ∀ i, b i ≤ a i)
    (room : ∀ i, b i < B) :
    word (wide a) - word (wide b) = word (wide fun i => a i - b i) := by
  have h : wide (fun i => a i - b i) + wide b = wide a := by
    rw [← wide_add]
    simp only [Nat.sub_add_cancel (le _)]
  rw [BitVec.ofNat_sub_ofNat_of_le _ _ ((digits b room).1.trans_le (by decide))
    (by omega), ← h, Nat.add_sub_cancel]

private theorem digit_and (x y : ℕ) (i : Fin 5) :
    digit (x &&& y) i = (digit x i &&& digit y i) := by
  unfold digit B
  rw [Nat.shiftRight_and_distrib, Nat.and_mod_two_pow]

private theorem ext {x y : ℕ} (hx : x < B^5) (hy : y < B^5)
    (same : ∀ i, digit x i = digit y i) : x = y := by
  suffices (⟨x,hx⟩ : Fin (B^5)) = ⟨y,hy⟩ from congrArg Fin.val this
  apply finFunctionFinEquiv.symm.injective
  funext i
  apply Fin.ext
  have h := same i
  simp only [digit, Nat.shiftRight_eq_div_pow, pow_mul] at h
  exact h

private def carry (n : ℕ) := n / fieldSize

private theorem flags (z : Digits) (bound : ∀ i, z i < 2*fieldSize) :
    ((word (wide z) + repeatLane (2^32-fieldSize)) >>> (32 : ℕ)) &&& repeatLane 1 =
      word (wide fun i => carry (z i)) := by
  let biased := fun i => z i + (2^32-fieldSize)
  have hb := digits biased (by
    intro i
    have := bound i
    norm_num [biased, B, fieldSize] at *
    omega)
  have hm := digits (fun _ => 1) (by decide)
  have hc := digits (fun i => carry (z i)) (by
    intro i
    have := bound i
    norm_num [carry, B, fieldSize] at *
    omega)
  have hsum : word (wide z) + repeatLane (2^32-fieldSize) = word (wide biased) := by
    unfold repeatLane biased
    rw [wide_add]
    exact (BitVec.ofNat_add ..).symm
  rw [hsum]
  apply BitVec.eq_of_toNat_eq
  simp only [repeatLane, BitVec.toNat_and, BitVec.toNat_ushiftRight, BitVec.toNat_ofNat,
    Nat.mod_eq_of_lt (hb.1.trans_le (by decide : B^5 ≤ 2^256)),
    Nat.mod_eq_of_lt (hm.1.trans_le (by decide : B^5 ≤ 2^256)),
    Nat.mod_eq_of_lt (hc.1.trans_le (by decide : B^5 ≤ 2^256))]
  apply ext (lt_of_le_of_lt Nat.and_le_right hm.1) hc.1
  intro i
  rw [digit_and, hm.2, hc.2, Nat.and_one_is_mod]
  have h := hb.2 i
  have lt := bound i
  simp only [digit, Nat.shiftRight_eq_div_pow, Nat.div_div_eq_div_mul, Nat.mul_comm (2^32)] at h ⊢
  rw [← Nat.div_div_eq_div_mul, Nat.mod_mod_of_dvd _ (by decide : 2 ∣ B),
    ← Nat.mod_mul_right_div_self, ← Nat.mod_mod_of_dvd _ (by decide : 2^32*2 ∣ B),
    h, Nat.mod_mul_right_div_self]
  by_cases ltP : z i < fieldSize
  · norm_num [biased, carry, fieldSize] at ltP ⊢
    omega
  · norm_num [biased, carry, fieldSize] at ltP lt ⊢
    omega

private theorem reduced (z : Digits) (bound : ∀ i, z i < 2*fieldSize) :
    reduce (word (wide z)) = word (pack fun i => lane (z i)) := by
  change word (wide z) - (((word (wide z) + repeatLane (2^32-fieldSize)) >>> (32 : ℕ)) &&&
    repeatLane 1) * word fieldSize = _
  have mul (x y : ℕ) : word x * word y = word (x*y) := (BitVec.ofNat_mul ..).symm
  rw [flags z bound, mul]
  have scale : wide (fun i => carry (z i))*fieldSize =
      wide (fun i => carry (z i)*fieldSize) := by
    simp only [wide, Finset.sum_mul, Nat.mul_right_comm _ fieldSize]
  rw [scale, wide_sub, (pack_spec _).1]
  · congr 1
    apply Finset.sum_congr rfl
    intro i _
    simp only [carry, lane, Nat.mod_eq_sub_div_mul]
  · exact fun i => Nat.div_mul_le_self _ _
  · exact fun i => (Nat.div_mul_le_self _ _).trans_lt ((bound i).trans_le (by decide))

/-- The two-register OP_LIN with coefficients 1 and c, before packing. -/
def linear (a b : Coeffs) (c : ℕ) : Coeffs :=
  fun i => lane ((a i).val + c*(b i).val)

private theorem repr (x : Coeffs) : pack x = wide (embed x) := (pack_spec x).1

/-- OP_ADD computes exactly the same packed word as the linear form with
coefficients (1, 1), including the case in which a carry is required. -/
theorem add_correct (a b : Coeffs) :
    add (word (pack a)) (word (pack b)) = word (pack (linear a b 1)) := by
  let z : Digits := fun i => embed a i + embed b i
  have hz (i : Fin 5) : z i < 2*fieldSize := by
    have := (a i).isLt
    have := (b i).isLt
    simp only [z, embed]
    omega
  change reduce (word (pack a) + word (pack b)) = _
  have sum : word (pack a) + word (pack b) = word (wide z) := by
    rw [repr, repr, wide_add]
    exact (BitVec.ofNat_add ..).symm
  rw [sum, reduced z hz]
  unfold linear
  simp only [z, embed, one_mul]

/-- OP_SUB computes exactly the same packed word as the linear form with
coefficients (1, p − 1). The packed offset prevents a borrow between lanes. -/
theorem sub_correct (a b : Coeffs) :
    sub (word (pack a)) (word (pack b)) = word (pack (linear a b (fieldSize-1))) := by
  let z : Digits := fun i => embed a i + (fieldSize - embed b i)
  have hz (i : Fin 5) : z i < 2*fieldSize := by
    have := (a i).isLt
    simp only [z, embed]
    omega
  change reduce (word (pack a) + (repeatLane fieldSize - word (pack b))) = _
  have diff : word (pack a) + (repeatLane fieldSize - word (pack b)) = word (wide z) := by
    unfold repeatLane z
    rw [repr, repr, wide_sub (fun _ => fieldSize) (embed b) (fun i => (b i).isLt.le)
        (fun i => (b i).isLt.trans_le (by decide)), wide_add]
    exact (BitVec.ofNat_add ..).symm
  rw [diff, reduced z hz]
  congr 2
  funext i
  apply Fin.ext
  change ((a i).val + (fieldSize - (b i).val)) % fieldSize =
    ((a i).val + (fieldSize-1)*(b i).val) % fieldSize
  have h : (a i).val + (fieldSize - (b i).val) + (b i).val * fieldSize =
      (a i).val + (fieldSize-1)*(b i).val + fieldSize := by
    have := (b i).isLt
    norm_num [fieldSize] at *
    omega
  rw [← Nat.add_mul_mod_self_right _ (b i).val, h, Nat.add_mod_right]

/-- Specialize the three OP_LIN accumulators to the two operands of a
single term word. The first coefficient is one in both compiler cases. -/
def pairResult (a b : Coeffs) (c : ℕ) : YulWord.Word :=
  let even := fun x : Coeffs => (x 0).val + (x 2).val * 2^102
  let odd := fun x : Coeffs => (x 1).val * 2^51 + (x 3).val * 2^153
  linearReduce (word (even a + c * even b)) (word (odd a + c * odd b))
    (word ((a 4).val + c * (b 4).val))

private theorem pair_eq (a b : Coeffs) (c : ℕ) (small : c < 2^32) :
    pairResult a b c = word (pack (linear a b c)) := by
  let weights : Fin 2 → Fin (2^32) := ![⟨1, by decide⟩, ⟨c, small⟩]
  let rows : Fin 5 → Fin 2 → Fin (2^51) := fun i =>
    ![⟨_, (a i).isLt.trans (by decide)⟩, ⟨_, (b i).isLt.trans (by decide)⟩]
  have eq := linear_result (n := 2) (by decide) weights rows
  simp only [Fin.sum_univ_two, weights, rows,
    Matrix.cons_val_zero, Matrix.cons_val_one, one_mul] at eq
  exact eq

/-- Both short instructions return the same destination word as OP_LIN. -/
theorem same_word (a b : Coeffs) :
    add (word (pack a)) (word (pack b)) = pairResult a b 1 ∧
    sub (word (pack a)) (word (pack b)) = pairResult a b (fieldSize-1) := by
  rw [add_correct, sub_correct, pair_eq a b 1 (by decide),
    pair_eq a b (fieldSize-1) (by decide)]
  exact ⟨rfl, rfl⟩

end SealStark.RootLinear
