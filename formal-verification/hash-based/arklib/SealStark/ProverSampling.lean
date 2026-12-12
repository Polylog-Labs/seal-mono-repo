module

public import SealStark.KeccakChallenge
public import SealStark.SaltQueries

/-! Plonky3 samples a Montgomery residue from the high 31 bits of a fresh
u32. Trace masks, quotient masks, randomizer values and salts use this
sampler. The verifier's challenge sampler reads a different set of bits. -/
@[expose] public section

namespace SealStark.ProverSampling

open KoalaBear KeccakSampling
abbrev Lane := Fin fieldSize

def sample (w : Word) : Option Lane :=
  if (w.val >>> 1) < fieldSize then some (CalldataField.fromMonty (w.val >>> 1)) else none

private def rotate : Word ≃ Word :=
  ((finProdFinEquiv (m := 2^31) (n := 2)).symm.trans (Equiv.prodComm _ _)).trans
    (finProdFinEquiv (m := 2) (n := 2^31))

private theorem low_rotate (w : Word) :
    (QuerySampling.lowBits _ 31 (rotate w)).val = w.val >>> 1 := by
  rw [QuerySampling.lowBits_eq, Nat.shiftRight_eq_div_pow]
  change (w.val / 2 + 2^31*(w.val%2)) % 2^31 = w.val / 2
  rw [Nat.add_mul_mod_self_left, Nat.mod_eq_of_lt]
  have := w.isLt
  omega

private def residue (a : Lane) : Lane :=
  ⟨(SaltQueries.montgomery a).val, Nat.mod_lt _ (by decide)⟩

private theorem residue_decode (x : ℕ) (ok : x < fieldSize) :
    (residue (CalldataField.fromMonty x)).val = x := by
  change ((x*1057030144 % fieldSize)*2^32) % fieldSize = x
  rw [Nat.mod_mul_mod, Nat.mul_assoc, ← Nat.mul_mod_mod,
    show 1057030144*2^32 % fieldSize = 1 by decide, Nat.mul_one, Nat.mod_eq_of_lt ok]

private theorem sample_none (w : Word) : sample w = none ↔ rejected (rotate w) := by
  unfold rejected
  rw [low_rotate]
  simp [sample]

private theorem sample_some (a : Lane) (w : Word) :
    sample w = some a ↔ accepts (residue a) (rotate w) := by
  unfold accepts
  rw [low_rotate]
  by_cases ok : w.val >>> 1 < fieldSize
  · simp only [sample, ok, ite_true, Option.some.injEq]
    constructor
    · rintro rfl
      exact (residue_decode _ ok).symm
    · intro h
      rw [h]
      exact SaltQueries.convert_back a
  · simp only [sample, ok, ite_false, reduceCtorEq, false_iff]
    exact fun h => ok (h.trans_lt (residue a).isLt)

abbrev First (n : ℕ) (a : Lane) :=
  (Fin n → {w : Word // sample w = none}) × {w : Word // sample w = some a}

noncomputable def mass (a : Lane) (n : ℕ) : ℝ :=
  Fintype.card (First n a) / (2^32 : ℝ)^(n+1)

private theorem mass_eq (a : Lane) (n : ℕ) : mass a n = prefixMass (residue a) n := by
  let miss := rotate.subtypeEquiv sample_none
  let hit := rotate.subtypeEquiv (sample_some a)
  have size := Fintype.card_congr ((Equiv.piCongrRight (fun _ : Fin n => miss)).prodCongr hit)
  unfold mass prefixMass
  rw [size]

/-- Sum over all possible retry counts. Every ordered tuple has exactly the
joint mass of independent uniform canonical field values. -/
theorem words_uniform {k : ℕ} (a : Fin k → Lane) :
    HasSum (fun n : Fin k → ℕ => ∏ i, mass (a i) (n i)) ((1/(fieldSize : ℝ))^k) := by
  simp only [mass_eq]
  exact lanes_uniform (fun i => residue (a i))

/-- The first k successes in a finite prefix, preserving their order. -/
def outputs {n k : ℕ} (ws : Fin n → Word) (a : Fin k → Lane) : Prop :=
  ((List.ofFn ws).filterMap sample).take k = List.ofFn a

private theorem outputs_iff {n k : ℕ} (ws : Fin n → Word) (a : Fin k → Lane) :
    outputs ws a ↔ KeccakChallenge.reads n k (rotate ∘ ws) (residue ∘ a) := by
  induction n generalizing k with
  | zero => cases k <;> simp [outputs, KeccakChallenge.reads, List.ofFn_succ]
  | succ n ih =>
    cases k with
    | zero => simp [outputs, KeccakChallenge.reads]
    | succ k =>
      rw [KeccakChallenge.reads]
      simp only [Function.comp_apply]
      cases h : sample (ws 0) with
      | none =>
        rw [ite_eq_left ((sample_none _).mp h)]
        rw [outputs, List.ofFn_succ (f := ws), List.filterMap_cons_none h]
        exact ih (fun i => ws i.succ) a
      | some x =>
        have good : ¬rejected (rotate (ws 0)) := fun no => by
          have := (sample_none _).mpr no
          simp [h] at this
        have eq : x = a 0 ↔ accepts (residue (a 0)) (rotate (ws 0)) := by
          rw [← sample_some, h, Option.some.injEq]
        rw [ite_eq_right good]
        rw [outputs, List.ofFn_succ (f := ws), List.ofFn_succ (f := a), List.filterMap_cons_some h,
          List.take_succ_cons, List.cons.injEq]
        exact and_congr eq (ih (fun i => ws i.succ) (fun i => a i.succ))

/-- For a fixed finite word budget, every successful k-lane result has the
same number of preimages. This covers truncating each tape in the PRG game. -/
theorem outputs_count {n k : ℕ} (a : Fin k → Lane) :
    Nat.card {ws : Fin n → Word // outputs ws a} = KeccakChallenge.fibreCount n k := by
  classical
  let e := Equiv.piCongrRight (fun _ : Fin n => rotate)
  let good := e.subtypeEquiv (p := fun ws => outputs ws a)
    (q := fun ws => KeccakChallenge.reads n k ws (residue ∘ a)) (fun ws => outputs_iff ws a)
  rw [Nat.card_congr good, Nat.card_eq_fintype_card, KeccakChallenge.count]

abbrev Block := Fin 24 → Word

/-- A contiguous prefix of 24k words has room for k field draws whenever
each disjoint 24-word block contains an accepted word. The sampler still
consumes the original sequence in order, including each leftover word. -/
def short {k : ℕ} (ws : Fin k → Block) : Prop :=
  ((List.ofFn ws).flatMap (fun b => (List.ofFn b).filterMap sample)).length < k

private theorem empty_block {k : ℕ} (ws : Fin k → Block) (h : short ws) :
    ∃ i, ∀ j, sample (ws i j) = none := by
  contrapose! h
  unfold short
  push Not
  induction k with
  | zero => exact Nat.zero_le _
  | succ k ih =>
    rw [List.ofFn_succ, List.flatMap_cons, List.length_append]
    obtain ⟨j, hj⟩ := h 0
    obtain ⟨a, ha⟩ := Option.ne_none_iff_exists'.mp hj
    have mem : a ∈ (List.ofFn (ws 0)).filterMap sample :=
      List.mem_filterMap.mpr ⟨ws 0 j, List.mem_ofFn.mpr ⟨j, rfl⟩, ha⟩
    have head := List.length_pos_of_mem mem
    have tail := ih (fun i => ws i.succ) (fun i => h i.succ)
    omega

open scoped Classical

private noncomputable def failed : Finset Block := Finset.univ.filter (fun b => ∀ j, sample (b j) = none)

private theorem failed_card : failed.card = (2*(2^31-fieldSize))^24 := by
  let miss := rotate.subtypeEquiv sample_none
  let e : ↥failed ≃ (Fin 24 → {w : Word // rejected w}) :=
    (Equiv.subtypeEquivRight (fun _ => by simp [failed])).trans (Equiv.subtypePiEquivPi.trans (Equiv.piCongrRight fun _ => miss))
  simpa only [Fintype.card_coe, Fintype.card_fun, Fintype.card_fin, rejected_count]
    using Fintype.card_congr e

private theorem union_bound {α : Type} [Fintype α] [DecidableEq α] (G : Finset α)
    (n b : ℕ) (small : G.card * b ≤ Fintype.card α) :
    (Finset.univ.filter (fun ws : Fin n → α => ∃ i, ws i ∈ G)).card * b ≤
      n * Fintype.card (Fin n → α) := by
  cases n with
  | zero => simp
  | succ n =>
    rw [Fintype.card_fun, Fintype.card_fin, pow_succ']
    calc
      _ ≤ ((n+1)*G.card * (Fintype.card α)^n) * b :=
        Nat.mul_le_mul_right _ (SaltQueries.candidate_count_finset n G)
      _ = (n+1) * (G.card*b) * (Fintype.card α)^n := by ac_rfl
      _ ≤ (n+1) * Fintype.card α * (Fintype.card α)^n :=
        Nat.mul_le_mul_right _ (Nat.mul_le_mul_left _ small)
      _ = _ := Nat.mul_assoc ..

private theorem block_ratio : failed.card * 2^168 ≤ Fintype.card Block := by
  rw [failed_card]
  simp only [Block, Word, Fintype.card_fun, Fintype.card_fin]
  decide

/-- Exhaustion of a finite prefix of 24k ideal words has probability at
most k / 2^168. The linear bound can be summed across the five tapes. -/
theorem exhaustion (k : ℕ) :
    (Finset.univ.filter (fun ws : Fin k → Block => short ws)).card * 2^168 ≤
      k * Fintype.card (Fin k → Block) := by
  have sub : (Finset.univ.filter (fun ws : Fin k → Block => short ws)) ⊆
      Finset.univ.filter (fun ws => ∃ i, ws i ∈ failed) := by
    intro ws hw
    obtain ⟨i,hi⟩ := empty_block ws (Finset.mem_filter.mp hw).2
    exact Finset.mem_filter.mpr ⟨Finset.mem_univ _, i, by simpa only [failed, Finset.mem_filter,
      Finset.mem_univ, true_and] using hi⟩
  exact (Nat.mul_le_mul_right _ (Finset.card_le_card sub)).trans (union_bound failed k _ block_ratio)

end SealStark.ProverSampling
