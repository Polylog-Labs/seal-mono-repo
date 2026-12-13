import SealStark.PathSchedule

/-! Recover the two 16-bit leaf-index words from the same 32 bits used by the
membership path. All row references lie between the key and the public root. -/

namespace SealStark.PathSchedule.Schedule

open DirectRootGate (Trace)
open ShareGates (F)
open NotePath (Step Counters)

variable {n : Nat} {d : Schedule n} {s : Fin n} {t : Trace}

/-- Cancel the transition factor, keeping both weights on the same bit. -/
theorem carry (ok : d.Correct) (h : d.Checks s t) {i : Nat}
    (start : d.input.key s ≤ i) (stop : i < d.input.root.row s) :
    let w := d.weights s i
    let bit := t (i + 1) d.bit
    t (i + 1) d.lo - t i d.lo + (w.1 : F) * bit = 0 ∧
    t (i + 1) d.hi - t i d.hi + (w.2 : F) * bit = 0 := by
  have trans := transition_ne ok (lt_of_le_of_lt stop (ok.profile.bounds s).2)
  have active := ok.keepOn s ⟨i - d.input.key s, by omega⟩
  dsimp only at active
  rw [Nat.add_sub_of_le start] at active
  have lo := h.low i start stop
  have hi := h.high i start stop
  rw [ok.takeLo, periodic, active, Nat.cast_one, one_mul] at lo
  rw [ok.takeHi, periodic, active, Nat.cast_one, one_mul] at hi
  exact ⟨(mul_eq_zero.mp lo).resolve_left trans, (mul_eq_zero.mp hi).resolve_left trans⟩

/-- Until NF the path consumes no bits. This includes the pending key
row, whose index words must agree with both the ordinary key and NF. -/
theorem index_before_path (ok : d.Correct) (h : d.Checks s t) {i : Nat}
    (start : d.input.key s ≤ i) (stop : i ≤ d.nf s) :
    t i d.lo = t (d.input.key s) 9 ∧ t i d.hi = t (d.input.key s) 10 := by
  have root := (ok.bounds s).2
  induction i, start using Nat.le_induction with
  | base =>
    have lo := h.lo
    have hi := h.hi
    rw [ok.readLo, InputCommitment.Profile.periodic, ok.profile.keyOn, Nat.cast_one, one_mul] at lo
    rw [ok.readHi, InputCommitment.Profile.periodic, ok.profile.keyOn, Nat.cast_one, one_mul] at hi
    exact ⟨(sub_eq_zero.mp lo).symm, (sub_eq_zero.mp hi).symm⟩
  | succ i start ih =>
    have w := ok.before s ⟨i - d.input.key s, by omega⟩
    dsimp only at w
    rw [Nat.add_sub_of_le start] at w
    have step := carry ok h start (by omega)
    simp only [w, Nat.cast_zero, zero_mul, add_zero, sub_eq_zero] at step
    obtain ⟨lo, hi⟩ := ih (by omega)
    exact ⟨step.1.trans lo, step.2.trans hi⟩

theorem initial (ok : d.Correct) (h : d.Checks s t) :
    t (d.nf s) d.lo = t (d.input.key s) 9 ∧
    t (d.nf s) d.hi = t (d.input.key s) 10 :=
  index_before_path ok h (ok.bounds s).1 le_rfl

theorem terminal (ok : d.Correct) (h : d.Checks s t) :
    t (d.nf s + 32) d.lo = 0 ∧ t (d.nf s + 32) d.hi = 0 := by
  have lo := h.endLo
  have hi := h.endHi
  rw [ok.clearLo, d.input.root.active, one_mul] at lo
  rw [ok.clearHi, d.input.root.active, one_mul] at hi
  rw [← (ok.bounds s).2]
  exact ⟨lo, hi⟩

/-- Each direction bit belongs to its own permutation input row. -/
def step (ok : d.Correct) (h : d.Checks s t) (i : Fin 32) : Step where
  input := PermutationRows.inputs (t (d.nf s + i.val + 1))
  bit := t (d.nf s + i.val + 1) d.bit
  boolean := by
    rw [← ok.binary]
    exact h.bits _ (by omega) (by rw [(ok.bounds s).2]; omega)

def lower (ok : d.Correct) (h : d.Checks s t) (i : Fin 16) :=
  step ok h ⟨i.val, by omega⟩

def upper (ok : d.Correct) (h : d.Checks s t) (i : Fin 16) :=
  step ok h ⟨16 + i.val, by omega⟩

private theorem counters (m k : Nat) (x y : Nat → F) (rows : Fin m → Step)
    (h : ∀ i : Fin m,
      x (i.val + 1) - x i.val + (2 : F) ^ (k + i.val) * (rows i).bit = 0 ∧
      y (i.val + 1) - y i.val = 0) :
    Counters k (x 0) (y 0) (List.ofFn rows) (x m) (y m) := by
  induction m generalizing k x y with
  | zero => rw [List.ofFn_zero]; exact .done ..
  | succ m ih =>
    rw [List.ofFn_succ]
    refine .step (h 0).1 (h 0).2
      (ih (k + 1) (fun i => x (i + 1)) (fun i => y (i + 1)) (fun i => rows i.succ) ?_)
    intro i
    rw [show k + 1 + i.val = k + (i.val + 1) by omega]
    exact h i.succ

theorem lowSteps (ok : d.Correct) (h : d.Checks s t) :
    Counters 0 (t (d.input.key s) 9) (t (d.input.key s) 10)
      (List.ofFn (lower ok h)) (t (d.nf s + 16) d.lo) (t (d.nf s + 16) d.hi) := by
  obtain ⟨lo, hi⟩ := initial ok h
  rw [← lo, ← hi]
  refine counters 16 0 (fun i => t (d.nf s + i) d.lo)
    (fun i => t (d.nf s + i) d.hi) (lower ok h) ?_
  intro i
  obtain ⟨start, stop⟩ := ok.bounds s
  have eq := carry ok h (i := d.nf s + i.val) (by omega) (by omega)
  simp only [ok.lowPhase s i, Nat.cast_pow, Nat.cast_ofNat, Nat.cast_zero, zero_mul,
    add_zero] at eq
  rw [Nat.zero_add]
  exact eq

/-- The second half restarts its weight at one, swaps the registers and
consumes both. The root equations force the final pair to zero. -/
theorem highSteps (ok : d.Correct) (h : d.Checks s t) :
    Counters 0 (t (d.nf s + 16) d.hi) (t (d.nf s + 16) d.lo)
      (List.ofFn (upper ok h)) 0 0 := by
  obtain ⟨lo, hi⟩ := terminal ok h
  have consume := counters 16 0 (fun i => t (d.nf s + 16 + i) d.hi)
    (fun i => t (d.nf s + 16 + i) d.lo) (upper ok h) (by
      intro i
      obtain ⟨start, stop⟩ := ok.bounds s
      have eq := carry ok h (i := d.nf s + 16 + i.val) (by omega) (by omega)
      simp only [ok.highPhase s i, Nat.cast_pow, Nat.cast_ofNat, Nat.cast_zero, zero_mul,
        add_zero] at eq
      rw [Nat.zero_add]
      simp only [upper, step, ← Nat.add_assoc]
      exact eq.symm)
  rw [show d.nf s + 16 + 16 = d.nf s + 32 by omega, hi, lo] at consume
  exact consume

end SealStark.PathSchedule.Schedule
