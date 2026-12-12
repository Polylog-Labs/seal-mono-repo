module

public import SealPool.OpeningBinding

/-! The 16-slot root verifier's two path caches. The path checkers represent
the generated Merkle procedures, including the fixed preprocessed root.
The prefix checker represents stage 6 through the duplicate-row checks. -/

@[expose] public section

namespace SealPool.SplitRoot

open OpeningBinding

abbrev Hash := Bytes → Digest

def roots (fri : Bool) : Nat := if fri then 8 else 3
def columns (fri : Bool) : Nat := if fri then 8 else 24
def queries : Nat := 20
abbrev headWords (fri : Bool) : Nat := roots fri + (queries + columns fri * queries)

/-- Three or eight roots, 20 full-width indices, then slot-major leaf digests.
The Merkle siblings are excluded from the claim preimage. -/
abbrev Head (fri : Bool) := Vector Digest (headWords fri)

def make (fri : Bool) (rs : Vector Digest (roots fri)) (qs : Vector Digest queries)
    (ds : Vector Digest (columns fri * queries)) : Head fri := rs ++ (qs ++ ds)

def encode {fri : Bool} (h : Head fri) : Bytes := h.toList.flatMap Vector.toList

theorem encode_make (fri : Bool) (rs : Vector Digest (roots fri)) (qs : Vector Digest queries)
    (ds : Vector Digest (columns fri * queries)) :
    encode (make fri rs qs ds) = rs.toList.flatMap Vector.toList ++
      qs.toList.flatMap Vector.toList ++ ds.toList.flatMap Vector.toList := by
  unfold encode make
  rw [Vector.toList_append (xs := rs) (ys := qs ++ ds),
    Vector.toList_append (xs := qs) (ys := ds), List.flatMap_append, List.flatMap_append,
    List.append_assoc]

private theorem flat_injective {a b : List Digest}
    (eq : a.flatMap Vector.toList = b.flatMap Vector.toList) : a = b := by
  induction a generalizing b with
  | nil =>
    cases b with
    | nil => rfl
    | cons y ys =>
      have h := congrArg List.length eq
      simp at h
      omega
  | cons x xs ih =>
    cases b with
    | nil =>
      have h := congrArg List.length eq
      simp at h
    | cons y ys =>
      have h := List.append_inj eq (by simp : x.toList.length = y.toList.length)
      rw [Vector.toList_inj.mp h.1, ih h.2]

theorem encode_injective (fri : Bool) : Function.Injective (@encode fri) :=
  fun _ _ eq => Vector.toList_inj.mp (flat_injective eq)

/-- A stage 7 or 8 checker returns the unread sibling words. Authentication
requires exact exhaustion, as in the calldata cursor check. -/
abbrev PathCheck := (fri : Bool) → Head fri → List Digest → Option (List Digest)
abbrev Cache := Bool → Digest → Prop

def empty : Cache := fun _ _ => False

def insert (cache : Cache) (fri : Bool) (claim : Digest) : Cache :=
  fun tag key => (tag = fri ∧ key = claim) ∨ cache tag key

/-- Each cache belongs to a single immutable verifier. Each successful stage
7 or 8 can write only the digest of its own head in its own namespace. -/
inductive Reachable (hash : Hash) (check : PathCheck) : Cache → Prop where
  | init : Reachable hash check empty
  | authenticate {cache : Cache} {fri : Bool} (head : Head fri) (siblings : List Digest)
      (prior : Reachable hash check cache) (opened : check fri head siblings = some []) :
      Reachable hash check (insert cache fri (hash (encode head)))

private theorem provenance {hash : Hash} {check : PathCheck} {cache : Cache}
    (reach : Reachable hash check cache) {fri : Bool} {claim : Digest} (hit : cache fri claim) :
    ∃ h : Head fri, ∃ s, check fri h s = some [] ∧ hash (encode h) = claim := by
  induction reach with
  | init => exact False.elim hit
  | @authenticate cache tag h s _ opened ih =>
    rcases hit with ⟨rfl, rfl⟩ | old
    · exact ⟨h, s, opened, rfl⟩
    · exact ih old

/-- Bind the cached authentication to the prefix's exact head or exhibit a
collision on the two claim preimages that were actually hashed. -/
theorem cache_hit {hash : Hash} {check : PathCheck} {cache : Cache}
    (reach : Reachable hash check cache) {fri : Bool} (expected : Head fri)
    (hit : cache fri (hash (encode expected))) :
    (∃ s, check fri expected s = some []) ∨
      ∃ h : Head fri, ∃ s, check fri h s = some [] ∧
        encode h ≠ encode expected ∧ hash (encode h) = hash (encode expected) := by
  obtain ⟨h, s, ok, eq⟩ := provenance reach hit
  by_cases same : encode h = encode expected
  · exact Or.inl ⟨s, encode_injective fri same ▸ ok⟩
  · exact Or.inr ⟨h, s, ok, same, eq⟩

structure Heads where
  input : Head false
  fri : Head true

def Heads.at (h : Heads) (fri : Bool) : Head fri :=
  match fri with
  | false => h.input
  | true => h.fri

def prefixSize : Nat := 80652

def accepts (hash : Hash) (cache : Cache) {Statement : Type}
    (evaluate : Bytes → Statement → Option Heads) (proofHead : Bytes) (statement : Statement) : Prop :=
  proofHead.length = prefixSize ∧ ∃ heads, evaluate proofHead statement = some heads ∧
    cache false (hash (encode heads.input)) ∧ cache true (hash (encode heads.fri))

/-- A split acceptance supplies both complete path checks for the heads
reconstructed by stage 6 for this statement, unless the claim hash collided.
This uses only the cache write rules, so the openings can come from different
transactions and any caller. -/
theorem accepted_paths_or_collision {hash : Hash} {check : PathCheck} {cache : Cache}
    (reach : Reachable hash check cache) {Statement : Type}
    {evaluate : Bytes → Statement → Option Heads} {proofHead : Bytes} {statement : Statement}
    (ok : accepts hash cache evaluate proofHead statement) :
    (∃ heads, evaluate proofHead statement = some heads ∧
      ∃ inputSiblings friSiblings, check false heads.input inputSiblings = some [] ∧
        check true heads.fri friSiblings = some []) ∨
    ∃ (fri : Bool) (heads : Heads) (h : Head fri) (s : List Digest),
      evaluate proofHead statement = some heads ∧ check fri h s = some [] ∧
      encode h ≠ encode (heads.at fri) ∧ hash (encode h) = hash (encode (heads.at fri)) := by
  obtain ⟨_, heads, evaluated, input, fri⟩ := ok
  rcases cache_hit reach heads.input input with ⟨is, hi⟩ | ⟨h, s, checked, diff, eq⟩
  · rcases cache_hit reach heads.fri fri with ⟨fs, hf⟩ | ⟨h, s, checked, diff, eq⟩
    · exact Or.inl ⟨heads, evaluated, is, fs, hi, hf⟩
    · exact Or.inr ⟨true, heads, h, s, evaluated, checked, diff, eq⟩
  · exact Or.inr ⟨false, heads, h, s, evaluated, checked, diff, eq⟩

end SealPool.SplitRoot
