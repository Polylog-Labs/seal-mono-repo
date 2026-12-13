import SealStark.DirectRootGate
import SealStark.InputCommitmentData

/-!
# Nonempty leaves in the two direct AIRs

The emitted gates check a Boolean input flag, copy it across rows and use it in
the commitment check. On transact the key row comes first. On consolidation the
commitment comes first. Both must reach the final path row with the same flag.
-/

namespace SealStark.InputCommitment

open SealPool NoteCommitments
open ShareGates (F)
open DirectRootGate (Trace Words)

variable {n : Nat}

structure Selector where
  column : Nat
  period : Array Nat

def Selector.read (s : Selector) (i : Nat) : Nat :=
  s.period[i % s.period.size]?.getD 0

structure Profile (n : Nat) where
  root : DirectRootGate.Layout n
  rows : Nat
  key : Fin n → Nat
  cm : Fin n → Nat
  weights : Nat
  keySelect : Selector
  cmSelect : Selector
  keepSelect : Selector
  boolean : Words → Words → F
  nonzero : Words → Words → F
  copy : Words → Words → Words → F

namespace Profile

variable (p : Profile n) (s : Fin n)

def first := min (p.cm s) (p.key s)

def table (row column : Nat) : Nat :=
  if column = p.keySelect.column then p.keySelect.read row
  else if column = p.cmSelect.column then p.cmSelect.read row
  else if column = p.keepSelect.column then p.keepSelect.read row
  else 0

def periodic (row : Nat) : Words := fun column => p.table row column

def commitment (row : Words) : Digest := fun k => row (p.root.digest + k.val)
def witness (row : Words) : Digest := fun k => row (p.weights + k.val)

/-- Checked separately for each emitted layout. Selector tables keep their original periods. -/
structure Correct : Prop where
  bounds : ∀ i, max (p.cm i) (p.key i) < p.root.row i ∧ p.root.row i < p.rows
  columns : p.root.digest + 8 ≤ p.root.dummy ∧ p.root.dummy < p.weights
  keyOn : ∀ i, p.table (p.key i) p.keySelect.column = 1
  cmOn : ∀ i, p.table (p.cm i) p.cmSelect.column = 1
  keepOn : ∀ i, ∀ j : Fin (p.root.row i - p.first i),
    p.table (p.first i + j.val) p.keepSelect.column = 1
  bit : ∀ a r, p.boolean a r =
    a p.keySelect.column * (r p.root.dummy * (r p.root.dummy - 1))
  check : ∀ a r, p.nonzero a r = a p.cmSelect.column *
    ((∑ k, p.commitment r k * p.witness r k) + r p.root.dummy - 1)
  carry : ∀ a r u, p.copy a r u =
    a p.keepSelect.column * (u p.root.dummy - r p.root.dummy)

/-- The three sets of evaluations used by this proof. -/
structure Checks (t : Trace) : Prop where
  key : p.boolean (p.periodic (p.key s)) (t (p.key s)) = 0
  cm : p.nonzero (p.periodic (p.cm s)) (t (p.cm s)) = 0
  keep : ∀ j, p.first s ≤ j → j < p.root.row s →
    p.copy (p.periodic j) (t j) (t (j + 1)) = 0

variable {p s} {t : Trace}

/-- Copy steps cover the closed interval from the earlier row to the public-root check. -/
theorem stable (proof : p.Correct) (h : p.Checks s t)
    (row : Nat) (start : p.first s ≤ row) (stop : row ≤ p.root.row s) :
    t row p.root.dummy = t (p.first s) p.root.dummy := by
  induction row, start using Nat.le_induction with
  | base => rfl
  | succ i hi ih =>
    have on := proof.keepOn s ⟨i - p.first s, by omega⟩
    dsimp only at on
    rw [Nat.add_sub_of_le hi] at on
    have step := h.keep i hi stop
    rw [proof.carry, periodic, on, Nat.cast_one, one_mul] at step
    exact (sub_eq_zero.mp step).trans (ih (by omega))

theorem flag_eq (proof : p.Correct) (h : p.Checks s t) :
    t (p.key s) p.root.dummy = p.root.flag s t ∧
    t (p.cm s) p.root.dummy = p.root.flag s t := by
  obtain ⟨strict, _⟩ := proof.bounds s
  have bound := strict.le
  have last := stable proof h (p.root.row s) (le_trans (min_le_max ..) bound) le_rfl
  exact ⟨(stable proof h _ (min_le_right ..) (le_trans (le_max_right ..) bound)).trans last.symm,
    (stable proof h _ (min_le_left ..) (le_trans (le_max_left ..) bound)).trans last.symm⟩

theorem binary (proof : p.Correct) (h : p.Checks s t) :
    p.root.flag s t = 0 ∨ p.root.flag s t = 1 := by
  have bit := h.key
  rw [proof.bit, periodic, proof.keyOn, Nat.cast_one, one_mul, (flag_eq proof h).1] at bit
  exact (mul_eq_zero.mp bit).imp_right sub_eq_zero.mp

theorem gate (proof : p.Correct) (h : p.Checks s t) :
    NotePath.CommitmentGate (p.commitment (t (p.cm s))) (p.witness (t (p.cm s)))
      (p.root.flag s t) := by
  have cm := h.cm
  rw [proof.check, periodic, proof.cmOn, Nat.cast_one, one_mul, (flag_eq proof h).2] at cm
  exact sub_eq_zero.mp cm

theorem nonempty (proof : p.Correct) (h : p.Checks s t) (real : p.root.flag s t ≠ 1) :
    p.commitment (t (p.cm s)) ≠ 0 :=
  (gate proof h).nonzero ((binary proof h).resolve_right real)

/-- Use the same flag at the commitment and root. The remaining path constraints,
the linkage of the registers and the identity of the snapshot root are premises.
The alternative to an occupied slot is an explicit collision in that snapshot. -/
theorem occupied (proof : p.Correct) (h : p.Checks s t)
    (H : Hash Digest) (notes : List Note) {hash : Input → Digest}
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    {r : Words} {publicWords : Words}
    (path : NotePath.PathRows hash (p.commitment (t (p.cm s))) r)
    (flag : path.dummy = t (p.cm s) p.root.dummy)
    (digest : path.digest = p.root.value s t)
    (rootChecks : p.root.checks s t publicWords)
    (snapshot : p.root.root publicWords = rootOf H (notes.map (commit hash)))
    (real : p.root.flag s t ≠ 1) :
    let cm := p.commitment (t (p.cm s))
    let index := path.lo.val + 65536 * path.hi.val
    (∃ note, notes[index]? = some note ∧ cm = commit hash note) ∨
      NoteAuthentication.SnapshotCollision H hash (notes.map (commit hash))
        cm index ((path.low ++ path.high).map NotePath.sibling) := by
  have same := flag.trans (flag_eq proof h).2
  have enabled := same.trans ((binary proof h).resolve_right real)
  let input : NotePath.InputRows hash (p.commitment (t (p.cm s))) r
      (rootOf H (notes.map (commit hash))) :=
    { path with
      publicGate := by
        rw [← snapshot]
        exact (p.root.bind s t publicWords path same digest rootChecks).publicGate }
  have checked := gate proof h
  rw [← same] at checked
  exact input.occupied H notes node zero enabled _ checked

/-- The dot product can select one nonzero limb, even when the plain sum of
the eight limbs would cancel. A dummy needs no inverse witness. -/
theorem weights_iff (cm : Digest) (d : F) :
    (∃ w, NotePath.CommitmentGate cm w d) ↔ d = 1 ∨ cm ≠ 0 := by
  constructor
  · rintro ⟨w, h⟩
    by_cases empty : cm = 0
    · left; simpa [NotePath.CommitmentGate, empty] using h
    · exact .inr empty
  · rintro (rfl | nonzero)
    · exact ⟨0, by simp [NotePath.CommitmentGate]⟩
    obtain ⟨k, hk⟩ : ∃ k, cm k ≠ 0 := by
      by_contra! allZero
      exact nonzero (funext allZero)
    refine ⟨fun j => if j = k then (1 - d) / cm k else 0, ?_⟩
    simp [NotePath.CommitmentGate, mul_ite, hk, mul_div_cancel₀]

private def readLane (x : Digest) (j : Nat) : F :=
  if h : j < 8 then x ⟨j, h⟩ else 0

/-- Exact projection of these gates for one slot. For any public words we
can simultaneously satisfy the flag, commitment and final root checks.
The intermediate hash and path equations are outside this equivalence. -/
theorem allows_iff (proof : p.Correct) (slot : Fin n) (cm : Digest) (d : F) (v : Words) :
    (∃ tr, p.Checks slot tr ∧ p.root.checks slot tr v ∧
      p.root.flag slot tr = d ∧ p.commitment (tr (p.cm slot)) = cm) ↔
      (d = 0 ∨ d = 1) ∧ (d = 1 ∨ cm ≠ 0) := by
  constructor
  · rintro ⟨tr, h, _, rfl, rfl⟩
    exact ⟨binary proof h, (weights_iff _ _).mp ⟨_, gate proof h⟩⟩
  rintro ⟨bit, ok⟩
  obtain ⟨w, hw⟩ := (weights_iff cm d).mpr ok
  let tr : Trace := fun i c =>
    if c = p.root.dummy then d
    else if c < p.weights then
      readLane (if i = p.root.row slot then p.root.root v else cm) (c - p.root.digest)
    else readLane w (c - p.weights)
  have flag : ∀ i, tr i p.root.dummy = d := by intro i; simp [tr]
  obtain ⟨low, high⟩ := proof.columns
  have data (i : Nat) : p.commitment (tr i) =
      if i = p.root.row slot then p.root.root v else cm := by
    funext k
    have before : p.root.digest + k.val < p.root.dummy := by omega
    simp [commitment, tr, before.ne, before.trans high, readLane, k.isLt]
  have cert : p.witness (tr (p.cm slot)) = w := by
    funext k
    have after : p.root.dummy < p.weights + k.val := by omega
    simp [witness, tr, after.ne', readLane, k.isLt]
  have earlier : p.cm slot < p.root.row slot :=
    lt_of_le_of_lt (le_max_left ..) (proof.bounds slot).1
  have fixed := (data (p.cm slot)).trans (ite_eq_right earlier.ne)
  refine ⟨tr, ⟨?_, ?_, ?_⟩, ?_, flag _, fixed⟩
  · rw [proof.bit, flag]
    rcases bit with rfl | rfl <;> simp
  · rw [proof.check, fixed, cert, flag]
    exact mul_eq_zero_of_right _ (sub_eq_zero.mpr hw)
  · intro i _ _
    rw [proof.carry, flag, flag, sub_self, mul_zero]
  · apply (p.root.checks_iff slot tr v).mpr
    exact .inr ((data _).trans (ite_eq_left rfl))

end Profile

open InputCommitmentData.Transact in
def transact : Profile 2 where
  root := DirectRootGate.transact
  rows := traceRows
  key := keyRows.get
  cm := cmRows.get
  weights := witnessColumn
  keySelect := ⟨keySelector, keyPeriod⟩
  cmSelect := ⟨cmSelector, cmPeriod⟩
  keepSelect := ⟨keepSelector, keepPeriod⟩
  boolean := boolean
  nonzero := nonzero
  copy := InputCommitmentData.Transact.copy

set_option maxRecDepth 4096 in
theorem transact_correct : transact.Correct where
  bounds := by decide
  columns := by decide
  keyOn := by decide
  cmOn := by decide
  keepOn := by decide
  bit := by intros; rfl
  carry := by intros; rfl
  check := by
    intro a r
    simp only [Fin.sum_univ_succ, Finset.univ_eq_empty, Finset.sum_empty,
      add_zero, ← add_assoc]
    rfl

open InputCommitmentData.Consolidate in
def consolidate : Profile 8 where
  root := DirectRootGate.consolidate
  rows := traceRows
  key := keyRows.get
  cm := cmRows.get
  weights := witnessColumn
  keySelect := ⟨keySelector, keyPeriod⟩
  cmSelect := ⟨cmSelector, cmPeriod⟩
  keepSelect := ⟨keepSelector, keepPeriod⟩
  boolean := boolean
  nonzero := nonzero
  copy := InputCommitmentData.Consolidate.copy

set_option maxRecDepth 4096 in
theorem consolidate_correct : consolidate.Correct where
  bounds := by decide
  columns := by decide
  keyOn := by decide
  cmOn := by decide
  keepOn := by decide
  bit := by intros; rfl
  carry := by intros; rfl
  check := by
    intro a r
    simp only [Fin.sum_univ_succ, Finset.univ_eq_empty, Finset.sum_empty,
      add_zero, ← add_assoc]
    rfl

end SealStark.InputCommitment
