module

public import SealStark.RootSplit

/-!
# Common transcript indices of the 16-slot verifier

The last twenty-two raw 32-bit draws are masked to 24 bits and stored at M_IDX.
Stage 6 copies those 704 bytes into two Keccak preimages. The destination
in the input claim is byte 96, while the FRI claim starts its indices at byte
256. The path checker loads a full big-endian word at either destination.
-/

@[expose] public section

namespace SealStark.RootClaimIndices

open SealPool.OpeningBinding RootSplit
open RootQueryRows (Query Draws)

/-- The M_IDX values, each represented by its low 24 bits in a 32-bit carrier. -/
def masked (raw : Draws) : Draws := fun q =>
  ⟨(RootQueryRows.draw (raw q)).val, (RootQueryRows.draw (raw q)).isLt.trans (by decide)⟩

/-- A zero-extended EVM mstore of a 24-bit index. -/
def store (x : Fin (2^24)) : Digest :=
  ⟨(List.replicate 29 (0 : UInt8) ++
    [(x.val / 65536).toUInt8, (x.val / 256).toUInt8, x.val.toUInt8]).toArray, by simp⟩

private theorem load_store (x : Fin (2^24)) :
    (store x).toList.foldl (fun acc byte => 256*acc + byte.toNat) 0 = x.val := by
  have pad : (List.replicate 29 (0 : UInt8)).foldl
      (fun acc byte => 256*acc + byte.toNat) 0 = 0 := by decide
  simp only [store, Vector.toList_mk, List.foldl_append, pad, List.foldl_cons,
    List.foldl_nil, Nat.toUInt8, UInt8.toNat_ofNat']
  omega

/-- Word-addressed mcopy into the existing roots and leaf digest array.
The initial contents of the entire query region may be arbitrary. -/
def copy {fri : Bool} (raw : Draws) (h : Head fri) : Head fri :=
  Vector.ofFn fun i =>
    if region : rootCount fri ≤ i.val ∧ i.val < rootCount fri + VerifierMul.rootQueries then
      store (RootQueryRows.draw (raw ⟨i.val - rootCount fri, by omega⟩))
    else h[i.val]

theorem destinations :
    32 * rootCount false = 96 ∧ 32 * rootCount true = 256 ∧
    32 * VerifierMul.rootQueries = 704 ∧
    VerifierMul.rootIndexBase + 32 * VerifierMul.rootQueries =
      VerifierMul.rootPermutationBase := by decide

theorem query_copy {fri : Bool} (raw : Draws) (h : Head fri) (q : Query) :
    queryIndex (copy raw h) q = (masked raw q).val := by
  have region : rootCount fri ≤ rootCount fri + q.val ∧
      rootCount fri + q.val < rootCount fri + VerifierMul.rootQueries := by omega
  simp only [queryIndex, copy, Vector.getElem_ofFn, dite_eq_left region, Nat.add_sub_cancel_left,
    Fin.eta, load_store, masked]

theorem root_copy {fri : Bool} (raw : Draws) (h : Head fri) (r : Fin (rootCount fri)) :
    root (copy raw h) r = root h r := by
  simp only [root, copy, Vector.getElem_ofFn]
  rw [dite_eq_right (by omega)]

theorem leaf_copy {fri : Bool} (raw : Draws) (h : Head fri) (s : Fin (slotCount fri)) (q : Query) :
    leaf (copy raw h) s q = leaf h s q := by
  simp only [leaf, copy, Vector.getElem_ofFn]
  rw [dite_eq_right (by omega)]

theorem indices_copy {fri : Bool} (raw : Draws) (h : Head fri) :
    indices (copy raw h) = some (masked raw) := by
  have fits : ∀ q, queryIndex (copy raw h) q < 2^24 := by
    intro q
    rw [query_copy]
    exact (RootQueryRows.draw (raw q)).isLt
  unfold indices
  split
  case isFalse h => exact False.elim (h fits)
  apply congrArg some
  funext q
  exact Fin.ext (query_copy raw h q)

/-- The two stage-6 claim heads share exactly the same source words. -/
def emit (raw : Draws) (heads : Heads) : Heads :=
  ⟨copy raw heads.input, copy raw heads.fri⟩

theorem common_indices (raw : Draws) (heads : Heads) :
    indices (emit raw heads).input = some (masked raw) ∧
    indices (emit raw heads).fri = some (masked raw) :=
  ⟨indices_copy raw heads.input, indices_copy raw heads.fri⟩

/-- Discharge both index hypotheses of the split and inline authentication
theorems. The only inputs besides the transcript draws and the root/leaf data
are the two duplicate-row checks on that data before the claim copies. -/
theorem evaluated (raw : Draws) (heads : Heads)
    (inputs : RootInputMmcs.Consistent (masked raw) (leaf heads.input))
    (fri : ∀ r : RootQueryRows.Round,
      (CompressedQueries.sorted (RootInputMmcs.queryTag (masked raw))).IsChain
      (fun a b => RootInputMmcs.projected (masked raw) (RootQueryRows.shift r) a =
        RootInputMmcs.projected (masked raw) (RootQueryRows.shift r) b →
        leaf heads.fri r a = leaf heads.fri r b)) :
    EvaluatedClaims (emit raw heads) (masked raw) := by
  have leaves (tag : Bool) (h : Head tag) : leaf (copy raw h) = leaf h :=
    funext fun s => funext fun q => leaf_copy raw h s q
  refine ⟨(common_indices raw heads).1, (common_indices raw heads).2, ?_, ?_⟩
  · simpa only [emit, leaves] using inputs
  · simpa only [emit, leaves] using fri

/-- A single authenticated input or FRI row is always addressed by the
masked draw from the same transcript, even if two draws collide after masking. -/
theorem same_query (raw : Draws) (heads : Heads) (q : Query) :
    queryIndex (emit raw heads).input q = (raw q).val % 2^24 ∧
    queryIndex (emit raw heads).fri q = (raw q).val % 2^24 := by
  simp only [emit, query_copy, masked, RootQueryRows.draw, QuerySampling.lowBits_eq,
    and_self]

end SealStark.RootClaimIndices
