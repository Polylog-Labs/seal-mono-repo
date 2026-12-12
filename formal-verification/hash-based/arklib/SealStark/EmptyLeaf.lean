import SealStark.NotePath
import SealStark.PermutationSampling

/-! Scope of the empty-leaf preimage obligation. Quantitative results in
this module model the full permutation as uniform. The deployed truncated
Poseidon1-16 function is fixed. -/
namespace SealStark.EmptyLeaf

open NoteCommitments PermutationSampling

abbrev Digits := Fin 8 → Fin 65536
def N : Nat := KoalaBear.fieldSize^16
noncomputable def label : Input ≃ Fin N := Fintype.equivFinOfCardEq (by
  simp [Input,ShareGates.F,ZMod.card,N])

def packOuter (v : Digest × Digits) : Input :=
  pair v.1 (fun i => (v.2 i).val)

private def imageOf {A B : Type} [Fintype A] [DecidableEq B] (f : A → B) := Finset.univ.image f

private theorem cardImage {A B : Type} [Fintype A] [DecidableEq B] (f : A → B) :
    (imageOf f).card ≤ Fintype.card A := Finset.card_image_le.trans_eq Finset.card_univ

section Labels

variable {A : Type} [DecidableEq A] (number : Input → A)

def zeroBlock (d : Digest) : Input := pair 0 d

noncomputable def sources := imageOf (number ∘ packOuter)
noncomputable def targets := imageOf (number ∘ zeroBlock)

/-- Every valid note block has the eight range-checked high limbs. A zero
digest fixes the first eight permutation output lanes. -/
theorem rectangle (perm : Equiv.Perm Input) {asset cm1 cm}
    (opened : NotePath.EmptyOpening (fun b => left (perm b)) 0 asset cm1 cm) :
    (∃ u, packOuter u = cm) ∧ (∃ d, zeroBlock d = perm cm) := by
  obtain ⟨n,⟨_,_,outer⟩,empty⟩ := opened
  let digits : Digits := fun k => ⟨(n.shares.val / 65536^k.val) % 65536, Nat.mod_lt _ (by decide)⟩
  exact ⟨⟨(left (perm (first n.pre n.asset)),digits),outer⟩,
    ⟨right (perm cm),pair_ext ((read_left ..).trans empty.symm) (read_right ..)⟩⟩

private theorem populations : (sources number).card ≤ KoalaBear.fieldSize^8 * 65536^8 ∧
    (targets number).card ≤ KoalaBear.fieldSize^8 := by
  have digest : Fintype.card Digest = KoalaBear.fieldSize^8 := by simp [Digest,ShareGates.F,ZMod.card]
  have digits : Fintype.card Digits = 65536^8 := by simp [Digits]
  exact ⟨(cardImage (number ∘ packOuter)).trans_eq (by rw [Fintype.card_prod,digest,digits]),
    (cardImage (number ∘ zeroBlock)).trans_eq digest⟩

end Labels

private theorem observed_ranges {A U V : Type} [Fintype U] [Fintype V] {q n}
    (plan : Strategy q n) (e : World n) (number : A → Fin n) (f : U → A) (g : V → A) {a b : A}
    (bounds : (∃ u, f u = a) ∧ (∃ v, g v = b)) (seen : (number a,number b) ∈ observations plan e) :
    e ∈ hits plan (imageOf (number ∘ f)) (imageOf (number ∘ g)) := by
  obtain ⟨⟨u,rfl⟩,⟨v,rfl⟩⟩ := bounds
  apply (hits_iff ..).mpr
  exact ⟨_,seen,Finset.mem_image_of_mem (number ∘ f) (Finset.mem_univ u),
    Finset.mem_image_of_mem (number ∘ g) (Finset.mem_univ v)⟩

/-- A valid opening whose final permutation call is in the observation history
belongs to the event bounded below. Label the concrete permutation with the
same bijection on input and output states. -/
theorem counted {q} (plan : Strategy q N) (perm : Equiv.Perm Input) {asset cm1 cm}
    (opened : NotePath.EmptyOpening (fun b => left (perm b)) 0 asset cm1 cm)
    (seen : (label cm,label (perm cm)) ∈ observations plan (label.permCongr perm)) :
    label.permCongr perm ∈ hits plan (sources label) (targets label) :=
  observed_ranges plan (label.permCongr perm) label packOuter zeroBlock (rectangle perm opened) seen

/-- For at most 2^100 fresh disclosures of a uniform permutation in either
direction, including the final claimed block if fresh, the probability of
observing a qualifying pair is at most q / 2^119. -/
theorem budget {q} (plan : Strategy q N) (cap : q ≤ 2^100) :
    (hits plan (sources label) (targets label)).card * 2^119 ≤ q * Fintype.card (World N) := by
  obtain ⟨hs,ht⟩ := populations label
  apply adaptive_bound plan (sources label) (targets label) (KoalaBear.fieldSize^8 * 65536^8) _ hs
  · exact ht.trans (Nat.le_mul_of_pos_right _ (by decide))
  · unfold N
    exact (Nat.add_le_add_left cap _).trans (by decide)

end SealStark.EmptyLeaf
