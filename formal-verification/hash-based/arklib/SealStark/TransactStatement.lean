import SealStark.BatchStatement
import SealStark.NoteCommitments
import SealStark.TransactLayout

/-! The public inputs read by the transact AIR and their matching pool
statement fields. Packed slots first decode to canonical KoalaBear words. -/

namespace SealStark.TransactStatement

open KoalaBear NoteCommitments CalldataField

abbrev Slot := BatchStatement.Slot
abbrev Scope := Fin 5 → Field

/-- Interpret each canonical statement word as a KoalaBear element. -/
def field (s : Slot) (i : Fin TransactLayout.width) : Field := (s i).val

@[simp] theorem field_val (s : Slot) (i : Fin 76) : (field s i).val = (s i).val :=
  ZMod.val_natCast_of_lt (s i).isLt

def root (s : Slot) : Digest := fun i => field s ⟨TransactLayout.root+i.val, by change 0+i.val < 76; omega⟩

def nullifier (s : Slot) (i : Fin 2) : Digest :=
  fun j => field s ⟨TransactLayout.nullifiers+8*i.val+j.val, by change 8 + 8*i.val + j.val < 76; omega⟩

def commitment (s : Slot) (i : Fin 3) : Digest :=
  fun j => field s ⟨TransactLayout.commitments+8*i.val+j.val, by change 24 + 8*i.val + j.val < 76; omega⟩

def publicAsset (s : Slot) : Asset := fun i => field s ⟨TransactLayout.asset+i.val, by change 48+i.val < 76; omega⟩

def paid (s : Slot) (k : ℕ) : Field :=
  if h : k < 8 then field s ⟨TransactLayout.payout+k, by change 54+k < 76; omega⟩ else 0

def context (s : Slot) : Digest := fun i => field s ⟨TransactLayout.context+i.val, by change 62+i.val < 76; omega⟩

def scope (s : Slot) : Scope := fun i => field s ⟨TransactLayout.scope+i.val, by change 70+i.val < 76; omega⟩

def refundWord (s : Slot) : Field := field s ⟨TransactLayout.refund, by decide⟩

/-- The pool's test is nonzero. The AIR supplies the boolean gate. -/
def refund (s : Slot) : Bool := decide ((s ⟨TransactLayout.refund, by decide⟩).val ≠ 0)

theorem refund_eq (s : Slot) (gate : refundWord s * (refundWord s - 1) = 0) :
    refundWord s = if refund s then 1 else 0 := by
  have nz : refundWord s ≠ 0 ↔ refund s = true := by
    simp only [refund, decide_eq_true_eq]
    have val : (refundWord s).val = (s ⟨TransactLayout.refund, by decide⟩).val :=
      field_val s _
    constructor
    · intro h hz
      apply h
      apply ZMod.val_injective
      rw [val, hz, ZMod.val_zero]
    · intro h hz
      exact h (by simpa only [val, ZMod.val_zero] using congrArg ZMod.val hz)
  rcases mul_eq_zero.mp gate with zero | one
  · have flag : refund s = false := Bool.eq_false_iff.mpr fun yes => (nz.mpr yes) zero
    simp [flag, zero]
  · have one := sub_eq_zero.mp one
    have flag := nz.mp (one ▸ one_ne_zero)
    simp [flag, one]

/-- The digest word read by Solidity. Limb zero occupies its most significant
32 bits, in contrast with the little-endian payout limbs below. -/
def digestWord (d : Digest) : U256 :=
  word (finFunctionFinEquiv (fun i : Fin 8 => ⟨(d i.rev).val,
    (ZMod.val_lt _).trans (by decide : fieldSize < 2^32)⟩ : Fin 8 → Fin (2^32))).val

theorem digest_lane (d : Digest) (i : Fin 8) :
    (lane32 (digestWord d) i).toNat = (d i).val := by
  let digits : Fin 8 → Fin (2^32) := fun j => ⟨(d j.rev).val,
    (ZMod.val_lt _).trans (by decide : fieldSize < 2^32)⟩
  have limit : (finFunctionFinEquiv digits).val < 2^256 := (finFunctionFinEquiv digits).isLt
  unfold digestWord lane32
  change ((word (finFunctionFinEquiv digits).val >>> (32 * (7-i.val))) &&& 0xffffffff).toNat = _
  simp only [BitVec.toNat_and, BitVec.toNat_ushiftRight, BitVec.toNat_ofNat, Nat.mod_eq_of_lt limit]
  change ((finFunctionFinEquiv digits).val >>> (32*(7-i.val))) &&& (2^32-1) = _
  rw [Nat.shiftRight_eq_div_pow, Nat.and_two_pow_sub_one_eq_mod, show 2^(32*(7-i.val)) = (2^32)^(i.rev.val) by
    rw [← pow_mul, Fin.val_rev]
    have eq : 7-i.val = 8-(i.val+1) := by omega
    rw [eq]]
  change (finFunctionFinEquiv.symm (finFunctionFinEquiv digits) i.rev).val = _
  rw [Equiv.symm_apply_apply]
  simp [digits]

theorem digestWord_injective : Function.Injective digestWord := by
  intro a b eq
  funext i
  apply ZMod.val_injective
  rw [← digest_lane a i, ← digest_lane b i, eq]

/-- Pack disjoint little-endian limbs by the same shifts and ORs used by the
pool's payout loop. -/
def packShares (limb : ℕ → ℕ) (start : ℕ) : ℕ → ℕ
  | 0 => 0
  | n+1 => limb start ||| (packShares limb (start+1) n <<< 16)

private theorem packShares_eq (limb : ℕ → ℕ) (start n : ℕ)
    (range : ∀ i < n, limb (start+i) < 2^16) :
    packShares limb start n = pack limb start n := by
  induction n generalizing start with
  | zero => rfl
  | succ n ih =>
    have lo : limb start < 2^16 := by simpa using range 0 (by omega)
    rw [packShares, pack, ih (start+1) (by
        intro i hi
        simpa [Nat.add_assoc, Nat.add_comm 1] using range (1+i) (by omega))]
    rw [Nat.or_comm, ← Nat.sum_of_and_eq_zero_is_or (Nat.and_shl_eq_zero_of_lt_two_pow lo),
      Nat.shiftLeft_eq]
    change pack limb (start+1) n * 65536 + limb start =
      limb start + 65536 * pack limb (start+1) n
    omega

def publicOut (s : Slot) : ℕ := packShares (fun k => (paid s k).val) 0 8

/-- The value the pool redeems equals the integer denoted by the eight
AIR payout limbs once those limbs satisfy the range checks. -/
theorem payout_eq (s : Slot) (range : ∀ k < 8, (paid s k).val < 2^16) :
    publicOut s = amount (paid s) := by
  exact packShares_eq _ 0 8 (by simpa using range)

private theorem pack_eq_zero (d : ℕ → ℕ) (s n : ℕ) :
    pack d s n = 0 ↔ ∀ j < n, d (s+j) = 0 := by
  induction n generalizing s with
  | zero => simp [pack]
  | succ n ih =>
    change d s + 65536*pack d (s+1) n = 0 ↔ _
    constructor
    · intro sum j hj
      have lo : d s = 0 := by omega
      have hi : pack d (s+1) n = 0 := by omega
      cases j with
      | zero => simpa using lo
      | succ j =>
        have next := (ih (s+1)).mp hi j (by omega)
        rwa [show s + 1 + j = s + (j+1) by omega] at next
    · intro all
      have lo : d s = 0 := by simpa using all 0 (by omega)
      have hi := (ih (s+1)).mpr (fun j hj => by
        simpa [Nat.add_assoc, Nat.add_comm 1] using all (j+1) (by omega))
      simp [lo, hi]

def payoutSum (s : Slot) : Field := ∑ j : Fin 8, paid s j.val

/-- The eight 16-bit payout limbs cannot wrap their sum in KoalaBear. -/
theorem payoutSum_zero (s : Slot) (range : ∀ k < 8, (paid s k).val < 2^16) :
    payoutSum s = 0 ↔ publicOut s = 0 := by
  rw [payout_eq s range, amount, pack_eq_zero]
  have count : (∑ j : Fin 8, (paid s j.val).val) < fieldSize := by
    have bound : (∑ j : Fin 8, (paid s j.val).val) ≤ ∑ _j : Fin 8, (65536 : ℕ) :=
      Finset.sum_le_sum (fun j _ => (range j.val j.isLt).le)
    exact bound.trans_lt (by decide)
  have repr : (payoutSum s).val = ∑ j : Fin 8, (paid s j.val).val := by
    have eq : payoutSum s = ((∑ j : Fin 8, (paid s j.val).val : ℕ) : Field) := by
      simp [payoutSum, Nat.cast_sum]
    rw [eq, ZMod.val_natCast_of_lt count]
  constructor
  · intro zero j hj
    have sumZero : (∑ u : Fin 8, (paid s u.val).val) = 0 := by rw [← repr, zero, ZMod.val_zero]
    have le := Finset.single_le_sum (f := fun u : Fin 8 => (paid s u.val).val)
      (fun _ _ => Nat.zero_le _) (Finset.mem_univ ⟨j, hj⟩)
    simpa [sumZero] using le
  · intro all
    apply ZMod.val_injective
    rw [repr, ZMod.val_zero]
    apply Finset.sum_eq_zero
    intro j _
    simpa only [Nat.zero_add] using all j.val j.isLt

/-- The CONS2 gate selects the trace asset exactly for a positive public
payout. The zero-test inverse is an extracted witness, with no trusted
choice of the selection bit. -/
theorem publicAsset_eq (s : Slot) (asset : Asset) (z inverse : Field)
    (range : ∀ k < 8, (paid s k).val < 2^16)
    (test : payoutSum s * (1-z) = 0)
    (witness : z = payoutSum s * inverse)
    (gates : ∀ i, publicAsset s i = z * asset i) :
    publicAsset s = if publicOut s = 0 then 0 else asset := by
  by_cases paid_zero : publicOut s = 0
  · have p := (payoutSum_zero s range).mpr paid_zero
    have z0 : z = 0 := by simpa [p] using witness
    funext i
    simp [paid_zero, gates, z0]
  · have p : payoutSum s ≠ 0 := fun h => paid_zero ((payoutSum_zero s range).mp h)
    have z1 : z = 1 := (sub_eq_zero.mp ((mul_eq_zero.mp test).resolve_left p)).symm
    funext i
    simp [paid_zero, gates, z1]

end SealStark.TransactStatement
