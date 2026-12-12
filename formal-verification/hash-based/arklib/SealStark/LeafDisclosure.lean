module

public import SealStark.LeafOracle

/-! Partial disclosure for fixed opened positions in a direct Merkle forest.
The reference supplies the public tree from random leaf labels and programs
only the openings it discloses. -/

@[expose] public section

namespace SealStark.LeafDisclosure

open LeafOracle SealPool.OpeningBinding SaltQueries KoalaBear

private theorem joint_injective {U V A : Type*} {u : U → A} {v : V → A}
    (ui : Function.Injective u) (vi : Function.Injective v) (apart : ∀ i j, u i ≠ v j) :
    Function.Injective (Sum.elim u v) := by
  rintro (a|a) (b|b) eq
  · exact congrArg Sum.inl (ui eq)
  · exact (apart a b eq).elim
  · exact (apart b a eq.symm).elim
  · exact congrArg Sum.inr (vi eq)

/-- A fixed set of disclosed preimages is public. The observer's initial
state may depend on any roots and siblings in the forest, the public leaf
bytes, fixed coins and side information. It then makes t adaptive queries.

The full game hashes every serialized leaf with its programmed oracle. The
reference builds the forest from labels and answers only the disclosed table
on top of the base oracle. For k=n+1 hidden salts, the chance of different
observations is at most (choose(k,2) + k*(number_disclosed + t))/p^5. -/
theorem fixed_disclosure {S V : Type} [DecidableEq S] [Fintype V]
    (c : Bool) (n t : ℕ) (visible : V → Wire) (vi : Function.Injective visible)
    (row : (Fin (n+1) → Salt) → Fin (n+1) → Wire)
    (vsize : ∀ i, (visible i).length ∈ sizes c)
    (hsize : ∀ x i, (row x i ++ saltBytes (x i)).length ∈ sizes c)
    (labels : V ⊕ Fin (n+1) → Digest) (base : Wire → Digest)
    (initial : (LeafOracle.Tree (V ⊕ Fin (n+1)) → Digest) → S)
    (ask : S → Option Wire) (update : S → Wire → Digest → S) (view : S → Bool) :
    let k := n+1
    let keys := fun x => Sum.elim visible (fun i => row x i ++ saltBytes (x i))
    let full := fun x => program (keys x) labels base
    let ref := program visible (labels ∘ Sum.inl) base
    let publicState := initial (root base labels)
    (Finset.univ.filter (fun x =>
      view (oracleRun ask update (full x) t (initial (root (full x) (full x ∘ keys x)))) ≠
        view (oracleRun ask update ref t publicState))).card * fieldSize^5 ≤
      (k.choose 2 + k*(Fintype.card V+t))*(fieldSize^5)^k := by
  classical
  intro k keys full ref publicState
  let hidden := fun x (i : Fin k) => row x i ++ saltBytes (x i)
  let prior := Finset.univ.image visible
  let bad := Finset.univ.filter (fun x => ¬ Function.Injective (hidden x) ∨ ∃ i, hidden x i ∈ prior)
  let extra := fun x => program (hidden x) (labels ∘ Sum.inr) ref
  let hit := Finset.univ.filter (fun x => oracleRun ask update (extra x) t publicState ≠
    oracleRun ask update ref t publicState)
  have same (x) (ok : x ∉ bad) : full x = extra x ∧
      initial (root (full x) (full x ∘ keys x)) = publicState := by
    have good : ¬(¬ Function.Injective (hidden x) ∨ ∃ i, hidden x i ∈ prior) :=
      fun h => ok (Finset.mem_filter.mpr ⟨Finset.mem_univ _,h⟩)
    have apart (a b) : visible a ≠ hidden x b := fun eq => good
      (Or.inr ⟨b, Finset.mem_image.mpr ⟨a,Finset.mem_univ _,eq⟩⟩)
    have inj := joint_injective vi (not_not.mp (not_or.mp good).1) apart
    have split := program_split visible (hidden x) inj (labels ∘ Sum.inl) (labels ∘ Sum.inr) base
    have recombine : Sum.elim (labels ∘ Sum.inl) (labels ∘ Sum.inr) = labels := by
      funext i; cases i <;> rfl
    rw [recombine] at split
    refine ⟨split, congrArg initial (funext (fun tree => programmed_root (keys x) inj ?_ labels base tree))⟩
    intro i eq
    apply sizes_separate c
    rw [← eq]
    cases i with
    | inl j => exact vsize j
    | inr j => exact hsize x j
  let diff := Finset.univ.filter (fun x =>
    view (oracleRun ask update (full x) t (initial (root (full x) (full x ∘ keys x)))) ≠
      view (oracleRun ask update ref t publicState))
  have cover : diff.card ≤ (bad ∪ hit).card := Finset.card_le_card (s := diff) (by
    intro x hx
    have different := (Finset.mem_filter.mp hx).2
    by_cases fail : x ∈ bad
    · exact Finset.mem_union_left _ fail
    · have ⟨hs,hr⟩ := same x fail
      rw [hr,hs] at different
      exact Finset.mem_union_right _ (Finset.mem_filter.mpr
        ⟨Finset.mem_univ _,fun eq => different (congrArg view eq)⟩))
  have prep : bad.card*fieldSize^5 ≤ (k.choose 2 + k*Fintype.card V)*(fieldSize^5)^k := by
    apply (preparation_failure n prior row).trans
    apply Nat.mul_le_mul_right
    apply Nat.add_le_add_left
    apply Nat.mul_le_mul_left
    exact (Finset.card_image_le).trans_eq Finset.card_univ
  have queries : hit.card*fieldSize^5 ≤ k*t*(fieldSize^5)^k := by
    have count := hidden_oracle_count n t publicState ask update ref row (labels ∘ Sum.inr)
    simpa only [k,pow_succ (fieldSize^5) n,Nat.mul_assoc] using Nat.mul_le_mul_right (fieldSize^5) count
  change diff.card*fieldSize^5 ≤ _
  calc
    _ ≤ (bad.card+hit.card)*fieldSize^5 := Nat.mul_le_mul_right _ (cover.trans (Finset.card_union_le _ _))
    _ = bad.card*fieldSize^5 + hit.card*fieldSize^5 := Nat.add_mul _ _ _
    _ ≤ _ := (Nat.add_le_add prep queries).trans_eq (by rw [← Nat.add_mul, Nat.add_assoc, ← Nat.mul_add])

private theorem pairs (k v : ℕ) : k.choose 2 + k*v ≤ (k+v).choose 2 := by
  induction v with
  | zero => simp
  | succ v ih =>
    rw [Nat.mul_succ, ← Nat.add_assoc, Nat.add_succ, Nat.choose_succ_succ, Nat.choose_one_right,
      Nat.add_comm (k+v)]
    exact Nat.add_le_add ih (Nat.le_add_right _ _)

/-- With k hidden and v disclosed leaf positions in the same direct profile,
the fixed-disclosure numerator divided by p^5 is at most
2^(-repeatBits) + t*2^(-guessBits). Stated with integer denominators cleared. -/
theorem profile_charge (c : Bool) (k v t : ℕ) (fit : k+v ≤ leaves c) :
    (k.choose 2 + k*(v+t))*2^(repeatBits c)*2^(guessBits c) ≤
      (2^(guessBits c) + t*2^(repeatBits c))*fieldSize^5 := by
  let r := 2^(repeatBits c)
  let g := 2^(guessBits c)
  have hb : (k.choose 2 + k*v)*r ≤ fieldSize^5 :=
    (Nat.mul_le_mul_right r ((pairs k v).trans (Nat.choose_le_choose 2 fit))).trans (profile_budgets c).2
  have hq : k*g ≤ fieldSize^5 := (Nat.mul_le_mul_right g
    ((Nat.le_add_right k v).trans fit)).trans (profile_budgets c).1
  calc
    _ = (k.choose 2+k*v)*r*g+(t*r)*(k*g) := by dsimp only [g,r]; ring
    _ ≤ fieldSize^5*g+(t*r)*fieldSize^5 := Nat.add_le_add
      (Nat.mul_le_mul_right g hb) (Nat.mul_le_mul_left _ hq)
    _ = _ := by rw [Nat.add_mul, Nat.mul_comm (fieldSize^5) g]

end SealStark.LeafDisclosure
