module

public import SealStark.RootClaimIndices

/-!
# Duplicate rows in the root verifier

After sorting by the packed tag, dups compares one key and one digest with
the previous pair. all_dups visits 24 input slots and 8 FRI slots. Its
success supplies the two duplicate-row premises of the path checker.
-/

@[expose] public section

namespace SealStark.RootDuplicateRows

open SealPool.OpeningBinding RootSplit RootInputMmcs
open RootQueryRows (Draws)
open CompressedQueries (sorted)

/-- High bits of the packed tag after dropping the ordinal and folded coordinates. -/
def key (words : Draws) (shift : Nat) (q : Query) :=
  (queryTag words q >>> (8 + shift)).toNat

private theorem key_eq (words : Draws) (shift : Nat) : key words shift = projected words shift := by
  funext q
  exact (QueryPositions.unpack _ _ shift (RootQueryRows.draw (words q)).isLt
    (q.isLt.trans (by decide))).2

private theorem unpack_ordinal (words : Draws) (q : Query) :
    (queryTag words q &&& 255).toNat = q.val :=
  (QueryPositions.unpack _ _ 0 (RootQueryRows.draw (words q)).isLt (q.isLt.trans (by decide))).1

/-- The low byte selects the original digest even when two projections agree. -/
def ordinal (words : Draws) (q : Query) : Query :=
  ⟨(queryTag words q &&& 255).toNat, by rw [unpack_ordinal]; exact q.isLt⟩

private theorem ordinal_eq (words : Draws) (q : Query) : ordinal words q = q :=
  Fin.ext (unpack_ordinal words q)

/-- One pass of dups. The previous key and digest are updated even on repeats. -/
def scan (address : Query → Nat) (data : Query → Digest)
    (last : Nat) (ld : Digest) : List Query → Bool
  | [] => true
  | q :: qs =>
    let k := address q
    let d := data q
    (!(k == last) || d == ld) && scan address data k d qs

theorem checked (address : Query → Nat) (data : Query → Digest)
    (qs : List Query) (last : Nat) (ld : Digest)
    (ok : scan address data last ld qs = true) :
    qs.IsChain (fun a b => address a = address b → data a = data b) := by
  induction qs generalizing last ld with
  | nil => simp
  | cons a qs ih =>
    rw [scan, Bool.and_eq_true] at ok
    have rest := ih _ _ ok.2
    cases qs with
    | nil => simp
    | cons b bs =>
      rw [List.isChain_cons_cons]
      refine ⟨?_, rest⟩
      intro same
      have step := ok.2
      rw [scan, Bool.and_eq_true] at step
      have h := step.1
      simp only [same, beq_self_eq_true, Bool.not_true, Bool.false_or, beq_iff_eq] at h
      exact h.symm

private theorem chain_all {ι : Type} (rel : ι → Query → Query → Prop)
    (qs : List Query) (h : ∀ i, qs.IsChain (rel i)) :
    qs.IsChain (fun a b => ∀ i, rel i a b) := by
  induction qs with
  | nil => simp
  | cons a qs ih =>
    cases qs with
    | nil => simp
    | cons b bs =>
      rw [List.isChain_cons_cons]
      exact ⟨fun i => (List.isChain_cons_cons.mp (h i)).1,
        ih (fun i => (List.isChain_cons_cons.mp (h i)).2)⟩

def dups (words : Draws) (dig : Query → Digest) (shift : Nat) : Bool :=
  scan (key words shift) (fun q => dig (ordinal words q)) (2^256-1) (Vector.replicate 32 0)
    (sorted (queryTag words))

theorem dups_checked {words : Draws} {dig : Query → Digest} {shift : Nat}
    (ok : dups words dig shift = true) :
    (sorted (queryTag words)).IsChain
      (fun a b => projected words shift a = projected words shift b → dig a = dig b) := by
  unfold dups at ok
  simp only [key_eq, ordinal_eq] at ok
  exact checked _ _ _ _ _ ok

abbrev Slot := Fin (4 * VerifierMul.rootHeights.length)

/-- The last u32 in each D_SLOT triple is the shift, in tree-major order. -/
def inputDepth (s : Slot) : Nat :=
  24 - height ⟨s.val % VerifierMul.rootHeights.length, Nat.mod_lt _ (by decide)⟩

theorem slot_depth (tree : Tree) (g : Group) : inputDepth (slot tree g) = 24 - height g := by
  revert tree g
  decide

def allDups (words : Draws) (heads : Heads) : Bool :=
  ((List.finRange (4 * VerifierMul.rootHeights.length)).all fun s =>
    dups words (leaf heads.input s) (inputDepth s)) &&
  ((List.finRange 8).all fun r =>
    dups words (leaf heads.fri r) (RootQueryRows.shift r))

/-- Starting with a single Boolean success, recover consistency of all four
trees at every injected height, and of every round of FRI. -/
theorem evaluated {raw : Draws} {heads : Heads}
    (ok : allDups (RootClaimIndices.masked raw) heads = true) :
    EvaluatedClaims (RootClaimIndices.emit raw heads) (RootClaimIndices.masked raw) := by
  rw [allDups, Bool.and_eq_true, List.all_eq_true, List.all_eq_true] at ok
  apply RootClaimIndices.evaluated
  · intro g
    let words := RootClaimIndices.masked raw
    let row := inputRow (leaf heads.input) g
    let same := fun a b => projected words (24 - height g) a = projected words (24 - height g) b
    have perTree (tree : Tree) : (sorted (queryTag words)).IsChain
        (fun a b => same a b → row a tree = row b tree) := by
      have pass := ok.1 (slot tree g) (List.mem_finRange _)
      rw [slot_depth] at pass
      exact dups_checked pass
    have together := chain_all (fun t a b => same a b → row a t = row b t) _ perTree
    exact together.imp fun _ _ h eq => funext fun t => h t eq
  · intro r
    exact dups_checked (ok.2 r (List.mem_finRange _))

/-- Inline acceptance authenticates both sets of rows for the sampled indices.
No equality of externally supplied index arrays is assumed. -/
theorem inline_rows {raw : Draws} {heads : Heads} {hash : Hash} {preprocessed : Digest} {siblings}
    (ok : allDups (RootClaimIndices.masked raw) heads = true)
    (accepted : inline hash preprocessed (RootClaimIndices.emit raw heads) siblings = some []) :
    AuthenticatedRows hash preprocessed (RootClaimIndices.emit raw heads)
      (RootClaimIndices.masked raw) :=
  inline_authenticates (evaluated ok) accepted

/-- A reachable split cache gives the same rows, or two distinct accepted
claim preimages have the same digest. -/
theorem split_rows {raw : Draws} {heads : Heads} {hash : Hash} {preprocessed : Digest} {cache}
    (ok : allDups (RootClaimIndices.masked raw) heads = true)
    (reach : Reachable hash preprocessed cache)
    (accepted : split hash cache (RootClaimIndices.emit raw heads)) :
    AuthenticatedRows hash preprocessed (RootClaimIndices.emit raw heads)
      (RootClaimIndices.masked raw) ∨
    ∃ (fri : Bool) (h : Head fri) (siblings : List Digest),
      checkPath hash preprocessed fri h siblings = some [] ∧
      Collision hash (encode h) (encode ((RootClaimIndices.emit raw heads).at fri)) :=
  split_authenticates (evaluated ok) reach accepted

end SealStark.RootDuplicateRows
