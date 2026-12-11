module

public import SealPool.OpeningBinding

/-! Extract individual paths from the compressed direct-verifier Merkle frontier.
A node contains one FRI leaf digest or the three input-tree digests at a shared
physical row. The stream supplies one digest per tree for each missing sibling. -/

@[expose] public section

namespace SealPool.SparseOpenings

open OpeningBinding

abbrev Row (t : Nat) := Fin t → Digest
abbrev Node (t : Nat) := Nat × Row t

variable {t : Nat}

instance : DecidableEq (Row t) := fun x y =>
  decidable_of_iff (Vector.ofFn x = Vector.ofFn y) ⟨fun eq => by
    funext j
    simpa using congrArg (fun v : Vector Digest t => v[j.val]) eq, fun eq => congrArg _ eq⟩

def join (hash : Bytes → Digest) (k : Nat) (x y : Row t) : Node t :=
  (k/2, fun j => hash (parentInput k (x j) (y j)))

/-- Hash calls made while compressing a single level. Each input contributes
to a parent, either with its adjacent sibling or with one from the stream. -/
inductive Layer (hash : Bytes → Digest) :
    List (Node t) → List (Row t) → List (Node t) → List (Row t) → Prop where
  | done (s) : Layer hash [] s [] s
  | pair {k x y tail s out rem} (even : k%2 = 0) (r : Layer hash tail s out rem) :
      Layer hash ((k,x)::(k+1,y)::tail) s (join hash k x y :: out) rem
  | supplied {k x y tail s out rem} (r : Layer hash tail s out rem) :
      Layer hash ((k,x)::tail) (y::s) (join hash k x y :: out) rem

structure Compressed (hash : Bytes → Digest) (rows : List (Node t)) (stream : List (Row t)) where
  rowsOut : List (Node t)
  remaining : List (Row t)
  traversal : Layer hash rows stream rowsOut remaining

/-- Sequential frontier scan. An even node consumes the next frontier node
exactly when its key is k+1. Every other case consumes a stream element. -/
def compress (hash : Bytes → Digest) (rows : List (Node t)) (stream : List (Row t)) :
    Option (Compressed hash rows stream) :=
  match rows with
  | [] => some ⟨[],stream,.done stream⟩
  | [(k,x)] => match stream with
    | [] => none
    | y::ys => some ⟨[join hash k x y],ys,.supplied (.done ys)⟩
  | (k,x)::(l,y)::tail =>
    if h : k%2 = 0 ∧ l = k+1 then do
      let r ← compress hash tail stream
      return ⟨join hash k x y :: r.rowsOut, r.remaining, h.2 ▸ Layer.pair h.1 r.traversal⟩
    else match stream with
    | [] => none
    | s::ss => do
      let r ← compress hash ((l,y)::tail) ss
      return ⟨join hash k x s :: r.rowsOut, r.remaining, .supplied r.traversal⟩
termination_by structural rows

/-- Every input, including the second member of a shared pair, has a sibling
in its own tree leading to one of the emitted parent digests. -/
theorem parent_of_mem {hash : Bytes → Digest} {rows : List (Node t)} {s out rem}
    (layer : Layer hash rows s out rem) {k : Nat} {x : Row t} (mem : (k,x) ∈ rows) (j : Fin t) :
    ∃ p : Row t, (k/2,p) ∈ out ∧ ∃ sibling, p j = hash (parentInput k (x j) sibling) := by
  induction layer with
  | done => simp at mem
  | @pair k₀ a b tail s out rem even r ih =>
    rcases List.mem_cons.mp mem with e | mem
    · cases e
      exact ⟨_,List.Mem.head _,b j,rfl⟩
    rcases List.mem_cons.mp mem with e | mem
    · cases e
      have same : (k₀+1)/2 = k₀/2 := by omega
      rw [same]
      refine ⟨_,List.Mem.head _,a j,?_⟩
      have odd : (k₀+1)%2 ≠ 0 := by omega
      simp [parentInput,even,odd]
    · obtain ⟨p,hp,hw⟩ := ih mem
      exact ⟨p,List.Mem.tail _ hp,hw⟩
  | @supplied k₀ a b tail s out rem r ih =>
    rcases List.mem_cons.mp mem with e | mem
    · cases e
      exact ⟨_,List.Mem.head _,b j,rfl⟩
    · obtain ⟨p,hp,hw⟩ := ih mem
      exact ⟨p,List.Mem.tail _ hp,hw⟩

theorem layer_suffix {hash : Bytes → Digest} {rows : List (Node t)} {s out rem}
    (layer : Layer hash rows s out rem) : List.IsSuffix rem s := by
  induction layer with
  | done => exact ⟨[],rfl⟩
  | pair _ _ ih => exact ih
  | supplied r ih => exact ih.trans (List.suffix_cons ..)

structure Prepared (rows : List (Node t)) where
  frontier : List (Node t)
  keeps : ∀ p ∈ rows, p ∈ frontier

/-- Equal adjacent keys must agree in every digest. Identical duplicates can
share a single path. An index ordering is unnecessary for the soundness proof. -/
def prepare (rows : List (Node t)) : Option (Prepared rows) :=
  match rows with
  | [] => some ⟨[], fun _ h => h⟩
  | p::tail => do
    let r ← prepare tail
    match h : r.frontier with
    | [] => return ⟨[p], by
        intro q hq
        rcases List.mem_cons.mp hq with eq | ht
        · exact eq ▸ List.Mem.head _
        · have hm := r.keeps q ht; simp [h] at hm⟩
    | q::rest =>
      if p.1 = q.1 then
        if e : p = q then return ⟨q::rest, by
          intro v hv
          rcases List.mem_cons.mp hv with eq | ht
          · exact eq ▸ e ▸ List.Mem.head _
          · exact h ▸ r.keeps v ht⟩
        else none
      else return ⟨p::q::rest, by
        intro v hv
        rcases List.mem_cons.mp hv with eq | ht
        · exact eq ▸ List.Mem.head _
        · exact List.Mem.tail _ (h ▸ r.keeps v ht)⟩

/-- A successful opening consumes exactly the selected number of levels and
terminates at one node of key zero with all claimed root digests. The returned
suffix is the untouched sibling stream for the next verifier call. -/
def levels (hash : Bytes → Digest) (roots : Row t) (n : Nat) (rows : List (Node t))
    (stream : List (Row t)) : Option (List (Row t)) :=
  match n with
  | 0 => if rows = [(0,roots)] then some stream else none
  | n+1 => do
    let r ← compress hash rows stream
    levels hash roots n r.rowsOut r.remaining

def verify (hash : Bytes → Digest) (roots : Row t) (height : Nat) (rows : List (Node t))
    (stream : List (Row t)) : Option (List (Row t)) := do
  let initial ← prepare rows
  levels hash roots height initial.frontier stream

/-- Extract a single path from the prepared frontier after each level. -/
theorem levels_path {hash : Bytes → Digest} {roots : Row t} {n k}
    {rows : List (Node t)} {s rem x} (ok : levels hash roots n rows s = some rem)
    (member : (k,x) ∈ rows) (j : Fin t) :
    ∃ path, path.length = n ∧ (walk hash k (x j) path).2 = roots j := by
  induction n generalizing rows s k x with
  | zero =>
    simp only [levels] at ok
    split at ok
    · rename_i eq
      rw [eq] at member
      have h := List.mem_singleton.mp member
      cases h
      exact ⟨[],rfl,rfl⟩
    · cases ok
  | succ n ih =>
    obtain ⟨r,_,next⟩ := Option.bind_eq_some_iff.mp ok
    obtain ⟨p,hp,sibling,hs⟩ := parent_of_mem r.traversal member j
    obtain ⟨path,len,root⟩ := ih next hp
    exact ⟨sibling::path,by simp [len],by simpa only [walk,← hs] using root⟩

theorem remaining_suffix {hash : Bytes → Digest} {roots : Row t} {n rows s rem}
    (ok : verify hash roots n rows s = some rem) : List.IsSuffix rem s := by
  have suffix {n rows s} (h : levels hash roots n rows s = some rem) : List.IsSuffix rem s := by
    induction n generalizing rows s with
    | zero =>
      simp only [levels] at h
      split at h
      · cases h; exact ⟨[],rfl⟩
      · cases h
    | succ n ih =>
      obtain ⟨r,_,next⟩ := Option.bind_eq_some_iff.mp h
      exact (ih next).trans (layer_suffix r.traversal)
  obtain ⟨_,_,next⟩ := Option.bind_eq_some_iff.mp ok
  exact suffix next

/-- Extract a full authentication path for any requested row and tree from a
successful compressed verification, including positions removed by deduplication. -/
theorem authenticates {hash : Bytes → Digest} {roots : Row t} {n rows s rem k x}
    (ok : verify hash roots n rows s = some rem) (member : (k,x) ∈ rows) (j : Fin t) :
    ∃ path, path.length = n ∧ (walk hash k (x j) path).2 = roots j := by
  obtain ⟨r,_,next⟩ := Option.bind_eq_some_iff.mp ok
  exact levels_path next (r.keeps _ member) j

/-- Conflicting leaf bytes in two accepted compressed openings at the same
index, height and tree root yield a collision on the two extracted paths. -/
theorem binds_bytes {hash : Bytes → Digest} {r₁ r₂ : Row t} {n a b sa sb ra rb k x y}
    (left : verify hash r₁ n a sa = some ra) (right : verify hash r₂ n b sb = some rb)
    (ha : (k,x) ∈ a) (hb : (k,y) ∈ b) (j : Fin t) (roots : r₁ j = r₂ j)
    {u v : Bytes} (hu : x j = hash u) (hv : y j = hash v) (ne : u ≠ v) :
    ∃ p q, p.length = n ∧ q.length = n ∧ (walk hash k (hash u) p).2 = r₁ j ∧
      (walk hash k (hash v) q).2 = r₂ j ∧
      ∃ m ∈ u :: (walk hash k (hash u) p).1, ∃ l ∈ v :: (walk hash k (hash v) q).1,
        m ≠ l ∧ hash m = hash l := by
  obtain ⟨p,hp,leftRoot⟩ := authenticates left ha j
  obtain ⟨q,hq,rightRoot⟩ := authenticates right hb j
  rw [hu] at leftRoot
  rw [hv] at rightRoot
  exact ⟨p,q,hp,hq,leftRoot,rightRoot,openingCollision hash k u v p q (hp.trans hq.symm) ne
    (leftRoot.trans (roots.trans rightRoot.symm))⟩

end SealPool.SparseOpenings
