module

public import SealStark.DigestRoute
public import SealStark.KeccakChallenge

/-! Connect the executable direct sampler to the counted KoalaBear
challenge experiment. Preserve the last digest and unread tail. -/

@[expose] public section

namespace SealStark.SamplerReply

open TraceAlpha AlphaPrefix LeafCache LeafOracle OracleComp OracleSpec
open KeccakChallenge
open KeccakSampling (Word readField readField_iff)
open SealPool.OpeningBinding

abbrev D := KeccakSampling.Digest
abbrev Tape := List Word

private theorem extend_field {ws : Tape} {a : Lane} {rest : Tape}
    (h : readField ws = some (a, rest)) (more : Tape) :
    readField (ws ++ more) = some (a, rest ++ more) := by
  obtain ⟨skip,w,rfl,bad,good⟩ := (readField_iff _ _ _).mp h
  exact (readField_iff _ _ _).mpr ⟨skip,w,by simp,bad,good⟩

private theorem shorter {ws : Tape} {a : Lane} {rest : Tape}
    (h : readField ws = some (a, rest)) : rest.length < ws.length := by
  obtain ⟨skip,w,rfl,_,_⟩ := (readField_iff _ _ _).mp h
  simp
  omega

private theorem drop_field {ws more : Tape} {a : Lane} {rest : Tape}
    (h : readField (ws ++ more) = some (a, rest)) (keep : more.length ≤ rest.length) :
    ∃ tail, readField ws = some (a, tail) ∧ rest = tail ++ more := by
  induction ws with
  | nil => simp only [List.nil_append] at h; exact (not_lt_of_ge keep (shorter h)).elim
  | cons x xs ih =>
    rw [List.cons_append, readField] at h
    rw [readField]
    split
    · rename_i ok
      rw [dite_eq_left ok] at h
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      obtain ⟨eq,rfl⟩ := h
      exact ⟨xs, by rw [eq], rfl⟩
    · rename_i no
      simp only [dite_eq_right no] at h
      exact ih h

/-- Parse k coordinates, keeping the exact suffix. -/
def parse : (k : ℕ) → Tape → Option ((Fin k → Lane) × Tape)
  | 0, ws => some (Fin.elim0, ws)
  | k+1, ws => do
    let (x, tail) ← readField ws
    let (a, rest) ← parse k tail
    return (Fin.cons x a, rest)

theorem parse_iff {k : ℕ} (ws : Tape) (a : Fin k → Lane) :
    (∃ rest, parse k ws = some (a, rest)) ↔ readLanes ws (List.ofFn a) := by
  induction k generalizing ws with
  | zero =>
    have h : Fin.elim0 = a := funext fun i => Fin.elim0 i
    simp [parse, h, readLanes]
  | succ k ih =>
    rw [List.ofFn_succ, readLanes]
    simp only [parse, bind, pure, Option.bind_eq_some_iff, Prod.exists, Option.some.injEq, Prod.mk.injEq]
    constructor
    · rintro ⟨_,x,tail,field,b,rest,parsed,eq,rfl⟩
      subst a
      exact ⟨tail, by simpa, (ih tail _).mp ⟨rest, by simpa⟩⟩
    · rintro ⟨tail,field,lanes⟩
      obtain ⟨rest,parsed⟩ := (ih tail _).mpr lanes
      exact ⟨rest,a 0,tail,field,Fin.tail a,rest,parsed,Fin.cons_self_tail a,rfl⟩

private theorem parse_extend {k : ℕ} {ws rest : Tape} {a : Fin k → Lane}
    (h : parse k ws = some (a, rest)) (more : Tape) :
    parse k (ws ++ more) = some (a, rest ++ more) := by
  induction k generalizing ws with
  | zero =>
    simp only [parse, Option.some.injEq, Prod.mk.injEq] at h
    rw [← h.1, ← h.2, parse]
  | succ k ih =>
    simp only [parse, bind, pure, Option.bind_eq_some_iff, Prod.exists, Option.some.injEq,
      Prod.mk.injEq] at h ⊢
    obtain ⟨x,tail,f,b,rem,r,rfl,rfl⟩ := h
    exact ⟨x, tail ++ more, extend_field f more, b, rem ++ more, ih r, rfl, rfl⟩

private theorem parse_length {k : ℕ} {ws rest : Tape} {a : Fin k → Lane}
    (h : parse k ws = some (a, rest)) : rest.length ≤ ws.length := by
  induction k generalizing ws with
  | zero => simp [parse] at h; exact le_of_eq (congrArg _ h.2.symm)
  | succ k ih =>
    simp only [parse, bind, pure, Option.bind_eq_some_iff, Prod.exists, Option.some.injEq,
      Prod.mk.injEq] at h
    obtain ⟨x,tail,f,b,rem,r,rfl,rfl⟩ := h
    exact le_trans (ih r) (shorter f).le

private theorem parse_drop {k : ℕ} {ws more rest : Tape} {a : Fin k → Lane}
    (h : parse k (ws ++ more) = some (a,rest)) (keep : more.length ≤ rest.length) :
    ∃ tail, parse k ws = some (a,tail) ∧ rest = tail ++ more := by
  induction k generalizing ws with
  | zero =>
    simp only [parse, Option.some.injEq, Prod.mk.injEq] at h
    exact ⟨ws, by rw [parse, ← h.1], h.2.symm⟩
  | succ k ih =>
    simp only [parse, bind, pure, Option.bind_eq_some_iff, Prod.exists, Option.some.injEq,
      Prod.mk.injEq] at h
    obtain ⟨x,tail,f,b,rem,r,rfl,rfl⟩ := h
    obtain ⟨xs,first,rfl⟩ := drop_field f (le_trans keep (parse_length r))
    obtain ⟨ys,rest,eq⟩ := ih r
    exact ⟨ys,by simp [parse,first,rest],eq⟩

theorem five_parse (d : Digest) (ws : Tape) :
    five d ws = (parse 5 ws).map (fun p => ⟨p.1,d,p.2.length⟩) := by
  simp only [five,parse,bind,pure,Option.bind_assoc,Option.map_bind,
    Option.bind_some,Option.map_some,Function.comp_def]
  rfl

/-- A successful five-word read cannot leave an entire new block
untouched if the previous tape failed. -/
theorem last_block (d : Digest) (pending : Tape) (empty : parse 5 pending = none)
    (r : Reply) (hit : five d (pending ++ words d) = some r) :
    r.digest = d ∧ r.remaining < 8 := by
  rw [five_parse] at hit
  obtain ⟨⟨a,rest⟩,parsed,rfl⟩ := Option.map_eq_some_iff.mp hit
  refine ⟨rfl, ?_⟩
  change rest.length < 8
  by_contra! h
  have keep : (words d).length ≤ rest.length := by simpa [words] using h
  obtain ⟨tail,yes,_⟩ := parse_drop parsed keep
  rw [empty] at yes
  contradiction

/-- Holds for every possible answer stream of the executable draw,
even without a consistency assumption on repeated replies. -/
theorem remaining {fuel : ℕ} {q : Wire} {pending : Tape} {r : Reply}
    (empty : parse 5 pending = none)
    (hit : some r ∈ support (draw fuel q pending)) : r.remaining < 8 := by
  induction fuel generalizing q pending with
  | zero => simp [draw] at hit
  | succ fuel ih =>
    rw [draw, mem_support_bind_iff] at hit
    obtain ⟨d,_,step⟩ := hit
    dsimp only at step
    split at step
    · rename_i answer h
      simp at step
      subst answer
      exact (last_block d pending empty _ h).2
    · rename_i h
      rw [five_parse, Option.map_eq_none_iff] at h
      exact ih h step

abbrev Response := Option (KoalaBear.Ext5 × D × Fin 9)

noncomputable def report : Option Reply → Response
  | none => none
  | some r =>
    if h : r.remaining < 9 then some (quintic r.lanes, digestEquiv r.digest, ⟨r.remaining, h⟩)
    else none

/-- Encoding a reply for the withdrawal probe cannot turn a successful
read into exhaustion, or silently truncate the word count. -/
theorem report_exact {fuel : ℕ} {q : Wire} {r : Reply}
    (hit : some r ∈ support (draw fuel q [])) :
    ∃ left : Fin 9, left.val = r.remaining ∧ left.val < 8 ∧
      report (some r) = some (quintic r.lanes, digestEquiv r.digest, left) := by
  have h := remaining (by rfl) hit
  exact ⟨⟨r.remaining, by omega⟩, rfl, h, by simp [report, show r.remaining < 9 by omega]⟩

def run (answer : Wire → Digest) (fuel : ℕ) (q : Wire) (pending : Tape) : Option Reply :=
  Id.run <| simulateQ (fun q => answer q : QueryImpl MerkleSpec Id) (draw fuel q pending)

theorem step (answer : Wire → Digest) (fuel : ℕ) (q : Wire) (pending : Tape) :
    run answer (fuel+1) q pending =
      match five (answer q) (pending ++ words (answer q)) with
      | some r => some r
      | none => run answer fuel (wire (answer q).toList) (pending ++ words (answer q)) := by
  simp only [run,draw,simulateQ_bind,simulateQ_query,OracleQuery.input_query,
    OracleQuery.cont_query,id_map]
  change Id.run (simulateQ (fun q => answer q : QueryImpl MerkleSpec Id)
    (match five (answer q) (pending ++ words (answer q)) with
      | some r => pure (some r)
      | none => draw fuel (wire (answer q).toList) (pending ++ words (answer q)))) = _
  split <;> simp

/-- The eager tape is only a proof device. The client stops asking
questions as soon as five words have been accepted. -/
def stream (answer : Wire → Digest) : ℕ → Wire → Tape
  | 0, _ => []
  | k+1, q =>
    let d := answer q
    words d ++ stream answer k (wire d.toList)

/-- A sufficiently long prefix of the eager tape fixes the result even
when the real computation uses fewer calls. -/
theorem parsed_run (answer : Wire → Digest) (k extra : ℕ) (q : Wire)
    (pending : Tape) (empty : parse 5 pending = none) (a : Fin 5 → Lane)
    (ready : ∃ rest, parse 5 (pending ++ stream answer k q) = some (a,rest)) :
    ∃ r, run answer (k + extra) q pending = some r ∧ r.lanes = a ∧ r.remaining < 8 := by
  induction k generalizing q pending with
  | zero => simp [stream, empty] at ready
  | succ k ih =>
    rw [Nat.succ_add, step]
    simp only [stream, ← List.append_assoc] at ready
    rw [five_parse]
    cases h : parse 5 (pending ++ words (answer q)) with
    | none => exact ih _ _ h ready
    | some p =>
      obtain ⟨b,rest⟩ := p
      obtain ⟨tail,found⟩ := ready
      rw [parse_extend h] at found
      obtain ⟨eq,_⟩ := Prod.mk.inj (Option.some.inj found)
      have hit : five (answer q) (pending ++ words (answer q)) =
          some ⟨b,answer q,rest.length⟩ := by simp [five_parse,h]
      exact ⟨_,rfl,eq,(last_block _ _ empty _ hit).2⟩

abbrev World := D × (D → D)

/-- Decode the previous digest as the next 32-byte query preimage. -/
def unpack (q : Wire) : Digest := Vector.ofFn fun i : Fin 32 =>
  UInt8.ofFin (q[i.val]?.getD 0)

theorem unpack_wire (d : Digest) : unpack (wire d.toList) = d := by
  apply Vector.ext
  intro i hi
  simp [unpack,wire]

/-- Only one fresh prefix and its 32-byte refill requests are reachable
from one direct call. Existing 32-byte answers always take priority. -/
def fixed (cache : D → Option D) (w : World) (q : Wire) : Digest :=
  digestEquiv.symm (if q.length = 32 then
    let d := digestEquiv (unpack q)
    (cache d).getD (w.2 d)
    else w.1)

theorem on_refill (cache : D → Option D) (w : World) (d : D) :
    fixed cache w (wire (digestEquiv.symm d).toList) =
      digestEquiv.symm ((cache d).getD (w.2 d)) := by
  have len : (wire (digestEquiv.symm d).toList).length = 32 := by simp [wire]
  simp only [fixed, ite_eq_left len, unpack_wire, Equiv.apply_symm_apply]

private theorem tape_three (x y z : D) :
    List.ofFn (HashRefill.words (x,y,z)) =
    words (digestEquiv.symm x) ++ words (digestEquiv.symm y) ++ words (digestEquiv.symm z) := by
  simp only [words_agree, Equiv.apply_symm_apply, List.ofFn_succ, List.ofFn_zero, List.cons_append,
    List.nil_append]
  rfl

theorem stream_three (cache : D → Option D) (w : World) (q : Wire) (len : q.length ≠ 32) :
    stream (fixed cache w) 3 q =
    List.ofFn (HashRefill.words (HashRefill.refills cache w.1 w.2)) := by
  have first : fixed cache w q = digestEquiv.symm w.1 := by simp [fixed, len]
  simp only [stream, first, on_refill, List.append_nil, HashRefill.refills, tape_three,
    List.append_assoc]

open scoped Classical

private theorem report_lanes (r : Reply) (a : Fin 5 → Lane) (same : r.lanes = a)
    (left : r.remaining < 8) :
    ∃ (d : D) (n : Fin 9), n.val < 8 ∧ report (some r) = some (quintic a, d, n) := by
  refine ⟨digestEquiv r.digest, ⟨r.remaining, by omega⟩, left, ?_⟩
  rw [report, dite_eq_left (show r.remaining < 9 by omega), same]

private theorem read_tape (answer : Wire → Digest) (q : Wire) (extra : ℕ)
    (ws : Fin 24 → Word) (same : stream answer 3 q = List.ofFn ws) (a : Fin 5 → Lane)
    (ok : reads 24 5 ws a) :
    ∃ (d : D) (left : Fin 9), left.val < 8 ∧
      report (run answer (3 + extra) q []) = some (quintic a, d, left) := by
  have ready : ∃ rest, parse 5 ([] ++ stream answer 3 q) = some (a,rest) := by
    rw [List.nil_append, same, parse_iff]
    exact (reads_iff_readLanes ws a).mp ok
  obtain ⟨r,hit,ha,short⟩ := parsed_run answer 3 extra q [] (by rfl) a ready
  rw [hit]
  exact report_lanes r a ha short

/-- On a certified three-block prefix the actual client returns those
coordinates. Extra fuel is immaterial, and we keep the state it exposes. -/
theorem read_certified (cache : D → Option D) (w : World) (q : Wire) (len : q.length ≠ 32)
    (extra : ℕ) (a : Fin 5 → Lane)
    (ok : reads 24 5 (HashRefill.words (HashRefill.refills cache w.1 w.2)) a) :
    ∃ (d : D) (left : Fin 9), left.val < 8 ∧
      report (run (fixed cache w) (3 + extra) q []) =
        some (quintic a, d, left) := by
  exact read_tape (fixed cache w) q extra _ (stream_three cache w q len) a ok

/-- The observed bad event includes exhaustion and any coefficient tuple
in the selected exceptional set. -/
def missed (bad : Finset KoalaBear.Ext5) (result : Response) : Prop :=
  ¬ ∃ x d left, result = some (x,d,left) ∧ x ∉ bad

/-- Fraction of independent fresh first answers and total 32-byte table
completions that fail on an encoded direct prefix. This is a single fresh
draw under a fixed cache, not an adaptive transcript reduction. -/
theorem direct_bound {c : Bool} (seed : Seed) (key : Key c) (extra : ℕ)
    (bad : Finset KoalaBear.Ext5) (cache : D → Option D) (seen : Finset D)
    (fresh : ∀ x ∉ seen, cache x = none) :
    (Fintype.card {w : World // missed bad
      (report (run (fixed cache w) (3 + extra) (encode seed key) []))} : ℝ) /
      Fintype.card World ≤
      bad.card / (Fintype.card KoalaBear.Ext5 : ℝ) + 1/(2:ℝ)^126 +
        (2*seen.card+1)/(2:ℝ)^256 := by
  refine le_trans ?_ (challenge_bound bad cache seen fresh)
  refine div_le_div_of_nonneg_right (Nat.cast_le.mpr (Fintype.card_subtype_mono _ _ ?_))
    (Nat.cast_nonneg _)
  intro w miss
  rintro ⟨a,good,ok⟩
  have len : (encode seed key).length ≠ 32 := by
    unfold encode
    rw [key_length]
    split <;> decide
  obtain ⟨d,left,_,eq⟩ := read_certified cache w _ len extra a ok
  exact miss ⟨_,d,left,eq,good⟩

end SealStark.SamplerReply
