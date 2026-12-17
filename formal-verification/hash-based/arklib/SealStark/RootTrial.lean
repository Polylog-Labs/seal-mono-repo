module

public import SealStark.AdaptiveKeccak
public import SealStark.RootAgreement
public import SealStark.RootRoundBounds

/-!
Charge recognized first-use events on one random function. Only the
strategy's state before the call may select a test. The strategy does not
observe the result of the test. Coverage of an actual acceptance by such
events is a separate refinement goal.
-/

@[expose] public section

namespace SealStark.RootTrial
open KoalaBear KeccakSampling KeccakChallenge HashRefill LogUpTranscript
open RootRoundBounds RootAgreement AdaptiveKeccak AgreementQueries
open scoped Classical
noncomputable section
set_option maxRecDepth 4096
set_option maxHeartbeats 1200000

def cost (c : ℕ) : ℝ :=
  1/(2:ℝ)^107 + 1/(2:ℝ)^126 + (3*(c:ℝ)+3)/(2:ℝ)^256

structure Event where
  test : Digest → Refills → Prop
  bound : ∀ h : RefillCache,
    mean (fun w : RefillCoins =>
      indicator (test w.1 (fun j => (h.lookup j).getD (w.2 j)))) ≤ cost h.seen.card

def skip : Event where
  test _ _ := False
  bound := by
    intro h
    simp only [indicator,ite_false,mean_const]
    unfold cost
    positivity

private theorem count_as_mean {U : Type} [Fintype U] (ok : U → Prop) [ft : Fintype {w // ok w}] :
    (Fintype.card {w // ok w} : ℝ) / Fintype.card U =
      mean (fun w => indicator (ok w)) := by
  rw [Subsingleton.elim ft (Subtype.fintype ok)]
  exact (density ok).symm

def single (required : Ext5 → Prop)
    (proof : ∃ b : Finset Ext5, (b.card:ℝ) / Fintype.card Ext5 ≤ 1/(2:ℝ)^107 ∧
      ∀ z ∉ b, required z) : Event where
  test x t := ¬ ∃ a, required (quintic a) ∧ reads 24 5 (words (refills (fun _ => none) x t)) a
  bound := by
    intro h
    have eq (x : Digest) (t : Refills) : refills (fun _ => none) x
        (fun j => (h.lookup j).getD (t j)) = refills h.lookup x t := rfl
    simp only [eq]
    have hf := transfer required _ proof h.lookup h.seen h.fresh
    unfold KeccakChallenge.failure at hf
    rw [count_as_mean] at hf
    refine hf.trans ?_
    unfold cost
    gcongr <;> norm_num

def batching (cs : RootReductions.Claims) (shape : RootReductions.Shape cs) : Event :=
  single (reduced cs shape) (settlement22 cs shape)

def fold (r : FriSoundness.Round) (hr : r ∈ schedule22)
    (height : r.arity.log+r.height ≤ twoAdicity) (pos : 0 < r.height)
    (f : Fin (2^(r.arity.log+r.height)) → Ext5)
    (lower : Fin (2^(r.arity.log+r.height-r.arity.log)) → Ext5) : Event :=
  single (RootFri.lifts r height f lower) (by
    obtain ⟨b,h,ok⟩ := lift22 r hr height pos f lower
    exact ⟨b,h.trans (by norm_num),ok⟩)

/-- The set must be fixed before requesting the nonce digest. -/
def query (positions : Finset Index24) (small : positions.card < RootAgreement.A) : Event where
  test x t := passes cfg (by decide) positions (refills (fun _ => none) x t)
  bound := by
    intro h
    have v1 := one (L := 1) (fun _ => positions)
      (fun _ => small) h
    simp only [Fintype.card_subtype,Fin.exists_fin_one,Nat.cast_one,one_mul] at v1
    rw [density,Fintype.card_subtype]
    refine v1.trans ?_
    have rateBound : rate ≤ 1/(2:ℝ)^107 := by
      unfold rate
      apply (div_le_div_iff₀ (by positivity) (by positivity)).mpr
      rw [one_mul]
      exact_mod_cast parameters.2.2.2.2.2.1
    unfold cost
    refine add_le_add (rateBound.trans (le_add_of_nonneg_right (by positivity))) ?_
    gcongr <;> norm_num

/-- A fixed list of traces before the first request in the lookup stream. -/
theorem lookup_event (traces : Fin 48 → LogUp.Trace Ext5)
    (size : ∀ l, (traces l).length ≤ 960656)
    (width : ∀ l, ∀ r ∈ traces l, r.1.natDegree ≤ 6) :
    ∃ (ev : Event) (bad : Finset (Ext5 × Ext5)),
      (∀ x t, ev.test x t ↔ uncertainPair bad (words4 (four (fun _ => none) x t))) ∧
      ∀ β α, (β,α) ∉ bad → ∀ l, ¬ (traces l).Balanced →
        (∀ r ∈ traces l, α ≠ r.1.eval β) ∧ LogUp.fractions (traces l) β α ≠ 0 := by
  obtain ⟨bad,cnt,ok⟩ := LogUp.fixed_list traces size width
  have hb : bad.card * 2^126 ≤ Fintype.card (Ext5 × Ext5) := by
    apply (Nat.mul_le_mul_right _ cnt).trans
    rw [Fintype.card_prod,card_ext5]
    decide
  have small : (bad.card:ℝ)/Fintype.card (Ext5 × Ext5) ≤ 1/(2:ℝ)^126 := by
    apply (div_le_div_iff₀ (by positivity) (by positivity)).mpr
    rw [one_mul]
    exact_mod_cast hb
  refine ⟨⟨(fun x t => uncertainPair bad (words4 (four (fun _ => none) x t))),?_⟩,
    bad,fun _ _ => Iff.rfl,ok⟩
  intro h
  rw [density]
  refine (pair_bound bad h.lookup h.seen h.fresh).trans ?_
  unfold cost
  linarith

open Polynomial in
/-- A uniform list of polynomial identity tests with a fixed excluded set.
The numerical limit includes 57,729,938 points for the root DEEP step.
The application must construct the discrepancies before the raw request. -/
def identities {I : Type} [Fintype I] (poly : I → Ext5[X]) (exclude : Finset Ext5)
    (budget : exclude.card + ∑ i, (poly i).natDegree ≤ 57729938) : Event :=
  single (fun z => z ∉ exclude ∧ ∀ i, (poly i).eval z = 0 → poly i = 0) (by
    let roots (i) := (poly i).roots.toFinset
    let b := exclude ∪ Finset.univ.biUnion roots
    have size : b.card ≤ 57729938 :=
      (Finset.card_union_le ..).trans ((Nat.add_le_add_left
        ((Finset.card_biUnion_le ..).trans (Finset.sum_le_sum
          (fun i _ => (Multiset.toFinset_card_le _).trans (card_roots' (poly i))))) _).trans budget)
    refine ⟨b,?_,?_⟩
    · rw [card_ext5]
      apply (div_le_div_iff₀ (by positivity) (by positivity)).mpr
      rw [one_mul]
      have hb : b.card * 2^107 ≤ fieldSize^5 :=
        (Nat.mul_le_mul_right _ size).trans (by decide)
      exact_mod_cast hb
    · intro z h
      refine ⟨fun e => h (Finset.mem_union_left _ e),?_⟩
      intro i hi
      by_contra ne
      exact h (Finset.mem_union_right _ (Finset.mem_biUnion.mpr
        ⟨i,Finset.mem_univ _,Multiset.mem_toFinset.mpr ((mem_roots ne).mpr hi)⟩)))

variable {A S : Type} [DecidableEq A] [Fintype A]
theorem joint (p : Strategy A S) (select : S → Event)
    (uses : ∀ s, p.test s = (select s).test) (s : S) (Q : ℕ) :
    (Fintype.card {g : WorldOf A // 1 ≤ hits p Q s (fun _ => none) (raw g)} : ℝ) /
      Fintype.card (WorldOf A) ≤ Q*cost Q := by
  refine (chance p s Q).trans ?_
  have lim : (seen (A := A) (fun _ => none)).card+Q ≤ Q := by simp [seen]
  refine shared p Q _ ?_ Q s (fun _ => none) lim
  intro u m cap
  unfold unitCost
  rw [uses u]
  refine ((select u).bound (cache m)).trans ?_
  change cost (seen m).card ≤ cost Q
  unfold cost
  gcongr

end
end SealStark.RootTrial
