module

public import SealStark.AgreementQueries

/-!
The 22-query root at m = 3. Split the three digest blocks into one
grinding word, 22 index words and one unused word. Compute the exact
fraction for any fixed agreement set before charging refill errors.
-/

@[expose] public section

namespace SealStark.RootAgreement
set_option exponentiation.threshold 2048
set_option maxRecDepth 4096

open QuerySampling KeccakSampling HashRefill AgreementQueries
open scoped Classical

abbrev Index24 := Fin (2^24)
abbrev cfg : Queries := ⟨24, VerifierMul.rootPowBits, VerifierMul.rootQueries, 1223339, 107⟩
abbrev A : ℕ := 1223339
abbrev numer : ℕ := (A-1)^22
abbrev N : ℕ := 2^(24*23)
noncomputable def rate : ℝ := (numer:ℝ)/N

theorem parameters :
    cfg.count = 22 ∧ cfg.powBits = 24 ∧
    (A-1)*96 < 7*2^24 ∧ 7*2^24 ≤ A*96 ∧
    2^24*(A-2^16) / (A^2 - 2^24*2^16) = 48 ∧
    numer*2^107 ≤ N ∧ N < numer*2^108 := by decide

private def split (q : ℕ) (fit : q ≤ 23) : Blocks Digest ≃
    Word × ((Fin q → Word) × (Fin (23-q) → Word)) :=
  let tail := ((finCongr (show 23 = q+(23-q) by omega)).arrowCongr (Equiv.refl Word)).trans
    (Fin.appendEquiv q (23-q)).symm
  (words.trans (Fin.consEquiv (fun _ : Fin 24 => Word)).symm).trans
    ((Equiv.refl Word).prodCongr tail)
theorem independent (S : Finset Index24) :
    Fintype.card {b : Blocks Digest // passes cfg (by decide) S b} * N =
      S.card^22 * Fintype.card (Blocks Digest) := by
  let G := {w : Word // lowBits _ 24 w ∈ ({0} : Finset _)}
  let Q := {w : Word // lowBits _ 24 w ∈ S}
  let tail := Fin (23-22) → Word
  let e := split 22 (by decide)
  let restrict : {b : Blocks Digest // passes cfg (by decide) S b} ≃
      {v : Word × ((Fin 22 → Word) × tail) //
        lowBits _ 24 v.1 = 0 ∧ ∀ i, lowBits _ 24 (v.2.1 i) ∈ S} :=
    e.subtypeEquiv fun _ => Iff.rfl
  let fields : {v : Word × ((Fin 22 → Word) × tail) //
        lowBits _ 24 v.1 = 0 ∧ ∀ i, lowBits _ 24 (v.2.1 i) ∈ S} ≃
      ((Fin 22 → Q) × G) × tail :=
    ⟨fun ⟨v, h⟩ => ((fun i => ⟨_,h.2 i⟩, ⟨v.1, Finset.mem_singleton.mpr h.1⟩), v.2.2),
     fun ⟨⟨qs,g⟩,t⟩ => ⟨(g.val, (fun i => (qs i).val,t)), Finset.mem_singleton.mp g.property,
       fun i => (qs i).property⟩, fun _ => rfl, fun _ => rfl⟩
  rw [Fintype.card_congr (restrict.trans fields), Fintype.card_prod]
  have h : Fintype.card ((Fin 22 → Q) × G) = (2^(32-24)*S.card)^22 * 2^(32-24) :=
    query_count 24 24 22 (by decide) (by decide) S
  rw [h]
  change _ = _ * Fintype.card (Digest × Digest × Digest)
  simp only [tail, Word, Digest, Fintype.card_prod, Fintype.card_fun, Fintype.card_fin, N]
  ring

/-- L alternatives jointly fixed before a fresh nonce word. One refill
correction covers all of them. Retain the exact integer numerator. -/
theorem one {L : ℕ} (sets : Fin L → Finset Index24) (small : ∀ i, (sets i).card < A)
    (h : RefillCache) :
    (Fintype.card {w : RefillCoins //
      ∃ i, passes cfg (by decide) (sets i) (refills h.lookup w.1 w.2)} : ℝ) /
      Fintype.card RefillCoins ≤
        L * rate + (2*h.seen.card+1)/(2:ℝ)^256 := by
  classical
  let success (b : Blocks Digest) := ∃ i, passes cfg (by decide) (sets i) b
  let witness (b : {b // success b}) :
      (i : Fin L) × {b : Blocks Digest // passes cfg (by decide) (sets i) b} :=
    ⟨b.property.choose, b.val, b.property.choose_spec⟩
  have inj : Function.Injective witness := fun a b eq => Subtype.ext
    (congrArg (fun u : (i : Fin L) × {b : Blocks Digest // passes cfg (by decide) (sets i) b} =>
      u.2.val) eq)
  have count := Fintype.card_le_of_injective witness inj
  rw [Fintype.card_sigma] at count
  have whole : Fintype.card {b // success b} * N ≤
      L * numer * Fintype.card (Blocks Digest) := by
    calc
      _ ≤ _ := Nat.mul_le_mul_right _ count
      _ = _ := Finset.sum_mul ..
      _ ≤ ∑ _ : Fin L, numer * Fintype.card (Blocks Digest) := by
        apply Finset.sum_le_sum
        intro i _
        rw [independent]
        exact Nat.mul_le_mul_right _ (Nat.pow_le_pow_left (Nat.le_pred_of_lt (small i)) 22)
      _ = _ := by simp [mul_assoc]
  have realCount : (Fintype.card {b // success b} : ℝ) * N ≤
      L * (numer:ℝ) * Fintype.card (Blocks Digest) := by exact_mod_cast whole
  have pos : (0 : ℝ) < Fintype.card (Blocks Digest) := by exact_mod_cast Fintype.card_pos
  have fraction := (div_le_div_iff₀ pos (by unfold N; positivity : (0 : ℝ) < N)).mpr realCount
  unfold rate
  rw [← mul_div_assoc]
  exact (refill_bound h.lookup h.seen h.fresh success).trans (add_le_add fraction
    (by simp only [Digest, Fintype.card_fin, Nat.cast_pow, Nat.cast_ofNat, le_refl]))

end SealStark.RootAgreement
