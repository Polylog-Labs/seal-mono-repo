module

/-! Statement binding for the digest-export recursion proposed in PR #620.
Leaves hash 76 field lanes. Pair layers hash the left and right eight-lane
digests in order. K rebuilds the same tree over the values it sends to Keccak.
The sponge and the extraction of the recursive circuit's local constraints
are supplied by the caller. -/

@[expose] public section

namespace SealPool.RecursiveStatements

abbrev Slot (F : Type) := Vector F 76
abbrev Digest (F : Type) := Vector F 8
abbrev Sponge (F : Type) := List F → Digest F

/-- Use a height-indexed tree so a comparison always has the same shape. -/
inductive Slots (F : Type) : Nat → Type where
  | leaf : Slot F → Slots F 0
  | pair : Slots F n → Slots F n → Slots F (n+1)

variable {F : Type}

def parent (hash : Sponge F) (l r : Digest F) : Digest F :=
  hash (l.toList ++ r.toList)

def digest (hash : Sponge F) : Slots F n → Digest F
  | .leaf s => hash s.toList
  | .pair l r => parent hash (digest hash l) (digest hash r)

/-- Every concrete sponge input used by the ordered tree. -/
def preimages (hash : Sponge F) : Slots F n → List (List F)
  | .leaf s => [s.toList]
  | .pair l r => ((digest hash l).toList ++ (digest hash r).toList) ::
      (preimages hash l ++ preimages hash r)

theorem binding (hash : Sponge F) (a b : Slots F n) (eq : digest hash a = digest hash b) :
    a = b ∨ ∃ x ∈ preimages hash a, ∃ y ∈ preimages hash b, x ≠ y ∧ hash x = hash y := by
  induction a with
  | leaf s =>
    cases b with
    | leaf t =>
      by_cases h : s.toList = t.toList
      · exact Or.inl (congrArg Slots.leaf (Vector.toList_inj.mp h))
      · exact Or.inr ⟨_, by simp [preimages], _, by simp [preimages], h, eq⟩
  | pair l r il ir =>
    cases b with
    | pair l' r' =>
      let x := (digest hash l).toList ++ (digest hash r).toList
      let y := (digest hash l').toList ++ (digest hash r').toList
      by_cases h : x = y
      · have xy := List.append_inj h (by simp)
        rcases il l' (Vector.toList_inj.mp xy.1) with e | ⟨u, hu, v, hv, col⟩
        · rcases ir r' (Vector.toList_inj.mp xy.2) with f | ⟨u, hu, v, hv, col⟩
          · exact Or.inl (e ▸ f ▸ rfl)
          · exact Or.inr ⟨u, by simp [preimages, hu], v, by simp [preimages, hv], col⟩
        · exact Or.inr ⟨u, by simp [preimages, hu], v, by simp [preimages, hv], col⟩
      · exact Or.inr ⟨x, by simp [preimages, x], y, by simp [preimages, y], h, eq⟩

/-- Outputs extracted by verifying each child and following the pair exports.
At L1 the indexed child has height zero and contributes a client statement. -/
inductive Verified (hash : Sponge F) (valid : Slot F → Prop) : Nat → Digest F → Prop where
  | client (s : Slot F) (h : valid s) : Verified hash valid 0 (hash s.toList)
  | pair {l r : Digest F} (hl : Verified hash valid n l) (hr : Verified hash valid n r) :
      Verified hash valid (n+1) (parent hash l r)

def All (valid : Slot F → Prop) : Slots F n → Prop
  | .leaf s => valid s
  | .pair l r => All valid l ∧ All valid r

/-- Index the original slot order used by K's public Keccak preimage. -/
def atSlot : (tree : Slots F n) → Fin (2^n) → Slot F
  | .leaf s, _ => s
  | .pair l r, i => Fin.addCases (atSlot l) (atSlot r) (i.cast (by
      rw [Nat.pow_succ, Nat.mul_two]))

theorem all_at {valid : Slot F → Prop} {tree : Slots F n} (h : All valid tree)
    (i : Fin (2^n)) : valid (atSlot tree i) := by
  induction tree with
  | leaf s => exact h
  | @pair n l r il ir =>
    change valid (Fin.addCases (atSlot l) (atSlot r)
      (i.cast (by rw [Nat.pow_succ, Nat.mul_two])))
    refine Fin.addCases (motive := fun j => valid (Fin.addCases (atSlot l) (atSlot r) j)) ?_ ?_ _
    · intro j
      rw [Fin.addCases_left]
      exact il h.1 j
    · intro j
      rw [Fin.addCases_right]
      exact ir h.2 j

private theorem extract {hash : Sponge F} {valid : Slot F → Prop} {d : Digest F}
    (h : Verified hash valid n d) :
    ∃ s : Slots F n, All valid s ∧ digest hash s = d := by
  induction h with
  | client s h => exact ⟨.leaf s, h, rfl⟩
  | pair _ _ il ir =>
    obtain ⟨l, hl, dl⟩ := il
    obtain ⟨r, hr, dr⟩ := ir
    exact ⟨.pair l r, ⟨hl, hr⟩, by rw [digest, dl, dr]⟩

/-- If K's private slots produce the digest from verified children, all of
K's slots satisfy the client predicate or two concrete sponge inputs collide.
The client predicate can express witness validity, once child extraction is
justified by the recursive proof system. -/
theorem digest_layer {hash : Sponge F} {valid : Slot F → Prop} {d : Digest F}
    (child : Verified hash valid n d) (values : Slots F n) (connected : digest hash values = d) :
    All valid values ∨
      ∃ verified : Slots F n, All valid verified ∧
        ∃ x ∈ preimages hash values, ∃ y ∈ preimages hash verified, x ≠ y ∧ hash x = hash y := by
  obtain ⟨s, hs, ds⟩ := extract child
  rcases binding hash values s (connected.trans ds.symm) with e | col
  · exact Or.inl (e.symm ▸ hs)
  · exact Or.inr ⟨s, hs, col⟩

end SealPool.RecursiveStatements
