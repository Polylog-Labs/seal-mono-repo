module

public import SealStark.QueryDomain
public import SealStark.HashRefill

/-! Count direct-verifier queries that agree with one of a fixed family of
candidate polynomials on a committed word. The index order is the verifier's. -/

@[expose] public section

namespace SealStark.AgreementQueries

open KeccakSampling QuerySampling QueryDomain HashRefill Polynomial KoalaBear KoalaDomains
open CompPoly.CPolynomial.NTT.Transform

def reversePerm (n : ℕ) : Fin (2^n) ≃ Fin (2^n) where
  toFun i := ⟨bitRevNat n i.val,bitRevNat_lt ..⟩
  invFun i := ⟨bitRevNat n i.val,bitRevNat_lt ..⟩
  left_inv i := Fin.ext (FriDomain.reverse_twice n i.val i.isLt)
  right_inv i := Fin.ext (FriDomain.reverse_twice n i.val i.isLt)

def profile (c : Bool) : Queries :=
  ⟨(VerifierMul.directLeaves c).logLde,22,17,if c then 35109 else 17295,105⟩

private theorem valid (c : Bool) : profile c ∈ queryProfiles := by
  cases c <;> simp [profile, queryProfiles, VerifierMul.directLeaves]

abbrev Index (c : Bool) := Fin (2^(client c).ldeLog.val)

def order (c : Bool) : Fin (2^(profile c).bits) ≃ Index c :=
  (reversePerm _).trans (finCongr (by cases c <;> decide))

/-- Agreement on the generator-shifted input domain, indexed by root exponent. -/
def agreement (c : Bool) (v : Index c → Ext5) (f : Ext5[X]) : Finset (Index c) :=
  Finset.univ.filter fun i => v i = f.eval (lde (client c).ldeLog i)

def physical (c : Bool) (S : Finset (Index c)) : Finset (Fin (2^(profile c).bits)) :=
  S.map (order c).symm.toEmbedding

private theorem selected (c : Bool) (raw : Word) (S : Finset (Index c)) :
    lowBits _ (profile c).bits raw ∈ physical c S ↔ exponent c raw ∈ S := by
  change _ ↔ (order c) (lowBits _ (profile c).bits raw) ∈ S
  simp [physical]

/-- One successful grind followed by agreement of the same polynomial at all
seventeen algebraic evaluation points. Repeated draws are included. -/
def consistent (c : Bool) (v : Index c → Ext5) (f : Ext5[X]) (b : Blocks Digest) : Prop :=
  lowBits _ 22 (words b 0) = 0 ∧ ∀ i : Fin 17,
    let j := exponent c (words b ⟨i.val+1,by omega⟩)
    v j = f.eval (lde (client c).ldeLog j)

instance (c : Bool) (v : Index c → Ext5) (f : Ext5[X]) (b : Blocks Digest) :
    Decidable (consistent c v f b) := inferInstanceAs (Decidable (_ ∧ ∀ _ : Fin 17, _))

/-- Which algebraic column values the PoW and all seventeen masked query draws test. -/
theorem passes_iff (c : Bool) (v : Index c → Ext5) (f : Ext5[X]) (b : Blocks Digest) :
    passes (profile c) (by decide : 17 ≤ 23) (physical c (agreement c v f)) b ↔
      consistent c v f b := by
  apply and_congr_right
  intro _
  apply forall_congr'
  intro i
  exact (selected c _ _).trans (by simp [agreement])

/-- One fresh grinding trial, a fixed committed word and a fixed list of L
candidate polynomials. Any candidate may be selected after the trial. Every
candidate must be below the stated agreement threshold on the input domain. -/
theorem direct_candidates {L : ℕ} (c : Bool) (v : Index c → Ext5) (fs : Fin L → Ext5[X])
    (below : ∀ i, (agreement c v (fs i)).card < (if c then 35109 else 17295))
    (cache : Digest → Option Digest) (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    (Fintype.card {w : Digest × (Digest → Digest) // ∃ i,
      consistent c v (fs i) (refills cache w.1 w.2)} : ℝ) /
      Fintype.card (Digest × (Digest → Digest)) ≤ L/(2:ℝ)^105 + (2*seen.card+1)/(2:ℝ)^256 := by
  let sets : Fin L → Finset (Fin (2^(profile c).bits)) := fun i => physical c (agreement c v (fs i))
  have h := candidate_refills (profile c) (valid c) (by decide : 17 ≤ 23) sets
    (fun i => (Finset.card_map ..).trans_lt (below i)) cache seen fresh
  have eq := Equiv.subtypeEquivRight fun w : Digest × (Digest → Digest) =>
    exists_congr (fun i : Fin L => passes_iff c v (fs i) (refills cache w.1 w.2))
  have count :
      Nat.card {w : Digest × (Digest → Digest) // ∃ i, passes (profile c)
        (by decide : 17 ≤ 23) (sets i) (refills cache w.1 w.2)} =
      Nat.card {w : Digest × (Digest → Digest) // ∃ i,
        consistent c v (fs i) (refills cache w.1 w.2)} := Nat.card_congr eq
  simp only [← Nat.card_eq_fintype_card] at h ⊢
  rw [← count]
  exact h

/-- The 32-byte oracle answers already disclosed by queries before the next
nonce trial. The first nonce input has a different length. -/
structure RefillCache where
  seen : Finset Digest
  lookup : Digest → Option Digest
  fresh : ∀ x ∉ seen, lookup x = none

/-- Record both answers in order, including when a refill reuses an input. -/
def RefillCache.learn (h : RefillCache) (b : Blocks Digest) : RefillCache where
  seen := insert b.1 (insert b.2.1 h.seen)
  lookup := Function.update (Function.update h.lookup b.1 (some b.2.1)) b.2.1 (some b.2.2)
  fresh := by
    intro x outside
    simp only [Finset.mem_insert,not_or] at outside
    simp [Function.update_of_ne, outside.1, outside.2.1, h.fresh x outside.2.2]

/-- Recording a chain preserves every answer of the table that produced it,
including when a refill collides with the other input or the prior cache. -/
theorem RefillCache.learn_completion (h : RefillCache) (x : Digest) (t : Digest → Digest)
    (z : Digest) :
    ((h.learn (refills h.lookup x t)).lookup z).getD (t z) = (h.lookup z).getD (t z) := by
  let f := fun k => (h.lookup k).getD (t k)
  change ((Function.update (Function.update h.lookup x (some (f x))) (f x) (some (f (f x)))) z).getD
      (t z) = f z
  by_cases second : z = f x
  · simp [second]
  · rw [Function.update_of_ne second]
    by_cases first : z = x
    · simp [first]
    · rw [Function.update_of_ne first]

private theorem learn_card (h : RefillCache) (b : Blocks Digest) :
    (h.learn b).seen.card ≤ h.seen.card + 2 := by
  exact (Finset.card_insert_le ..).trans (by have := Finset.card_insert_le b.2.1 h.seen; omega)

/-- Each trial chooses the committed word and list before the fresh nonce hash.
Choices on subsequent trials may depend on all previously disclosed blocks. -/
structure Candidates (c : Bool) (L : ℕ) where
  word : Index c → Ext5
  polys : Fin L → Ext5[X]
  below : ∀ i, (agreement c word (polys i)).card < (if c then 35109 else 17295)

abbrev RefillCoins := Digest × (Digest → Digest)

/-- Probability of at least one successful trial in the finite lazy-sampling
experiment. A fresh 36-byte nonce input gives an independent first digest.
The two 32-byte refills reuse the accumulated table or sample fresh answers.
Only the resulting three blocks are disclosed to the strategy. -/
noncomputable def trialProbability {S : Type*} {c : Bool} {L : ℕ}
    (choose : S → Candidates c L) (observe : S → Blocks Digest → S) :
    ℕ → S → RefillCache → ℝ
  | 0, _, _ => 0
  | n+1, s, h =>
    (∑ w : RefillCoins, let b := refills h.lookup w.1 w.2
      if ∃ i, consistent c (choose s).word ((choose s).polys i) b then (1:ℝ)
      else trialProbability choose observe n (observe s b) (h.learn b)) / Fintype.card RefillCoins

private theorem event_average {W : Type*} [Fintype W] [Nonempty W] (P : W → Prop)
    [DecidablePred P] (k : ℝ) :
    (∑ w : W, ((if P w then (1:ℝ) else 0) + k)) / Fintype.card W =
      (Fintype.card {w // P w} : ℝ) / Fintype.card W + k := by
  classical
  have nonzero : (Fintype.card W : ℝ) ≠ 0 := by exact_mod_cast Fintype.card_ne_zero
  simp [Finset.sum_add_distrib, Fintype.card_subtype, add_div, nonzero]

/-- Q adaptive fresh nonce trials with L candidates per trial. Earlier trials
can increase the refill cache by two inputs each. Independence of the success
events is unnecessary. -/
theorem adaptive_direct_candidates {S : Type*} {c : Bool} {L : ℕ}
    (choose : S → Candidates c L) (observe : S → Blocks Digest → S)
    (Q : ℕ) (s : S) (h : RefillCache) :
    trialProbability choose observe Q s h ≤
      Q * (L/(2:ℝ)^105) + Q*(2*(h.seen.card:ℝ)+2*Q-1)/(2:ℝ)^256 := by
  induction Q generalizing s h with
  | zero => simp [trialProbability]
  | succ n ih =>
    let d := choose s
    let blocks := fun w : RefillCoins => refills h.lookup w.1 w.2
    let win := fun w : RefillCoins => ∃ i, consistent c d.word (d.polys i) (blocks w)
    let K : ℝ := n * (L/(2:ℝ)^105) + n*(2*((h.seen.card:ℝ)+2)+2*n-1)/(2:ℝ)^256
    have future (b : Blocks Digest) :
        trialProbability choose observe n (observe s b) (h.learn b) ≤ K := by
      refine (ih (observe s b) (h.learn b)).trans ?_
      have hc : ((h.learn b).seen.card:ℝ) ≤ (h.seen.card:ℝ)+2 := by exact_mod_cast learn_card h b
      dsimp [K]
      gcongr
    have Kpos : 0 ≤ K := by
      dsimp [K]
      have hn : 0 ≤ (n:ℝ) := by positivity
      have hs : 0 ≤ (h.seen.card:ℝ) := by positivity
      have : 0 ≤ 2*((h.seen.card:ℝ)+2)+2*n-1 := by linarith
      positivity
    have step : trialProbability choose observe (n+1) s h ≤
        (∑ w : RefillCoins, ((if win w then (1:ℝ) else 0) + K)) / Fintype.card RefillCoins := by
      unfold trialProbability
      apply div_le_div_of_nonneg_right _ (Nat.cast_nonneg _)
      apply Finset.sum_le_sum
      intro w _
      change (if win w then 1 else trialProbability choose observe n (observe s (blocks w))
          (h.learn (blocks w))) ≤ _
      by_cases ok : win w
      · simpa [ok] using Kpos
      · simpa [ok] using future (blocks w)
    rw [event_average] at step
    have one := direct_candidates c d.word d.polys d.below h.lookup h.seen h.fresh
    change (Fintype.card {w : RefillCoins // win w} : ℝ) / Fintype.card RefillCoins ≤ _ at one
    refine step.trans ((add_le_add one (le_refl K)).trans ?_)
    apply le_of_eq
    dsimp [K]
    push_cast
    ring

end SealStark.AgreementQueries
