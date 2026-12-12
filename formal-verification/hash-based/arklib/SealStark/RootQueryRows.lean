module

public import SealStark.CompressedQueries
public import SealStark.QueryDomain

/-! Physical row addresses in the settlement FRI path. One 24-bit draw indexes
all eight rounds. The row hashed in each round contains the current fold value
at the low-bit position, and the Merkle traversal uses its remaining bits. -/

@[expose] public section

namespace SealStark.RootQueryRows

open SealPool OpeningBinding SparseOpenings QueryPositions CalldataField RootFri
open CompPoly.CPolynomial.NTT.Transform

abbrev Query := Fin VerifierMul.rootQueries
abbrev Draws := Query → Fin (2^32)
abbrev Round := Fin 8

def arity (r : Round) := (schedule[r.val]'(by simp [schedule])).arity.log

def previous (r : Round) := ((List.ofFn arity).take r.val).sum
def shift (r : Round) := previous r + arity r
def height (r : Round) := 24 - shift r

def draw (w : Fin (2^32)) := QuerySampling.lowBits _ 24 w

/-- The code takes the current row position before shifting idx, then uses
that shifted index for the next round. The round schedule consumes 16 bits. -/
theorem shape (r : Round) : shift r + height r = 24 ∧
    height r = (schedule[r.val]'(by simp [schedule])).height := by
  fin_cases r <;> decide

/-- Both root data contracts encode the same arities used by the algebraic
folding theorem. A nonzero D_FRIRO entry names the reduced word at exactly the
round output height. Zero occurs precisely where there is no reduced word. -/
theorem tables (r : Round) :
    VerifierMul.rootLogArities[r.val]? = some (arity r) ∧
    VerifierMul.rootRollIn[r.val]? =
      some (((VerifierMul.rootHeights.findIdx? (· == height r)).map Nat.succ).getD 0) := by
  fin_cases r <;> decide

def row (w : Fin (2^32)) (r : Round) : Fin (2^height r) :=
  ⟨(draw w).val >>> shift r, by
    rw [Nat.shiftRight_eq_div_pow, Nat.div_lt_iff_lt_mul (by positivity), ← pow_add, Nat.add_comm,
      (shape r).1]
    exact (draw w).isLt⟩

def position (w : Fin (2^32)) (r : Round) : Fin (2^arity r) :=
  ⟨((draw w).val >>> previous r) % 2^arity r, Nat.mod_lt _ (by positivity)⟩

theorem split_index (w : Fin (2^32)) (r : Round) :
    (row w r).val * 2^arity r + (position w r).val = (draw w).val >>> previous r := by
  unfold position
  change ((draw w).val >>> (previous r + arity r)) * _ + _ = _
  rw [Nat.shiftRight_add, Nat.shiftRight_eq_div_pow _ (arity r), Nat.mul_comm,
    Nat.div_add_mod]

private theorem project (x p h : ℕ) (width : p+h = 24) :
    bitRevNat h (x >>> p) = bitRevNat 24 x % 2^h := by
  have eq : x = (x >>> p)*2^p + x%2^p := by
    rw [Nat.shiftRight_eq_div_pow, Nat.mul_comm, Nat.div_add_mod]
  have split := FriDomain.reverse_append p h (x >>> p) (x%2^p) (Nat.mod_lt _ (by positivity))
  rw [width, ← eq] at split
  rw [split, Nat.add_mul_mod_self_left, Nat.mod_eq_of_lt (bitRevNat_lt ..)]

/-- The column and Merkle row reconstruct the same exponent that the DEEP
reduction obtains by masking the bit reversal of the original query. -/
theorem exponent (w : Fin (2^32)) (r : Round) :
    (FriDomain.location (arity r) (height r) (row w r) (position w r)).val =
      bitRevNat 24 (draw w).val % 2^(arity r + height r) := by
  change bitRevNat (arity r + height r) ((row w r).val * 2^arity r + (position w r).val) = _
  rw [split_index]
  exact project _ _ _ ((Nat.add_assoc ..).symm.trans (shape r).1)

private def reverseSpec (x : U256) := word (bitRevNat 32 x.toNat >>> 8)

private theorem spec_or : Distributes reverseSpec := by
  intro x y
  simp only [reverseSpec,BitVec.toNat_or,QueryDomain.reverse_or,Nat.shiftRight_or_distrib,
    BitVec.ofNat_or,word]

private theorem root_or : Distributes VerifierMul.rootReverse := by
  let swaps (x : U256) := stage 8 0x00ff00ff (stage 4 0x0f0f0f0f
    (stage 2 0x33333333 (stage 1 0x55555555 x)))
  have h : Distributes swaps := compose_or (stage 8 _) _ (stage_or _ _)
    (compose_or (stage 4 _) _ (stage_or _ _) (compose_or (stage 2 _) (stage 1 _)
      (stage_or _ _) (stage_or _ _)))
  exact shiftR_or _ 8 (both_or _ _ (mask_or _ _ (shiftL_or _ 16 h)) (shiftR_or _ 16 h))

set_option maxRecDepth 8192 in
set_option maxHeartbeats 1600000 in
private theorem single : ∀ i : Fin 256,
    VerifierMul.rootReverse (word (2^i.val)) = reverseSpec (word (2^i.val)) := by decide

/-- Interpretation of the two generated Yul procedures on all 24-bit indices. -/
theorem reverses (i : Fin (2^24)) :
    VerifierMul.rootReverse (word i.val) = word (bitRevNat 24 i.val) := by
  rw [bits_ext _ _ root_or spec_or (by decide) single]
  have small : i.val < 2^256 := i.isLt.trans_le (by decide)
  simp only [reverseSpec,word,BitVec.toNat_ofNat,Nat.mod_eq_of_lt small]
  exact congrArg word (RootFri.rev32_high 24 i.val (by decide) i.isLt)

/-- The projected point on the round output domain is also the point at which
the verifier evaluates a lower-height DEEP word when the roll-in table selects one. -/
theorem lower_exponent (w : Fin (2^32)) (r : Round) :
    bitRevNat (height r) (row w r).val = bitRevNat 24 (draw w).val % 2^height r :=
  project _ _ _ (shape r).1

/-- Masking the parsed revmax result as deep_query does gives the exponent
of exactly the row consumed by merkle_fri at this height. -/
theorem deep_row (w : Fin (2^32)) (r : Round) :
    (VerifierMul.rootReverse (word (draw w).val)).toNat &&& (2^height r-1) =
      bitRevNat (height r) (row w r).val := by
  rw [reverses, Nat.and_two_pow_sub_one_eq_mod, lower_exponent]
  have small : bitRevNat 24 (draw w).val < 2^256 := (bitRevNat_lt ..).trans_le (by decide)
  simp only [word,BitVec.toNat_ofNat,Nat.mod_eq_of_lt small]

/-- Each digest read by the FRI Merkle verifier is keyed by the shifted tag
and indexed in the digest array by the original query number. -/
def frontier (words : Draws) (r : Round) (hash : Bytes → Digest) (bytes : Query → Bytes) :
    List (Node 1) :=
  let key := fun q => packTag (draw (words q)).val q.val
  (CompressedQueries.sorted key).map fun q =>
    ((key q >>> (8+shift r)).toNat, fun _ => hash (bytes (Fin.ofNat VerifierMul.rootQueries (key q &&& 255).toNat)))

theorem authenticated (words : Draws) (r : Round) (hash : Bytes → Digest)
    (bytes : Query → Bytes) (root : Digest) {s rem}
    (ok : verify hash (fun _ => root) (height r) (frontier words r hash bytes) s = some rem)
    (q : Query) :
    ∃ path, path.length = height r ∧ (walk hash (row (words q) r).val (hash (bytes q)) path).2 = root := by
  have mem : ((row (words q) r).val, fun _ : Fin 1 => hash (bytes q)) ∈ frontier words r hash bytes := by
    have fits : q.val < 256 := q.isLt.trans (by decide)
    obtain ⟨orig,addr⟩ := unpack (draw (words q)).val q.val (shift r) (draw (words q)).isLt fits
    refine List.mem_map.mpr ⟨q, CompressedQueries.sorted_mem _ q, ?_⟩
    simp only [orig,addr,Fin.ofNat_eq_cast,Fin.cast_val_eq_self]
    rfl
  exact authenticates ok mem 0

/-- The FRI suffix starts after the input MMCS proof. Rounds consume their
siblings in key order. Acceptance requires exhausting this suffix. -/
def verifyFri (words : Draws) (hash : Bytes → Digest) (bytes : Round → Query → Bytes)
    (roots : Round → Digest) (suffix : List (Row 1)) : Prop :=
  CompressedQueries.checkRounds (fun r => verify hash (fun _ => roots r) (height r)
    (frontier words r hash (bytes r))) (List.finRange 8) suffix = some []

theorem all_rows {words hash bytes roots suffix} (ok : verifyFri words hash bytes roots suffix)
    (r : Round) (q : Query) :
    ∃ path, path.length = height r ∧
      (walk hash (row (words q) r).val (hash (bytes r q)) path).2 = roots r := by
  obtain ⟨_,_,checked⟩ := CompressedQueries.round_success ok (List.mem_finRange r)
  exact authenticated words r hash (bytes r) (roots r) checked q

/-- Two accepted FRI suffixes assigning different bytes to the same round
address under the same root expose distinct hash inputs with equal digests. -/
theorem binding {w₁ w₂ hash b₁ b₂ roots₁ roots₂ s₁ s₂}
    (ok₁ : verifyFri w₁ hash b₁ roots₁ s₁) (ok₂ : verifyFri w₂ hash b₂ roots₂ s₂)
    (r : Round) (q₁ q₂ : Query) (root : roots₁ r = roots₂ r)
    (addr : row (w₁ q₁) r = row (w₂ q₂) r) (diff : b₁ r q₁ ≠ b₂ r q₂) :
    ∃ x y, x ≠ y ∧ hash x = hash y := by
  obtain ⟨p,hp,left⟩ := all_rows ok₁ r q₁
  obtain ⟨q,hq,right⟩ := all_rows ok₂ r q₂
  rw [← addr] at right
  obtain ⟨x,_,y,_,collision⟩ := openingCollision hash _ _ _ p q (hp.trans hq.symm) diff
    (left.trans (root.trans right.symm))
  exact ⟨x,y,collision⟩

end SealStark.RootQueryRows
