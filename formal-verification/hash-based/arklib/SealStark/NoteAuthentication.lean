import SealStark.NoteCommitments

/-! A mismatch between an opened leaf and the snapshot leaf yields a pair of
distinct sixteen-lane inputs at the same level of the two authentication paths. -/
namespace SealStark.NoteAuthentication

open NoteCommitments SealPool

def ordered (x sibling : Digest) (i : Nat) : Input :=
  if i % 2 = 0 then pair x sibling else pair sibling x

def inputs (hash : Input → Digest) (x : Digest) (i : Nat) : List Digest → List Input
  | [] => []
  | s :: rest => ordered x s i :: inputs hash (hash (ordered x s i)) (i/2) rest

def Collision (hash : Input → Digest) (x y : Digest) (i : Nat) (p q : List Digest) : Prop :=
  ∃ t ∈ (inputs hash x i p).zip (inputs hash y i q), t.1 ≠ t.2 ∧ hash t.1 = hash t.2

private theorem path_step (H : Hash Digest) (hash : Input → Digest)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (x s : Digest) (i : Nat) :
    H.out (pathBlock x s i) = hash (ordered x s i) := by
  by_cases even : i % 2 = 0 <;> simp [pathBlock,ordered,even,node]

private theorem compare (H : Hash Digest) (hash : Input → Digest)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (p q : List Digest) (x y : Digest) (i : Nat)
    (lengths : p.length = q.length) (same : climb H x i p = climb H y i q) (different : x ≠ y) :
    Collision hash x y i p q := by
  induction p generalizing q x y i with
  | nil =>
    have empty : q = [] := List.length_eq_zero_iff.mp lengths.symm
    subst q
    exact False.elim (different same)
  | cons s p ih =>
    cases q with
    | nil => simp at lengths
    | cons t q =>
      have unequal : ordered x s i ≠ ordered y t i := by
        intro equal
        by_cases even : i % 2 = 0
        · exact different (by simpa only [ordered,ite_eq_left even,read_left] using congrArg left equal)
        · exact different (by simpa only [ordered,ite_eq_right even,read_right] using congrArg right equal)
      by_cases eq : hash (ordered x s i) = hash (ordered y t i)
      · exact ⟨_,List.mem_cons_self ..,unequal,eq⟩
      · simp only [climb,path_step H hash node] at same
        obtain ⟨w,mem,ne,coll⟩ := ih q _ _ (i/2) (by simpa using lengths) same eq
        exact ⟨w,List.mem_cons_of_mem _ mem,ne,coll⟩

/-- Blocks at matching heights on the opened path and the canonical snapshot path. -/
def SnapshotCollision (H : Hash Digest) (hash : Input → Digest) (leaves : List Digest)
    (leaf : Digest) (i : Nat) (p : List Digest) :=
  Collision hash leaf (leaves.getD i H.zero) i p (pathOf H leaves i)

theorem snapshot (H : Hash Digest) (hash : Input → Digest)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (leaves : List Digest)
    {leaf i p} (opened : MemberPath H (rootOf H leaves) leaf i p) :
    leaf = leaves.getD i H.zero ∨ SnapshotCollision H hash leaves leaf i p := by
  have honest := member_pathOf H leaves i opened.2.1
  by_cases eq : leaf = leaves.getD i H.zero
  · exact Or.inl eq
  · exact Or.inr (compare H hash node p _ _ _ i (opened.1.trans honest.1.symm)
      (opened.2.2.trans honest.2.2.symm) eq)

end SealStark.NoteAuthentication
