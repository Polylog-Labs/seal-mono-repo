module

public import SealStark.RootQueryRows

/-! The first radix-two pass reads adjacent 20-byte values from the settlement
FRI leaf. EVM loads are 32 bytes. Show that bytes outside the hashed row cannot
affect its five little-endian coefficient reads, including on the last pair. -/

@[expose] public section

namespace SealStark.RootFoldBytes

open CalldataField VerifierMul RootQueryRows SealPool OpeningBinding

/-- The two wide accumulators of fold2_raw, prior to wide_red. The weights
are ten EVM words already prepared for this round. All operations here use
EVM word arithmetic, including for noncanonical four-byte inputs. -/
def accumulate (sum diff : Fin 5 → U256) (w : Fin 10 → U256) : U256 :=
  let a := sum 0 + diff 0*w 0
  let b := diff 0*w 1
  let a := a + (sum 1 <<< 85) + diff 1*w 2
  let b := b + diff 1*w 3
  let a := a + (sum 2 <<< 170) + diff 2*w 4
  let b := b + diff 2*w 5
  let b := b + sum 3
  let a := a + diff 3*w 6
  let b := b + diff 3*w 7 + (sum 4 <<< 85)
  rootWideReduce (a + diff 4*w 8) (b + diff 4*w 9)

def butterfly (x y : Fin 5 → U256) (u : U256) (w : Fin 10 → U256) : U256 :=
  accumulate (fun i => x i + y i)
    (fun i => YulWord.mulmod (x i + (0x17d000003-y i)) u 2130706433) w

def weights (load : U256 → U256) (wp : U256) (i : Fin 10) :=
  load (wp + word (32*i.val))

set_option maxHeartbeats 1000000 in
/-- Interpret the actual straight-line procedure on arbitrary memory words. -/
theorem fold_pair (load : U256 → U256) (pa u wp : U256) :
    rootFoldPair pa u wp load =
      butterfly (fun i => little32 (load pa) ⟨i.val,by omega⟩)
        (fun i => little32 (load (pa+20)) ⟨i.val,by omega⟩) u (weights load wp) := by
  have zero (v : U256) : lane32 v ⟨(0 : Fin 5).val, by decide⟩ = v >>> (224 : ℕ) :=
    (first_lane v).symm
  simp only [← swap_lanes, butterfly, accumulate, weights, rootFoldPair, zero]
  rw [show wp + word (32*(0 : Fin 10).val) = wp from BitVec.add_zero wp]
  rfl

abbrev Memory := List UInt8
def load (m : Memory) := calldataLoad (m.map UInt8.toFin)
abbrev rowBase := VerifierMul.rootRowBase
def length (r : RootQueryRows.Round) := 20 * 2^arity r

/-- Keccak input at M_ROW, with ordinary EVM zero-extension. -/
def bytes (m : Memory) (r : RootQueryRows.Round) : Bytes :=
  List.ofFn fun j : Fin (length r) => m[rowBase+j.val]?.getD 0

abbrev Pair (r : RootQueryRows.Round) := Fin (2^arity r / 2)
def address {r} (i : Pair r) := word (rowBase+40*i.val)

private theorem bounds (r : RootQueryRows.Round) (i : Pair r) :
    40*i.val+40 ≤ length r ∧ rowBase+40*i.val+20 < 2^256 := by
  have hi := i.isLt
  have h : 2^arity r ≤ 8 := by fin_cases r <;> decide
  unfold length rowBase VerifierMul.rootRowBase
  omega

private theorem same_byte {m n : Memory} {r} (eq : bytes m r = bytes n r)
    (j : ℕ) (inside : j < length r) :
    m[rowBase+j]?.getD 0 = n[rowBase+j]?.getD 0 := by
  have h := congrArg (fun a : Bytes => a[j]?.getD 0) eq
  simpa [bytes,inside] using h

private theorem limb {m n : Memory} {r : RootQueryRows.Round} (eq : bytes m r = bytes n r)
    (i : Pair r) (delta : ℕ) (side : delta = 0 ∨ delta = 20) (j : Fin 5) :
    little32 (load m (address i + word delta)) ⟨j.val,by omega⟩ =
      little32 (load n (address i + word delta)) ⟨j.val,by omega⟩ := by
  obtain ⟨bound, fits⟩ := bounds r i
  have ptr : rowBase+40*i.val+delta < 2^256 := by omega
  simp only [load,little_load,address,word,← BitVec.ofNat_add,BitVec.toNat_ofNat,Nat.mod_eq_of_lt ptr]
  apply congrArg assembleLE
  funext k
  have h := same_byte eq (40*i.val+delta+4*j.val+k.val) (by omega)
  simp only [← Nat.add_assoc] at h
  have mapped (o : Option UInt8) : (o.map UInt8.toFin).getD 0 = (o.getD 0).toFin := by
    cases o <;> rfl
  simpa only [List.getElem?_map,mapped,← Nat.add_assoc] using
    congrArg (fun b : UInt8 => word b.toFin.val) h

/-- With the same inverse-domain value and round weights, the entire hashed
row determines each parsed first-level butterfly output. The two EVM memories
may differ everywhere outside that row, apart from the ten weight words. -/
theorem determined {m n : Memory} {r : RootQueryRows.Round} (i : Pair r)
    (eq : bytes m r = bytes n r) (u wp : U256)
    (hw : weights (load m) wp = weights (load n) wp) :
    rootFoldPair (address i) u wp (load m) = rootFoldPair (address i) u wp (load n) := by
  rw [fold_pair (load m),fold_pair (load n),hw]
  have left (j : Fin 5) := limb eq i 0 (Or.inl rfl) j
  have right (j : Fin 5) := limb eq i 20 (Or.inr rfl) j
  apply congrArg₂ (fun x y => butterfly x y u (weights (load n) wp))
  · funext j
    exact (show address i + word 0 = address i from BitVec.add_zero _) ▸ left j
  · funext j
    exact right j

/-- The two 32-byte loads for a pair and the first-level output stores occupy
disjoint ranges for every round in the generated layout. Even the final EVM
load extending twelve bytes past the leaf ends before M_FV. -/
theorem scratch_layout (r : RootQueryRows.Round) (i : Pair r) :
    rowBase + 40*i.val + 20 + 32 ≤ VerifierMul.rootFoldBase ∧
    VerifierMul.rootFoldBase + 32*i.val + 32 ≤ VerifierMul.rootWeightsBase := by
  have h : 2^arity r ≤ 8 := by fin_cases r <;> decide
  have hi := i.isLt
  unfold rowBase VerifierMul.rootRowBase VerifierMul.rootFoldBase VerifierMul.rootWeightsBase
  omega

/-- A discrepancy in a parsed butterfly output at a common FRI address,
with common weights and inverse-domain input, gives a hash collision. -/
theorem binding {w₁ w₂ : Draws} {hash roots₁ roots₂ s₁ s₂}
    (m n : RootQueryRows.Round → RootQueryRows.Query → Memory)
    (ok₁ : verifyFri w₁ hash (fun r q => bytes (m r q) r) roots₁ s₁)
    (ok₂ : verifyFri w₂ hash (fun r q => bytes (n r q) r) roots₂ s₂)
    (r : RootQueryRows.Round) (q₁ q₂ : RootQueryRows.Query) (sameRoot : roots₁ r = roots₂ r)
    (sameRow : row (w₁ q₁) r = row (w₂ q₂) r)
    (i : Pair r) (u wp : U256)
    (hw : weights (load (m r q₁)) wp = weights (load (n r q₂)) wp)
    (different : rootFoldPair (address i) u wp (load (m r q₁)) ≠
      rootFoldPair (address i) u wp (load (n r q₂))) :
    ∃ a b, a ≠ b ∧ hash a = hash b :=
  RootQueryRows.binding ok₁ ok₂ r q₁ q₂ sameRoot sameRow
    (fun eq => different (determined i eq u wp hw))

end SealStark.RootFoldBytes
