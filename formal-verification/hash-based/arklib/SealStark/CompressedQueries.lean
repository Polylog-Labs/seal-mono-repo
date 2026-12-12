module

public import SealPool.SparseOpenings
public import SealStark.QueryPositions

/-! Authenticate actual direct-verifier query addresses after permuting tags,
deduplicating equal keys, and consuming the pruned sibling stream. -/

@[expose] public section

namespace SealStark.CompressedQueries

open SealPool OpeningBinding SparseOpenings QueryPositions CalldataField

/-- The insertion loop in sort_queries scans left from the end of the filled
permutation array. Represent its already-filled prefix in reverse order. -/
def insertBack {n : ℕ} (key : Fin n → U256) (q : Fin n) : List (Fin n) → List (Fin n)
  | [] => [q]
  | u::tail => if key u < key q then q::u::tail else u::insertBack key q tail

private theorem insert_mem {n : ℕ} (key : Fin n → U256) (u q : Fin n) (xs : List (Fin n)) :
    u ∈ insertBack key q xs ↔ u = q ∨ u ∈ xs := by
  induction xs with
  | nil => simp [insertBack]
  | cons x xs ih =>
    unfold insertBack
    split
    · simp only [List.mem_cons]
    · simp only [List.mem_cons,ih]; tauto

def sorted {n : ℕ} (key : Fin n → U256) : List (Fin n) :=
  ((List.finRange n).foldl (fun back q => insertBack key q back) []).reverse

theorem sorted_mem {n : ℕ} (key : Fin n → U256) (q : Fin n) : q ∈ sorted key := by
  have keep (xs back : List (Fin n)) :
      q ∈ xs.foldl (fun acc i => insertBack key i acc) back ↔ q ∈ xs ∨ q ∈ back := by
    induction xs generalizing back with
    | nil => simp
    | cons x xs ih => rw [List.foldl_cons,ih,insert_mem,List.mem_cons]; tauto
  exact List.mem_reverse.mpr ((keep _ _).mpr (Or.inl (List.mem_finRange q)))

private theorem insert_descending {n : ℕ} (key : Fin n → U256) (q : Fin n)
    (xs : List (Fin n)) (desc : xs.Pairwise (fun a b => (key b).toNat ≤ (key a).toNat)) :
    (insertBack key q xs).Pairwise (fun a b => (key b).toNat ≤ (key a).toNat) := by
  induction xs with
  | nil => simp [insertBack]
  | cons x xs ih =>
    obtain ⟨head, tail⟩ := List.pairwise_cons.mp desc
    simp only [insertBack]
    split
    · rename_i less
      rw [BitVec.lt_def] at less
      apply List.pairwise_cons.mpr
      refine ⟨?_, desc⟩
      intro y hy
      rcases List.mem_cons.mp hy with rfl | hy
      · exact less.le
      · exact (head y hy).trans less.le
    · rename_i ge
      rw [BitVec.lt_def] at ge
      apply List.pairwise_cons.mpr
      refine ⟨?_, ih tail⟩
      intro y hy
      rcases (insert_mem key y q xs).mp hy with rfl | hy
      · exact le_of_not_gt ge
      · exact head y hy

/-- The tags of the permutation produced by the generated insertion loop
appear in ascending order. -/
theorem sorted_order {n : ℕ} (key : Fin n → U256) :
    (sorted key).Pairwise (fun a b => (key a).toNat ≤ (key b).toNat) := by
  have descending (qs xs : List (Fin n))
      (valid : xs.Pairwise (fun a b => (key b).toNat ≤ (key a).toNat)) :
      (qs.foldl (fun acc q => insertBack key q acc) xs).Pairwise (fun a b => (key b).toNat ≤ (key a).toNat) := by
    induction qs generalizing xs with
    | nil => exact valid
    | cons q qs ih => exact ih _ (insert_descending key q xs valid)
  apply List.pairwise_reverse.mpr
  exact descending _ [] (by simp)

/-- Retain the first tag at each projected address in the sorted scan.
The previous-address parameter is the verifier's running `last`. -/
def retainFirst {α : Type} (key : α → ℕ) (last : Option ℕ) : List α → List α
  | [] => []
  | q::qs =>
    if last = some (key q) then retainFirst key last qs
    else q :: retainFirst key (some (key q)) qs

theorem retainFirst_covers {α : Type} (key : α → ℕ) (last : Option ℕ) {qs : List α}
    {q : α} (mem : q ∈ qs) :
    last = some (key q) ∨ ∃ lead ∈ retainFirst key last qs, key lead = key q := by
  induction qs generalizing last with
  | nil => simp at mem
  | cons x xs ih =>
    simp only [retainFirst]
    by_cases skip : last = some (key x)
    · rw [ite_eq_left skip]
      rcases List.mem_cons.mp mem with rfl | later
      · exact .inl skip
      · exact ih last later
    · rw [ite_eq_right skip]
      rcases List.mem_cons.mp mem with rfl | later
      · exact .inr ⟨q, List.mem_cons_self, rfl⟩
      rcases ih (some (key x)) later with same | ⟨lead, next, eq⟩
      · exact .inr ⟨x, List.mem_cons_self, Option.some.inj same⟩
      · exact .inr ⟨lead, List.mem_cons_of_mem _ next, eq⟩

abbrev Draws := Fin 17 → Fin (2^32)
abbrev LeafBytes (t : ℕ) := Fin 17 → Fin t → Bytes

/-- Read a digest by the low byte of its sort tag. The upper bits carry the
physical node key, shifted by the cumulative FRI arities for this tree. -/
def frontier {t : ℕ} (c : Bool) (tree : TreeId c) (words : Draws) (hash : Bytes → Digest)
    (bytes : LeafBytes t) : List (Node t) :=
  let key := fun q => tag c (words q) q
  (sorted key).map fun q =>
    let orig := Fin.ofNat 17 (key q &&& 255).toNat
    let k := (key q >>> (8+(paths c)[tree.val].1)).toNat
    (k, fun j => hash (bytes orig j))

theorem requested {t : ℕ} (c : Bool) (tree : TreeId c) (words : Draws) (hash : Bytes → Digest)
    (bytes : LeafBytes t) (q : Fin 17) :
    ((atDraw c (words q) tree).2.val, fun j => hash (bytes q j)) ∈ frontier c tree words hash bytes := by
  obtain ⟨slot,idx⟩ := tag_decode c (words q) q tree
  refine List.mem_map.mpr ⟨q, sorted_mem _ q, ?_⟩
  have orig : Fin.ofNat 17 q.val = q := Fin.ext (Nat.mod_eq_of_lt q.isLt)
  simp only [slot,idx,orig]

/-- Check one compressed frontier against the key's exact path height. Use
three columns for the input roots, and one for each FRI root. -/
def verifyTree {t : ℕ} (c : Bool) (tree : TreeId c) (words : Draws) (hash : Bytes → Digest)
    (bytes : LeafBytes t) (roots : Row t) (stream : List (Row t)) : Option (List (Row t)) :=
  verify hash roots (paths c)[tree.val].2 (frontier c tree words hash bytes) stream

theorem query_path {t : ℕ} (c : Bool) (tree : TreeId c) (words : Draws) (hash : Bytes → Digest)
    (bytes : LeafBytes t) (roots : Row t) {s rem} (ok : verifyTree c tree words hash bytes roots s = some rem)
    (q : Fin 17) (j : Fin t) :
    ∃ path, path.length = (paths c)[tree.val].2 ∧
      (walk hash (atDraw c (words q) tree).2.val (hash (bytes q j)) path).2 = roots j :=
  authenticates ok (requested c tree words hash bytes q) j

/-- Sibling hashes on the wire form consecutive groups of three for the
input frontier and single hashes for each FRI frontier. Keep a common cursor
in digest units so unused entries can be read with the next tree's width. -/
def groups (t : ℕ) (stream : Array Digest) (cursor : ℕ) : List (Row t) :=
  List.ofFn fun i : Fin ((stream.size-cursor)/t) => fun j =>
    stream[cursor+t*i.val+j.val]!

def checkAt {t : ℕ} (c : Bool) (tree : TreeId c) (words : Draws) (hash : Bytes → Digest)
    (bytes : LeafBytes t) (roots : Row t) (stream : Array Digest) (cursor : ℕ) : Option ℕ := do
  let s := groups t stream cursor
  let remaining ← verifyTree c tree words hash bytes roots s
  return cursor + t*(s.length-remaining.length)

theorem cursor_bounds {t : ℕ} {c tree words hash} {bytes : LeafBytes t} {roots stream cursor next}
    (start : cursor ≤ stream.size) (ok : checkAt c tree words hash bytes roots stream cursor = some next) :
    cursor ≤ next ∧ next ≤ stream.size := by
  simp only [checkAt,bind,pure,Option.bind_eq_some_iff,Option.some.injEq] at ok
  obtain ⟨rem,_,rfl⟩ := ok
  constructor
  · omega
  · have h := Nat.mul_le_mul_left t (Nat.sub_le (groups t stream cursor).length rem.length)
    simp only [groups,List.length_ofFn] at h
    have limit := Nat.div_mul_le_self (stream.size-cursor) t
    rw [Nat.mul_comm] at limit
    change cursor + t*((groups t stream cursor).length-rem.length) ≤ stream.size
    simp only [groups,List.length_ofFn]
    omega

def input (c : Bool) : TreeId c := ⟨0,by cases c <;> decide⟩
def rounds (c : Bool) : List (TreeId c) := (List.finRange (paths c).length).drop 3

structure Bundle (c : Bool) where
  inputBytes : LeafBytes 3
  inputRoots : Row 3
  friBytes : TreeId c → LeafBytes 1
  friRoots : TreeId c → Row 1

def checkRounds (step : α → σ → Option σ) : List α → σ → Option σ
  | [],cursor => some cursor
  | i::tail,cursor => (step i cursor).bind (checkRounds step tail)

/-- Accept the input trees in lockstep, then the key's FRI rounds in order,
and require exact exhaustion of the serialized digest stream. -/
def verifyBundle (c : Bool) (words : Draws) (hash : Bytes → Digest) (b : Bundle c)
    (stream : Array Digest) : Option Unit := do
  let after ← checkAt c (input c) words hash b.inputBytes b.inputRoots stream 0
  let last ← checkRounds (fun i => checkAt c i words hash (b.friBytes i) (b.friRoots i) stream)
    (rounds c) after
  if last = stream.size then some () else none

theorem round_success {step : α → σ → Option σ} {ls : List α} {start last i}
    (ok : checkRounds step ls start = some last) (mem : i ∈ ls) : ∃ pos next, step i pos = some next := by
  induction ls generalizing start with
  | nil => simp at mem
  | cons x xs ih =>
    obtain ⟨after,h,rest⟩ := Option.bind_eq_some_iff.mp ok
    rcases List.mem_cons.mp mem with eq | tail
    · exact eq ▸ ⟨_,_,h⟩
    · exact ih rest tail

/-- One acceptance authenticates every requested input row and every FRI
coset at its own projected address. Paths for repeated queries may coincide. -/
theorem all_paths (c : Bool) (words : Draws) (hash : Bytes → Digest) (b : Bundle c) (stream : Array Digest)
    (ok : verifyBundle c words hash b stream = some ()) (q : Fin 17) :
    (∀ j : Fin 3, ∃ path, path.length = (paths c)[(input c).val].2 ∧
      (walk hash (atDraw c (words q) (input c)).2.val (hash (b.inputBytes q j)) path).2 = b.inputRoots j) ∧
    ∀ tree ∈ rounds c, ∃ path, path.length = (paths c)[tree.val].2 ∧
      (walk hash (atDraw c (words q) tree).2.val (hash (b.friBytes tree q 0)) path).2 = b.friRoots tree 0 := by
  simp only [verifyBundle,bind,Option.bind_eq_some_iff] at ok
  obtain ⟨_,initial,_,friOk,_⟩ := ok
  simp only [checkAt,bind,Option.bind_eq_some_iff] at initial
  obtain ⟨_,treeOk,_⟩ := initial
  constructor
  · exact fun j => query_path _ _ _ _ _ _ treeOk q j
  · intro tree mem
    obtain ⟨_,_,h⟩ := round_success friOk mem
    simp only [checkAt,bind,Option.bind_eq_some_iff] at h
    obtain ⟨_,opened,_⟩ := h
    exact query_path _ _ _ _ _ _ opened q 0

def Bundle.bytesAt {c : Bool} (b : Bundle c) (tree : TreeId c) (q : Fin 17) : Bytes :=
  if h : tree.val < 3 then b.inputBytes q ⟨tree.val,h⟩ else b.friBytes tree q 0

def Bundle.rootAt {c : Bool} (b : Bundle c) (tree : TreeId c) : Digest :=
  if h : tree.val < 3 then b.inputRoots ⟨tree.val,h⟩ else b.friRoots tree 0

theorem authenticated_at (c : Bool) (words : Draws) (hash : Bytes → Digest) (b : Bundle c)
    (s : Array Digest) (ok : verifyBundle c words hash b s = some ()) (tree : TreeId c) (q : Fin 17) :
    ∃ path, path.length = (paths c)[tree.val].2 ∧
      (walk hash (atDraw c (words q) tree).2.val (hash (b.bytesAt tree q)) path).2 = b.rootAt tree := by
  obtain ⟨inputs,fri⟩ := all_paths c words hash b s ok q
  by_cases h : tree.val < 3
  · have geom : (paths c)[tree.val] = (paths c)[(input c).val] := by
      revert tree
      cases c <;> decide
    simpa only [Bundle.bytesAt,Bundle.rootAt,dite_eq_left h,atDraw,geom] using inputs ⟨tree.val,h⟩
  · have mem : tree ∈ rounds c := by revert tree; cases c <;> decide
    simpa only [Bundle.bytesAt,Bundle.rootAt,dite_eq_right h] using fri tree mem

/-- Distinct bytes at the same physical address in two complete accepted
bundles with the same tree root yield a concrete hash collision on their
authentication paths. The two transcripts may have different query draws. -/
theorem binding (c : Bool) (tree : TreeId c) (hash : Bytes → Digest)
    (w₁ w₂ : Draws) (b₁ b₂ : Bundle c) {s₁ s₂}
    (ok₁ : verifyBundle c w₁ hash b₁ s₁ = some ()) (ok₂ : verifyBundle c w₂ hash b₂ s₂ = some ())
    (q₁ q₂ : Fin 17) (roots : b₁.rootAt tree = b₂.rootAt tree)
    (addr : (atDraw c (w₁ q₁) tree).2.val = (atDraw c (w₂ q₂) tree).2.val)
    (ne : b₁.bytesAt tree q₁ ≠ b₂.bytesAt tree q₂) :
    let k := (atDraw c (w₁ q₁) tree).2.val
    let u := b₁.bytesAt tree q₁
    let v := b₂.bytesAt tree q₂
    ∃ p q, p.length = (paths c)[tree.val].2 ∧ q.length = (paths c)[tree.val].2 ∧
      (walk hash k (hash u) p).2 = b₁.rootAt tree ∧ (walk hash k (hash v) q).2 = b₂.rootAt tree ∧
      ∃ x ∈ u :: (walk hash k (hash u) p).1, ∃ y ∈ v :: (walk hash k (hash v) q).1,
        x ≠ y ∧ hash x = hash y := by
  obtain ⟨p,hp,left⟩ := authenticated_at c w₁ hash b₁ s₁ ok₁ tree q₁
  obtain ⟨q,hq,right⟩ := authenticated_at c w₂ hash b₂ s₂ ok₂ tree q₂
  rw [← addr] at right
  exact ⟨p,q,hp,hq,left,right,openingCollision hash _ _ _ p q (hp.trans hq.symm) ne
    (left.trans (roots.trans right.symm))⟩

end SealStark.CompressedQueries
