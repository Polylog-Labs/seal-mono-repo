module

public import SealStark.QuerySampling
public import SealStark.ClientOpenings
public import SealStark.OpeningLayout
public import Mathlib.Analysis.SpecificLimits.Basic
public import Mathlib.Algebra.BigOperators.Fin
public import Mathlib.Analysis.Normed.Ring.InfiniteSum

/-! Sampling from fresh independent Keccak digests. In the verifier each flush
supplies eight 32-bit words in increasing order of significance. Field elements
use rejection sampling and query indices use a power-of-two mask. -/

@[expose] public section

namespace SealStark.KeccakSampling

open QuerySampling KoalaBear

abbrev Word := Fin (2^32)
abbrev Digest := Fin (2^256)

/-- A uniform digest gives eight independent uniform words, including the last
word before a refill. Index 0 denotes the least significant word. -/
def digestWords : Digest ≃ (Fin 8 → Word) :=
  (finCongr (show 2^256 = (2^32)^8 by decide)).trans finFunctionFinEquiv.symm

theorem digest_word (d : Digest) (i : Fin 8) :
    (digestWords d i).val = (d.val >>> (32*i.val)) &&& 0xffffffff := by
  change d.val / (2^32)^i.val % (2^32) = _
  rw [← pow_mul, Nat.shiftRight_eq_div_pow]
  exact (Nat.and_two_pow_sub_one_eq_mod _ 32).symm

private def splitWord (bits : ℕ) (fit : bits ≤ 32) :
    Word ≃ Fin (2^(32-bits)) × Fin (2^bits) :=
  (finCongr (by rw [← pow_add, Nat.sub_add_cancel fit])).trans finProdFinEquiv.symm

private theorem splitLow (w : Word) (bits : ℕ) (fit : bits ≤ 32) :
    ((splitWord bits fit) w).2 = lowBits _ bits w := by
  rw [lowBits_eq]
  rfl

/-- Exact accepted word count for any set of residues of the low-bit mask. -/
theorem masked_count (bits : ℕ) (fit : bits ≤ 32) (S : Finset (Fin (2^bits))) :
    Fintype.card {w : Word // lowBits _ bits w ∈ S} = 2^(32-bits)*S.card := by
  let e := splitWord bits fit
  let restricted : {w : Word // lowBits _ bits w ∈ S} ≃
      {v : Fin (2^(32-bits)) × Fin (2^bits) // v.2 ∈ S} :=
    e.subtypeEquiv (fun w => by simp only [e, splitLow])
  let pair : {v : Fin (2^(32-bits)) × Fin (2^bits) // v.2 ∈ S} ≃
      Fin (2^(32-bits)) × ↥S :=
    ⟨fun v => (v.val.1, ⟨v.val.2, v.property⟩), fun v => ⟨(v.1, v.2.val), v.2.property⟩,
      fun _ => rfl, fun _ => rfl⟩
  simpa using Fintype.card_congr (restricted.trans pair)

def rejected (w : Word) : Prop := fieldSize ≤ (lowBits _ 31 w).val
def accepts (a : Fin fieldSize) (w : Word) : Prop := (lowBits _ 31 w).val = a.val

instance (w : Word) : Decidable (rejected w) := Nat.decLe _ _
instance (a : Fin fieldSize) (w : Word) : Decidable (accepts a w) := Nat.decEq _ _

theorem accepted_count (a : Fin fieldSize) : Fintype.card {w : Word // accepts a w} = 2 := by
  let v : Fin (2^31) := ⟨a.val, a.isLt.trans_le (by decide)⟩
  let e : {w : Word // accepts a w} ≃ {w : Word // lowBits _ 31 w ∈ ({v} : Finset _)} :=
    Equiv.subtypeEquivRight (fun w => by simp [accepts, Fin.ext_iff, v])
  simpa using (Fintype.card_congr e).trans (masked_count 31 (by decide) {v})

theorem rejected_count : Fintype.card {w : Word // rejected w} = 2*(2^31-fieldSize) := by
  let S : Finset (Fin (2^31)) := Finset.Ici ⟨fieldSize, by decide⟩
  let e : {w : Word // rejected w} ≃ {w : Word // lowBits _ 31 w ∈ S} :=
    Equiv.subtypeEquivRight (fun w => by simp [rejected, S, Fin.le_def])
  rw [Fintype.card_congr e, masked_count 31 (by decide) S]
  simp [S]

/-- Exactly n rejected draws followed by a first acceptance of a. These
prefixes are disjoint across n and their probabilities sum to 1/p for each a. -/
abbrev FirstAt (n : ℕ) (a : Fin fieldSize) :=
  (Fin n → {w : Word // rejected w}) × {w : Word // accepts a w}

theorem first_uniform (a : Fin fieldSize) :
    HasSum (fun n : ℕ => (Fintype.card (FirstAt n a) : ℝ) / (2^32 : ℝ)^(n+1))
      (1 / fieldSize) := by
  let r := (2*(2^31-fieldSize : ℕ) : ℝ) / 2^32
  have h := (hasSum_geometric_of_lt_one (r := r) (by norm_num [r, fieldSize])
    (by norm_num [r, fieldSize])).mul_right (2 / 2^32)
  convert h using 1
  · funext n
    simp only [FirstAt, Fintype.card_prod, Fintype.card_fun, Fintype.card_fin,
      rejected_count, accepted_count, Nat.cast_mul, Nat.cast_pow, Nat.cast_ofNat]
    dsimp [r]
    rw [div_pow, div_mul_div_comm, pow_succ (2^32 : ℝ)]
  · norm_num [r, fieldSize]

/-- Parse one field coordinate from a finite stream, preserving the unread tail
for the next coordinate or the next transcript operation. -/
def readField : List Word → Option (Fin fieldSize × List Word)
  | [] => none
  | w :: tail =>
    if h : (lowBits _ 31 w).val < fieldSize then some (⟨_, h⟩, tail)
    else readField tail

theorem readField_iff (ws : List Word) (a : Fin fieldSize) (rest : List Word) :
    readField ws = some (a, rest) ↔ ∃ skip w, ws = skip ++ w :: rest ∧
      (∀ x ∈ skip, rejected x) ∧ accepts a w := by
  induction ws with
  | nil => simp [readField]
  | cons x xs ih =>
    constructor
    · intro h
      by_cases ok : (lowBits _ 31 x).val < fieldSize
      · simp only [readField, dite_eq_left ok, Option.some.injEq, Prod.mk.injEq] at h
        exact ⟨[], x, by simp [h.2], by simp, congrArg Fin.val h.1⟩
      · rw [readField, dite_eq_right ok] at h
        obtain ⟨skip, w, rfl, all, endAt⟩ := ih.mp h
        exact ⟨x :: skip, w, rfl, by simpa [rejected] using And.intro (Nat.le_of_not_lt ok) all, endAt⟩
    · rintro ⟨skip, w, eq, all, endAt⟩
      cases skip with
      | nil =>
        simp only [List.nil_append, List.cons.injEq] at eq
        obtain ⟨rfl, rfl⟩ := eq
        have ok : (lowBits _ 31 x).val < fieldSize := endAt.trans_lt a.isLt
        rw [readField, dite_eq_left ok]
        exact congrArg (fun v => some (v, xs)) (Fin.ext endAt)
      | cons y ys =>
        simp only [List.cons_append, List.cons.injEq] at eq
        obtain ⟨rfl, rfl⟩ := eq
        have no : ¬ (lowBits _ 31 x).val < fieldSize := Nat.not_lt.mpr (all x (by simp))
        simp only [readField, no, ↓reduceDIte]
        exact ih.mpr ⟨ys, w, rfl, fun z hz => all z (by simp [hz]), endAt⟩

noncomputable def prefixMass (a : Fin fieldSize) (n : ℕ) : ℝ :=
  Fintype.card (FirstAt n a) / (2^32 : ℝ)^(n+1)

/-- For successive coordinates, sum over every possible vector of retry
counts. Each summand counts disjoint prefixes of independent uniform words. -/
theorem lanes_uniform {k : ℕ} (a : Fin k → Fin fieldSize) :
    HasSum (fun n : Fin k → ℕ => ∏ i, prefixMass (a i) (n i)) ((1/(fieldSize : ℝ))^k) := by
  induction k with
  | zero => simp
  | succ k ih =>
    have h := first_uniform (a 0)
    have t := ih (fun i => a i.succ)
    change HasSum (prefixMass (a 0)) _ at h
    have nonneg (b : Fin fieldSize) : 0 ≤ prefixMass b := fun _ => by unfold prefixMass; positivity
    have prod := h.mul t (h.summable.mul_of_nonneg t.summable (nonneg _)
      (fun n => Finset.prod_nonneg fun i _ => nonneg _ (n i)))
    apply (Fin.consEquiv (fun _ : Fin (k+1) => ℕ)).hasSum_iff.mp
    simpa only [Function.comp_def, Fin.prod_univ_succ, Fin.consEquiv_apply,
      Fin.cons_zero, Fin.cons_succ, pow_succ'] using prod

/-- Coordinates are the actual KoalaBear quintic basis coefficients. -/
theorem quintic_uniform (z : Ext5) :
    HasSum (fun n : Fin 5 → ℕ => ∏ i,
      prefixMass ((ZMod.finEquiv fieldSize).symm (ClientOpenings.coordinates z i)) (n i))
      (1 / (Fintype.card Ext5 : ℝ)) := by
  rw [KoalaBear.card_ext5, Nat.cast_pow, ← one_div_pow]
  exact lanes_uniform _

/-- Pack canonical field coefficients into the five 51-bit lanes of t_ef. -/
def pack {k : ℕ} (a : Fin k → Fin fieldSize) : ℕ :=
  match k with
  | 0 => 0
  | m+1 => pack (fun i => a i.castSucc) ||| ((a (Fin.last m)).val <<< (51*m))

theorem pack_spec {k : ℕ} (a : Fin k → Fin fieldSize) :
    pack a = ∑ i, (a i).val*(2^51)^i.val ∧ pack a < 2^(51*k) := by
  induction k with
  | zero => simp [pack]
  | succ k ih =>
    let low := pack (fun i : Fin k => a i.castSucc)
    let high := (a (Fin.last k)).val
    obtain ⟨lo, bound⟩ := ih (fun i => a i.castSucc)
    have disjoint := Nat.and_shl_eq_zero_of_lt_two_pow (a := high) bound
    have eq : pack a = low + high*2^(51*k) := by
      change low ||| (high <<< (51*k)) = _
      rw [Nat.or_comm, ← Nat.sum_of_and_eq_zero_is_or disjoint, Nat.shiftLeft_eq, Nat.add_comm]
    constructor
    · rw [eq, Fin.sum_univ_castSucc, ← pow_mul, show low = _ from lo]
      rfl
    · have h : high+1 ≤ 2^51 := (a (Fin.last k)).isLt.trans_le (by decide)
      have limit := Nat.mul_le_mul_right (2^(51*k)) h
      rw [Nat.add_mul, Nat.one_mul] at limit
      rw [eq, Nat.mul_succ, pow_add, Nat.mul_comm (2^(51*k))]
      omega

theorem packed_fits (a : Fin 5 → Fin fieldSize) : pack a < 2^256 :=
  (pack_spec a).2.trans_le (by decide)

/-- Extracting the verifier's ith 51-bit lane recovers exactly the canonical
coefficient, so packed comparison is injective on generated quintics. -/
theorem packed_lane (a : Fin 5 → Fin fieldSize) (i : Fin 5) :
    (pack a >>> (51*i.val)) &&& (2^51-1) = (a i).val := by
  let lanes (i : Fin 5) : Fin (2^51) := ⟨(a i).val, (a i).isLt.trans_le (by decide)⟩
  have decode := congrArg (fun f : Fin 5 → Fin (2^51) => (f i).val)
    (finFunctionFinEquiv.symm_apply_apply lanes)
  change ((finFunctionFinEquiv lanes).val / (2^51)^i.val) % 2^51 = (a i).val at decode
  rw [Nat.and_two_pow_sub_one_eq_mod, Nat.shiftRight_eq_div_pow, pow_mul,
    (pack_spec a).1]
  exact decode

/-- For independent words, the numerator counts whole transcripts of one
grinding draw and q query draws, including repeated positions. -/
theorem query_count (bits pow q : ℕ) (hq : bits ≤ 32) (hg : pow ≤ 32)
    (S : Finset (Fin (2^bits))) :
    Fintype.card ((Fin q → {w : Word // lowBits _ bits w ∈ S}) ×
      {w : Word // lowBits _ pow w ∈ ({0} : Finset _)}) =
      (2^(32-bits)*S.card)^q * 2^(32-pow) := by
  simp only [Fintype.card_prod, Fintype.card_fun, Fintype.card_fin, masked_count _ hq,
    masked_count _ hg, Finset.card_singleton, Nat.mul_one]

private theorem query_bound {bits pow q cap security : ℕ} (hq : bits ≤ 32) (hg : pow ≤ 32)
    (S : Finset (Fin (2^bits))) (small : S.card ≤ cap)
    (budget : (2^(32-bits)*cap)^q * 2^(32-pow) * 2^security ≤ (2^32)^(q+1)) :
    Fintype.card ((Fin q → {w : Word // lowBits _ bits w ∈ S}) ×
      {w : Word // lowBits _ pow w ∈ ({0} : Finset _)}) * 2^security ≤
      Fintype.card ((Fin q → Word) × Word) := by
  rw [query_count _ _ _ hq hg]
  have h := Nat.pow_le_pow_left (Nat.mul_le_mul_left (2^(32-bits)) small) q
  simpa [pow_succ] using
    (Nat.mul_le_mul_right (2^security) (Nat.mul_le_mul_right (2^(32-pow)) h)).trans budget

/-- The three Keccak parameter sets. Threshold is the first disallowed
cardinality of the query agreement set in the one-attempt bound. -/
structure Queries where
  bits : ℕ
  powBits : ℕ
  count : ℕ
  threshold : ℕ
  security : ℕ

def queryProfiles : List Queries :=
  [⟨19,22,17,17295,105⟩, ⟨20,22,17,35109,105⟩, ⟨24, VerifierMul.rootPowBits, VerifierMul.rootQueries, 1101005, 102⟩]

theorem deployedQueries (p : Queries) (valid : p ∈ queryProfiles)
    (S : Finset (Fin (2^p.bits))) (below : S.card < p.threshold) :
    Fintype.card ((Fin p.count → {w : Word // lowBits _ p.bits w ∈ S}) ×
      {w : Word // lowBits _ p.powBits w ∈ ({0} : Finset _)}) * 2^p.security ≤
      Fintype.card ((Fin p.count → Word) × Word) := by
  simp only [queryProfiles, List.mem_cons, List.not_mem_nil, or_false] at valid
  rcases valid with rfl | rfl | rfl
  all_goals exact query_bound (by decide) (by decide) S (Nat.le_pred_of_lt below) (by decide)

/-- Direct proofs with a BLAKE3 note circuit still use Keccak for queries.
This counts independent draws only. The previous refill theorems for at
most 23 queries do not cover the new 24-query schedule. -/
def blake3DirectProfiles : List Queries :=
  [⟨21,24,24,195662,106⟩, ⟨22,24,24,397209,105⟩]

theorem blake3DirectQueries (p : Queries) (valid : p ∈ blake3DirectProfiles)
    (S : Finset (Fin (2^p.bits))) (below : S.card < p.threshold) :
    Fintype.card ((Fin p.count → {w : Word // lowBits _ p.bits w ∈ S}) ×
      {w : Word // lowBits _ p.powBits w ∈ ({0} : Finset _)}) * 2^p.security ≤
      Fintype.card ((Fin p.count → Word) × Word) := by
  simp only [blake3DirectProfiles, List.mem_cons, List.not_mem_nil, or_false] at valid
  rcases valid with rfl | rfl
  all_goals exact query_bound (by decide) (by decide) S (Nat.le_pred_of_lt below) (by decide)

end SealStark.KeccakSampling
