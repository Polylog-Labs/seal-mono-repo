module

public import SealStark.RootOracle

/-!
Interpret the finite experiment on bytes. The support contains every
32-byte request and a fixed finite set of other requests. For each run,
the first-use dictionary contains exactly the distinct keys requested,
with their actual replies. Coverage of a given verifier execution by the
strategy is an application obligation.
-/

@[expose] public section

namespace SealStark.RootRequestLog

open SealPool.OpeningBinding AdaptiveKeccak KeccakLog RootDictionary RootOracle RootTrial
open scoped Classical
noncomputable section

variable (T : Finset Bytes)

def encode : Key (↥T) → Bytes := Sum.elim Subtype.val fun d => (unpack d).toList

/-- Every 32-byte request, whatever its role, belongs to the refill table. -/
theorem injective (disjoint : ∀ x ∈ T, x.length ≠ 32) : Function.Injective (encode T) := by
  rintro (a | a) (b | b) eq
  · exact congrArg Sum.inl (Subtype.ext eq)
  · change a.val = (unpack b).toList at eq
    exact (disjoint _ a.property (by rw [eq]; simp)).elim
  · change (unpack a).toList = b.val at eq
    exact (disjoint _ b.property (by rw [← eq]; simp)).elim
  · exact congrArg Sum.inr (unpack.injective (Vector.toList_inj.mp eq))

/-- Values outside the support play no part in this experiment. -/
def oracle (g : WorldOf (↥T)) : Hash :=
  Function.extend (encode T) (fun i => unpack (raw g i)) (fun _ => unpack 0)

theorem reply (disjoint : ∀ x ∈ T, x.length ≠ 32) (g : WorldOf (↥T)) (i : Key (↥T)) :
    oracle T g (encode T i) = unpack (raw g i) :=
  (injective T disjoint).extend_apply _ _ i

variable {S : Type} (p : Strategy (↥T) S)

/-- All requests, including repeats, in chronological order. -/
def requests : ℕ → S → (Key (↥T) → D) → List Bytes
  | 0, _, _ => []
  | n+1, s, h => encode T (p.request s) ::
      requests n (p.observe s (h (p.request s))) h

private structure Logged (g : WorldOf (↥T)) (m : Memory (↥T)) (l : Log) : Prop where
  real : ∀ e ∈ l, oracle T g e.1 = e.2
  unique : (keys l).Nodup
  present : ∀ i, encode T i ∈ keys l ↔ m i ≠ none

private theorem advance (disjoint : ∀ x ∈ T, x.length ≠ 32) (g : WorldOf (↥T))
    (m : Memory (↥T)) (l : Log) (ok : Logged T g m l) (i : Key (↥T)) :
    Logged T g (save m i (raw g i)) (add (encode T) m i (raw g i) l) ∧
    ∀ x, x ∈ keys (add (encode T) m i (raw g i) l) ↔ x = encode T i ∨ x ∈ keys l := by
  by_cases fresh : m i = none
  · have new : encode T i ∉ keys l := fun h => (ok.present i).mp h fresh
    simp only [add, fresh, ite_true]
    refine ⟨⟨?_, ?_, ?_⟩, ?_⟩
    · intro e he
      rcases List.mem_cons.mp he with rfl | h
      · exact reply T disjoint g i
      · exact ok.real _ h
    · exact List.nodup_cons.mpr ⟨new, ok.unique⟩
    · intro j
      change encode T j ∈ encode T i :: keys l ↔ _
      rw [List.mem_cons, (injective T disjoint).eq_iff, ok.present]
      by_cases e : j = i <;> simp [save, e]
    · intro x
      exact List.mem_cons
  · simp only [add, fresh, ite_false]
    refine ⟨⟨ok.real, ok.unique, ?_⟩, ?_⟩
    · intro j
      rw [ok.present]
      by_cases e : j = i <;> simp [save, e, fresh]
    · intro x
      exact ⟨Or.inr, fun h => h.elim (fun e => e.symm ▸ (ok.present i).mpr fresh) id⟩

def logOf (Q : ℕ) (s : S) (g : WorldOf (↥T)) : Log :=
  history p (encode T) Q s (fun _ => none) [] (raw g)

theorem exact_log (disjoint : ∀ x ∈ T, x.length ≠ 32) (g : WorldOf (↥T)) (Q : ℕ) (s : S) :
    (∀ e ∈ logOf T p Q s g, oracle T g e.1 = e.2) ∧
    (keys (logOf T p Q s g)).Nodup ∧
    ∀ x, x ∈ keys (logOf T p Q s g) ↔ x ∈ requests T p Q s (raw g) := by
  suffices aux : ∀ (n : ℕ) (s : S) (m : Memory (↥T)) (l : Log), Logged T g m l →
      let out := history p (encode T) n s m l (raw g)
      (∀ e ∈ out, oracle T g e.1 = e.2) ∧ (keys out).Nodup ∧
        ∀ x, x ∈ keys out ↔ x ∈ requests T p n s (raw g) ∨ x ∈ keys l by
    simpa [keys, logOf] using aux Q s (fun _ => none) [] ⟨by simp, by simp [keys], by simp [keys]⟩
  intro n
  induction n with
  | zero =>
    intro s m l ok
    exact ⟨ok.real, ok.unique, by simp [requests, history]⟩
  | succ n ih =>
    intro s m l ok
    obtain ⟨valid, step⟩ := advance T disjoint g m l ok (p.request s)
    obtain ⟨real, unique, mem⟩ := ih (p.observe s (raw g (p.request s))) _ _ valid
    refine ⟨real, unique, ?_⟩
    intro x
    rw [history, mem, step, requests, List.mem_cons]
    tauto

/-- Reverse lookup using just the recorded replies. -/
def previous : Log → Digest → Bytes
  | [], _ => []
  | e :: l, d => if e.2 = d then e.1 else previous l d

/-- Decode the chain without any new oracle calls. -/
def decode (l : Log) : ℕ → Bytes → List Bytes
  | 0, _ => []
  | n+1, x => if x.length = 596 then [] else
      let prev := previous l (side false x)
      prev :: decode l n prev

theorem replay (H : Hash) (l : Log) (real : ∀ e ∈ l, H e.1 = e.2)
    (fuel : ℕ) (x : Bytes) :
    decode l fuel x = RootPrefix.unwind H (keys l) fuel x := by
  have lookup (d : Digest) : previous l d = read H (keys l) d := by
    induction l with
    | nil => rfl
    | cons e l ih =>
      have rest := ih (fun y hy => real _ (List.mem_cons_of_mem _ hy))
      change previous (e :: l) d = read H (e.1 :: keys l) d
      rw [previous, RootDictionary.read, real e (by simp), rest]
  induction fuel generalizing x with
  | zero => rfl
  | succ n ih => simp only [decode, RootPrefix.unwind, lookup, ih]

/-- Every requested key has a first exposure. At that exposure the earlier
entries recover every covered chain and back the marked digests. -/
def Recoverable (H : Hash) (l : Log) (asked : List Bytes) : Prop :=
  ∀ x ∈ asked, ∃ (late early : Log),
    l = late ++ (x,H x)::early ∧ Good H (keys early) (keys l) ∧
    (∀ d ∈ marks x, Held H (keys early) (keys l) d) ∧
    ∀ xs, RootPrefix.Chain H x xs → (∀ y ∈ xs, y ∈ asked) →
      decode early early.length x = xs

theorem recoverable (disjoint : ∀ x ∈ T, x.length ≠ 32) (g : WorldOf (↥T))
    (Q : ℕ) (s : S) (safe : Clean (logOf T p Q s g)) :
    Recoverable (oracle T g) (logOf T p Q s g) (requests T p Q s (raw g)) := by
  obtain ⟨real, _, recorded⟩ := exact_log T p disjoint g Q s
  intro x hx
  obtain ⟨⟨y,d⟩, mem, eq⟩ := List.mem_map.mp ((recorded x).mpr hx)
  change y = x at eq
  subst y
  have ans : oracle T g x = d := real _ mem
  subst d
  obtain ⟨late, early, split⟩ := List.append_of_mem mem
  rw [split] at safe real recorded
  obtain ⟨good, held⟩ := snapshot (oracle T g) late (x,oracle T g x) early safe real
  rw [split]
  refine ⟨late, early, rfl, good, held, ?_⟩
  intro xs chain covered
  rw [replay (oracle T g) early (fun e he => real _ (List.mem_append_right _ (List.mem_cons_of_mem _ he)))]
  exact RootPrefix.first_use chain late early _ safe real
    (fun y hy => (recorded y).mpr (covered y hy))

private theorem mean_union {U I : Type} [Fintype U] [Fintype I] (event : I → U → Prop) (b : ℝ)
    (bound : ∀ i, mean (fun g => indicator (event i g)) ≤ b) :
    mean (fun g => indicator (∃ i, event i g)) ≤ Fintype.card I * b := by
  have step (g : U) : indicator (∃ i, event i g) ≤ ∑ i, indicator (event i g) := by
    by_cases h : ∃ i, event i g
    · obtain ⟨i,hi⟩ := h
      have single := Finset.single_le_sum (f := fun i => indicator (event i g))
        (fun _ _ => by unfold indicator; split <;> norm_num) (Finset.mem_univ i)
      simpa [indicator,hi,show ∃ i, event i g from ⟨i,hi⟩] using single
    · simp only [indicator, h, ite_false]
      exact Finset.sum_nonneg (fun _ _ => by split <;> norm_num)
  refine (mean_mono step).trans ?_
  have add : mean (fun g => ∑ i, indicator (event i g)) =
      ∑ i, mean (fun g => indicator (event i g)) := by
    unfold mean
    rw [Finset.sum_comm, Finset.sum_div]
  rw [add]
  simpa using Finset.sum_le_sum (s := Finset.univ) (fun i _ => bound i)

/-- The selection for each role is a function of the prior state.
Changing the observer's tests leaves its requests and state updates intact. -/
def trial (select : S → Event) : Strategy (↥T) S :=
  { p with test := fun s => (select s).test }

variable {M : ℕ}

def failure (select : Fin M → S → Event) (Q : ℕ) (s : S) (g : WorldOf (↥T)) : Prop :=
  ¬ Recoverable (oracle T g) (logOf T p Q s g) (requests T p Q s (raw g)) ∨
    ∃ i, 1 ≤ hits (trial T p (select i)) Q s (fun _ => none) (raw g)

/-- One dictionary cost for the entire run. Multiple uses of a raw key
can have different prior-state events, even if they are dependent. -/
theorem shared (disjoint : ∀ x ∈ T, x.length ≠ 32)
    (select : Fin M → S → Event) (Q : ℕ) (s : S) :
    (Fintype.card {g : WorldOf (↥T) // failure T p select Q s g} : ℝ) /
      Fintype.card (WorldOf (↥T)) ≤
    Q * (2*(Q:ℝ)+1) / (2:ℝ)^256 + M * (Q * cost Q) := by
  let failed (g : WorldOf (↥T)) := ¬ Clean (logOf T p Q s g)
  let hit (i : Fin M) (g : WorldOf (↥T)) :=
    1 ≤ hits (trial T p (select i)) Q s (fun _ => none) (raw g)
  have a : mean (fun g => indicator (failed g)) ≤ Q * (2*(Q:ℝ)+1) / (2:ℝ)^256 := by
    have fresh (g : WorldOf (↥T)) : complete (fun _ => none) g = raw g := by funext k; rfl
    simpa only [failed, logOf, fresh, List.length_nil, Nat.cast_zero, mul_zero, zero_add] using
      logBound p (encode T) Q s (fun _ => none) [] (by trivial)
  have b : mean (fun g => indicator (∃ i, hit i g)) ≤ M * (Q * cost Q) := by
    have each (i : Fin M) : mean (fun g => indicator (hit i g)) ≤ Q * cost Q := by
      rw [density]
      exact joint (trial T p (select i)) (select i) (fun _ => rfl) s Q
    simpa only [Fintype.card_fin] using mean_union hit _ each
  rw [← density]
  apply le_trans _ (add_le_add a b)
  rw [← mean_add]
  apply mean_mono
  intro g
  have sub : failure T p select Q s g → failed g ∨ ∃ i, hit i g := by
    rintro (h | h)
    · exact Or.inl (fun safe => h (recoverable T p disjoint g Q s safe))
    · exact Or.inr h
  by_cases f : failure T p select Q s g
  · rcases sub f with h | h <;> simp only [indicator, f, h, ite_true] <;> split <;> norm_num
  · simp only [indicator, f, ite_false]
    split <;> split <;> norm_num

/-- Transfer to any application event with a proved pointwise reduction.
The budget counts raw requests by all parties. This is a root component. -/
theorem charge (disjoint : ∀ x ∈ T, x.length ≠ 32)
    (select : Fin M → S → Event) (Q : ℕ) (s : S)
    (bad : WorldOf (↥T) → Prop)
    (covered : ∀ g, bad g → failure T p select Q s g)
    (calls : Q ≤ 2^100) (roles : 1 ≤ M) :
    (Fintype.card {g // bad g} : ℝ) / Fintype.card (WorldOf (↥T)) ≤
      M * Q / (2:ℝ)^106 := by
  have sub (g) : indicator (bad g) ≤ indicator (failure T p select Q s g) := by
    by_cases h : bad g
    · simp [indicator, h, covered g h]
    · simp only [indicator, h, ite_false]
      split <;> norm_num
  have small : (Q:ℝ) ≤ (2:ℝ)^100 := by exact_mod_cast calls
  have multi : (1:ℝ) ≤ M := by exact_mod_cast roles
  have unit : (2*(Q:ℝ)+1) / (2:ℝ)^256 + cost Q ≤ 1/(2:ℝ)^106 := by
    unfold cost
    linarith
  rw [← density]
  refine (mean_mono sub).trans ?_
  rw [density]
  apply (shared T p disjoint select Q s).trans
  calc
    _ ≤ M * (Q * (2*(Q:ℝ)+1) / (2:ℝ)^256) + M * (Q * cost Q) :=
        add_le_add_left (le_mul_of_one_le_left (by positivity) multi) _
    _ = M * Q * ((2*(Q:ℝ)+1) / (2:ℝ)^256 + cost Q) := by ring
    _ ≤ M * Q * (1 / (2:ℝ)^106) := mul_le_mul_of_nonneg_left unit (by positivity)
    _ = _ := by ring

end
end SealStark.RootRequestLog
