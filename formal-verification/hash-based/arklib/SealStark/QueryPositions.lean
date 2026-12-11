module

public import SealStark.SelectedOpenings
public import SealStark.QuerySampling

/-! Concrete direct-verifier query positions in the three input trees and
the successive FRI trees. -/

@[expose] public section

namespace SealStark.QueryPositions

open VerifierMul LeafOracle SelectedOpenings CalldataField

/-- (index right shift, tree height) in the order consumed by the direct verifier. -/
def paths (c : Bool) : List (ℕ × ℕ) :=
  let l := directLeaves c
  List.replicate l.inputBytes.length (0,l.logLde) ++ l.friPaths

abbrev TreeId (c : Bool) := Fin (paths c).length
abbrev Position (c : Bool) := (i : TreeId c) × Fin (2^((paths c)[i.val]).2)

private theorem partitions (c : Bool) (i : TreeId c) :
    (paths c)[i.val].1 + (paths c)[i.val].2 = (directLeaves c).logLde := by
  revert i
  cases c <;> decide

theorem position_count (c : Bool) : Fintype.card (Position c) = leaves c := by
  simp only [Position,Fintype.card_sigma,Fintype.card_fin]
  cases c <;> decide

/-- One draw selects a row in every input tree and the right-shifted coset
index in every FRI tree. -/
def atDraw (c : Bool) (raw : Fin (2^32)) (i : TreeId c) : Position c :=
  let x := QuerySampling.lowBits _ (directLeaves c).logLde raw
  ⟨i, ⟨x.val >>> (paths c)[i.val].1, by
    rw [Nat.shiftRight_eq_div_pow, Nat.div_lt_iff_lt_mul (by positivity)]
    rw [← pow_add, Nat.add_comm, partitions]
    exact x.isLt⟩⟩

/-- The verifier stores the draw number in the low byte of its sorting key. -/
def packTag (x q : ℕ) : U256 := (word x <<< 8) ||| word q

theorem unpack (x q shift : ℕ) (hx : x < 2^24) (hq : q < 256) :
    (packTag x q &&& 255).toNat = q ∧ (packTag x q >>> (8+shift)).toNat = x >>> shift := by
  have bound : q + x*2^8 < 2^256 := by omega
  have packed : packTag x q = word (q+x*2^8) := by
    unfold packTag
    rw [BitVec.or_comm]
    exact PackedProduct.join _ 8 hq
  rw [packed]
  simp only [BitVec.toNat_and, BitVec.toNat_ushiftRight, BitVec.toNat_ofNat, Nat.mod_eq_of_lt bound]
  constructor
  · change (q+x*2^8) &&& (2^8-1) = q
    rw [Nat.and_two_pow_sub_one_eq_mod]
    omega
  · rw [Nat.shiftRight_add]
    exact congrArg (· >>> shift) (by rw [Nat.shiftRight_eq_div_pow]; omega)

def tag (c : Bool) (raw : Fin (2^32)) (q : Fin 17) : U256 :=
  packTag (QuerySampling.lowBits _ (directLeaves c).logLde raw).val q.val

theorem tag_decode (c : Bool) (raw : Fin (2^32)) (q : Fin 17) (i : TreeId c) :
    (tag c raw q &&& 255).toNat = q.val ∧
    (tag c raw q >>> (8 + (paths c)[i.val].1)).toNat = (atDraw c raw i).2.val :=
  unpack _ _ _ ((QuerySampling.lowBits _ _ raw).isLt.trans_le (by cases c <;> decide))
    (by omega)

/-- Repeated raw queries and rows shared after shifting occur just once in
the set of disclosed positions. -/
def selected (c : Bool) (words : Fin 17 → Fin (2^32)) : Finset (Position c) :=
  Finset.univ.biUnion fun q => Finset.univ.image (atDraw c (words q))

theorem selected_iff (c : Bool) (words : Fin 17 → Fin (2^32)) (p : Position c) :
    p ∈ selected c words ↔ ∃ q, atDraw c (words q) p.1 = p := by
  simp only [selected,Finset.mem_biUnion,Finset.mem_univ,true_and,Finset.mem_image]
  constructor
  · rintro ⟨q,i,eq⟩
    have hi := congrArg Sigma.fst eq
    change i = p.1 at hi
    exact ⟨q,hi ▸ eq⟩
  · rintro ⟨q,h⟩
    exact ⟨q,p.1,h⟩

theorem max_disclosed (c : Bool) (words : Fin 17 → Fin (2^32)) :
    (selected c words).card ≤ if c then 119 else 102 := by
  have h := Finset.card_biUnion_le_card_mul (Finset.univ : Finset (Fin 17))
    (fun q => Finset.univ.image (atDraw c (words q))) (paths c).length
    (fun q _ => Finset.card_image_le.trans_eq (by simp [TreeId]))
  apply h.trans
  cases c <;> decide

/-- Number the physical (tree, row) pairs to instantiate the salt experiment.
The numbering is private to the proof; encoded row addresses use atDraw. -/
noncomputable def positionNumber (c : Bool) : Position c ≃ Fin (leaves c-1+1) :=
  (Fintype.equivFin _).trans (finCongr (by
    rw [position_count]
    have pos : 0 < leaves c := by cases c <;> simp [leaf_counts.1,leaf_counts.2]
    omega))

noncomputable def numbered (c : Bool) (words : Fin 17 → Fin (2^32)) :
    Finset (Fin (leaves c-1+1)) :=
  (selected c words).map (positionNumber c).toEmbedding

/-- Concrete direct-profile probability bound for a selector reading its
seventeen words from the pre-disclosure state. Clear both power-of-two
denominators: the bound is 2^(-repeatBits) + (u+t)*2^(-guessBits). -/
theorem direct_budget {S : Type} [DecidableEq S] (c : Bool) (u t : ℕ)
    (obs : Observer (Fin (leaves c-1+1)) S) (words : S → Fin 17 → Fin (2^32))
    (uses : obs.select = fun s => numbered c (words s))
    (labels : Fin (leaves c-1+1) → SealPool.OpeningBinding.Digest)
    (base : Wire → SealPool.OpeningBinding.Digest)
    (row : Fin (leaves c-1+1) → SaltQueries.Salt → Wire)
    (lengths : ∀ i salt, (row i salt ++ SaltQueries.saltBytes salt).length ∈ sizes c) :
    let k := leaves c-1+1
    let key := fun (x : Fin k → SaltQueries.Salt) i => row i (x i) ++ SaltQueries.saltBytes (x i)
    let initial := oracleRun obs.ask obs.update base u (obs.initial (root base labels))
    (obs.select initial).card ≤ (if c then 119 else 102) ∧
    (Finset.univ.filter (fun x => fullView obs labels base u t (key x) ≠
      reference obs labels base u t (key x))).card * 2^(repeatBits c)*2^(guessBits c) ≤
        (2^(guessBits c)+(u+t)*2^(repeatBits c))*(KoalaBear.fieldSize^5)^k := by
  intro k key initial
  constructor
  · rw [uses]
    simpa only [numbered,Finset.card_map] using max_disclosed c (words initial)
  · let N := KoalaBear.fieldSize^5
    let B := (2^(guessBits c)+(u+t)*2^(repeatBits c))
    let diff := (Finset.univ.filter (fun x => fullView obs labels base u t (key x) ≠
        reference obs labels base u t (key x))).card
    have pos : 0 < leaves c := by cases c <;> simp [leaf_counts.1,leaf_counts.2]
    have fit : k+0 ≤ leaves c := by dsimp [k]; omega
    have raw : diff*N ≤ (k.choose 2+k*(u+t))*N^k :=
      selected_count c (leaves c-1) u t obs labels base row lengths
    have coeff : (k.choose 2+k*(u+t))*2^(repeatBits c)*2^(guessBits c) ≤ B*N := by
      simpa only [Nat.zero_add] using LeafDisclosure.profile_charge c k 0 (u+t) fit
    apply Nat.le_of_mul_le_mul_right _ (by decide : 0 < N)
    calc
      diff*2^(repeatBits c)*2^(guessBits c)*N = diff*N*(2^(repeatBits c)*2^(guessBits c)) := by ac_rfl
      _ ≤ ((k.choose 2+k*(u+t))*N^k)*(2^(repeatBits c)*2^(guessBits c)) := Nat.mul_le_mul_right _ raw
      _ = N^k*((k.choose 2+k*(u+t))*2^(repeatBits c)*2^(guessBits c)) := by ac_rfl
      _ ≤ N^k*(B*N) := Nat.mul_le_mul_left _ coeff
      _ = _ := by change N^k*(B*N) = B*N^k*N; ac_rfl

end SealStark.QueryPositions
