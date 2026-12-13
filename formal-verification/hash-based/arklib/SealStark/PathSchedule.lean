import SealStark.InputPath
import SealStark.TransactPathData
import SealStark.ConsolidatePathData
import SealStark.PermutationRows
import Mathlib.RingTheory.RootsOfUnity.PrimitiveRoots

/-!
# Activation of the direct path equations

Each path starts with the input of a nullifier row. It then follows 31
permutation outputs. On the subgroup the transition factor is x - g⁻¹.
It must be cancelled before an index or path step can be used.
-/

namespace SealStark.PathSchedule

open ShareGates (F)
open NoteCommitments (Digest)
open InputCommitment (Profile Selector)
open DirectRootGate (Trace Words)

variable {n : Nat}

structure Schedule (n : Nat) where
  input : Profile n
  nf : Fin n → Nat
  generator : F
  lastPoint : F
  bit : Nat
  lo : Nat
  hi : Nat
  low : Selector
  high : Selector
  later : Selector
  first : Fin n → Selector
  boolean : Words → F
  keyLo : Words → Words → F
  keyHi : Words → Words → F
  carryLo : F → Words → Words → Words → F
  carryHi : F → Words → Words → Words → F
  endLo : Words → Words → F
  endHi : Words → Words → F
  start : Fin n → Fin 8 → Words → Words → Words → F
  link : Fin 8 → F → Words → Words → Words → F

/-- The first step uses the leaf itself. Later steps use the previous digest. -/
def leaf (r : Words) : Digest := fun k => r k.val

def pick (x : Digest) (k : Fin 8) (b : F) (u : Words) : F :=
  let l := u k.val - x k
  let r := u (8 + k.val) - x k
  l + b * (r - l)

namespace Schedule

variable (d : Schedule n) (s : Fin n)

def transition (row : Nat) : F := d.generator ^ row - d.lastPoint

/-- Only the columns used by the carry, first-step and later-step equations.
Transact has one first-step selector per input. Consolidation shares one. -/
def table (i c : Nat) : Nat :=
  if c = d.low.column then d.low.read i
  else if c = d.high.column then d.high.read i
  else if c = d.later.column then d.later.read i
  else if c = (d.first s).column then (d.first s).read i
  else d.input.table i c

def periodic (i : Nat) : Words := fun c => d.table s i c

def weights (i : Nat) : Nat × Nat :=
  (d.table s i d.low.column, d.table s i d.high.column)

structure Correct : Prop where
  profile : d.input.Correct
  domain : IsPrimitiveRoot d.generator d.input.rows
  last : d.generator ^ (d.input.rows - 1) = d.lastPoint
  digest : d.input.root.digest = 148
  bounds : ∀ a, d.input.key a ≤ d.nf a ∧ d.input.root.row a = d.nf a + 32
  firstOn : ∀ a, d.table a (d.nf a) (d.first a).column = 1
  linkOn : ∀ a, ∀ i : Fin 31, d.table a (d.nf a + 1 + i.val) d.later.column = 1
  keepOn : ∀ a, ∀ i : Fin (d.input.root.row a - d.input.key a),
    d.table a (d.input.key a + i.val) d.input.keepSelect.column = 1
  before : ∀ a, ∀ i : Fin (d.nf a - d.input.key a), d.weights a (d.input.key a + i.val) = (0, 0)
  lowPhase : ∀ a, ∀ i : Fin 16, d.weights a (d.nf a + i.val) = (2 ^ i.val, 0)
  highPhase : ∀ a, ∀ i : Fin 16, d.weights a (d.nf a + 16 + i.val) = (0, 2 ^ i.val)
  binary : ∀ r, d.boolean r = r d.bit * (r d.bit - 1)
  readLo : ∀ a r, d.keyLo a r = a d.input.keySelect.column * (r 9 - r d.lo)
  readHi : ∀ a r, d.keyHi a r = a d.input.keySelect.column * (r 10 - r d.hi)
  takeLo : ∀ w a r u, d.carryLo w a r u =
    w * (a d.input.keepSelect.column * (u d.lo - r d.lo) + a d.low.column * u d.bit)
  takeHi : ∀ w a r u, d.carryHi w a r u =
    w * (a d.input.keepSelect.column * (u d.hi - r d.hi) + a d.high.column * u d.bit)
  clearLo : ∀ a r, d.endLo a r = a d.input.root.selector * r d.lo
  clearHi : ∀ a r, d.endHi a r = a d.input.root.selector * r d.hi
  beginStep : ∀ a k p r u, d.start a k p r u =
    p (d.first a).column * pick (leaf r) k (u d.bit) u
  nextStep : ∀ k w p r u, d.link k w p r u =
    w * (p d.later.column * pick (PermutationRows.digest r) k (u d.bit) u)

/-- These are vanishing assumptions on the emitted expressions at the indicated
trace rows. The row bounds, periods, transitions and word weights are checked
separately on each generated profile. -/
structure Checks (t : Trace) : Prop where
  bits : ∀ i, d.nf s < i → i ≤ d.input.root.row s → d.boolean (t i) = 0
  lo : d.keyLo (d.input.periodic (d.input.key s)) (t (d.input.key s)) = 0
  hi : d.keyHi (d.input.periodic (d.input.key s)) (t (d.input.key s)) = 0
  low : ∀ i, d.input.key s ≤ i → i < d.input.root.row s →
    d.carryLo (d.transition i) (d.periodic s i) (t i) (t (i + 1)) = 0
  high : ∀ i, d.input.key s ≤ i → i < d.input.root.row s →
    d.carryHi (d.transition i) (d.periodic s i) (t i) (t (i + 1)) = 0
  endLo : d.endLo (fun c => d.input.root.periodic c (d.input.root.row s))
    (t (d.input.root.row s)) = 0
  endHi : d.endHi (fun c => d.input.root.periodic c (d.input.root.row s))
    (t (d.input.root.row s)) = 0
  first : ∀ k, d.start s k (d.periodic s (d.nf s)) (t (d.nf s)) (t (d.nf s + 1)) = 0
  rest : ∀ i, d.nf s < i → i < d.input.root.row s → ∀ k,
    d.link k (d.transition i) (d.periodic s i) (t i) (t (i + 1)) = 0

variable {d s}

theorem transition_ne (correct : d.Correct) {i : Nat} (h : i + 1 < d.input.rows) :
    d.transition i ≠ 0 := by
  rw [transition, ← correct.last, sub_ne_zero]
  intro e
  have := correct.domain.pow_inj (by omega) (by omega) e
  omega

end Schedule

private theorem domain (g : F) (n : Nat) (half : g ^ (2 ^ n) ≠ 1)
    (full : g ^ (2 ^ (n + 1)) = 1) : IsPrimitiveRoot g (2 ^ (n + 1)) := by
  rw [← orderOf_eq_prime_pow (p := 2) (n := n) half full]
  exact IsPrimitiveRoot.orderOf _

open PathData.Transact in
def transact : Schedule 2 where
  input := InputCommitment.transact
  nf := InputCommitmentData.Transact.nfRows.get
  generator := generator
  lastPoint := lastPoint
  bit := bitColumn
  lo := lowColumn
  hi := highColumn
  low := ⟨lowSelector, lowPeriod⟩
  high := ⟨highSelector, highPeriod⟩
  later := ⟨linkSelector, linkPeriod⟩
  first := fun i => if i.val = 0 then ⟨first0Selector, first0Period⟩ else ⟨first1Selector, first1Period⟩
  boolean := boolean
  keyLo := keyLo
  keyHi := keyHi
  carryLo := carryLo
  carryHi := carryHi
  endLo := endLo
  endHi := endHi
  start := fun i => if i.val = 0 then start0 else start1
  link := link

set_option maxRecDepth 4096 in
theorem transact_correct : transact.Correct where
  profile := InputCommitment.transact_correct
  domain := domain _ 7 (by decide) (by decide)
  last := by decide
  digest := rfl
  bounds := by decide
  firstOn := by decide
  linkOn := by decide
  keepOn := by decide
  before := by decide
  lowPhase := by decide
  highPhase := by decide
  binary := by intros; rfl
  readLo := by intros; rfl
  readHi := by intros; rfl
  takeLo := by intros; rfl
  takeHi := by intros; rfl
  clearLo := by intros; rfl
  clearHi := by intros; rfl
  beginStep := by
    intro a k p r u; fin_cases a <;> fin_cases k <;> rfl
  nextStep := by
    intro k w p r u; fin_cases k <;> rfl

open PathData.Consolidate in
def consolidate : Schedule 8 where
  input := InputCommitment.consolidate
  nf := InputCommitmentData.Consolidate.nfRows.get
  generator := generator
  lastPoint := lastPoint
  bit := bitColumn
  lo := lowColumn
  hi := highColumn
  low := ⟨lowSelector, lowPeriod⟩
  high := ⟨highSelector, highPeriod⟩
  later := ⟨linkSelector, linkPeriod⟩
  first := fun _ => ⟨first0Selector, first0Period⟩
  boolean := boolean
  keyLo := keyLo
  keyHi := keyHi
  carryLo := carryLo
  carryHi := carryHi
  endLo := endLo
  endHi := endHi
  start := fun _ => start0
  link := link

set_option maxRecDepth 4096 in
theorem consolidate_correct : consolidate.Correct where
  profile := InputCommitment.consolidate_correct
  domain := domain _ 8 (by decide) (by decide)
  last := by decide
  digest := rfl
  bounds := by decide
  firstOn := by decide
  linkOn := by decide
  keepOn := by decide
  before := by decide
  lowPhase := by decide
  highPhase := by decide
  binary := by intros; rfl
  readLo := by intros; rfl
  readHi := by intros; rfl
  takeLo := by intros; rfl
  takeHi := by intros; rfl
  clearLo := by intros; rfl
  clearHi := by intros; rfl
  beginStep := by
    intro a k p r u; fin_cases k <;> rfl
  nextStep := by
    intro k w p r u; fin_cases k <;> rfl

end SealStark.PathSchedule
