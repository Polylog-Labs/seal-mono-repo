module

public import SealStark.RootSplit

/-!
A deterministic, partial dictionary for a fixed Keccak root. The decoder
is defined for every address from the prior query log alone. Only the correctness
theorem refers to later entries.
-/

@[expose] public section

namespace SealStark.RootDictionary
open SealPool.OpeningBinding RootInputMmcs

abbrev Hash := Bytes → Digest
def Held (H : Hash) (early full : List Bytes) (d : Digest) : Prop :=
  ∀ x ∈ full, H x = d → x ∈ early

/-- early is the record strictly before revealing the commitment challenge.
full includes the verifier's own hash evaluations. -/
structure Good (H : Hash) (early full : List Bytes) : Prop where
  subset : ∀ x ∈ early, x ∈ full
  separate : ∀ x ∈ full, ∀ y ∈ full, H x = H y → x = y
  children : ∀ a b : Digest, a.toList ++ b.toList ∈ early →
    Held H early full a ∧ Held H early full b

/-- An unrecorded digest has the default byte string. -/
def read (H : Hash) : List Bytes → Digest → Bytes
  | [], _ => []
  | x :: xs, d => if H x = d then x else read H xs d

variable {H : Hash} {early full : List Bytes}

private theorem lookup_aux (sep : ∀ x ∈ full, ∀ y ∈ full, H x = H y → x = y)
    (sub : ∀ x ∈ early, x ∈ full) {a : Bytes} (mem : a ∈ early) :
    read H early (H a) = a := by
  induction early with
  | nil => simp at mem
  | cons b bs ih =>
    rw [read]
    split
    · exact sep b (sub b (by simp)) a (sub _ mem) (by assumption)
    · exact ih (fun x hx => sub x (by simp [hx])) ((List.mem_cons.mp mem).resolve_left
        (by intro e; subst b; contradiction))

theorem lookup (g : Good H early full) {x : Bytes} (obs : x ∈ full)
    {d : Digest} (held : Held H early full d) (e : H x = d) : read H early d = x := by
  subst d
  exact lookup_aux g.separate g.subset (held x obs rfl)

def side (right : Bool) (b : Bytes) : Digest :=
  let s := if right then b.drop 32 else b.take 32
  if h : s.length = 32 then ⟨s.toArray,by simpa using h⟩ else Vector.replicate 32 0

@[simp] theorem left (a b : Digest) : side false (a.toList ++ b.toList) = a := by
  apply Vector.toList_inj.mp
  simp [side]
@[simp] theorem right (a b : Digest) : side true (a.toList ++ b.toList) = b := by
  apply Vector.toList_inj.mp
  simp [side]

/-- Instructions are listed from the requested node towards the root. -/
def descend (H : Hash) (early : List Bytes) (root : Digest) : List Bool → Digest
  | [] => root
  | bit::bits => side bit (read H early (descend H early root bits))

def recover (H : Hash) (early : List Bytes) (root : Digest) (bits : List Bool) :=
  read H early (descend H early root bits)

def Backed (H : Hash) (early full : List Bytes) (root : Digest) (bits : List Bool)
    (leaf : Digest) : Prop :=
  descend H early root bits = leaf ∧ Held H early full leaf

theorem decoded (g : Good H early full) {root leaf bits} (ok : Backed H early full root bits leaf)
    {raw : Bytes} (seen : raw ∈ full) (bind : H raw = leaf) :
    recover H early root bits = raw := by
  rw [recover,ok.1]
  exact lookup g seen ok.2 bind

private theorem fork (g : Good H early full) {root bits} {a b : Digest}
    (seen : a.toList ++ b.toList ∈ full)
    (ok : Backed H early full root bits (H (a.toList ++ b.toList))) :
    Backed H early full root (false::bits) a ∧ Backed H early full root (true::bits) b := by
  have ch := g.children a b (ok.2 _ seen rfl)
  have e := lookup g seen ok.2 rfl
  exact ⟨⟨by rw [descend,ok.1,e,left],ch.1⟩,⟨by rw [descend,ok.1,e,right],ch.2⟩⟩

def branch (i : ℕ) := decide (i % 2 ≠ 0)
private theorem lower (g : Good H early full) {root bits} {i : ℕ} {a b : Digest}
    (seen : parentInput i a b ∈ full)
    (ok : Backed H early full root bits (H (parentInput i a b))) :
    Backed H early full root (branch i::bits) a := by
  by_cases h : i%2=0
  · simp only [parentInput,h,ite_true] at seen ok
    simpa [branch,h] using (fork g seen ok).1
  · simp only [parentInput,h,ite_false] at seen ok
    simpa [branch,h] using (fork g seen ok).2

def friBits (i : ℕ) : ℕ → List Bool
  | 0 => []
  | n+1 => branch i :: friBits (i/2) n

theorem fri (g : Good H early full) (i : ℕ) (d : Digest) (sibs : List Digest)
    (seen : ∀ x ∈ (walk H i d sibs).1, x ∈ full)
    (held : Held H early full (walk H i d sibs).2) :
    Backed H early full (walk H i d sibs).2 (friBits i sibs.length) d := by
  induction sibs generalizing i d with
  | nil => exact ⟨rfl,held⟩
  | cons b tail ih =>
    have hd : parentInput i d b ∈ full := seen _ (List.mem_cons_self ..)
    have ht := ih (i/2) (H (parentInput i d b))
      (fun x h => seen x (List.mem_cons_of_mem _ h)) held
    exact lower g hd ht

/-- The plan for the four input commitments includes a left edge at every
height with a lower-height injection. Each injected row is a right edge. -/
def inputBits (words : RootQueryRows.Draws) (q : Query) (d : ℕ) : ℕ → List Bool
  | 0 => []
  | n+1 =>
    let rest := inputBits words q (d+1) n
    branch (projected words d q) :: match injectedGroup (d+1) with
      | none => rest
      | some _ => false :: rest

def recorded (H : Hash) (full : List Bytes) (words : RootQueryRows.Draws) (ds : InputDigests)
    (q : Query) (tree : Tree) (d : ℕ) (leaf : Digest) : List Digest → Prop
  | [] => True
  | sibling :: tail =>
    let p := parentInput (projected words d q) leaf sibling
    p ∈ full ∧ match injectedGroup (d+1) with
      | none => recorded H full words ds q tree (d+1) (H p) tail
      | some j =>
        let b := (H p).toList ++ (inputRow ds j q tree).toList
        b ∈ full ∧ recorded H full words ds q tree (d+1) (H b) tail

theorem inputs (g : Good H early full) (words : RootQueryRows.Draws) (ds : InputDigests)
    (q : Query) (tree : Tree) (d : ℕ) (leaf : Digest) (sibs : List Digest)
    (seen : recorded H full words ds q tree d leaf sibs)
    (held : Held H early full (pathRoot H words ds q tree d leaf sibs)) :
    let root := pathRoot H words ds q tree d leaf sibs
    Backed H early full root (inputBits words q d sibs.length) leaf ∧
    ∀ j : ℕ, d < j → j ≤ d + sibs.length → ∀ group, injectedGroup j = some group →
      Backed H early full root (true::inputBits words q j (d+sibs.length-j))
        (inputRow ds group q tree) := by
  induction sibs generalizing d leaf with
  | nil =>
    refine ⟨⟨rfl,held⟩,?_⟩
    simp only [List.length_nil, Nat.add_zero]
    intro j gt le
    omega
  | cons b tail ih =>
    let p := parentInput (projected words d q) leaf b
    cases e : injectedGroup (d+1) with
    | none =>
      simp only [recorded,pathRoot,e,inputBits,List.length_cons] at seen held ⊢
      obtain ⟨head,rest⟩ := ih (d+1) (H p) seen.2 held
      refine ⟨lower g seen.1 head,?_⟩
      intro j gt le group hit
      have diff : j ≠ d+1 := by intro eq; rw [eq,e] at hit; contradiction
      rw [show d+(tail.length+1) = d+1+tail.length by omega]
      exact rest j (by omega) (by omega) group hit
    | some group =>
      simp only [recorded,pathRoot,e,inputBits,List.length_cons] at seen held ⊢
      let row := inputRow ds group q tree
      obtain ⟨head,rest⟩ := ih (d+1) (H ((H p).toList ++ row.toList)) seen.2.2 held
      obtain ⟨first,second⟩ := fork g seen.2.1 head
      refine ⟨lower g seen.1 first,?_⟩
      intro j gt le group' hit
      by_cases h : j=d+1
      · subst j
        rw [e,Option.some.injEq] at hit
        subst group'
        rw [show d+(tail.length+1)-(d+1) = tail.length by omega]
        exact second
      · rw [show d+(tail.length+1) = d+1+tail.length by omega]
        exact rest j (by omega) (by omega) group' hit

end SealStark.RootDictionary
