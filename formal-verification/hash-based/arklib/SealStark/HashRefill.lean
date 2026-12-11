module

public import SealStark.KeccakSampling
public import Mathlib.Data.Fin.Tuple.Basic

/-! A Keccak query attempt starts with a fresh digest of the 36-byte nonce
input. Each subsequent flush before the next observation hashes the previous
32-byte digest. Couple those two refills to independent blocks, with a fixed
prior answer table on already queried 32-byte inputs. -/

@[expose] public section

namespace SealStark.HashRefill

variable {D : Type} [DecidableEq D]

/-- Three independent blocks plus an independently sampled total hash table.
The two extra blocks are unused by eager evaluation of the real hash chain. -/
abbrev Blocks (D : Type) := D × D × D
abbrev World (D : Type) := Blocks D × (D → D)

def refills (cache : D → Option D) (x : D) (table : D → D) : Blocks D :=
  let h x := (cache x).getD (table x)
  (x, h x, h (h x))

private abbrev chain (cache : D → Option D) (s : World D) : Blocks D :=
  refills cache s.1.1 s.2

private def swapFirst (s : World D) : World D :=
  let (⟨x, y, z⟩, f) := s
  ((x, f x, z), Function.update f x y)

private theorem swapFirst_twice (s : World D) : swapFirst (swapFirst s) = s := by
  obtain ⟨⟨x, y, z⟩, f⟩ := s
  simp [swapFirst, Function.update_idem]

private def swapSecond (cache : D → Option D) (s : World D) : World D :=
  let (⟨x, y, z⟩, f) := s
  let next := (cache x).getD (f x)
  if next = x then s else ((x, y, f next), Function.update f next z)

private theorem swapSecond_twice (cache : D → Option D) (s : World D) :
    swapSecond cache (swapSecond cache s) = s := by
  obtain ⟨⟨x, y, z⟩, f⟩ := s
  by_cases eq : (cache x).getD (f x) = x
  · simp [swapSecond, eq]
  · simp [swapSecond, eq, Function.update_of_ne (Ne.symm eq), Function.update_idem]

private def couple (cache : D → Option D) : World D ≃ World D :=
  (Function.Involutive.toPerm _ swapFirst_twice).trans
    (Function.Involutive.toPerm _ (swapSecond_twice cache))

private theorem chain_eq (cache : D → Option D) (s : World D)
    (hx : cache s.1.1 = none) (hy : cache s.1.2.1 = none) (distinct : s.1.2.1 ≠ s.1.1) :
    chain cache (couple cache s) = s.1 := by
  obtain ⟨⟨x, y, z⟩, f⟩ := s
  change cache x = none at hx
  change cache y = none at hy
  change y ≠ x at distinct
  change chain cache (swapSecond cache (swapFirst ((x,y,z), f))) = _
  simp [chain, refills, swapSecond, swapFirst, hx, hy, distinct, Function.update_of_ne distinct.symm]

/-- The uniform total-table and independent-block models are related by
a permutation that realizes the first three blocks on fresh, distinct inputs.
Its output preserves the starting digest even when a prior query is hit. -/
theorem three_block_coupling (cache : D → Option D) :
    ∃ e : World D ≃ World D, ∀ s, (e s).1.1 = s.1.1 ∧
      (cache s.1.1 = none → cache s.1.2.1 = none → s.1.2.1 ≠ s.1.1 →
       refills cache (e s).1.1 (e s).2 = s.1) := by
  refine ⟨couple cache,fun s => ⟨?_,chain_eq cache s⟩⟩
  obtain ⟨⟨x,y,z⟩,f⟩ := s
  change (swapSecond cache (swapFirst ((x,y,z),f))).1.1 = x
  simp [swapFirst,swapSecond]; split <;> rfl

variable [Fintype D]

/-- Count over a uniform first digest and a uniform completion of the prior
hash table. The additive term charges either refill input being in the cache
or the first two fresh blocks being equal. The predicate may inspect all
three output blocks jointly. -/
private theorem eager_bound (cache : D → Option D) (seen : Finset D)
    (fresh : ∀ x ∉ seen, cache x = none) (P : Blocks D → Prop) [DecidablePred P] :
    Fintype.card {s : World D // P (chain cache s)} ≤
      (Fintype.card {b : Blocks D // P b} +
       (2*seen.card+1) * (Fintype.card D)^2) * Fintype.card (D → D) := by
  let e := couple cache
  let Good := {b : Blocks D // P b}
  let Hit := ↥seen × D × D
  let Out := (Good ⊕ Hit ⊕ Hit ⊕ D × D) × (D → D)
  let encode (s : {s : World D // P (chain cache (e s))}) : Out :=
    let x := s.val.1.1
    let y := s.val.1.2.1
    let z := s.val.1.2.2
    let f := s.val.2
    if hx : x ∈ seen then (.inr (.inl (⟨x,hx⟩, y, z)), f)
    else if hy : y ∈ seen then (.inr (.inr (.inl (⟨y,hy⟩, x, z))), f)
    else if eq : y = x then (.inr (.inr (.inr (x,z))), f)
    else (.inl ⟨s.val.1, by simpa only [e, chain_eq cache s.val (fresh x hx) (fresh y hy) eq]
                            using s.property⟩, f)
  let decode (o : Out) : World D :=
    (match o.1 with
     | .inl b => b.val
     | .inr (.inl (x,y,z)) => (x.val,y,z)
     | .inr (.inr (.inl (y,x,z))) => (x,y.val,z)
     | .inr (.inr (.inr (x,z))) => (x,x,z), o.2)
  have left (s : {s : World D // P (chain cache (e s))}) : decode (encode s) = s.val := by
    obtain ⟨⟨⟨x,y,z⟩, f⟩, valid⟩ := s
    by_cases hx : x ∈ seen <;> by_cases hy : y ∈ seen <;> by_cases eq : y = x <;>
      simp [encode, decode, hx, hy, eq]
  have inj : Function.Injective encode := fun a b h =>
    Subtype.ext ((left a).symm.trans ((congrArg decode h).trans (left b)))
  rw [← Fintype.card_congr (e.subtypeEquivOfSubtype (p := fun s => P (chain cache s)))]
  apply (Fintype.card_le_of_injective encode inj).trans
  simp only [Out, Hit, Good, Fintype.card_prod, Fintype.card_sum, Fintype.card_coe]
  apply le_of_eq
  ring

open KeccakSampling QuerySampling

def triple : Blocks D ≃ (Fin 3 → D) :=
  ((Equiv.refl D).prodCongr (finTwoArrowEquiv D).symm).trans
    (Fin.consEquiv fun _ => D)

/-- Stream order agrees with t_u32: eight low-to-high words of the first
digest, then eight of each successive hash. -/
def words : Blocks Digest ≃ (Fin 24 → Word) :=
  triple.trans ((Equiv.piCongrRight fun _ => digestWords).trans
    ((Equiv.curry (Fin 3) (Fin 8) Word).symm.trans
      (finProdFinEquiv.arrowCongr (Equiv.refl Word))))

theorem word_at (b : Blocks Digest) (i : Fin 24) :
    (words b i).val =
      (((triple b ⟨i.val / 8, by omega⟩).val >>> (32*(i.val % 8))) &&& 0xffffffff) := by
  exact digest_word _ _

/-- Split the post-nonce stream into the single PoW draw, the q draws that
follow, and the unused tail of the third digest. -/
private def split (q : ℕ) (fit : q ≤ 23) : Blocks Digest ≃
    Word × ((Fin q → Word) × (Fin (23-q) → Word)) :=
  let tail := ((finCongr (show 23 = q+(23-q) by omega)).arrowCongr (Equiv.refl Word)).trans
    (Fin.appendEquiv q (23-q)).symm
  (words.trans (Fin.consEquiv (fun _ : Fin 24 => Word)).symm).trans
    ((Equiv.refl Word).prodCongr tail)

def passes (p : Queries) (fit : p.count ≤ 23) (S : Finset (Fin (2^p.bits))) (b : Blocks Digest) : Prop :=
  lowBits _ p.powBits (words b 0) = 0 ∧
    ∀ i : Fin p.count, lowBits _ p.bits (words b ⟨i.val+1, by omega⟩) ∈ S

instance (p : Queries) (fit : p.count ≤ 23) (S : Finset (Fin (2^p.bits))) (b : Blocks Digest) :
    Decidable (passes p fit S b) := inferInstanceAs (Decidable (_ ∧ ∀ _ : Fin p.count, _))

private theorem independent_budget (p : Queries) (valid : p ∈ queryProfiles) (fit : p.count ≤ 23)
    (S : Finset (Fin (2^p.bits))) (below : S.card < p.threshold) :
    Fintype.card {b : Blocks Digest // passes p fit S b} * 2^p.security ≤
      Fintype.card (Blocks Digest) := by
  let G := {w : Word // lowBits _ p.powBits w ∈ ({0} : Finset _)}
  let Q := {w : Word // lowBits _ p.bits w ∈ S}
  let tail := Fin (23-p.count) → Word
  let e := split p.count fit
  let restrict : {b : Blocks Digest // passes p fit S b} ≃
      {v : Word × ((Fin p.count → Word) × tail) //
        lowBits _ p.powBits v.1 = 0 ∧ ∀ i, lowBits _ p.bits (v.2.1 i) ∈ S} :=
    e.subtypeEquiv fun _ => Iff.rfl
  let fields : {v : Word × ((Fin p.count → Word) × tail) //
        lowBits _ p.powBits v.1 = 0 ∧ ∀ i, lowBits _ p.bits (v.2.1 i) ∈ S} ≃
      ((Fin p.count → Q) × G) × tail :=
    ⟨fun ⟨v, h⟩ => ((fun i => ⟨_,h.2 i⟩, ⟨v.1, Finset.mem_singleton.mpr h.1⟩), v.2.2),
     fun ⟨⟨qs,g⟩,t⟩ => ⟨(g.val, (fun i => (qs i).val,t)), Finset.mem_singleton.mp g.property,
       fun i => (qs i).property⟩, fun _ => rfl, fun _ => rfl⟩
  rw [Fintype.card_congr (restrict.trans fields), Fintype.card_congr e, Fintype.card_prod]
  have h := Nat.mul_le_mul_right (Fintype.card tail) (deployedQueries p valid S below)
  dsimp only [Q, G, tail] at *
  simp only [Fintype.card_prod] at *
  simpa only [Nat.mul_assoc, Nat.mul_left_comm, Nat.mul_comm] using h

private theorem probability_bound (cache : D → Option D) (seen : Finset D)
    (fresh : ∀ x ∉ seen, cache x = none) (P : Blocks D → Prop) [DecidablePred P]
    [Nonempty D] :
    (Fintype.card {s : World D // P (chain cache s)} : ℝ) / Fintype.card (World D) ≤
      Fintype.card {b : Blocks D // P b} / (Fintype.card (Blocks D) : ℝ) +
        (2*seen.card+1)/Fintype.card D := by
  have h := eager_bound cache seen fresh P
  let T := Fintype.card (D → D)
  let n := Fintype.card D
  let good := Fintype.card {b : Blocks D // P b}
  have blocks : Fintype.card (Blocks D) = n^3 := by
    change Fintype.card (D × D × D) = _
    simp only [Fintype.card_prod, n]
    ring
  have size : Fintype.card (World D) = n^3*T := by
    change Fintype.card ((D × D × D) × (D → D)) = _
    simp only [Fintype.card_prod, n, T]
    ring
  have pos : (0:ℝ) < n := by exact_mod_cast (Fintype.card_pos : 0 < Fintype.card D)
  have tpos : (0:ℝ) < T := by exact_mod_cast (Fintype.card_pos : 0 < Fintype.card (D → D))
  have hc : (Fintype.card {s : World D // P (chain cache s)} : ℝ) ≤
      (good + (2*(seen.card:ℝ)+1)*n^2) * T := by exact_mod_cast h
  rw [size, blocks, Nat.cast_mul, Nat.cast_pow]
  apply (div_le_iff₀ (by positivity)).mpr
  refine hc.trans (le_of_eq ?_)
  change _ = ((good:ℝ)/n^3+(2*seen.card+1)/n)*(n^3*T)
  field_simp

private theorem eager_fraction [Nonempty D] (cache : D → Option D)
    (P : Blocks D → Prop) [DecidablePred P] :
    (Fintype.card {w : D × (D → D) // P (refills cache w.1 w.2)} : ℝ) /
      Fintype.card (D × (D → D)) =
    (Fintype.card {s : World D // P (chain cache s)} : ℝ) / Fintype.card (World D) := by
  let e : World D ≃ (D × (D → D)) × (D × D) :=
    ⟨fun s => ((s.1.1,s.2),s.1.2), fun v => ((v.1.1,v.2),v.1.2), fun _ => rfl, fun _ => rfl⟩
  let restricted : {s : World D // P (chain cache s)} ≃
      {w : D × (D → D) // P (refills cache w.1 w.2)} × (D × D) :=
    ⟨fun s => (⟨(s.val.1.1,s.val.2),s.property⟩,s.val.1.2),
     fun v => ⟨((v.1.val.1,v.2),v.1.val.2),v.1.property⟩, fun _ => rfl, fun _ => rfl⟩
  rw [Fintype.card_congr e, Fintype.card_congr restricted,
    Fintype.card_prod (α := D × (D → D)), Fintype.card_prod (α := Subtype _)]
  push_cast
  exact (mul_div_mul_right _ _ (by positivity)).symm

/-- Transferring any predicate from three independent blocks to the two
successive refills of a cached random function costs at most (2c+1)/|D|. -/
theorem refill_bound [Nonempty D] (cache : D → Option D) (seen : Finset D)
    (fresh : ∀ x ∉ seen, cache x = none) (P : Blocks D → Prop) [DecidablePred P] :
    (Fintype.card {w : D × (D → D) // P (refills cache w.1 w.2)} : ℝ) /
      Fintype.card (D × (D → D)) ≤
      Fintype.card {b : Blocks D // P b} / (Fintype.card (Blocks D) : ℝ) +
        (2*seen.card+1)/Fintype.card D :=
  (eager_fraction cache P).trans_le (probability_bound cache seen fresh P)

/-- Single-attempt bound conditional on the nonce-prefixed initial hash input
being fresh. A previous 32-byte input can be hit on either of two refills.
The predicate tests the actual grind word and query positions in stream order. -/
theorem deployed_refills (p : Queries) (valid : p ∈ queryProfiles) (fit : p.count ≤ 23)
    (S : Finset (Fin (2^p.bits))) (below : S.card < p.threshold)
    (cache : Digest → Option Digest) (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    let N := (2:ℝ)^256
    (Fintype.card {w : Digest × (Digest → Digest) // passes p fit S (refills cache w.1 w.2)} : ℝ) /
      Fintype.card (Digest × (Digest → Digest)) ≤ 1/(2:ℝ)^p.security + (2*seen.card+1)/N := by
  intro N
  refine (refill_bound cache seen fresh (passes p fit S)).trans ?_
  have b := independent_budget p valid fit S below
  have h : (Fintype.card {x // passes p fit S x} : ℝ) * 2^p.security ≤
      Fintype.card (Blocks Digest) := by exact_mod_cast b
  have pos : (0:ℝ) < Fintype.card (Blocks Digest) := by exact_mod_cast Fintype.card_pos
  have q : (Fintype.card {x // passes p fit S x} : ℝ) / Fintype.card (Blocks Digest) ≤
      1/(2:ℝ)^p.security := (div_le_div_iff₀ pos (by positivity)).mpr (by simpa only [one_mul] using h)
  exact add_le_add q (by simp only [Digest, N, Fintype.card_fin, Nat.cast_pow, Nat.cast_ofNat, le_refl])

/-- A verifier may identify a candidate after seeing its query indices, provided
the entire family of permitted agreement sets was fixed before the fresh nonce
input. Account for the refill coupling once for the union of candidate events. -/
theorem candidate_refills {L : ℕ} (p : Queries) (valid : p ∈ queryProfiles)
    (fit : p.count ≤ 23) (sets : Fin L → Finset (Fin (2^p.bits)))
    (below : ∀ i, (sets i).card < p.threshold) (cache : Digest → Option Digest)
    (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    (Fintype.card {w : Digest × (Digest → Digest) //
      ∃ i, passes p fit (sets i) (refills cache w.1 w.2)} : ℝ) /
      Fintype.card (Digest × (Digest → Digest)) ≤
        L/(2:ℝ)^p.security + (2*seen.card+1)/(2:ℝ)^256 := by
  classical
  let success (b : Blocks Digest) := ∃ i, passes p fit (sets i) b
  let choose (b : {b // success b}) :
      (i : Fin L) × {b : Blocks Digest // passes p fit (sets i) b} :=
    ⟨b.property.choose, b.val, b.property.choose_spec⟩
  have inj : Function.Injective choose := fun a b eq => Subtype.ext
    (congrArg (fun u : (i : Fin L) × {b : Blocks Digest // passes p fit (sets i) b} => u.2.val) eq)
  have count := Fintype.card_le_of_injective choose inj
  rw [Fintype.card_sigma] at count
  have whole : Fintype.card {b // success b} * 2^p.security ≤
      L * Fintype.card (Blocks Digest) := by
    calc
      _ ≤ _ := Nat.mul_le_mul_right _ count
      _ = _ := Finset.sum_mul ..
      _ ≤ ∑ _ : Fin L, Fintype.card (Blocks Digest) :=
        Finset.sum_le_sum fun i _ => independent_budget p valid fit (sets i) (below i)
      _ = _ := by simp
  have realCount : (Fintype.card {b // success b} : ℝ) * 2^p.security ≤
      L * Fintype.card (Blocks Digest) := by exact_mod_cast whole
  have pos : (0 : ℝ) < Fintype.card (Blocks Digest) := by exact_mod_cast Fintype.card_pos
  have fraction := (div_le_div_iff₀ pos (by positivity : (0 : ℝ) < 2^p.security)).mpr realCount
  exact (refill_bound cache seen fresh success).trans (add_le_add fraction
    (by simp only [Digest, Fintype.card_fin, Nat.cast_pow, Nat.cast_ofNat, le_refl]))

end SealStark.HashRefill
