module

public import SealStark.HashRefill

/-! Transfer an exceptional set in the KoalaBear quintic to the verifier's
Keccak rejection sampler. Twenty-four words cover three digest blocks. Count
every longer run as a failure, regardless of what a later refill returns. -/

@[expose] public section

namespace SealStark.KeccakChallenge

open KeccakSampling KoalaBear HashRefill
open scoped Classical

abbrev Lane := Fin fieldSize

/-- The first k accepted words give a, ignoring the suffix after the kth.
When fewer than k words pass the mask and comparison, no a satisfies reads. -/
def reads : (n k : ℕ) → (Fin n → Word) → (Fin k → Lane) → Prop
  | _, 0, _, _ => True
  | 0, _+1, _, _ => False
  | n+1, k+1, ws, a =>
    if rejected (ws 0) then reads n (k+1) (Fin.tail ws) a
    else accepts (a 0) (ws 0) ∧ reads n k (Fin.tail ws) (Fin.tail a)

/-- Repeated calls to the field reader resume at the previous call's suffix. -/
def readLanes (ws : List Word) : List Lane → Prop
  | [] => True
  | a :: tail => ∃ rest, readField ws = some (a, rest) ∧ readLanes rest tail

/-- The counted relation consumes exactly the coefficients obtained by
successive field reads, including when a coordinate crosses a digest boundary. -/
theorem reads_iff_readLanes {n k : ℕ} (ws : Fin n → Word) (a : Fin k → Lane) :
    reads n k ws a ↔ readLanes (List.ofFn ws) (List.ofFn a) := by
  induction n generalizing k with
  | zero =>
    cases k with
    | zero => rfl
    | succ k => simp [reads, List.ofFn_succ, readLanes, readField]
  | succ n ih =>
    cases k with
    | zero => rfl
    | succ k =>
      by_cases h : (QuerySampling.lowBits _ 31 (ws 0)).val < fieldSize
      · have ok : ¬ rejected (ws 0) := Nat.not_le_of_lt h
        simp only [reads, ok, ↓reduceIte, List.ofFn_succ, readLanes, readField, h, ↓reduceDIte,
          Option.some.injEq, Prod.mk.injEq, ih, accepts, Fin.ext_iff]
        simp
        intro _
        rfl
      · have no : rejected (ws 0) := Nat.le_of_not_lt h
        rw [reads, ite_eq_left no, ih]
        simp only [List.ofFn_succ, readLanes, readField, h, ↓reduceDIte]
        rfl

private theorem unique {n k : ℕ} (ws : Fin n → Word) (a b : Fin k → Lane)
    (ha : reads n k ws a) (hb : reads n k ws b) : a = b := by
  induction n generalizing k with
  | zero => cases k with
            | zero => exact Subsingleton.elim _ _
            | succ => contradiction
  | succ n ih =>
    cases k with
    | zero => exact Subsingleton.elim _ _
    | succ k =>
      by_cases h : rejected (ws 0)
      · simp only [reads, h, ↓reduceIte] at ha hb
        exact ih _ _ _ ha hb
      · simp only [reads, h, ↓reduceIte] at ha hb
        have h0 : a 0 = b 0 := Fin.ext (ha.1.symm.trans hb.1)
        have tail := ih _ _ _ ha.2 hb.2
        exact (Fin.cons_self_tail a).symm.trans
          ((congrArg₂ Fin.cons h0 tail).trans (Fin.cons_self_tail b))

def fibreCount : ℕ → ℕ → ℕ
  | n, 0 => (2^32)^n
  | 0, _+1 => 0
  | n+1, k+1 => 2*(2^31-fieldSize)*fibreCount n (k+1) + 2*fibreCount n k

private theorem count_empty (n : ℕ) (a : Fin 0 → Lane) :
    Fintype.card {ws : Fin n → Word // reads n 0 ws a} = (2^32)^n := by
  let e : {ws : Fin n → Word // reads n 0 ws a} ≃ (Fin n → Word) :=
    ⟨Subtype.val, fun w => ⟨w, by cases n <;> trivial⟩, fun _ => rfl, fun _ => rfl⟩
  simpa only [Fintype.card_fun, Fintype.card_fin] using Fintype.card_congr e

theorem count {n k : ℕ} (a : Fin k → Lane) :
    Fintype.card {ws : Fin n → Word // reads n k ws a} = fibreCount n k := by
  classical
  induction n generalizing k with
  | zero =>
    cases k with
    | zero => exact count_empty _ a
    | succ k =>
      exact Fintype.card_eq_zero_iff.mpr ⟨fun x => x.property⟩
  | succ n ih =>
    cases k with
    | zero => exact count_empty _ a
    | succ k =>
      let R := {w : Word // rejected w}
      let A := {w : Word // accepts (a 0) w}
      let Left := {t : Fin n → Word // reads n (k+1) t a}
      let Right := {t : Fin n → Word // reads n k t (Fin.tail a)}
      let enc (v : {ws : Fin (n+1) → Word // reads (n+1) (k+1) ws a}) : R × Left ⊕ A × Right :=
        if h : rejected (v.val 0) then
          .inl (⟨_,h⟩, ⟨Fin.tail v.val, by simpa only [reads, h, ↓reduceIte] using v.property⟩)
        else
          let ok : accepts (a 0) (v.val 0) ∧ reads n k (Fin.tail v.val) (Fin.tail a) :=
            by simpa only [reads, h, ↓reduceIte] using v.property
          .inr (⟨_,ok.1⟩, ⟨_,ok.2⟩)
      let dec : R × Left ⊕ A × Right → {ws : Fin (n+1) → Word // reads (n+1) (k+1) ws a}
        | .inl (w,t) => ⟨Fin.cons w.val t.val, by simpa [reads, w.property] using t.property⟩
        | .inr (w,t) => ⟨Fin.cons w.val t.val, by
            have good : ¬ rejected w.val := Nat.not_le_of_lt (w.property.trans_lt (a 0).isLt)
            simpa [reads, good, w.property] using t.property⟩
      let e : {ws : Fin (n+1) → Word // reads (n+1) (k+1) ws a} ≃ R × Left ⊕ A × Right :=
        ⟨enc, dec, fun v => by
           apply Subtype.ext
           by_cases h : rejected (v.val 0) <;> simp [enc, dec, h],
         fun v => by
           rcases v with ⟨w,t⟩ | ⟨w,t⟩
           · simp [enc, dec, w.property]
           · have good : ¬ rejected w.val := Nat.not_le_of_lt (w.property.trans_lt (a 0).isLt)
             simp [enc, dec, good]⟩
      rw [Fintype.card_congr e]
      simp only [R, A, Left, Right, Fintype.card_sum, Fintype.card_prod,
        ih, accepted_count, rejected_count, fibreCount]

/-- A set of possible outputs has exactly its cardinality times the common
fibre size of any single output. The decoded output, when present, is unique. -/
private theorem good_count {n k : ℕ} (S : Finset (Fin k → Lane)) :
    Fintype.card {ws : Fin n → Word // ∃ a ∈ S, reads n k ws a} = S.card * fibreCount n k := by
  classical
  let e : {ws : Fin n → Word // ∃ a ∈ S, reads n k ws a} ≃
      (a : ↥S) × {ws : Fin n → Word // reads n k ws a.val} := by
    apply Equiv.symm
    apply Equiv.ofBijective (fun ⟨a,w⟩ => ⟨w.val, a.val, a.property, w.property⟩)
    constructor
    · rintro ⟨⟨a,sa⟩, ⟨w,ha⟩⟩ ⟨⟨b,sb⟩, ⟨v,hb⟩⟩ eq
      obtain rfl : w = v := congrArg Subtype.val eq
      obtain rfl : a = b := unique w a b ha hb
      rfl
    · rintro ⟨w,a,mem,h⟩
      exact ⟨⟨⟨a,mem⟩,⟨w,h⟩⟩,rfl⟩
  rw [Fintype.card_congr e]
  simp [count]

set_option maxRecDepth 8192 in
set_option maxHeartbeats 1600000 in
private theorem cap : ((2^32)^24 - fieldSize^5 * fibreCount 24 5) * 2^126 ≤ (2^32)^24 := by
  decide

/-- Decode the accepted u32 values in the same coefficient order as t_ef. -/
noncomputable def quintic : (Fin 5 → Lane) ≃ Ext5 :=
  (Equiv.piCongrRight fun _ => (ZMod.finEquiv fieldSize).toEquiv).trans
    ClientOpenings.coordinates.toEquiv.symm

def uncertain (bad : Finset Ext5) (ws : Fin 24 → Word) : Prop :=
  ¬ ∃ a, quintic a ∉ bad ∧ reads 24 5 ws a

private theorem subtract_good (s k b m : ℕ) (all : k*m ≤ s) (small : b*m ≤ k*m) :
    s-(k*m-b*m) = s-k*m+b*m := by omega

/-- Count a decoded exceptional result or a prefix that ends before all
coordinates are available. Charge all continuations after exhaustion. The hash stream need not have a fixed retry limit in the verifier. -/
theorem stream_bound {n k bits : ℕ} {E : Type} [Fintype E] (decode : (Fin k → Lane) ≃ E)
    (cap : ((2^32)^n - fieldSize^k * fibreCount n k) * 2^bits ≤ (2^32)^n) (bad : Finset E)
    (event : (Fin n → Word) → Prop) [Fintype {w // event w}]
    (spec : ∀ w, event w ↔ ¬ ∃ a, decode a ∉ bad ∧ reads n k w a) :
    (Fintype.card {w // event w} : ℝ) /
      Fintype.card (Fin n → Word) ≤
      bad.card / (Fintype.card E : ℝ) + 1/(2:ℝ)^bits := by
  classical
  let _ : Nonempty E := ⟨decode (fun _ => 0)⟩
  let good := (Finset.univ \ bad).map decode.symm.toEmbedding
  let S := Fintype.card (Fin n → Word)
  let K := Fintype.card E
  let m := fibreCount n k
  have ksize : K = fieldSize^k := by
    simpa [K,Lane] using Fintype.card_congr decode.symm
  have ssize : S = (2^32)^n := by simp [S, Word]
  have gsize : good.card = K - bad.card := by
    simp [good, K, Finset.card_sdiff_of_subset (Finset.subset_univ _)]
  have mem (a) : a ∈ good ↔ decode a ∉ bad := by simp [good]
  have eq := good_count (n := n) good
  let ok := fun w : Fin n → Word => ∃ a, decode a ∉ bad ∧ reads n k w a
  have same : Fintype.card {w // ok w} = (K-bad.card)*m := by
    simpa only [ok, mem, gsize, m] using eq
  have all : K*m ≤ S := by
    have h := good_count (n := n) (Finset.univ : Finset (Fin k → Lane))
    have le := Fintype.card_subtype_le (fun w : Fin n → Word =>
      ∃ a ∈ (Finset.univ : Finset (Fin k → Lane)), reads n k w a)
    simpa only [h, Finset.card_univ, Fintype.card_fun, Fintype.card_fin, ksize, m, S, Word, Lane] using le
  have badle : bad.card ≤ K := Finset.card_le_univ _
  have comp := Fintype.card_subtype_compl ok
  rw [same, Nat.sub_mul] at comp
  have small := Nat.mul_le_mul_right m badle
  have counts := comp.trans (subtract_good S K bad.card m all small)
  have exhaustion : ((S-K*m:ℕ):ℝ) / S ≤ 1/(2:ℝ)^bits := by
    apply (div_le_div_iff₀ (by positivity : (0:ℝ)<S) (by positivity)).mpr
    rw [one_mul]
    exact_mod_cast (show (S-K*m)*2^bits ≤ S by simpa only [ksize, ssize, m] using cap)
  have nonempty : (0:ℝ) < K := by exact_mod_cast (Fintype.card_pos : 0 < Fintype.card E)
  have one : (bad.card*m:ℝ)/S ≤ bad.card/K := by
    apply (div_le_div_iff₀ (by positivity) nonempty).mpr
    have bound : (K:ℝ)*m ≤ S := by exact_mod_cast all
    calc
      _ = bad.card*((K:ℝ)*m) := by ring
      _ ≤ _ := mul_le_mul_of_nonneg_left bound (by positivity)
  change _ / (S:ℝ) ≤ bad.card/(K:ℝ) + _
  calc
    _ = ((S-K*m+bad.card*m : ℕ) : ℝ) / S := by
      apply congrArg (fun x : ℕ => (x:ℝ)/S)
      exact (Fintype.card_congr (Equiv.subtypeEquivRight spec)).trans counts
    _ = (bad.card*m : ℝ)/S + ((S-K*m : ℕ) : ℝ)/S := by
      rw [Nat.cast_add, Nat.cast_mul, add_div, add_comm]
    _ ≤ _ := add_le_add one exhaustion

private theorem independent (bad : Finset Ext5) :
    (Fintype.card {w : Fin 24 → Word // uncertain bad w} : ℝ) /
      Fintype.card (Fin 24 → Word) ≤
      bad.card / (Fintype.card Ext5 : ℝ) + 1/(2:ℝ)^126 := by
  exact stream_bound (n := 24) (k := 5) (bits := 126) quintic cap bad (uncertain bad) (fun _ => Iff.rfl)

/-- For a fresh first digest and a fixed prior cache of 32-byte inputs,
transfer any exceptional set in the quintic to the verifier's actual
digest-word order. Includes arbitrarily many further retries via exhaustion. -/
theorem challenge_bound (bad : Finset Ext5) (cache : Digest → Option Digest)
    (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    (Fintype.card {w : Digest × (Digest → Digest) //
      uncertain bad (words (refills cache w.1 w.2))} : ℝ) /
      Fintype.card (Digest × (Digest → Digest)) ≤
      bad.card / (Fintype.card Ext5 : ℝ) + 1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 := by
  refine (refill_bound cache seen fresh (fun b => uncertain bad (words b))).trans ?_
  have e := words.subtypeEquivOfSubtype (p := uncertain bad)
  rw [Fintype.card_congr e, Fintype.card_congr words]
  exact add_le_add (independent bad) (by simp only [Digest, Fintype.card_fin, Nat.cast_pow, Nat.cast_ofNat, le_refl])

/-- Fraction of fresh starts and uniform hash-table completions for which the
three-block prefix fails to certify the required property of the sampled point. -/
noncomputable def failure (cache : Digest → Option Digest) (required : Ext5 → Prop) : ℝ :=
  (Fintype.card {w : Digest × (Digest → Digest) // ¬ ∃ a, required (quintic a) ∧
    reads 24 5 (words (refills cache w.1 w.2)) a} : ℝ) / Fintype.card (Digest × (Digest → Digest))

private theorem probability_mono {X : Type} [Fintype X] (P Q : X → Prop)
    [Fintype {x // P x}] [Fintype {x // Q x}] (imp : ∀ x, P x → Q x) :
    (Fintype.card {x // P x} : ℝ) / Fintype.card X ≤
      (Fintype.card {x // Q x} : ℝ) / Fintype.card X :=
  div_le_div_of_nonneg_right (Nat.cast_le.mpr (Fintype.card_subtype_mono P Q imp)) (Nat.cast_nonneg _)

theorem transfer (required : Ext5 → Prop) (ε : ℝ)
    (good : ∃ bad : Finset Ext5, (bad.card : ℝ)/Fintype.card Ext5 ≤ ε ∧
      ∀ z ∉ bad, required z)
    (cache : Digest → Option Digest) (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    failure cache required ≤ ε + 1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 := by
  obtain ⟨bad, size, ok⟩ := good
  refine le_trans ?_ ((challenge_bound bad cache seen fresh).trans
    (add_le_add (add_le_add size (le_refl _)) (le_refl _)))
  exact probability_mono (fun w : Digest × (Digest → Digest) => ¬ ∃ a, required (quintic a) ∧
    reads 24 5 (words (refills cache w.1 w.2)) a)
    (fun w => uncertain bad (words (refills cache w.1 w.2))) (by
      rintro _ h ⟨a, clean, valid⟩
      exact h ⟨a, ok _ clean, valid⟩)

noncomputable local instance : DecidableEq Ext5 := Classical.typeDecidableEq _

open Polynomial ReedSolomon in
theorem direct_transact (values : Fin 514 → Fin 524288 → Ext5)
    (cache : Digest → Option Digest) (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    failure cache (fun z => ∀ P : Ext5[X], P.degree < 512 →
      17295 ≤ (polynomialAgreementSet KoalaDomains.transactDomain (powerBatchedWord values z) P).card →
      HasExactPowerAgreement KoalaDomains.transactDomain values (RingHom.id Ext5) 512 z P)
      ≤ 1/(2:ℝ)^105 + 1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 :=
  transfer _ _ (KoalaDomains.transact values) cache seen fresh

open Polynomial ReedSolomon in
theorem direct_consolidate (values : Fin 512 → Fin 1048576 → Ext5)
    (cache : Digest → Option Digest) (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    failure cache (fun z => ∀ P : Ext5[X], P.degree < 1024 →
      35109 ≤ (polynomialAgreementSet KoalaDomains.consolidateDomain (powerBatchedWord values z) P).card →
      HasExactPowerAgreement KoalaDomains.consolidateDomain values (RingHom.id Ext5) 1024 z P)
      ≤ 1/(2:ℝ)^105 + 1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 :=
  transfer _ _ (KoalaDomains.consolidate values) cache seen fresh

/-- The client opening simulator needs its out-of-domain and batching
challenges outside the base field. This is the single-draw exceptional term. -/
theorem base_field (cache : Digest → Option Digest) (seen : Finset Digest)
    (fresh : ∀ x ∉ seen, cache x = none) :
    failure cache (fun z => z ∉ (algebraMap KoalaBear.Field Ext5).range) ≤
      1/(fieldSize:ℝ)^4 + 1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 := by
  apply transfer _ _ _ cache seen fresh
  let emb : KoalaBear.Field ↪ Ext5 :=
    ⟨algebraMap KoalaBear.Field Ext5, (algebraMap KoalaBear.Field Ext5).injective⟩
  use Finset.univ.map emb
  constructor
  · rw [Finset.card_map, Finset.card_univ, ZMod.card, card_ext5, Nat.cast_pow]
    norm_num [fieldSize]
  · rintro z clear ⟨x, rfl⟩
    exact clear (Finset.mem_map.mpr ⟨x, Finset.mem_univ _, rfl⟩)

end SealStark.KeccakChallenge
