module

/-! Hash binding of two authenticated STARK rows at one query index.
A leaf input is the serialized row including its salt. Each internal Keccak input
is the concatenation of the two 32-byte child digests. The paths have the fixed
height of the verifier key. This models individual paths after decompression. -/

@[expose] public section

namespace SealPool.OpeningBinding

abbrev Bytes := List UInt8
abbrev Digest := Vector UInt8 32

def parentInput (i : Nat) (d sibling : Digest) : Bytes :=
  if i % 2 = 0 then d.toList ++ sibling.toList else sibling.toList ++ d.toList

/-- All internal node preimages on the path (leaf level first), and the root. -/
def walk (hash : Bytes → Digest) (i : Nat) (d : Digest) : List Digest → List Bytes × Digest
  | [] => ([], d)
  | s :: rest =>
    let node := parentInput i d s
    let (inputs, root) := walk hash (i / 2) (hash node) rest
    (node :: inputs, root)

private theorem parent_injective_left {i : Nat} {a b x y : Digest}
    (h : parentInput i a x = parentInput i b y) : a = b := by
  unfold parentInput at h
  by_cases even : i % 2 = 0
  · simp only [even, ite_true] at h
    have := congrArg (List.take 32) h
    apply Vector.toList_inj.mp
    simpa using this
  · simp only [even, ite_false] at h
    have := congrArg (List.drop 32) h
    apply Vector.toList_inj.mp
    simpa using this

private theorem pathCollision (hash : Bytes → Digest) (i : Nat) (a b : Digest)
    (p q : List Digest) (height : p.length = q.length) (distinct : a ≠ b)
    (root : (walk hash i a p).2 = (walk hash i b q).2) :
    ∃ x ∈ (walk hash i a p).1, ∃ y ∈ (walk hash i b q).1, x ≠ y ∧ hash x = hash y := by
  induction p generalizing i a b q with
  | nil =>
    have : q = [] := List.length_eq_zero_iff.mp height.symm
    subst q
    exact (distinct root).elim
  | cons s p ih =>
    cases q with
    | nil => simp at height
    | cons t q =>
      simp only [List.length_cons, Nat.succ.injEq] at height
      let x := parentInput i a s
      let y := parentInput i b t
      by_cases hc : hash x = hash y
      · exact ⟨x, List.Mem.head _, y, List.Mem.head _, fun h => distinct (parent_injective_left h), hc⟩
      · obtain ⟨u, hu, v, hv, h⟩ := ih (i / 2) (hash x) (hash y) q height hc root
        exact ⟨u, List.Mem.tail _ hu, v, List.Mem.tail _ hv, h⟩

/-- Two different serialized leaves opening to the same root at the same index
give distinct colliding inputs among the hash calls made by the two openings. -/
theorem openingCollision (hash : Bytes → Digest) (i : Nat) (a b : Bytes)
    (p q : List Digest) (height : p.length = q.length) (distinct : a ≠ b)
    (root : (walk hash i (hash a) p).2 = (walk hash i (hash b) q).2) :
    ∃ x ∈ a :: (walk hash i (hash a) p).1, ∃ y ∈ b :: (walk hash i (hash b) q).1,
      x ≠ y ∧ hash x = hash y := by
  by_cases h : hash a = hash b
  · exact ⟨a, List.Mem.head _, b, List.Mem.head _, distinct, h⟩
  · obtain ⟨x, hx, y, hy, hc⟩ := pathCollision hash i _ _ p q height h root
    exact ⟨x, List.Mem.tail _ hx, y, List.Mem.tail _ hy, hc⟩

end SealPool.OpeningBinding
