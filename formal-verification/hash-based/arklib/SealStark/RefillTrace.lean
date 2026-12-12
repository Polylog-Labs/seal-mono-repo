module

public import SealStark.ChallengeView

/-! Retaining only the 32-byte inputs used by a first challenge. -/

@[expose] public section

namespace SealStark.RefillTrace

open TraceAlpha AlphaPrefix SamplerReply LeafOracle KeccakChallenge OracleComp OracleSpec
open SealPool.OpeningBinding
open KoalaBear (Ext5)
open scoped ProbabilityTheory ENNReal

abbrev Cache := D → Option D

/-- The queries through the first successful read, or through exhaustion.
Repeated queries need only one entry. -/
def visited (answer : Wire → Digest) : ℕ → Wire → Tape → Finset Wire
  | 0, _, _ => ∅
  | fuel + 1, q, tape =>
    insert q (match five (answer q) (tape ++ words (answer q)) with
      | some _ => ∅
      | none => visited answer fuel (wire (answer q).toList) (tape ++ words (answer q)))

theorem visited_le (answer : Wire → Digest) (fuel : ℕ) (q : Wire) (tape : Tape) :
    (visited answer fuel q tape).card ≤ fuel := by
  induction fuel generalizing q tape with
  | zero => simp [visited]
  | succ fuel ih =>
    rw [visited]
    refine (Finset.card_insert_le _ _).trans (Nat.succ_le_succ ?_)
    split
    · simp
    · exact ih _ _

/-- An extension agreeing on the queries already made reproduces the
exact continuation and makes no additional queries. -/
theorem replay {f g : Wire → Digest} (fuel : ℕ) (q : Wire) (tape : Tape)
    (agree : ∀ x ∈ visited f fuel q tape, g x = f x) :
    run g fuel q tape = run f fuel q tape ∧
    visited g fuel q tape = visited f fuel q tape := by
  induction fuel generalizing q tape with
  | zero => simp [run,draw,visited]
  | succ fuel ih =>
    have same := agree q (by simp [visited])
    rw [SamplerReply.step, SamplerReply.step, visited, visited, same]
    cases h : five (f q) (tape ++ words (f q)) with
    | some r => exact ⟨rfl, rfl⟩
    | none =>
      obtain ⟨eq,keys⟩ := ih (wire (f q).toList) (tape ++ words (f q)) (by
        intro x hx
        apply agree
        rw [visited,h]
        exact Finset.mem_insert_of_mem hx)
      exact ⟨eq, congrArg (insert q) keys⟩

def index (q : Wire) : D := digestEquiv (unpack q)

/-- Only 32-byte requests share the refill cache. The first digest
is kept separately under its 604-byte or 672-byte prefix. -/
def refills (keys : Finset Wire) : Finset D :=
  (keys.filter fun q => q.length = 32).image index

theorem refills_le (answer : Wire → Digest) (n : ℕ) (q : Wire)
    (len : q.length ≠ 32) :
    (refills (visited answer (n+1) q [])).card ≤ n := by
  rw [visited, refills]
  refine Finset.card_image_le.trans ?_
  rw [Finset.filter_insert, ite_eq_right len]
  refine (Finset.card_filter_le _ _).trans ?_
  split
  · simp
  · exact visited_le _ _ _ _

def retain (cache : Cache) (w : World) (keys : Finset D) : Cache := fun d =>
  if d ∈ keys then some ((cache d).getD (w.2 d)) else cache d

def Extends (prior later : Cache) : Prop :=
  ∀ d y, prior d = some y → later d = some y

theorem preserves (cache : Cache) (w : World) (keys : Finset D) :
    Extends cache (retain cache w keys) := by
  intro d y old
  simp [retain, old]

theorem untouched (cache : Cache) (w : World) (keys : Finset D) {d : D} (h : d ∉ keys) :
    retain cache w keys d = cache d := by simp [retain,h]

theorem lookup (cache : Cache) (w : World) (keys : Finset Wire)
    (later : Cache) (grows : Extends (retain cache w (refills keys)) later)
    (fresh : D → D) (q : Wire) (used : q ∈ keys) :
    fixed later (w.1,fresh) q = fixed cache w q := by
  by_cases len : q.length = 32
  · have mem : index q ∈ refills keys :=
      Finset.mem_image_of_mem index (Finset.mem_filter.mpr ⟨used,len⟩)
    have seen := grows (index q) ((cache (index q)).getD (w.2 (index q))) (by
      simp [retain,mem])
    unfold index at seen
    simp only [fixed, ite_eq_left len, seen, Option.getD_some]
  · simp [fixed,len]

/-- The caller already knows the key. Keep only the first answer, the
continuation if any, and the cache for subsequent raw and refill requests. -/
structure View where
  first : D
  tail : Option (D × Fin 9)
  cache : Cache

def consumed (cache : Cache) (w : World) (fuel : ℕ) (q : Wire) : Finset D :=
  refills (visited (fixed cache w) fuel q [])

noncomputable def publish (cache : Cache) (w : World) (fuel : ℕ) (q : Wire) : View where
  first := w.1
  tail := (report (run (fixed cache w) fuel q [])).map Prod.snd
  cache := retain cache w (consumed cache w fuel q)

theorem stable (cache : Cache) (w : World) (fuel : ℕ) (q : Wire)
    (later : Cache) (grows : Extends (publish cache w fuel q).cache later)
    (fresh : D → D) :
    run (fixed later ((publish cache w fuel q).first, fresh)) fuel q [] =
        run (fixed cache w) fuel q [] ∧
    consumed later ((publish cache w fuel q).first, fresh) fuel q =
        consumed cache w fuel q := by
  have same := replay (f := fixed cache w) (g := fixed later (w.1, fresh)) fuel q []
    (lookup cache w _ later grows fresh)
  exact ⟨same.1, congrArg refills same.2⟩

/-- This bound counts the existing cache and all new 32-byte keys. One
unit of fuel is used up by the initial prefix, which is stored separately. -/
theorem footprint {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ)
    (cache : Cache) (seen : Finset D) (fresh : ∀ x ∉ seen, cache x = none) (w : World) :
    ∃ next : Finset D, next.card ≤ seen.card + (2 + extra) ∧
      ∀ x ∉ next, (publish cache w (3 + extra) (encode seed key)).cache x = none := by
  let used := consumed cache w (3 + extra) (encode seed key)
  have len : (encode seed key).length ≠ 32 := by
    unfold encode
    rw [key_length]
    split <;> decide
  have size : used.card ≤ 2 + extra := by
    have h := refills_le (fixed cache w) (2 + extra) _ len
    rw [show 2 + extra + 1 = 3 + extra by omega] at h
    exact h
  refine ⟨seen ∪ used, (Finset.card_union_le _ _).trans (Nat.add_le_add_left size _), ?_⟩
  intro d h
  have outside : d ∉ used := fun hd => h (Finset.mem_union_right _ hd)
  exact (untouched cache w used outside).trans
    (fresh d (fun hd => h (Finset.mem_union_left _ hd)))

private theorem skip_max (ws : Tape) : KeccakSampling.readField (0x7fffffff :: ws) =
    KeccakSampling.readField ws := by
  rw [KeccakSampling.readField, dite_eq_right (by rw [QuerySampling.lowBits_eq]; decide)]

private theorem take_zero (ws : Tape) : KeccakSampling.readField (0 :: ws) =
    some (0,ws) := by
  rw [KeccakSampling.readField, dite_eq_left (by rw [QuerySampling.lowBits_eq]; decide)]
  apply congrArg some
  refine Prod.ext ?_ rfl
  apply Fin.ext
  change (QuerySampling.lowBits _ 31 (0 : KeccakSampling.Word)).val = 0
  rw [QuerySampling.lowBits_eq]
  rfl

def rejectedBlock : D := KeccakSampling.digestWords.symm fun _ => 0x7fffffff
def zeroBlock : D := KeccakSampling.digestWords.symm fun _ => 0

/-- Eight maximal candidates all fail the field test. The next digest
contains eight zeros. The algorithm asks for exactly one refill and
leaves three unread words, irrespective of extra fuel. -/
theorem forces_refill (q : Wire) (len : q.length ≠ 32) (extra : ℕ) :
    let w : World := (rejectedBlock,fun _ => zeroBlock)
    let cache : Cache := fun _ => none
    run (fixed cache w) 1 q [] = none ∧
    consumed cache w (extra+2) q = {rejectedBlock} ∧
    (publish cache w (extra+2) q).cache rejectedBlock = some zeroBlock ∧
    ∃ r, run (fixed cache w) (extra+2) q [] = some r ∧
      r.remaining = 3 ∧ digestEquiv r.digest = zeroBlock := by
  let w : World := (rejectedBlock,fun _ => zeroBlock)
  let cache : Cache := fun _ => none
  let d := digestEquiv.symm rejectedBlock
  let b := digestEquiv.symm zeroBlock
  let next := wire d.toList
  have first : fixed cache w q = d := by simp [fixed,len,d,w]
  have second : fixed cache w next = b := by
    rw [on_refill]
    rfl
  have reject : five d ([] ++ words d) = none := by
    rw [List.nil_append, words_agree]
    simp only [d, Equiv.apply_symm_apply, rejectedBlock, List.ofFn_succ, List.ofFn_zero]
    simp only [five,skip_max]
    rfl
  have success : ∃ r, five b (([] ++ words d) ++ words b) = some r ∧
      r.remaining = 3 ∧ digestEquiv r.digest = zeroBlock := by
    rw [List.nil_append, words_agree, words_agree]
    simp only [d,b, Equiv.apply_symm_apply, rejectedBlock, zeroBlock, List.ofFn_succ, List.ofFn_zero,
      List.cons_append, List.nil_append]
    simp only [five,skip_max,take_zero,bind,Option.bind_some]
    exact ⟨_, rfl, rfl, digestEquiv.apply_symm_apply zeroBlock⟩
  obtain ⟨r,read,rest,last⟩ := success
  have stepped : visited (fixed cache w) (extra+2) q [] = {q,next} := by
    rw [visited, first, reject]
    change insert q (visited (fixed cache w) (extra+1) next ([] ++ words d)) = _
    rw [visited, second, read]
    rfl
  have keys : consumed cache w (extra+2) q = {rejectedBlock} := by
    have size : next.length = 32 := by simp [next,wire]
    have idx : index next = rejectedBlock := by
      simp [index,next,unpack_wire,d]
    rw [consumed, stepped]
    rw [refills, Finset.filter_insert, ite_eq_right len, Finset.filter_singleton, ite_eq_left size,
      Finset.image_singleton, idx]
  refine ⟨?_, keys, ?_, r, ?_, rest, last⟩
  · rw [SamplerReply.step, first, reject]
    rfl
  · change retain cache w (consumed cache w (extra+2) q) rejectedBlock = _
    rw [keys]
    simp [retain,cache,w]
  · rw [SamplerReply.step, first, reject]
    change run (fixed cache w) (extra+1) next ([] ++ words d) = _
    rw [SamplerReply.step, second, read]

noncomputable section

/-- The missing-world case is unreachable by `ChallengeView.consistent`. -/
def compact (cache : Cache) (fuel : ℕ) (q : Wire) (out : Option World) : View :=
  publish cache (out.getD (0,fun _ => 0)) fuel q

def program {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ) (cache : Cache) (z : Ext5) :
    ProbComp View :=
  compact cache (3 + extra) (encode seed key) <$> ChallengeView.program seed key extra cache z

/-- For every programmed view, replay with any subsequent extension
and arbitrary answers for as-yet unassigned 32-byte inputs yields the
prescribed challenge, last digest and exact unused word count. -/
theorem consistent {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ)
    (cache : Cache) (seen : Finset D) (fresh : ∀ x ∉ seen, cache x = none)
    (z : Ext5) (v : View) (h : v ∈ support (program seed key extra cache z)) :
    Extends cache v.cache ∧
    (∃ next : Finset D, next.card ≤ seen.card + (2 + extra) ∧
      ∀ x ∉ next, v.cache x = none) ∧
    ∃ d left, v.tail = some (d,left) ∧
      ∀ later : Cache, Extends v.cache later → ∀ free : D → D,
        report (run (fixed later (v.first,free)) (3 + extra) (encode seed key) []) =
          some (z,d,left) := by
  rw [program, support_map] at h
  obtain ⟨out,hout,rfl⟩ := h
  obtain ⟨w,d,left,rfl,hit⟩ := ChallengeView.consistent seed key extra cache z hout
  refine ⟨preserves _ _ _, footprint seed key extra cache seen fresh w, d, left, ?_, ?_⟩
  · simp only [compact, Option.getD_some, publish, hit, Option.map_some]
  · intro later grows free
    exact (congrArg report (stable cache w (3 + extra) (encode seed key) later grows free).1).trans hit

local instance : SampleableType Ext5 := SampleableType.ofFintype _
local instance : SampleableType World := SampleableType.ofFintype _

/-- Retaining just the consumed entries, with the first answer and
reply tail, preserves the one-fresh-prefix bound for arbitrary observers. -/
theorem direct {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ)
    (cache : Cache) (seen : Finset D) (fresh : ∀ x ∉ seen, cache x = none)
    {X : Type} (observe : Option Ext5 → View → ProbComp X) :
    discreteTVDist
      (($ᵗ World) >>= fun w => observe (ChallengeView.sample seed key extra cache w)
        (publish cache w (3 + extra) (encode seed key)))
      (($ᵗ Ext5) >>= fun z => program seed key extra cache z >>= observe (some z)) ≤
    1/(2:ℝ)^126 + (2*seen.card+1)/(2:ℝ)^256 := by
  have h := ChallengeView.direct seed key extra cache seen fresh
    (fun z out => observe z (compact cache (3 + extra) (encode seed key) out))
  simpa only [program, bind_map_left, Function.comp_def, compact, Option.getD_some] using h

end

end SealStark.RefillTrace
