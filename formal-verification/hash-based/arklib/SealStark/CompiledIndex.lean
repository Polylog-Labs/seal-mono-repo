module

public import SealStark.IndexSpec
public import SealStark.RootQueryRows

/-! The actual opcode sequences compute the physical FRI row exponents.
The arithmetic block starts with the index on the stack and ends before
SWAP1 and JUMP. Reaching that entry state is a separate obligation. -/

@[expose] public section

namespace SealStark.CompiledIndex

open IndexMachine QueryIndexBytes CalldataField VerifierMul
open CompPoly.CPolynomial.NTT.Transform

private def reversed (drop : Nat) (x : Word) : Word :=
  word (bitRevNat 32 x.toNat >>> drop)

private theorem reversed_or (drop : Nat) : Distributes (reversed drop) := by
  intro x y
  simp only [reversed, BitVec.toNat_or, QueryDomain.reverse_or, Nat.shiftRight_or_distrib,
    word, BitVec.ofNat_or]

private theorem half_or :
    Distributes (fun x => (halves x).1) ∧ Distributes (fun x => (halves x).2) := by
  constructor <;> dsimp only [halves]
  all_goals
    repeat' first
      | exact identity_or
      | apply both_or
      | apply mask_or
      | apply shiftL_or
      | apply shiftR_or

private theorem direct_or (c : Bool) : Distributes (directWord c) :=
  shiftR_or _ (if c then 12 else 13) (both_or _ _
    (shiftL_or _ 16 (both_or _ _ (mask_or _ 0xff half_or.1) (mask_or _ 0xffff half_or.2)))
    (shiftR_or _ 16 (both_or _ _ half_or.2 (mask_or _ 0x00ff00ff half_or.1))))

private theorem root_or : Distributes rootWord := by
  have h := both_or _ _ half_or.2 (mask_or _ 0x00ff00ff half_or.1)
  exact both_or _ _ (mask_or _ 0xffff0000 (shiftL_or _ 16 h)) (shiftR_or _ 16 h)

set_option maxRecDepth 8192
set_option maxHeartbeats 2000000

private theorem direct_single : ∀ (c : Bool) (i : Fin 256),
    directWord c (word (2 ^ i.val)) =
      reversed (32 - (directLeaves c).logLde) (word (2 ^ i.val)) := by decide

private theorem root_single : ∀ i : Fin 256,
    rootWord (word (2 ^ i.val)) = reversed 0 (word (2 ^ i.val)) := by decide

/-- Both direct profiles take the low bits of the transcript word. The two
compiled blocks include the final shift by 13 or 12 bits respectively. -/
theorem direct (c : Bool) (raw : Fin (2^32)) (s : Stack) (tail : Code) (room : Nat) :
    let idx := QuerySampling.lowBits _ (directLeaves c).logLde raw
    run 79 (directCode c ++ tail) (word idx.val :: s) (room + 6) =
      some (tail, word (QueryDomain.exponent c raw).val :: s, room + 6) := by
  intro idx
  rw [direct_run]
  have small : idx.val < 2^256 := idx.isLt.trans_le (by cases c <;> decide)
  have eq : directWord c (word idx.val) = word (QueryDomain.exponent c raw).val := by
    rw [bits_ext _ _ (direct_or c) (reversed_or (32 - (directLeaves c).logLde))
      (by cases c <;> decide) (direct_single c)]
    simp only [reversed, word, BitVec.toNat_ofNat, Nat.mod_eq_of_lt small]
    exact congrArg word (RootFri.rev32_high _ _ (by cases c <;> decide) idx.isLt)
  rw [eq]

/-- The settlement block returns the full 32-bit reversal. Taking the high
w bits selects the reversed exponent for any valid FRI subdomain. -/
theorem settlement (w : Nat) (hw : w ≤ 32) (i : Fin (2^w)) (s : Stack)
    (tail : Code) (room : Nat) :
    let out := word (bitRevNat 32 i.val)
    run 71 (root ++ tail) (word i.val :: s) (room + 6) = some (tail, out :: s, room + 6) ∧
    out.toNat >>> (32-w) = bitRevNat w i.val := by
  intro out
  have small : i.val < 2^256 :=
    i.isLt.trans_le (Nat.pow_le_pow_right (by decide) (by omega))
  have bound : bitRevNat 32 i.val < 2^256 := (bitRevNat_lt ..).trans_le (by decide)
  constructor
  · rw [root_run, bits_ext _ _ root_or (reversed_or 0) (by decide) root_single]
    simp only [out, reversed, word, BitVec.toNat_ofNat, Nat.mod_eq_of_lt small, Nat.shiftRight_zero]
  · simp only [out, word, BitVec.toNat_ofNat, Nat.mod_eq_of_lt bound]
    exact RootFri.rev32_high _ _ hw i.isLt

/-- The two direct opcode sequences agree with the parsed Yul function. -/
theorem direct_yul (c : Bool) (raw : Fin (2^32)) (s : Stack) (tail : Code) (room : Nat) :
    let width := (directLeaves c).logLde
    let x := word (QuerySampling.lowBits _ width raw).val
    run 79 (directCode c ++ tail) (x :: s) (room + 6) =
      some (tail, reverseIndex x (word width) :: s, room + 6) := by
  intro width x
  have h : reverseIndex x (word width) = word (QueryDomain.exponent c raw).val :=
    QueryDomain.reverses_draw c raw
  rw [h]
  exact direct c raw s tail room

/-- The settlement arithmetic returns the full reversal. A caller taking the
high 24 bits obtains the exponent used in the settlement query proof. -/
theorem settlement_yul (i : Fin (2^24)) (s : Stack) (tail : Code) (room : Nat) :
    ∃ out, run 71 (root ++ tail) (word i.val :: s) (room + 6) =
        some (tail, out :: s, room + 6) ∧
      word (out.toNat >>> 8) = rootReverse (word i.val) := by
  obtain ⟨eval, high⟩ := settlement 24 (by decide) i s tail room
  exact ⟨_, eval, (congrArg word high).trans (RootQueryRows.reverses i).symm⟩

end SealStark.CompiledIndex
