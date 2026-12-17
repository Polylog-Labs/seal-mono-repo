module

public import SealStark.AgreementQueries

/-!
A shared, fixed, uniformly random function. Keys of length 32 use the right
summand, every other byte string its own element of the left summand.
The strategy can interleave raw oracle calls and repeat earlier lookups.
Each new non-refill call can incur an event that sees the entire refill
table. This does not reveal the table to the strategy.
-/

@[expose] public section

namespace SealStark.AdaptiveKeccak
open KeccakSampling HashRefill
open scoped Classical
noncomputable section

def mean {A : Type} [Fintype A] (f : A → ℝ) : ℝ := (∑ a, f a) / Fintype.card A
theorem mean_const {A : Type} [Fintype A] [Nonempty A] (x : ℝ) :
    mean (fun _ : A => x) = x := by
  have nz : (Fintype.card A : ℝ) ≠ 0 := by exact_mod_cast Fintype.card_ne_zero
  simp [mean,nz]
theorem mean_add {A : Type} [Fintype A] (f g : A → ℝ) :
    mean (fun a => f a + g a) = mean f + mean g := by
  simp only [mean,Finset.sum_add_distrib,add_div]
theorem mean_mono {A : Type} [Fintype A] {f g : A → ℝ} (h : ∀ a, f a ≤ g a) :
    mean f ≤ mean g := by
  exact div_le_div_of_nonneg_right (Finset.sum_le_sum (fun i _ => h i)) (Nat.cast_nonneg _)
theorem mean_mono_const {A : Type} [Fintype A] [Nonempty A] {f : A → ℝ} {x}
    (h : ∀ a, f a ≤ x) : mean f ≤ x :=
  (mean_mono (g := fun _ => x) h).trans_eq (mean_const x)
theorem mean_prod {A B : Type} [Fintype A] [Fintype B] (f : A × B → ℝ) :
    mean f = mean (fun a => mean (fun b => f (a,b))) := by
  simp only [mean,Fintype.sum_prod_type,← Finset.sum_div,div_div,Fintype.card_prod,Nat.cast_mul]
  rw [mul_comm (Fintype.card B : ℝ)]
theorem mean_perm {A : Type} [Fintype A] (e : A ≃ A) (f : A → ℝ) :
    mean (fun a => f (e a)) = mean f := by
  unfold mean
  rw [Equiv.sum_comp e f]

abbrev Key (A : Type) := A ⊕ Digest
abbrev Memory (A : Type) := Key A → Option Digest
abbrev Refills := Digest → Digest
abbrev WorldOf (A : Type) := (A → Digest) × Refills
variable {A S : Type} [DecidableEq A]
def raw (g : WorldOf A) : Key A → Digest := Sum.elim g.1 g.2
def changeAt (g : WorldOf A) (i : Key A) (d : Digest) : WorldOf A :=
  match i with
  | .inl a => (Function.update g.1 a d,g.2)
  | .inr b => (g.1,Function.update g.2 b d)

theorem raw_change (g : WorldOf A) (i : Key A) (d : Digest) :
    raw (changeAt g i d) = Function.update (raw g) i d := by
  funext k
  cases i <;> cases k <;> simp [raw,changeAt,Function.update_apply]

private def exchange (i : Key A) : Digest × WorldOf A ≃ Digest × WorldOf A :=
  let f (p : Digest × WorldOf A) := (raw p.2 i,changeAt p.2 i p.1)
  have inv : Function.Involutive f := by
    rintro ⟨x,⟨a,b⟩⟩
    cases i <;> simp [f,raw,changeAt]
  ⟨f,f,inv,inv⟩

theorem expose [Fintype A] (i : Key A) (f : WorldOf A → ℝ) :
    mean f = mean (fun d : Digest => mean (fun g => f (changeAt g i d))) := by
  have e := mean_perm (exchange i) (fun p => f p.2)
  rw [mean_prod,mean_prod] at e
  change mean (fun d => mean (fun g => f (changeAt g i d))) =
    mean (fun _ : Digest => mean f) at e
  rw [mean_const] at e
  exact e.symm

def complete (m : Memory A) (g : WorldOf A) : Key A → Digest :=
  fun j => (m j).getD (raw g j)
def save (m : Memory A) (i : Key A) (d : Digest) : Memory A :=
  Function.update m i (some d)

theorem after (m : Memory A) (g : WorldOf A) (i : Key A) (d : Digest) :
    complete m (changeAt g i d) = complete (save m i ((m i).getD d)) g := by
  funext j
  by_cases e : j=i
  · subst j; simp [complete,save,raw_change]
  · simp [complete,save,raw_change,e]

def seen (m : Memory A) : Finset Digest :=
  Finset.univ.filter fun j => m (.inr j) ≠ none
def cache (m : Memory A) : AgreementQueries.RefillCache where
  seen := seen m
  lookup j := m (.inr j)
  fresh := by intro j h; simpa [seen] using h

theorem grows (m : Memory A) (i : Key A) (d : Digest) :
    (seen (save m i d)).card ≤ (seen m).card + 1 := by
  cases i with
  | inl a => simp [seen,save]
  | inr b =>
    refine (Finset.card_le_card (t := insert b (seen m)) ?_).trans (Finset.card_insert_le ..)
    intro j hj
    by_cases h : j=b
    · simp [h]
    · exact Finset.mem_insert_of_mem (by simpa [seen,save,h] using hj)

structure Strategy (A S : Type) where
  request : S → Key A
  observe : S → Digest → S
  test : S → Digest → Refills → Prop

def indicator (p : Prop) := if p then (1:ℝ) else 0
theorem density {U : Type} [Fintype U] (ok : U → Prop) :
    mean (fun w => indicator (ok w)) =
        (Fintype.card {w // ok w} : ℝ) / Fintype.card U := by
  simp only [mean,indicator,Fintype.card_subtype,Finset.sum_boole]
def issue (p : Strategy A S) (s : S) (m : Memory A) (answer : Digest) (t : Refills) : ℝ :=
  match p.request s with
  | .inl a => indicator (m (.inl a) = none ∧ p.test s answer t)
  | .inr _ => 0

/-- Counts first-use events on one and the same oracle, including all
adaptively chosen prefixes. The strategy observes just the requested value. -/
def hits (p : Strategy A S) : ℕ → S → Memory A → (Key A → Digest) → ℝ
  | 0,_,_,_ => 0
  | n+1,s,m,H =>
    let i := p.request s
    let x := H i
    issue p s m x (fun y => H (.inr y)) + hits p n (p.observe s x) (save m i x) H

def unitCost (p : Strategy A S) (s : S) (m : Memory A) :=
  mean (fun v : Digest × Refills =>
    indicator (p.test s v.1 (fun y => (m (.inr y)).getD (v.2 y))))

private theorem first [Fintype A] (p : Strategy A S) (s : S) (m : Memory A) :
    mean (fun g => issue p s m (complete m g (p.request s)) (fun y => complete m g (.inr y)))
      ≤ unitCost p s m := by
  rw [expose (p.request s)]
  unfold unitCost
  rw [mean_prod]
  apply mean_mono
  intro d
  rw [mean_prod]
  apply mean_mono_const
  intro a
  apply mean_mono
  intro t
  cases e : p.request s with
  | inl k =>
    by_cases h : m (.inl k) = none
    · simp only [issue,e,complete,changeAt,raw,Sum.elim_inl,Sum.elim_inr,
        Function.update_self,h,Option.getD_none,true_and,le_refl]
    · simp [issue,e,h,indicator]
      split <;> norm_num
  | inr k =>
    simp only [issue,e,indicator]
    split <;> norm_num

/-- A uniform per-first-use charge applies even with arbitrary interleaving
of 32-byte and other requests. The cap C counts the refill cache. -/
theorem shared [Fintype A] (p : Strategy A S) (C : ℕ) (ε : ℝ)
    (bound : ∀ s m, (seen m).card ≤ C → unitCost p s m ≤ ε)
    (Q : ℕ) (s : S) (m : Memory A) (limit : (seen m).card + Q ≤ C) :
    mean (fun g => hits p Q s m (complete m g)) ≤ Q*ε := by
  induction Q generalizing s m with
  | zero => simp [hits,mean_const]
  | succ n ih =>
    let i := p.request s
    let rest (H : Key A → Digest) := hits p n (p.observe s (H i)) (save m i (H i)) H
    have later : mean (fun g => rest (complete m g)) ≤ n*ε := by
      rw [expose i]
      apply mean_mono_const
      intro d
      let x := (m i).getD d
      let next := save m i x
      have room : (seen next).card+n ≤ C := by
        have hg := grows m i x
        dsimp only [next]; omega
      have eq (g : WorldOf A) :
          rest (complete m (changeAt g i d)) =
            hits p n (p.observe s x) next (complete next g) := by
        dsimp only [rest]
        have h : complete m (changeAt g i d) i = x := by simp [complete,raw_change,x]
        rw [h,after]
      simp only [eq]
      exact ih _ _ room
    simp only [hits,mean_add]
    refine (add_le_add ((first p s m).trans (bound s m (by omega))) later).trans ?_
    push_cast
    exact le_of_eq (by ring)

theorem hits_nonneg (p : Strategy A S) (Q : ℕ) (s : S) (m : Memory A)
    (H : Key A → Digest) : 0 ≤ hits p Q s m H := by
  induction Q generalizing s m with
  | zero => exact le_refl _
  | succ n ih =>
    rw [hits]
    refine add_nonneg ?_ (ih ..)
    unfold issue
    cases p.request s <;> simp [indicator]
    split <;> norm_num

theorem chance [Fintype A] (p : Strategy A S) (s : S) (Q : ℕ) :
    (Fintype.card {g : WorldOf A // 1 ≤ hits p Q s (fun _ => none) (raw g)} : ℝ) /
    Fintype.card (WorldOf A) ≤ mean (fun g => hits p Q s (fun _ => none) (raw g)) := by
  rw [← density]
  apply mean_mono
  intro g
  simp only [indicator]
  split
  · assumption
  · exact hits_nonneg ..

end
end SealStark.AdaptiveKeccak
