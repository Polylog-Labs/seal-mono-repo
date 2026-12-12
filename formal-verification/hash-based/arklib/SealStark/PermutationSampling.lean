module

public import Mathlib.GroupTheory.Perm.Fin
public import Mathlib.Data.Fintype.Perm
public import Mathlib.Algebra.BigOperators.Group.Finset.Sigma
public import Mathlib.Tactic.Ring

/-! Finite counting for adaptive observations of a uniform ideal permutation
in either direction. Each observation uses a previously undisclosed entry.
The indices enumerate the still unexposed inputs and outputs. A strategy
has access to the entire answer history through its continuations. -/
@[expose] public section
namespace SealStark.PermutationSampling

open Equiv
open scoped BigOperators

abbrev World (n : Nat) := Equiv.Perm (Fin n)

def orient (reverse : Bool) (n : Nat) : World n ≃ World n :=
  if reverse then Equiv.symmEquiv _ _ else Equiv.refl _

def pivot {n} (i : Fin (n+1)) : World (n+1) ≃ World (n+1) where
  toFun e := (Equiv.swap 0 i).trans e
  invFun e := (Equiv.swap 0 i).trans e
  left_inv e := by ext; simp
  right_inv e := by ext; simp

/-- Split a uniform completion into its answer and the residual permutation.
The equivalence makes the latter exactly uniform conditional on any answer. -/
def expose {n} (reverse : Bool) (i : Fin (n+1)) : World (n+1) ≃ Fin (n+1) × World n :=
  ((orient reverse _).trans (pivot i)).trans Equiv.Perm.decomposeFin

def remaining {n} (i : Fin (n+1)) : Fin n ↪ Fin (n+1) :=
  Fin.succEmb n |>.trans (Equiv.swap 0 i).toEmbedding

theorem answer {n} (rev : Bool) (i : Fin (n+1)) (e : World (n+1)) :
    (expose rev i e).1 = orient rev _ e i := by
  have h := Equiv.Perm.decomposeFin_symm_apply_zero (expose rev i e).1 (expose rev i e).2
  change Equiv.Perm.decomposeFin.symm (Equiv.Perm.decomposeFin (pivot i (orient rev _ e))) 0 = _ at h
  simpa [pivot] using h.symm

theorem residual {n} (rev : Bool) (i : Fin (n+1)) (e : World (n+1)) (k : Fin n) :
    orient rev _ e (remaining i k) = remaining (expose rev i e).1 ((expose rev i e).2 k) := by
  have h := Equiv.Perm.decomposeFin_symm_apply_succ (expose rev i e).2 (expose rev i e).1 k
  change Equiv.Perm.decomposeFin.symm (Equiv.Perm.decomposeFin (pivot i (orient rev _ e))) k.succ = _ at h
  simpa [pivot,remaining] using h

def restrictSet {n} (s : Finset (Fin (n+1))) (i : Fin (n+1)) : Finset (Fin n) :=
  Finset.univ.filter (fun j => remaining i j ∈ s)

private theorem restrict_card {n} (s : Finset (Fin (n+1))) (i : Fin (n+1)) :
    (restrictSet s i).card ≤ s.card := by
  apply Finset.card_le_card_of_injOn (remaining i)
  · exact fun _ h => (Finset.mem_filter.mp h).2
  · exact (remaining i).injective.injOn

inductive Strategy : Nat → Nat → Type where
  | done {n} : Strategy 0 n
  | ask {q n} (reverse : Bool) (index : Fin (n+1)) (next : Fin (n+1) → Strategy q n) : Strategy (q+1) (n+1)

/-- Worlds in which an observed permutation pair belongs to the rectangle
sources × targets. Reversing the oracle swaps the two sets in the residual
problem. Cached observations may be recovered from the known answer history. -/
noncomputable def hits {q n} (plan : Strategy q n) (sources targets : Finset (Fin n)) : Finset (World n) := by
  classical
  exact match plan with
  | .done => ∅
  | .ask rev i next =>
    let x := if rev then targets else sources
    let y := if rev then sources else targets
    let now := (if i ∈ x then y else ∅) ×ˢ (Finset.univ : Finset (World _))
    let later := (Finset.univ.sigma (fun j => hits (next j) (restrictSet x i) (restrictSet y j))).map
      (Equiv.sigmaEquivProd _ _).toEmbedding
    (now ∪ later).map (expose rev i).symm.toEmbedding

theorem hits_ask {n q} (rev : Bool) (i : Fin (n+1)) (next : Fin (n+1) → Strategy q n)
    (sources targets : Finset (Fin (n+1))) (e : World (n+1)) :
    let x := if rev then targets else sources
    let y := if rev then sources else targets
    let j := orient rev _ e i
    let residualWorld := (expose rev i e).2
    e ∈ hits (.ask rev i next) sources targets ↔
      (i ∈ x ∧ j ∈ y) ∨ residualWorld ∈ hits (next j) (restrictSet x i) (restrictSet y j) := by
  classical
  intro x y j residualWorld
  rw [hits,Finset.mem_map_equiv]
  simp only [Equiv.symm_symm,Finset.mem_union,Finset.mem_map_equiv,Equiv.sigmaEquivProd,
    Finset.mem_sigma,Finset.mem_univ,true_and]
  change (((expose rev i e).1,residualWorld) ∈ (if i ∈ x then y else ∅) ×ˢ Finset.univ ∨
    residualWorld ∈ hits (next (expose rev i e).1) (restrictSet x i) (restrictSet y (expose rev i e).1)) ↔ _
  rw [Finset.mem_product,answer]
  by_cases h : i ∈ x <;> simp [h,j]


/-- The disclosed input/output pairs in the original coordinates. -/
def observations {q n} (plan : Strategy q n) (e : World n) : List (Fin n × Fin n) :=
  match plan with
  | .done => []
  | .ask rev i next =>
    let j := (expose rev i e).1
    let f := (expose rev i e).2
    let pairs := (i,j) :: ((observations (next j) f).map
      (Prod.map (remaining i) (remaining j)))
    if rev then pairs.map Prod.swap else pairs

theorem observations_graph {q n} (plan : Strategy q n) (e : World n) :
    ∀ t ∈ observations plan e, e t.1 = t.2 := by
  induction plan with
  | done => simp [observations]
  | ask rev i next ih =>
    let j := (expose rev i e).1
    let f := (expose rev i e).2
    have first : orient rev _ e i = j := (answer rev i e).symm
    have later (t) (h : t ∈ observations (next j) f) :
        orient rev _ e (remaining i t.1) = remaining j t.2 :=
      (residual rev i e t.1).trans (congrArg (remaining j) (ih j f t h))
    cases rev <;> intro t mem
    · rcases (List.mem_cons.mp mem) with rfl | tail
      · exact first
      · obtain ⟨u,h,rfl⟩ := List.mem_map.mp tail
        exact later u h
    · change t ∈ (((i,j) :: (observations (next j) f).map
        (Prod.map (remaining i) (remaining j))).map Prod.swap) at mem
      rw [List.mem_map] at mem
      obtain ⟨p,h,rfl⟩ := mem
      rw [List.mem_cons] at h
      rcases h with rfl | tail
      · exact (e.symm_apply_eq.mp first).symm
      · rw [List.mem_map] at tail
        obtain ⟨u,h,rfl⟩ := tail
        exact (e.symm_apply_eq.mp (later u h)).symm

private def containsPair {n} (s t : Finset (Fin n)) (ps : List (Fin n × Fin n)) :=
  ∃ p ∈ ps, p.1 ∈ s ∧ p.2 ∈ t

private theorem cons_pair {n} (s t : Finset (Fin n)) (i j : Fin n) (ps) :
    containsPair s t ((i,j)::ps) ↔ (i ∈ s ∧ j ∈ t) ∨ containsPair s t ps := by
  simp [containsPair]

private theorem swap_pairs {n} (s t : Finset (Fin n)) (ps) :
    containsPair s t (ps.map Prod.swap) ↔ containsPair t s ps := by
  constructor
  · rintro ⟨w,mem,h₁,h₂⟩
    obtain ⟨z,h,rfl⟩ := List.mem_map.mp mem
    exact ⟨z,h,h₂,h₁⟩
  · rintro ⟨w,mem,h₁,h₂⟩
    exact ⟨w.swap,List.mem_map.mpr ⟨w,mem,rfl⟩,h₂,h₁⟩

private theorem map_pairs {n} (s t : Finset (Fin (n+1))) (i j) (ps) :
    containsPair s t (ps.map (Prod.map (remaining i) (remaining j))) ↔
      containsPair (restrictSet s i) (restrictSet t j) ps := by
  simp [containsPair,restrictSet]

theorem hits_iff {q n} (plan : Strategy q n) (e : World n) (s t : Finset (Fin n)) :
    e ∈ hits plan s t ↔ ∃ p ∈ observations plan e, p.1 ∈ s ∧ p.2 ∈ t := by
  change _ ↔ containsPair s t _
  induction plan with
  | done => simp [hits,observations,containsPair]
  | ask rev i next ih =>
    apply (hits_ask rev i next s t e).trans
    rw [← answer rev i e]
    cases rev <;> simp only [observations,Bool.false_eq_true,↓reduceIte,swap_pairs,cons_pair,map_pairs,ih]

/-- A strategy with at most K eligible answers in either direction among
at least K·scale remaining positions has hit fraction at most q/scale. -/
theorem adaptive_bound {q n} (plan : Strategy q n) (sources targets : Finset (Fin n)) (K scale : Nat)
    (sourceBound : sources.card ≤ K) (targetBound : targets.card ≤ K)
    (space : K*scale+q ≤ n+1) :
    (hits plan sources targets).card * scale ≤ q * Fintype.card (World n) := by
  classical
  induction plan with
  | done => simp [hits]
  | @ask q n rev i next ih =>
    let x := if rev then targets else sources
    let y := if rev then sources else targets
    let u := if i ∈ x then y else ∅
    let parts := fun j => hits (next j) (restrictSet x i) (restrictSet y j)
    have xb : x.card ≤ K := by dsimp [x]; split <;> assumption
    have yb : y.card ≤ K := by dsimp [y]; split <;> assumption
    have ub : u.card ≤ K := by dsimp [u]; split <;> simp_all
    have each (j) : (parts j).card * scale ≤ q * Fintype.card (World n) :=
      ih j _ _ ((restrict_card _ _).trans xb) ((restrict_card _ _).trans yb) (by omega)
    have count := Finset.card_union_le (u ×ˢ (Finset.univ : Finset (World n)))
      ((Finset.univ.sigma parts).map (Equiv.sigmaEquivProd _ _).toEmbedding)
    simp only [Finset.card_product,Finset.card_univ,Finset.card_map,Finset.card_sigma] at count
    simp only [hits,Finset.card_map]
    apply (Nat.mul_le_mul_right scale count).trans
    rw [Nat.add_mul,Finset.sum_mul]
    have many := Finset.sum_le_sum fun j (_ : j ∈ (Finset.univ : Finset (Fin (n+1)))) => each j
    simp only [Finset.sum_const,Finset.card_univ,Fintype.card_fin,nsmul_eq_mul] at many
    have room : u.card * scale ≤ n+1 := (Nat.mul_le_mul_right _ ub).trans (by omega)
    have size : Fintype.card (World (n+1)) = (n+1)*Fintype.card (World n) := by
      simp [World,Fintype.card_perm,Nat.factorial_succ]
    rw [size]
    calc
      _ ≤ (n+1)*Fintype.card (World n) + (n+1)*(q*Fintype.card (World n)) :=
        add_le_add (by simpa [Nat.mul_right_comm] using Nat.mul_le_mul_right (Fintype.card (World n)) room) many
      _ = _ := by ring

end SealStark.PermutationSampling
